// ACF update and rollback launcher. Keeps two builds of an acf-opencode clone as Git worktrees ("slots") in a
// launcher home, runs the current one, and switches between them with OpenCode's own `service stop` and
// `service start`. It is not part of OpenCode: Bun and Node built-ins only, never an import from packages/.
// User guide, including how a switch works and what each refusal protects: docs/acf/launcher.md.

import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import net from "node:net"
import crypto from "node:crypto"
import { Database } from "bun:sqlite"

const WIN = process.platform === "win32"
const SCHEMA = 1
const SLOTS = ["a", "b"] as const
type Slot = (typeof SLOTS)[number]

// Exit codes: 0 done; 1 refused, nothing changed; 2 not updated, the build you had is running; 3 held: ACF is
// stopped or its state is unknown, and the message says what to do; 130 interrupted before anything changed.
class Stop extends Error {
  constructor(
    message: string,
    readonly code = 1,
  ) {
    super(message)
  }
}
function refuse(message: string, code = 1): never {
  throw new Stop(message, code)
}

const timing = {
  quiet: 10_000,
  limit: 120_000,
  answer: 1_000,
  poll: 500,
  start: 150_000,
  stop: 60_000,
  exit: 60_000,
  smoke: 120_000,
  ...(process.env.ACF_LAUNCHER_TIMING ? JSON.parse(process.env.ACF_LAUNCHER_TIMING) : {}),
} as Record<string, number>

// Every OpenCode process the launcher starts sees exactly the home's folders: these names are cleared, then set.
const LAYOUT_NAMES = [
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "OPENCODE_DB",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_DISABLE_CHANNEL_DB",
  "OPENCODE_TEST_HOME",
]

// The environment the launcher was started with; its own requests to the local service never use a proxy.
const baseEnv: Record<string, string> = {}
for (const [key, value] of Object.entries(process.env)) if (value !== undefined) baseEnv[key] = value
for (const key of Object.keys(process.env)) if (/^(https?|all)_proxy$/i.test(key)) delete process.env[key]
process.env.NO_PROXY = "127.0.0.1,localhost,::1"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const say = (line: string) => console.log(line)
const same = (a: string, b: string) => (WIN ? a.toLowerCase() === b.toLowerCase() : a === b)

// Whether a process exists. Any answer other than "no such process" (a permission error, say) counts as running.
function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error: any) {
    return error?.code !== "ESRCH"
  }
}

// Strict arguments per command: known flags, flags that take a value, and a fixed number of positional arguments.
function parseArgs(args: string[], spec: { flags?: string[]; values?: string[]; positional: number; usage: string }) {
  const flags = new Set<string>()
  const values: Record<string, string> = {}
  const positional: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (spec.flags?.includes(arg)) flags.add(arg)
    else if (spec.values?.includes(arg)) {
      if (i + 1 >= args.length || args[i + 1].startsWith("--")) refuse(`${arg} needs a value\n${spec.usage}`)
      values[arg] = args[++i]
    } else if (arg.startsWith("-")) refuse(`unknown option ${arg}\n${spec.usage}`)
    else positional.push(arg)
  }
  if (positional.length !== spec.positional) refuse(spec.usage)
  return { flags, values, positional }
}

function without(env: Record<string, string>, names: string[]) {
  const drop = new Set(names.map((name) => (WIN ? name.toUpperCase() : name)))
  return Object.fromEntries(Object.entries(env).filter(([key]) => !drop.has(WIN ? key.toUpperCase() : key)))
}

function inShell() {
  return baseEnv.OPENCODE_SESSION_ID !== undefined || baseEnv.OPENCODE === "1"
}

async function hook(point: string) {
  const dir = baseEnv.ACF_LAUNCHER_TEST_HOOKS
  if (!dir) return
  const base = path.join(dir, point.replace(/[^a-z0-9-]/gi, "-"))
  if (fs.existsSync(base + ".exit")) {
    fs.writeFileSync(base + ".reached", String(process.pid))
    process.exit(137)
  }
  if (!fs.existsSync(base + ".pause")) return
  fs.writeFileSync(base + ".reached", String(process.pid))
  while (fs.existsSync(base + ".pause")) await sleep(50)
}

// ---------- layout and state

type Layout = ReturnType<typeof layout>
function layout(home: string) {
  const j = (...parts: string[]) => path.join(home, ...parts)
  return {
    home,
    launcher: j("launcher"),
    stateFile: j("launcher", "state.json"),
    configFile: j("launcher", "launcher.json"),
    slots: j("slots"),
    tmp: j("tmp"),
    config: j("config", "opencode"),
    data: j("data"),
    db: j("data", "acf.db"),
    state: j("state", "opencode"),
    cache: j("cache"),
    registration: j("state", "opencode", "service-local.json"),
    settings: j("config", "opencode", "service-local.json"),
    marker: j("state", "opencode", "acf-launcher.json"),
  }
}
const slotDir = (L: Layout, slot: Slot) => path.join(L.slots, slot)
const slotCli = (L: Layout, slot: Slot) => path.join(slotDir(L, slot), "packages", "cli")
const slotEntry = (L: Layout, slot: Slot) => path.join(slotCli(L, slot), "src", "index.ts")

type Build = {
  slot: Slot
  commit: string
  ref: string
  tag?: string
  base?: string
  note?: string
  prepared_at: string
  migrations: Record<string, string>
  // The Bun version the build declares (packageManager), checked again before every switch.
  bun?: string
}
type Incumbent = { id?: string; pid: number; url?: string }
type Pending = {
  operation: "apply" | "rollback" | "install"
  verb: string
  from?: Build
  to: Build
  incumbent: Incumbent | null
  phase: "admitted" | "stopped" | "starting" | "stopped-held"
  migrate?: boolean
  reason?: string
  // The database's migration ids once the old service had stopped: what a --migrate commit records against.
  ledger_before?: string[]
  // Set while the launcher starts the build the user had, after the new one failed.
  fallback?: boolean
  // The service that fallback started, when its last check failed: recovery accepts only that service, and stops none.
  owner?: Incumbent
}
type Migrated = { by: string; from: string; ids: string[]; at: string }
type State = {
  schema: number
  fresh_db: boolean
  current?: Build
  previous?: Build
  next?: Build
  pending?: Pending
  migrated: Migrated[]
  slots: Partial<Record<Slot, "ready" | "incomplete">>
}
type Config = { schema: number; clone: string; bun: string }

function readJson<T>(file: string): T | undefined {
  let text: string
  try {
    text = fs.readFileSync(file, "utf8")
  } catch (error: any) {
    if (error.code === "ENOENT") return undefined
    return refuse(`cannot read ${file}: ${error.message}`)
  }
  try {
    return JSON.parse(text) as T
  } catch {
    return refuse(`${file} is not valid JSON; nothing was changed`)
  }
}

function writeJson(file: string, value: unknown, mode?: number) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", mode === undefined ? undefined : { mode })
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(temp, file)
      return
    } catch (error: any) {
      if (attempt >= 40 || (error.code !== "EPERM" && error.code !== "EBUSY" && error.code !== "EACCES")) throw error
      Bun.sleepSync(25)
    }
  }
}

function loadState(L: Layout): State {
  const state = readJson<State>(L.stateFile)
  if (state === undefined) return refuse(`${L.home} is not a launcher home; from your clone, run:${installAgain(L)}`)
  if (state.schema !== SCHEMA) refuse(`${L.stateFile} has schema ${state.schema}; this launcher reads ${SCHEMA}`)
  return state
}
const saveState = (L: Layout, state: State) => writeJson(L.stateFile, state)
const loadConfig = (L: Layout) => readJson<Config>(L.configFile) ?? refuse(`${L.configFile} is missing`)

const describe = (build: Build) => `${build.ref} (${build.commit.slice(0, 10)})`

// ---------- locks: a listening named pipe or abstract socket, released by the OS when the holder ends

const held: net.Server[] = []
async function lock(L: Layout, name: "change" | "admission", wait?: string) {
  let key = L.home
  try {
    key = fs.realpathSync.native(L.home)
  } catch {}
  const hash = crypto
    .createHash("sha256")
    .update(WIN ? key.toLowerCase() : key)
    .digest("hex")
    .slice(0, 16)
  const address = WIN ? `\\\\.\\pipe\\acf-launcher-${hash}-${name}` : `\0acf-launcher-${hash}-${name}`
  let told = false
  for (;;) {
    const result = await new Promise<net.Server | string>((resolve) => {
      const server = net.createServer()
      server.once("error", (error: any) => resolve(String(error.code ?? error.message)))
      server.listen(address, () => resolve(server))
    })
    if (typeof result !== "string") {
      held.push(result)
      return result
    }
    if (result !== "EADDRINUSE") return refuse(`could not take the launcher's ${name} lock (${result})`)
    if (wait === undefined) return undefined
    if (!told) console.error(wait)
    told = true
    await sleep(250)
  }
}
function unlock(server: net.Server | undefined) {
  if (!server) return
  server.close()
  held.splice(held.indexOf(server), 1)
}

// ---------- Git

const gitEnv = () => without(baseEnv, Object.keys(baseEnv).filter((key) => /^GIT_/i.test(key)))
function git(args: string[], cwd?: string, input?: Uint8Array) {
  const result = Bun.spawnSync({
    cmd: ["git", ...args],
    cwd,
    env: gitEnv(),
    stdin: input ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  })
  return { code: result.exitCode ?? 1, out: result.stdout, text: result.stdout.toString().trim(), err: result.stderr.toString().trim() }
}

// HEAD of a worktree, read from its Git folder without running Git.
function slotHead(dir: string) {
  const dotgit = path.join(dir, ".git")
  let text: string
  try {
    text = fs.readFileSync(dotgit, "utf8").trim()
  } catch {
    return undefined
  }
  const match = /^gitdir:\s*(.+)$/.exec(text)
  if (!match) return undefined
  try {
    return fs.readFileSync(path.join(path.resolve(dir, match[1]), "HEAD"), "utf8").trim()
  } catch {
    return undefined
  }
}

// ---------- migrations: the build's set from its own files; the database's from its migration table

const GEN = "packages/core/src/database/migration.gen.ts"
const MIGRATIONS = "packages/core/src/database/migration"
type MigrationSet = Record<string, string>

function parseMigrations(read: (rel: string) => string | undefined): MigrationSet {
  const gen = read(GEN)
  if (gen === undefined) return refuse(`the build has no ${GEN}`)
  const imports = new Map<string, string>()
  for (const match of gen.matchAll(/^import (\w+) from "\.\/migration\/([\w.-]+)\.js"\s*$/gm)) {
    if (imports.has(match[1])) refuse(`${GEN} imports ${match[1]} twice`)
    imports.set(match[1], match[2])
  }
  if (new Set(imports.values()).size !== imports.size) refuse(`${GEN} imports one migration file under two names`)
  const list = /export const migrations = \[([\s\S]*?)\]/.exec(gen)
  if (!list || imports.size === 0) return refuse(`cannot read the migration list in ${GEN}`)
  const names = list[1].split(",").map((item) => item.trim()).filter(Boolean)
  if (names.length !== imports.size || new Set(names).size !== names.length)
    refuse(`the migration list in ${GEN} does not match its imports`)
  const result: MigrationSet = {}
  for (const name of names) {
    const stem = imports.get(name) ?? refuse(`${GEN} lists ${name}, which it does not import`)
    const text = read(`${MIGRATIONS}/${stem}.ts`) ?? refuse(`the build has no migration file ${stem}.ts`)
    const ids = [...text.matchAll(/^\s*id:\s*"([^"]+)",?\s*$/gm)].map((match) => match[1])
    if (ids.length !== 1 || ids[0] !== stem) refuse(`migration file ${stem}.ts does not declare id "${stem}"`)
    // Line endings depend on the checkout's Git settings, not on the migration.
    result[stem] = crypto.createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex")
  }
  return result
}

function slotMigrations(L: Layout, slot: Slot) {
  const file = (rel: string) => path.join(slotDir(L, slot), ...rel.split("/"))
  const set = parseMigrations((rel) => {
    try {
      return fs.readFileSync(file(rel), "utf8")
    } catch {
      return undefined
    }
  })
  // Bun loads a `.js` file in preference to the `.ts` one these names are read from; such a file makes the set unknown.
  for (const rel of [GEN, ...Object.keys(set).map((stem) => `${MIGRATIONS}/${stem}.ts`)]) {
    const js = file(rel).replace(/\.ts$/, ".js")
    if (fs.existsSync(js)) refuse(`slot ${slot} has ${js}, which Bun would load instead of the .ts file; remove it`)
  }
  return set
}

// Reads several blobs of one commit with one `git cat-file --batch`.
function commitMigrations(clone: string, commit: string) {
  const blobs = (paths: string[]) => {
    const out = git(["cat-file", "--batch"], clone, Buffer.from(paths.map((p) => `${commit}:${p}\n`).join("")))
    if (out.code !== 0) return refuse(`git cat-file failed: ${out.err}`)
    const found = new Map<string, string>()
    let at = 0
    for (const p of paths) {
      const end = out.out.indexOf(10, at)
      const header = out.out.subarray(at, end).toString()
      at = end + 1
      const size = /^\S+ blob (\d+)$/.exec(header)
      if (!size) continue
      found.set(p, out.out.subarray(at, at + Number(size[1])).toString("utf8"))
      at += Number(size[1]) + 1
    }
    return found
  }
  const gen = blobs([GEN]).get(GEN)
  const stems = gen ? [...gen.matchAll(/"\.\/migration\/([\w.-]+)\.js"/g)].map((match) => `${MIGRATIONS}/${match[1]}.ts`) : []
  const files = blobs(stems)
  return parseMigrations((rel) => (rel === GEN ? gen : files.get(rel)))
}

type Ledger =
  | { kind: "absent" }
  | { kind: "ok"; ids: string[] }
  | { kind: "bad"; reason: string }

function readLedgerAt(file: string): Ledger {
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(file)
  } catch (error: any) {
    if (error.code === "ENOENT") return { kind: "absent" }
    return { kind: "bad", reason: `cannot read ${file}: ${error.message}` }
  }
  if (stat.isSymbolicLink()) return { kind: "bad", reason: `${file} is a link; the launcher uses only a real file` }
  if (!stat.isFile()) return { kind: "bad", reason: `${file} is not a regular file` }
  let db: Database | undefined
  try {
    db = new Database(file, { readonly: true })
    const table = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'migration'").get()
    if (!table) return { kind: "bad", reason: `${file} has no migration table (an older format); booting would migrate it` }
    const ids = (db.query("SELECT id FROM migration").all() as { id: string }[]).map((row) => row.id)
    // OpenCode treats an empty ledger as an older format and seeds it before migrating.
    if (ids.length === 0) return { kind: "bad", reason: `${file} has an empty migration table; booting would migrate it from an older format` }
    return { kind: "ok", ids }
  } catch (error: any) {
    return { kind: "bad", reason: `cannot read the migration table of ${file}: ${error.message}` }
  } finally {
    db?.close()
  }
}
const readLedger = (L: Layout) => readLedgerAt(L.db)
const sameIds = (ids: string[], set: MigrationSet) => [...ids].sort().join("\n") === Object.keys(set).sort().join("\n")

// Any directory entry counts, a dangling link or an unreadable one included.
function present(file: string) {
  try {
    fs.lstatSync(file)
    return true
  } catch (error: any) {
    return error.code !== "ENOENT"
  }
}

type Plan = { kind: "boot"; fresh?: boolean } | { kind: "migrates"; ids: string[] } | { kind: "refuse"; reason: string }

function plan(L: Layout, state: State, build: MigrationSet): Plan {
  const ledger = readLedger(L)
  if (ledger.kind === "absent") {
    const sidecars = ["-wal", "-shm", "-journal"].filter((suffix) => present(L.db + suffix))
    if (state.fresh_db && sidecars.length === 0) return { kind: "boot", fresh: true }
    return { kind: "refuse", reason: `database missing at ${L.db}` }
  }
  if (ledger.kind === "bad") return { kind: "refuse", reason: ledger.reason }
  const have = new Set(ledger.ids)
  const missing = Object.keys(build).filter((id) => !have.has(id))
  const unknown = ledger.ids.filter((id) => !(id in build))
  if (unknown.length > 0)
    return {
      kind: "refuse",
      reason: `the database has migrations this build does not know (${unknown.join(", ")})${missing.length ? ` and lacks ones it has (${missing.join(", ")})` : ""}`,
    }
  if (missing.length > 0) return { kind: "migrates", ids: missing }
  return { kind: "boot" }
}

function changedMigrations(from: MigrationSet | undefined, to: MigrationSet) {
  if (!from) return []
  return Object.keys(to).filter((id) => id in from && from[id] !== to[id])
}

// ---------- checks before a build boots

function bindingCheck(L: Layout, input: { settingsMayBeAbsent?: boolean; dbMayBeAbsent?: boolean; foldersMayBeAbsent?: boolean } = {}) {
  for (const dir of [L.home, L.config, L.state, L.data, L.cache]) {
    let real: string
    try {
      fs.lstatSync(dir)
      real = fs.realpathSync.native(dir)
    } catch (error: any) {
      if (error.code === "ENOENT" && input.foldersMayBeAbsent && dir !== L.home) continue
      return refuse(`cannot read ${dir}: ${error.message}`)
    }
    if (!same(real, dir)) refuse(`${dir} is reached through a link or junction (${real}); the launcher uses only real folders`)
  }
  let text: string | undefined
  try {
    text = fs.readFileSync(L.settings, "utf8")
  } catch (error: any) {
    if (error.code !== "ENOENT" || !input.settingsMayBeAbsent) refuse(`cannot read the service settings ${L.settings}: ${error.message}`)
  }
  if (text !== undefined) {
    let settings: { env?: Record<string, string> }
    try {
      settings = JSON.parse(text)
    } catch {
      return refuse(`the service settings ${L.settings} are not valid JSON`)
    }
    const moved = Object.keys(settings.env ?? {}).filter((key) =>
      LAYOUT_NAMES.some((name) => (WIN ? name.toUpperCase() === key.toUpperCase() : name === key)),
    )
    if (moved.length)
      refuse(`the service settings set ${moved.join(", ")}, which would move ACF's folders or replace the configuration the launcher supplies; with ACF stopped, remove ${moved.length === 1 ? "that name" : "those names"} from "env" in ${L.settings}`)
  }
  // The database leaf: a regular file, or no entry at all (the plan decides whether a missing one may boot).
  try {
    const stat = fs.lstatSync(L.db)
    if (stat.isSymbolicLink() || !stat.isFile()) refuse(`${L.db} is not a regular file`)
  } catch (error: any) {
    if (error instanceof Stop) throw error
    if (error.code !== "ENOENT") refuse(`cannot read ${L.db}: ${error.message}`)
  }
}

// What stopping the service needs: the home and its state folder are real folders, so the registration read is this home's.
// The launcher identifies, probes and stops only a service that listens on this computer (`loopback` below). A saved
// listening address of another kind would let a switch start a service it then cannot identify or stop, so a switch or
// install refuses it before anything stops. `acf` itself does not: OpenCode's own commands still manage such a service.
function loopbackSettingCheck(L: Layout) {
  const host = readJson<{ hostname?: unknown }>(L.settings)?.hostname
  if (host === undefined) return
  if (typeof host === "string" && ["127.0.0.1", "localhost", "::1", "[::1]"].includes(host.trim().toLowerCase())) return
  refuse(`the service settings ${L.settings} set hostname ${JSON.stringify(host)}; the launcher starts, stops and checks only a service that listens on this computer (127.0.0.1, localhost or ::1). With ACF stopped, remove "hostname" from that file to use the launcher, or keep it and manage that service with OpenCode's own service commands (acf service ...). Nothing was changed.`)
}

function stateBinding(L: Layout) {
  for (const dir of [L.home, L.state]) {
    let real: string
    try {
      real = fs.realpathSync.native(dir)
    } catch (error: any) {
      if (error.code === "ENOENT" && dir === L.state) return
      return refuse(`cannot read ${dir}: ${error.message}`)
    }
    if (!same(real, dir)) refuse(`${dir} is reached through a link or junction (${real}); nothing was stopped`)
  }
}

// The slot that will run: its HEAD is the recorded commit, its entry file exists, and (for switches) no tracked change.
function slotCheck(L: Layout, build: Build, tracked: boolean) {
  const dir = slotDir(L, build.slot)
  const head = slotHead(dir)
  if (head !== build.commit)
    refuse(`slot ${build.slot} is at ${head ?? "nothing"}, not ${describe(build)}; run acf-update prepare again`)
  if (!fs.existsSync(slotEntry(L, build.slot))) refuse(`slot ${build.slot} has no ${slotEntry(L, build.slot)}`)
  if (tracked) {
    const status = git(["status", "--porcelain", "--untracked-files=no"], dir)
    if (status.code !== 0) refuse(`git status failed in slot ${build.slot}: ${status.err}`)
    if (status.text) refuse(`slot ${build.slot} has changes to tracked files; nothing was switched:\n${status.text}`)
  }
  return slotMigrations(L, build.slot)
}

// The version a Bun executable reports, read once per launcher process.
const bunVersions = new Map<string, string | undefined>()
function bunVersion(bin: string) {
  if (same(bin, process.execPath)) return Bun.version
  if (!bunVersions.has(bin)) {
    const result = Bun.spawnSync({ cmd: [bin, "--version"], stdout: "pipe", stderr: "ignore", stdin: "ignore" })
    bunVersions.set(bin, result.exitCode === 0 ? result.stdout.toString().trim() : undefined)
  }
  return bunVersions.get(bin)
}

// The Bun that may run a build: the range OpenCode's own build and release scripts accept (packages/script/src/index.ts),
// `^<declared>`, the declared version or a later one of the same major version. A later one runs a build tested on the
// declared one, with a note. An earlier Bun may lack what the build uses, and another major version may change what it
// relies on; the build's own scripts refuse both, and so does the launcher. Nothing in a switch needs the exact version:
// a build that cannot run on the Bun it gets fails prepare's test start, or its start in a switch, which falls back.
const bunFits = (declared: string, runs: string | undefined) => runs !== undefined && Bun.semver.satisfies(runs, `^${declared}`)
function bunNeeds(declared: string) {
  const [major, minor] = declared.split(".")
  return `Bun ${declared} or a later ${major === "0" ? `${major}.${minor}` : major}.x`
}

// Every check a launcher-started boot needs, as one guard: the slot, the Bun version, the bindings and the database plan
// (the migrations in `allow` were consented to). It returns the build's migration set to expect, or why it cannot boot.
// startService runs it immediately before the spawn.
function bootGuard(L: Layout, state: State, build: Build | undefined, allow?: string[]) {
  return (): MigrationSet | string => {
    if (!build) return "there is no build to start"
    try {
      const set = slotCheck(L, build, true)
      // The Bun that will run the build is the configured one, not necessarily the one running this launcher.
      const runs = bunVersion(loadConfig(L).bun)
      if (build.bun && !bunFits(build.bun, runs)) return `${describe(build)} needs ${bunNeeds(build.bun)}; the launcher's Bun is ${runs ?? "unreadable"}`
      bindingCheck(L, { dbMayBeAbsent: state.fresh_db })
      const outcome = plan(L, state, set)
      if (outcome.kind === "boot") return set
      if (outcome.kind === "migrates") {
        if (allow && outcome.ids.every((id) => allow.includes(id))) return set
        return `${describe(build)} would migrate the database (${outcome.ids.join(", ")})`
      }
      return outcome.reason
    } catch (error) {
      if (error instanceof Stop) return error.message
      throw error
    }
  }
}
function bootable(L: Layout, state: State, build: Build | undefined): string | undefined {
  const result = bootGuard(L, state, build)()
  return typeof result === "string" ? result : undefined
}

// The last check before a build is published as current (or a record is cleared because it runs): the slot and the
// bindings still hold, the database carries exactly the build's migrations, and the same service still owns the home.
function readyCheck(L: Layout, state: State, build: Build, found: Extract<Found, { kind: "ok" }>, allow?: string[]): string | undefined {
  const guard = bootGuard(L, state, build, allow)()
  if (typeof guard === "string") return guard
  const ledger = readLedger(L)
  if (ledger.kind !== "ok" || !sameIds(ledger.ids, guard))
    return `the database ${ledger.kind === "ok" ? "does not carry exactly this build's migrations" : ledger.kind === "absent" ? "does not exist" : ledger.reason}`
  if (readRegistration(L) !== found.text || !alive(found.reg.pid)) return "the service's registration changed before the switch could be recorded"
}

// Once the database has been seen, a fresh home is no longer fresh: its absence later means it is missing.
function noteDb(L: Layout, state: State) {
  if (state.fresh_db && present(L.db)) {
    state.fresh_db = false
    saveState(L, state)
  }
}

// ---------- processes

type Proc = { pid: number; name?: string; exe?: string; argv?: string[] }

// CommandLineToArgvW's rules.
function splitWindows(line: string) {
  const out: string[] = []
  let i = 0
  const space = (c: string | undefined) => c === " " || c === "\t"
  let word = ""
  let quoted = false
  // The program name: quotes group but are not escaped; a line starting with white space has an empty one.
  while (i < line.length && (quoted || !space(line[i]))) {
    if (line[i] === '"') quoted = !quoted
    else word += line[i]
    i++
  }
  out.push(word)
  for (;;) {
    while (space(line[i])) i++
    if (i >= line.length) return out
    word = ""
    quoted = false
    while (i < line.length && (quoted || !space(line[i]))) {
      if (line[i] === "\\") {
        let count = 0
        while (line[i] === "\\") count++, i++
        if (line[i] === '"') {
          word += "\\".repeat(count >> 1)
          if (count & 1) word += '"', i++
        } else word += "\\".repeat(count)
        continue
      }
      if (line[i] === '"') {
        if (quoted && line[i + 1] === '"') word += '"', (i += 2)
        else (quoted = !quoted), i++
        continue
      }
      word += line[i++]
    }
    out.push(word)
  }
}

// A process that has just exited but whose handle its parent still holds lists without a command line on Windows.
// The listing is taken again while any entry is unreadable; whatever is unreadable in the last one is unknown.
async function processes(): Promise<{ procs: Proc[]; unknown: number[] }> {
  let result = await listOnce()
  for (let attempt = 0; attempt < 6 && result.unknown.length > 0; attempt++) {
    await sleep(250)
    result = await listOnce()
  }
  // Tests stand in an unreadable process with a file of process ids in the hook folder.
  const injected = baseEnv.ACF_LAUNCHER_TEST_HOOKS ? path.join(baseEnv.ACF_LAUNCHER_TEST_HOOKS, "unknown-pids.json") : undefined
  if (injected && fs.existsSync(injected)) result.unknown.push(...(JSON.parse(fs.readFileSync(injected, "utf8")) as number[]))
  return result
}

async function listOnce(): Promise<{ procs: Proc[]; unknown: number[] }> {
  if (WIN) {
    const script =
      "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process | Select-Object ProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress"
    let rows: any
    for (let attempt = 1; ; attempt++) {
      const child = Bun.spawn({
        cmd: ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
        windowsHide: true,
      })
      let late = false
      const timer = setTimeout(() => ((late = true), child.kill()), 30_000)
      const [text, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
      const code = await child.exited
      clearTimeout(timer)
      try {
        if (late) throw new Error("no answer within 30 s")
        if (code !== 0) throw new Error(err.trim().split("\n")[0] || `exit ${code}`)
        rows = JSON.parse(text)
        // Only a whole listing counts: every row a process with a numeric id.
        const list = Array.isArray(rows) ? rows : [rows]
        if (list.length === 0 || !list.every((row) => row !== null && typeof row === "object" && Number.isInteger(row.ProcessId)))
          throw new Error("an incomplete listing")
        break
      } catch (error: any) {
        // A listing taken while processes start and end can come back unusable; take it again.
        if (attempt >= 3) return refuse(`could not list processes with Get-CimInstance (${error.message})`)
        await sleep(200)
      }
    }
    const procs: Proc[] = []
    const unknown: number[] = []
    for (const row of Array.isArray(rows) ? rows : [rows]) {
      if (row.ProcessId === process.pid) continue
      const name = row.Name ?? undefined
      if (row.CommandLine == null) {
        if (name && /^bun(\.exe)?$/i.test(name)) unknown.push(row.ProcessId)
        continue
      }
      procs.push({ pid: row.ProcessId, name, exe: row.ExecutablePath ?? undefined, argv: splitWindows(row.CommandLine) })
    }
    return { procs, unknown }
  }
  const procs: Proc[] = []
  const unknown: number[] = []
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    if (pid === process.pid) continue
    let raw: Buffer
    try {
      raw = fs.readFileSync(`/proc/${pid}/cmdline`)
    } catch (error: any) {
      if (error.code !== "ENOENT" && error.code !== "ESRCH") unknown.push(pid)
      continue
    }
    if (raw.length === 0) continue
    const argv = raw.toString("utf8").split("\0")
    if (argv[argv.length - 1] === "") argv.pop()
    let exe: string | undefined
    try {
      exe = fs.readlinkSync(`/proc/${pid}/exe`)
    } catch {}
    procs.push({ pid, exe, argv })
  }
  return { procs, unknown }
}

const inside = (file: string | undefined, dir: string) => {
  if (!file) return false
  const a = WIN ? file.replace(/\//g, "\\").toLowerCase() : file
  const b = (WIN ? dir.toLowerCase() : dir) + path.sep
  return a.startsWith(b)
}

// The OpenCode process of a slot: its arguments hold that slot's entry file; it is the service when they continue
// `serve --service`.
function role(L: Layout, proc: Proc): { slot: Slot; service: boolean } | undefined {
  for (const slot of SLOTS) {
    const entry = slotEntry(L, slot)
    const index = proc.argv?.findIndex((arg, i) => i > 0 && same(WIN ? arg.replace(/\//g, "\\") : arg, entry)) ?? -1
    if (index > 0) return { slot, service: proc.argv![index + 1] === "serve" && proc.argv![index + 2] === "--service" }
  }
  return undefined
}
// A process uses a folder when its executable or an argument is that folder or inside it.
const atOrInside = (file: string | undefined, dir: string) =>
  file !== undefined && (inside(file, dir) || (path.isAbsolute(file) && same(path.normalize(WIN ? file.replace(/\//g, "\\") : file).replace(/[\\/]+$/, ""), dir)))
const uses = (L: Layout, proc: Proc, dir: string) => atOrInside(proc.exe, dir) || (proc.argv ?? []).some((arg) => atOrInside(arg, dir))

// A process named without its command line, which can hold prompts or settings.
function summary(L: Layout, proc: Proc) {
  const r = role(L, proc)
  if (r) return `process ${proc.pid} (slot ${r.slot}, ${r.service ? "service" : "a window or command"})`
  return `process ${proc.pid} (${proc.name ?? path.basename(proc.exe ?? proc.argv?.[0] ?? "unknown")})`
}

// ---------- the service: registration, identification, OpenCode's own stop and start

type Registration = { id?: string; version?: string; url: string; pid: number; password?: string }
type Found =
  | { kind: "none" }
  | { kind: "stale"; reg: Registration; text: string }
  | { kind: "ok"; reg: Registration; text: string; slot: Slot; state: "ready" | "waiting" | "failed" }
  | { kind: "held"; reason: string }

function auth(reg: Registration): Record<string, string> {
  return reg.password === undefined ? {} : { authorization: "Basic " + Buffer.from("opencode:" + reg.password).toString("base64") }
}

async function probe(reg: Registration, timeout: number) {
  const signal = AbortSignal.timeout(timeout)
  try {
    const response = await fetch(new URL("/api/info", reg.url), { headers: auth(reg), signal, redirect: "manual" })
    const body = (await response.json().catch(() => undefined)) as { pid?: unknown } | undefined
    return { status: response.status, pid: typeof body?.pid === "number" ? body.pid : undefined }
  } catch {
    return undefined
  }
}

const loopback = (url: string) => {
  try {
    const parsed = new URL(url)
    return parsed.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)
  } catch {
    return false
  }
}

async function identify(L: Layout): Promise<Found> {
  let { procs, unknown } = await processes()
  const services = procs.filter((proc) => role(L, proc)?.service)
  let text: string
  try {
    text = fs.readFileSync(L.registration, "utf8")
  } catch (error: any) {
    if (error.code !== "ENOENT") return { kind: "held", reason: `cannot read ${L.registration}: ${error.message}` }
    if (services.length)
      return { kind: "held", reason: `a service of this home is running but not registered (${services.map((proc) => summary(L, proc)).join("; ")})` }
    if (unknown.length) return { kind: "held", reason: `Bun processes ${unknown.join(", ")} could not be read; the launcher cannot tell whether they are ACF's` }
    return { kind: "none" }
  }
  let reg: Registration
  try {
    reg = JSON.parse(text)
    if (typeof reg.url !== "string" || !Number.isInteger(reg.pid) || reg.pid <= 0) throw new Error()
  } catch {
    return { kind: "held", reason: `the service registration ${L.registration} cannot be read; if no ACF service runs, delete it` }
  }
  let others = services.filter((proc) => proc.pid !== reg.pid)
  // OpenCode's `service start` can run a second contender that exits once the first registers: allow it a few seconds.
  for (let attempt = 0; others.length > 0 && attempt < 6; attempt++) {
    await sleep(500)
    ;({ procs, unknown } = await processes())
    others = procs.filter((proc) => role(L, proc)?.service && proc.pid !== reg.pid)
  }
  if (others.length)
    return { kind: "held", reason: `another service of this home is running beside the registered one (${others.map((proc) => summary(L, proc)).join("; ")})` }
  const proc = procs.find((item) => item.pid === reg.pid)
  if (!proc) {
    // Missing from a listing is not proof of exit: the process is asked for directly as well.
    if (unknown.includes(reg.pid) || alive(reg.pid)) return { kind: "held", reason: `process ${reg.pid} named by the registration is running but could not be read` }
    return { kind: "stale", reg, text }
  }
  const found = role(L, proc)
  if (!found?.service)
    return {
      kind: "held",
      reason: `the registration names ${summary(L, proc)}, which is not this home's ACF service; nothing was changed (if no ACF service runs, delete ${L.registration})`,
    }
  if (!loopback(reg.url)) return { kind: "held", reason: `the registration's address ${reg.url} is not this computer; nothing was sent to it` }
  const answer = await probe(reg, 2_000)
  if (!answer || answer.pid !== reg.pid || ![200, 500, 503].includes(answer.status))
    return { kind: "held", reason: `process ${reg.pid} does not answer as ACF's service (${answer ? `HTTP ${answer.status}` : "no answer"})` }
  return { kind: "ok", reg, text, slot: found.slot, state: answer.status === 200 ? "ready" : answer.status === 500 ? "failed" : "waiting" }
}

const sameService = (a: Registration | Incumbent, b: Registration | Incumbent) => a.id === b.id && a.pid === b.pid && a.url === b.url

const readRegistration = (L: Layout) => {
  try {
    return fs.readFileSync(L.registration, "utf8")
  } catch {
    return undefined
  }
}

// A registration whose process has ended is removed only if its content is still the same, read again just before
// the removal, and its process is still gone.
async function removeStale(L: Layout, found: { reg: Registration; text: string }) {
  if (readRegistration(L) !== found.text || alive(found.reg.pid)) return false
  if ((await processes()).procs.some((proc) => proc.pid === found.reg.pid)) return false
  await hook("stale-remove")
  if (readRegistration(L) !== found.text || alive(found.reg.pid)) return false
  fs.rmSync(L.registration, { force: true })
  say(`Removed an old service registration (process ${found.reg.pid} had ended).`)
  return true
}

// Identification after removing a stale registration, if there is one: a failed removal, or a second stale
// registration, holds.
async function identifyClean(L: Layout): Promise<Found> {
  const found = await identify(L)
  if (found.kind !== "stale") return found
  // Nothing is deleted through a state folder that is not this home's own.
  stateBinding(L)
  if (!(await removeStale(L, found)))
    return { kind: "held", reason: "the service registration changed while an old one was being removed; run the command again" }
  const again = await identify(L)
  return again.kind === "stale" ? { kind: "held", reason: "another old service registration appeared; run the command again" } : again
}

// A process that runs a build (slot given) gets that build's bundled skills; a stop gets none.
function layoutEnv(L: Layout, slot?: Slot) {
  return {
    // OPENCODE_SERVICE_FILE names the service of the shell the launcher was started from, which may be another home's.
    ...without(baseEnv, [...LAYOUT_NAMES, "OPENCODE_SERVICE_FILE"]),
    XDG_CONFIG_HOME: path.join(L.home, "config"),
    XDG_DATA_HOME: L.data,
    XDG_STATE_HOME: path.join(L.home, "state"),
    XDG_CACHE_HOME: L.cache,
    OPENCODE_DB: L.db,
    ...(slot ? skillsEnv(L, slot) : {}),
  }
}

// The bundled skills of the build a process runs, added to the config's own skills lists through one inline config
// document (OPENCODE_CONFIG_CONTENT); the launcher writes no config file. A build without acf/skills gets none. A
// document the user already passes in that variable is kept, with the launcher's entry added to its skills.
const slotSkills = (L: Layout, slot: Slot) => path.join(slotDir(L, slot), "acf", "skills")
function skillsEnv(L: Layout, slot: Slot, user = true): Record<string, string> {
  const base = user ? userContent() : undefined
  const dir = slotSkills(L, slot)
  const bundled = fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true
  // With nothing to add, the user's document passes on as written.
  if (!bundled) return base ? { OPENCODE_CONFIG_CONTENT: base.text } : {}
  const skills = [...((base?.doc.skills as string[] | undefined) ?? []), dir]
  return { OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...base?.doc, skills }) }
}

// OpenCode replaces {env:NAME} and {file:path} anywhere in the variable's text before it parses it
// (packages/core/src/config/variable.ts), matching from an opener up to the next closing brace, which may be the
// document's own, and decoding the result with the text around it. The launcher rewrites the document to add its entry,
// so neither the entry nor the user's document may carry an opener.
const opener = /\{(?:env|file):/
// Checked where a build starts (install, prepare's test start, a switch, acf), before the home is created at install.
function homeReferences(home: string) {
  if (opener.test(home))
    refuse(`the home folder ${home} contains text OpenCode reads as the start of a {env:...} or {file:...} reference; install the launcher into another folder`)
}

// The user's own OPENCODE_CONFIG_CONTENT, checked once, before a command changes anything: a JSON object whose skills,
// if present, is an array of strings, with no {env:...} or {file:...} reference: none in the text as written (a field
// that JSON.parse drops as a duplicate included) and none produced by decoding (a brace written as \u007b becomes one
// when the document is rewritten).
function userContent(): { doc: Record<string, unknown>; text: string } | undefined {
  const key = Object.keys(baseEnv).find((name) => same(name, "OPENCODE_CONFIG_CONTENT"))
  if (key === undefined) return undefined
  const text = baseEnv[key]
  const value = (() => {
    try {
      return JSON.parse(text) as unknown
    } catch {
      return undefined
    }
  })()
  const skills = value && typeof value === "object" ? (value as Record<string, unknown>).skills : undefined
  if (!value || typeof value !== "object" || Array.isArray(value) || (skills !== undefined && !(Array.isArray(skills) && skills.every((item) => typeof item === "string"))))
    refuse(`OPENCODE_CONFIG_CONTENT in your environment is not a JSON object whose skills, if any, is a list of strings: the launcher passes OpenCode the build's bundled skills by adding them to that document, and it can do that only to such an object. Move these settings into opencode.jsonc in the configuration folder that acf-update status prints, and unset the variable`)
  const doc = value as Record<string, unknown>
  if (opener.test(text) || opener.test(JSON.stringify(doc)))
    refuse(`OPENCODE_CONFIG_CONTENT in your environment uses OpenCode's {env:...} or {file:...} references: the launcher adds the build's bundled skills by rewriting that document, and OpenCode resolves those references in the text as you wrote it, so a rewrite could change what they resolve to. Keep only plain settings in the variable. Settings that need references can go in opencode.jsonc in the configuration folder that acf-update status prints, where OpenCode resolves them as written; there a {file:...} path is read from that file's folder, and project configuration loads after it and can override it`)
  return { doc, text }
}

// The launcher's own service starts and stops run from the build's packages/cli folder.
function opencode(L: Layout, bun: string, slot: Slot, args: string[]) {
  return [bun, "--cwd", slotCli(L, slot), "--no-env-file", "--no-install", slotEntry(L, slot), ...args]
}

// What `acf` runs: the build's CLI in the caller's own folder, which OpenCode's commands take for the project. `--cwd`
// would put them in packages/cli. Without it Bun would read the caller's bunfig.toml, so --config pins the launcher's
// empty one; and Bun reads packages/cli/bunfig.toml's preloads only with that folder as the working folder, so they are
// named by path. A service this process starts gets both flags from OpenCode (packages/cli/src/util/process.ts).
function cliCommand(L: Layout, bun: string, slot: Slot, args: string[]) {
  const preloads = cliPreloads(L, slot).flatMap((file) => ["--preload", file])
  return [bun, `--config=${path.join(L.launcher, "bunfig.toml")}`, ...preloads, "--no-env-file", "--no-install", slotEntry(L, slot), ...args]
}

function cliPreloads(L: Layout, slot: Slot) {
  const cli = slotCli(L, slot)
  const file = path.join(cli, "bunfig.toml")
  if (!fs.existsSync(file)) return []
  const settings = (() => {
    try {
      return Bun.TOML.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>
    } catch (error) {
      refuse(`${file} cannot be read (${error instanceof Error ? error.message : String(error)})`)
    }
  })()
  // [test] and [install] do not affect a run; any other setting would be lost outside packages/cli.
  const other = Object.keys(settings).filter((key) => key !== "preload" && key !== "test" && key !== "install")
  if (other.length)
    refuse(`${file} sets ${other.join(", ")}; the launcher runs OpenCode in your own folder and can carry only that file's preload, so it does not run this build`)
  const list = settings.preload === undefined ? [] : Array.isArray(settings.preload) ? settings.preload : [settings.preload]
  return list.map((spec) => {
    if (typeof spec !== "string") refuse(`${file} has a preload entry that is not a string`)
    try {
      return Bun.resolveSync(spec, cli)
    } catch {
      refuse(`${file} preloads ${spec}, which cannot be found from ${cli}; the build may not be installed completely`)
    }
  })
}

async function command(cmd: string[], env: Record<string, string>, limit: number, cwd?: string) {
  const child = Bun.spawn({ cmd, env, cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true })
  let timedOut = false
  const timer = setTimeout(() => ((timedOut = true), child.kill()), limit)
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  const code = await child.exited
  clearTimeout(timer)
  // The error's own lines, not the stack frames after them.
  const lines = err.split("\n").map((line) => line.trim()).filter(Boolean)
  const message = lines.filter((line) => !/^at\s/.test(line))
  const tail = (message.length ? message : lines).slice(-3).join(" ")
  return { code, out: out.trim(), err: timedOut ? `timed out after ${Math.round(limit / 1000)} s${tail ? `; ${tail}` : ""}` : tail, timedOut }
}

async function gone(pid: number, limit: number) {
  const until = Date.now() + limit
  for (;;) {
    if (!alive(pid)) return true
    if (Date.now() > until) return false
    await sleep(timing.poll)
  }
}

// Runs the identified service's own `service stop`, then confirms that the process exited and that nothing of this
// home is registered or running. Throws a hold otherwise.
async function stopService(L: Layout, cfg: Config, found: Extract<Found, { kind: "ok" }>) {
  const result = await command(opencode(L, cfg.bun, found.slot, ["service", "stop"]), layoutEnv(L), timing.stop)
  if (!(await gone(found.reg.pid, timing.exit)))
    refuse(`held; service state unknown: process ${found.reg.pid} did not exit after service stop${result.err ? ` (${result.err})` : ""}`, 3)
  const after = await identifyClean(L)
  if (after.kind === "ok") refuse(`held: process ${found.reg.pid} exited, but process ${after.reg.pid} (slot ${after.slot}) is now registered`, 3)
  if (after.kind === "held") refuse(`held; service state unknown: process ${found.reg.pid} exited, but ${after.reason}`, 3)
}

// Quiet period after readiness: every answer is a 200 naming the registered process, for a stretch of time, bounded
// overall. The process and its registration are checked directly at each step; no process listing is taken.
async function settle(L: Layout, found: Extract<Found, { kind: "ok" }>): Promise<{ ok: true; slow: boolean } | { ok: false; reason: string }> {
  const started = Date.now()
  let quietSince: number | undefined
  let slow = false
  const owner = () => {
    if (readRegistration(L) !== found.text) return "the service's registration changed while it settled"
    if (!alive(found.reg.pid)) return "the service exited while it settled"
  }
  for (;;) {
    const lost = owner()
    if (lost) return { ok: false, reason: lost }
    if (Date.now() - started >= timing.limit) {
      const last = await probe(found.reg, 2_000)
      if (last?.status === 200 && last.pid === found.reg.pid) {
        const after = owner()
        return after ? { ok: false, reason: after } : { ok: true, slow: true }
      }
      return { ok: false, reason: `the service did not answer as ready after ${Math.round(timing.limit / 1000)} s` }
    }
    const answer = await probe(found.reg, timing.answer)
    if (answer?.status === 500) return { ok: false, reason: "the service reported that it failed (HTTP 500)" }
    if (answer?.pid !== undefined && answer.pid !== found.reg.pid) return { ok: false, reason: "another process answered at the service's address" }
    if (answer?.status === 200 && answer.pid === found.reg.pid) {
      quietSince ??= Date.now()
      if (Date.now() - quietSince >= timing.quiet) {
        const after = owner()
        return after ? { ok: false, reason: after } : { ok: true, slow }
      }
    } else {
      quietSince = undefined
      slow = true
    }
    await sleep(timing.poll)
  }
}

// A failed start names the service it identified, when it identified one, so cleanup stops only that service.
type Started =
  | { ok: true; found: Extract<Found, { kind: "ok" }>; slow: boolean }
  | { ok: false; reason: string; held?: boolean; spawned: boolean; found?: Extract<Found, { kind: "ok" }> }

// Confirms nothing is registered or running, runs the boot guard, then the slot's own `service start`, and waits for
// readiness. The database must then carry exactly the migrations the guard expected.
async function startService(L: Layout, cfg: Config, slot: Slot, guard: () => MigrationSet | string): Promise<Started> {
  const before = await identifyClean(L)
  if (before.kind !== "none")
    return {
      ok: false,
      held: true,
      spawned: false,
      reason: before.kind === "held" ? before.reason : `a service is already registered (process ${before.reg.pid}); nothing was started`,
    }
  // The last checks, immediately before the spawn.
  const expect = guard()
  if (typeof expect === "string") return { ok: false, spawned: false, reason: expect }
  if (fs.existsSync(L.registration)) return { ok: false, held: true, spawned: false, reason: "a registration appeared before start; nothing was started" }
  const result = await command(opencode(L, cfg.bun, slot, ["service", "start"]), layoutEnv(L, slot), timing.start)
  const failure = `service start failed${result.err ? `: ${result.err}` : ""}`
  const found = await identify(L)
  if (found.kind !== "ok") return { ok: false, spawned: true, reason: result.code === 0 ? (found.kind === "held" ? found.reason : "no service registered") : failure }
  if (found.slot !== slot) return { ok: false, held: true, spawned: true, reason: `the service that answered runs slot ${found.slot}, not slot ${slot}` }
  if (result.code !== 0 || found.state !== "ready") return { ok: false, spawned: true, found, reason: result.code !== 0 ? failure : `service start failed (service ${found.state})` }
  const settled = await settle(L, found)
  if (!settled.ok) return { ok: false, spawned: true, found, reason: settled.reason }
  const ledger = readLedger(L)
  if (ledger.kind !== "ok" || !sameIds(ledger.ids, expect))
    return {
      ok: false,
      spawned: true,
      found,
      reason: `after it started, the database ${ledger.kind === "ok" ? "does not carry exactly this build's migrations" : ledger.kind === "absent" ? "does not exist" : ledger.reason}`,
    }
  return { ok: true, found, slow: settled.slow }
}

// Stops a candidate this home started, if it is identified, and waits until no service of its slot remains.
async function stopCandidate(L: Layout, cfg: Config, slot: Slot) {
  const found = await identifyClean(L)
  if (found.kind === "held") refuse(`held; service state unknown: ${found.reason}`, 3)
  if (found.kind === "ok") {
    if (found.slot !== slot) refuse(`held: a service of slot ${found.slot} is running (process ${found.reg.pid}), not the one this switch started`, 3)
    await stopService(L, cfg, found)
  }
  await slotGone(L, slot)
}

// Cleanup after a start the launcher checked: stops that service only while it is still the one registered. A service
// that replaced it, or an unreadable state, holds with nothing stopped.
async function stopOwner(L: Layout, cfg: Config, owner: Extract<Found, { kind: "ok" }>) {
  const now = await identifyClean(L)
  if (now.kind === "held") refuse(`held; service state unknown: ${now.reason}`, 3)
  if (now.kind === "ok") {
    if (!sameService(now.reg, owner.reg))
      refuse(`held: the service changed (process ${owner.reg.pid} was started; process ${now.reg.pid} of slot ${now.slot} is registered now); nothing was stopped`, 3)
    await stopService(L, cfg, now)
  }
  await slotGone(L, owner.slot)
}

// Stops a service the launcher identified, or the candidate of a slot when the start never identified one.
const cleanup = (L: Layout, cfg: Config, slot: Slot, owner?: Extract<Found, { kind: "ok" }>) => (owner ? stopOwner(L, cfg, owner) : stopCandidate(L, cfg, slot))

async function slotGone(L: Layout, slot: Slot) {
  const until = Date.now() + timing.exit
  for (;;) {
    const left = (await processes()).procs.filter((proc) => {
      const r = role(L, proc)
      return r?.service && r.slot === slot
    })
    if (left.length === 0) return
    if (Date.now() > until) refuse(`held; service state unknown: ${left.map((proc) => summary(L, proc)).join("; ")} did not exit`, 3)
    await sleep(timing.poll)
  }
}

// This home's processes that are not its service (windows, and OpenCode's own stop or start commands), and the Bun
// processes that could not be read, which might be either.
async function clients(L: Layout) {
  const listing = await processes()
  const procs = listing.procs.filter((proc) => {
    const r = role(L, proc)
    return r !== undefined && !r.service
  })
  return { procs, unknown: listing.unknown }
}
const unreadable = (pids: number[]) => `Bun processes ${pids.join(", ")} could not be read, so the launcher cannot tell whether they are ACF's`

async function activity(found: Extract<Found, { kind: "ok" }>) {
  try {
    const response = await fetch(new URL("/api/session/active", found.reg.url), { headers: auth(found.reg), signal: AbortSignal.timeout(2_000), redirect: "manual" })
    if (response.status !== 200) return undefined
    const body = (await response.json()) as { data?: unknown }
    // Only the documented shape counts: an object of session ids, each with a string type. Anything else is unknown.
    const data = body?.data
    if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined
    const items = Object.values(data as Record<string, unknown>)
    if (!items.every((item) => typeof item === "object" && item !== null && typeof (item as { type?: unknown }).type === "string")) return undefined
    return items.filter((item) => (item as { type: string }).type === "running").length
  } catch {
    return undefined
  }
}

async function ask(question: string, yes: boolean) {
  if (yes) return true
  if (!process.stdin.isTTY) return refuse(`${question}\nNo terminal to answer in; run again with --yes to go ahead`)
  process.stdout.write(`${question} [y/N] `)
  for await (const line of console) return /^y(es)?$/i.test(line.trim())
  return false
}

// ---------- switching

type Options = { yes: boolean; migrate: boolean }

const releaseTag = (build: Build) => (build.tag ? /^v(.+)-acf\.\d+$/.exec(build.tag)?.[1] : undefined)
function pairNote(a: Build | undefined, b: Build | undefined) {
  if (!a || !b) return
  const x = releaseTag(a)
  if (x !== undefined && x === releaseTag(b)) return
  say("Note: not a release pair: config compatibility is yours to check.")
}

// `install` runs only from the clone: the launcher copy in the home refuses it, and it needs the release. The command to
// run there, on a line of its own, with the home when it is not the default one. Each value is quoted literally for the
// shell named: on Linux in single quotes; on Windows in double quotes, which Command Prompt and PowerShell both read
// literally, unless a value holds $, `, % or ", and then in PowerShell's single quotes, labelled. Without a known
// release, `<release>` is a placeholder to replace, and the text says so.
function installAgain(L: Layout, ref?: string) {
  const home = same(L.home, path.join(os.homedir(), "acf-oc-home")) ? undefined : L.home
  const values = [ref, home].filter((value): value is string => value !== undefined)
  // A value starting with @ or - would be read by PowerShell as splatting or a parameter name: it is quoted too.
  const plain = (value: string) => /^[\w./\\]/.test(value) && (WIN ? /^[\w./:\\@+-]+$/ : /^[\w./:@+-]+$/).test(value)
  const powershell = WIN && values.some((value) => /[$`%"]/.test(value))
  const arg = (value: string) => (plain(value) ? value : !WIN ? shellQuote(value) : powershell ? `'${value.replace(/'/g, "''")}'` : `"${value}"`)
  // Only a missing release is the placeholder; a release named like it is quoted like any other value.
  const command = `bun --no-env-file --no-install acf/launcher/launcher.ts install ${ref === undefined ? "<release>" : arg(ref)}${home === undefined ? "" : ` --home ${arg(home)}`}`
  return `${powershell ? "\n  (in PowerShell)" : ""}\n  ${command}${ref === undefined ? "\n  (replace <release> with the release to install)" : ""}`
}

function migrationLine(state: State, build: Build) {
  const record = [...state.migrated].reverse().find((item) => item.from === build.commit)
  if (!record) return undefined
  const by = [state.current, state.previous, state.next].find((item) => item?.commit === record.by)
  const at = new Date(record.at)
  const day = Number.isNaN(at.getTime())
    ? record.at.slice(0, 10)
    : `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`
  return `acf-rollback cannot return to ${describe(build)}: the database gained migrations (${record.ids.join(", ")}) in the update to ${by ? by.ref : record.by.slice(0, 10)} completed on ${day}, and ${build.ref} does not know them. The launcher does not restore databases.`
}

async function switchTo(L: Layout, cfg: Config, state: State, verb: "apply" | "rollback" | "install", target: Build, options: Options) {
  // Step 2: the target slot, its Bun version and the bindings.
  const set = slotCheck(L, target, true)
  // The Bun that will run OpenCode's stop and start is the configured one, not necessarily the one running this command.
  const runs = bunVersion(cfg.bun)
  if (target.bun && !bunFits(target.bun, runs))
    refuse(`${describe(target)} needs ${bunNeeds(target.bun)}; the launcher's Bun (${cfg.bun}) is ${runs ?? "unreadable"}. Nothing was changed. Install such a Bun, then run install again with it, from your clone:${installAgain(L, state.current?.ref ?? target.ref)}`)
  // prepare printed this note for the build an install starts.
  if (verb !== "install" && target.bun && runs !== target.bun) say(`Note: ${describe(target)} declares Bun ${target.bun}; the launcher runs Bun ${runs}.`)
  bindingCheck(L, { dbMayBeAbsent: state.fresh_db, settingsMayBeAbsent: false })
  loopbackSettingCheck(L)
  if (verb !== "install") pairNote(state.current, target)
  // Step 3: the database plan, before anything waits or stops.
  const outcome = plan(L, state, set)
  if (outcome.kind === "refuse") {
    const line = verb === "rollback" ? migrationLine(state, target) : undefined
    refuse(line ?? `${verb} refused: ${outcome.reason}; nothing was changed`)
  }
  let migrating: string[] | undefined
  if (outcome.kind === "migrates") {
    if (verb !== "apply" || !options.migrate)
      refuse(
        verb === "apply"
          ? `${describe(target)} migrates your database (${outcome.ids.join(", ")}); run acf-update apply --migrate to go ahead, and acf-rollback cannot return afterwards. Nothing was changed.`
          : `${describe(target)} would migrate the database (${outcome.ids.join(", ")}); run acf-update status. Nothing was changed.`,
      )
    migrating = outcome.ids
    warnMigrating(L, migrating, state.current)
  } else if (options.migrate) say("Note: --migrate is not needed; this build does not migrate the database.")
  for (const id of changedMigrations(state.current?.migrations, set))
    say(`Warning: this release changed migration ${id} after it shipped; databases that ran the earlier version keep it.`)
  // Step 4: identify what runs (reading only: nothing is cleaned up before the admission lock), take the admission
  // lock, record the switch.
  const first = await identify(L)
  if (first.kind === "held") refuse(`${first.reason}; nothing was changed`)
  if (first.kind === "ok" && verb === "install") refuse("a service of this home is running; stop it first (acf-update stop)")
  const admission = await lock(L, "admission", "Waiting for an ACF window that is opening...")
  const pending: Pending = {
    operation: verb,
    verb,
    from: state.current,
    to: target,
    incumbent: first.kind === "ok" ? { id: first.reg.id, pid: first.reg.pid, url: first.reg.url } : null,
    phase: "admitted",
    migrate: migrating !== undefined,
  }
  state.pending = pending
  saveState(L, state)
  // Ctrl+C before the stop leaves everything as it was. Once the stop is issued the switch goes on, so ACF is not left
  // half switched (a Ctrl+C in this console also reaches OpenCode's own stop or start command; the launcher then
  // handles that failure as any other).
  let stopping = false
  let stopped = false
  const onInterrupt = () => {
    if (stopping) return void console.error("The switch is past the stop; it goes on so ACF is not left half switched.")
    delete state.pending
    saveState(L, state)
    console.error("Stopped before anything changed.")
    process.exit(130)
  }
  process.on("SIGINT", onInterrupt)
  try {
    await hook("switch-admitted")
    const abandon = (message: string, code: number) => {
      delete state.pending
      saveState(L, state)
      unlock(admission)
      return refuse(message, code)
    }
    // Step 5: open windows close; running sessions are asked about.
    let listed = ""
    for (;;) {
      const listing = await clients(L)
      if (listing.unknown.length) abandon(`${unreadable(listing.unknown)}; nothing was changed`, 1)
      const open = listing.procs
      if (open.length === 0) break
      const text = open.map((proc) => summary(L, proc)).join("\n  ")
      if (text !== listed) say(`Waiting for these ACF windows to close (Ctrl+C to stop; nothing has changed):\n  ${text}`)
      listed = text
      await sleep(timing.poll)
    }
    if (first.kind === "ok") {
      const running = await activity(first)
      const question =
        running === undefined
          ? "ACF did not say whether sessions are running; stopping interrupts any that are and ends open terminals. Continue?"
          : running > 0
            ? `${running} session${running === 1 ? " is" : "s are"} running; stopping interrupts them and ends open terminals. Continue?`
            : undefined
      if (question && !(await ask(question, options.yes).catch((error) => abandon(error.message, 1)))) abandon("Nothing was changed.", 1)
    }
    // Step 6: identify again, then OpenCode's own stop.
    const now = await identifyClean(L)
    if (now.kind === "held") abandon(`${now.reason}; nothing was changed`, 1)
    if (first.kind === "ok") {
      if (now.kind !== "ok" || now.text !== first.text)
        abandon(`the running service changed during the wait (it was process ${first.reg.pid}); nothing was stopped`, 1)
      stopping = true
      await stopService(L, cfg, now as Extract<Found, { kind: "ok" }>)
    } else if (now.kind === "ok") abandon(`a service started during the wait (process ${now.reg.pid}); nothing was stopped`, 1)
    stopping = true
    stopped = true
    pending.phase = "stopped"
    const before = readLedger(L)
    if (before.kind === "ok") pending.ledger_before = before.ids
    saveState(L, state)
    await hook("switch-stopped")
    // Steps 7 and 8: the bindings and the plan again, on the stopped database, immediately before the start.
    pending.phase = "starting"
    saveState(L, state)
    await hook("switch-starting")
    const started = await startService(L, cfg, target.slot, bootGuard(L, state, target, migrating))
    if (!started.ok && started.held) {
      // Something registered or runs that this switch did not start: no lifecycle call is made against it.
      pending.phase = "stopped-held"
      pending.reason = started.reason
      saveState(L, state)
      unlock(admission)
      return refuse(`held; nothing was started: ${started.reason}. Stop it (acf-update stop), then run acf-update ${verb} again.`, 3)
    }
    if (!started.ok) return await failed(L, cfg, state, started.reason, admission, started.spawned, started.found)
    // The database now exists: record that before anything can interrupt, so a later absence reads as missing.
    noteDb(L, state)
    await hook("switch-ready")
    // Step 9: the last check, then commit.
    const last = readyCheck(L, state, target, started.found, migrating)
    if (last) return await failed(L, cfg, state, last, admission, true, started.found)
    commit(L, state, target)
    unlock(admission)
    say(`${verb === "rollback" ? "Rolled back to" : verb === "install" ? "Installed" : "Updated to"} ${describe(target)}.${started.slow ? " The service was slow to settle." : ""}`)
    return 0
  } catch (error: any) {
    if (!stopping) throw error
    // Once the stop was issued, an error keeps the record: "nothing was changed" would not be true.
    if (error instanceof Stop && error.code !== 1) throw error
    const message = error instanceof Stop ? error.message : String(error?.message ?? error)
    if (state.pending) {
      state.pending.reason = message
      try {
        saveState(L, state)
      } catch {}
    }
    return refuse(
      stopped
        ? `held: the ${verb} stopped after the service was stopped (${message}). Run acf-update status, then acf-update ${verb} again.`
        : `held; service state unknown: the ${verb} stopped while stopping the service (${message}). Run acf-update status, then acf-update ${verb} again.`,
      3,
    )
  } finally {
    process.off("SIGINT", onInterrupt)
  }
}

function warnMigrating(L: Layout, ids: string[], from: Build | undefined) {
  say(`This build migrates your database (${ids.join(", ")}).`)
  say(`After it, acf-rollback cannot return to ${from ? describe(from) : "the build you have"}.`)
  say(`The launcher makes no copy; if you want a way back, stop now and copy ${L.data} yourself with ACF stopped.`)
}

// The one place a switch is committed. A --migrate switch records the ids the database gained since the old service
// stopped, the build it switched from, and the build then made current (which carries them; a retry with a corrected
// build may not be the one that applied them).
function commit(L: Layout, state: State, target: Build) {
  const pending = state.pending!
  if (pending.migrate && pending.from) {
    const before = pending.ledger_before ?? Object.keys(pending.from.migrations)
    const ids = Object.keys(target.migrations).filter((id) => !before.includes(id))
    if (ids.length) state.migrated.push({ by: target.commit, from: pending.from.commit, ids, at: new Date().toISOString() })
  }
  if (pending.from && pending.from.slot !== target.slot) state.previous = pending.from
  else delete state.previous
  state.current = target
  if (state.next?.slot === target.slot || state.next?.slot === pending.from?.slot) delete state.next
  state.slots[target.slot] = "ready"
  state.fresh_db = false
  delete state.pending
  saveState(L, state)
}

// Failure before commit: stop the candidate if one was started (only the identified service, when there is one), then
// start the build the user had only if it can safely boot, and clear the record only after the same last check a
// commit gets.
async function failed(
  L: Layout,
  cfg: Config,
  state: State,
  reason: string,
  admission: net.Server | undefined,
  spawned: boolean,
  owner?: Extract<Found, { kind: "ok" }>,
): Promise<number> {
  const pending = state.pending!
  say(`The new build did not start: ${reason}`)
  noteDb(L, state)
  // The reason is recorded for status, which prints it on a line of its own; a command to run is printed after it,
  // not stored in it.
  const hold = (message: string, then = "") => {
    pending.phase = "stopped-held"
    pending.reason = message
    delete pending.fallback
    saveState(L, state)
    unlock(admission)
    return refuse(message + then, 3)
  }
  if (spawned) {
    try {
      await cleanup(L, cfg, pending.to.slot, owner)
    } catch (error) {
      if (error instanceof Stop) return hold(error.message)
      throw error
    }
  }
  if (!pending.from) return hold(`ACF is stopped; install did not complete (${reason}).`, ` Once the cause is fixed, run install again from your clone:${installAgain(L, pending.to.ref)}`)
  const guard = bootGuard(L, state, pending.from)
  const check = guard()
  if (typeof check === "string") {
    // What the database holds now that the build you had does not know. Gained: added since the old service stopped
    // (the ledger recorded then), whichever start applied them.
    const ledger = readLedger(L)
    const now = ledger.kind === "ok" ? ledger.ids : []
    const unknownToOld = now.filter((id) => !(id in pending.from!.migrations))
    const gained = pending.ledger_before ? now.filter((id) => !pending.ledger_before!.includes(id)) : []
    const forward = unknownToOld.length > 0 && unknownToOld.every((id) => id in pending.to.migrations)
    const fix = `fix forward: run acf-update apply --migrate to try the same build again, or prepare a corrected build that carries these migrations (acf-update prepare <ref>) and then run acf-update apply --migrate.`
    return hold(
      forward && gained.length > 0
        ? `ACF is stopped: the database gained migrations (${gained.join(", ")}) during this update, and the build you had does not know them; ${fix}`
        : forward
          ? `ACF is stopped: the database carries migrations (${unknownToOld.join(", ")}) that the build you had does not know; ${fix}`
          : `ACF is stopped: the build you had cannot start safely (${check}). Fix that, then run acf-update ${pending.verb === "rollback" ? "rollback" : "apply"} again or acf-update status.`,
    )
  }
  pending.fallback = true
  pending.phase = "starting"
  saveState(L, state)
  await hook("fallback-starting")
  const back = await startService(L, cfg, pending.from.slot, guard)
  if (!back.ok) {
    if (back.spawned) {
      try {
        await cleanup(L, cfg, pending.from.slot, back.found)
      } catch (error) {
        if (error instanceof Stop) return hold(error.message)
        throw error
      }
    }
    return hold(back.held ? `held; nothing was started: ${back.reason}. Stop it (acf-update stop), then run acf-update ${pending.verb} again.` : `ACF is stopped: the build you had did not start either (${back.reason}).`)
  }
  await hook("fallback-ready")
  // The record clears, and windows open, only if the build you had is still the one running and every check holds.
  // Otherwise the record stays as a fallback start; acf-update status and the next run of the command handle it.
  const problem = readyCheck(L, state, pending.from, back.found)
  if (problem) {
    pending.reason = problem
    pending.owner = { id: back.found.reg.id, pid: back.found.reg.pid, url: back.found.reg.url }
    saveState(L, state)
    unlock(admission)
    return refuse(`held: the build you had was started (process ${back.found.reg.pid}), but ${problem}; nothing more was stopped. Run acf-update status, then acf-update ${pending.verb} again.`, 3)
  }
  delete state.pending
  saveState(L, state)
  unlock(admission)
  return refuse(`Not updated; running the build you had, ${describe(pending.from)}.`, 2)
}

// The next apply or acf-rollback after an interrupted switch.
async function recover(L: Layout, cfg: Config, state: State, verb: "apply" | "rollback", options: Options): Promise<number> {
  const pending = state.pending!
  if (pending.operation === "install")
    refuse(`a first install of ${describe(pending.to)} was interrupted; to resume it, run install again from your clone:${installAgain(L, pending.to.ref)}`)
  const admission = await lock(L, "admission", "Waiting for an ACF window that is opening...")
  const hold = (message: string) => {
    pending.phase = "stopped-held"
    pending.reason = message
    delete pending.fallback
    saveState(L, state)
    unlock(admission)
    return refuse(message, 3)
  }
  const leave = (message: string) => {
    unlock(admission)
    return refuse(message, 3)
  }
  say(`An interrupted ${pending.verb} (phase ${pending.phase}) from ${pending.from ? describe(pending.from) : "no build"} to ${describe(pending.to)} was found.`)
  try {
    stateBinding(L)
  } catch (error) {
    unlock(admission)
    throw error
  }
  noteDb(L, state)
  // A stop or start command of the interrupted launcher may still be running: nothing is decided until it has ended.
  const listing = await processes()
  const helpers = listing.procs.filter((proc) => {
    const r = role(L, proc)
    return r !== undefined && !r.service
  })
  if (helpers.length)
    return leave(`held: ${helpers.map((proc) => summary(L, proc)).join("; ")} still running; a step of the interrupted ${pending.verb} may be finishing. Wait for it to end (or close it), then run acf-update ${verb} again.`)
  if (listing.unknown.length) return leave(`held: Bun processes ${listing.unknown.join(", ")} could not be read; the launcher cannot tell whether a step of the interrupted ${pending.verb} is still running`)
  const found = await identifyClean(L)
  if (found.kind === "held") return leave(`held: ${found.reason}`)
  if (found.kind === "ok") {
    const foreign = `held: a service (process ${found.reg.pid}, slot ${found.slot}) is running that the interrupted ${pending.verb} did not leave; stop it with acf-update stop, then run acf-update ${verb} again`
    if (pending.phase === "admitted") {
      if (pending.incumbent && sameService(found.reg, pending.incumbent)) {
        delete state.pending
        saveState(L, state)
        unlock(admission)
        say("Nothing had been stopped; the record is cleared. Run the command again.")
        return 0
      }
      return leave(foreign)
    }
    if (pending.fallback) {
      // The launcher was starting the build the user had, or held after starting it. Nothing is stopped here: the
      // record clears only if that build, and the same service when one was recorded, is ready and passes the last
      // check; any other service holds.
      const expected = pending.from && found.slot === pending.from.slot && (!pending.owner || sameService(found.reg, pending.owner))
      if (expected && found.state === "ready" && (await settle(L, found)).ok) {
        const problem = readyCheck(L, state, pending.from!, found)
        if (problem === undefined) {
          delete state.pending
          saveState(L, state)
          unlock(admission)
          say(`Not updated; the build you had, ${describe(pending.from!)}, is running.`)
          return 0
        }
        return leave(`held: the build you had runs (process ${found.reg.pid}), but ${problem}. Stop it with acf-update stop, fix that, then run acf-update ${verb} again.`)
      }
      return leave(
        `held: process ${found.reg.pid} (slot ${found.slot}) is running, and the launcher cannot confirm it as the ready build you had${pending.owner ? ` (it started process ${pending.owner.pid})` : ""}; nothing was stopped. Stop it with acf-update stop if it should not run, then run acf-update ${verb} again.`,
      )
    } else if (pending.phase === "starting" && found.slot === pending.to.slot && pending.from?.slot !== pending.to.slot) {
      // Only a start this switch issued can have left a service of the target's slot.
      try {
        await stopOwner(L, cfg, found)
      } catch (error) {
        if (error instanceof Stop) return hold(error.message)
        throw error
      }
    } else return leave(foreign)
  }
  const blocked = bootable(L, state, state.current)
  if (blocked === undefined) {
    delete state.pending
    saveState(L, state)
    unlock(admission)
    say(`Recovered: ACF is stopped and ${describe(state.current!)} can start. Open ACF with acf, or run acf-update ${verb} again.`)
    return 0
  }
  // Retry from stopped-held: the recorded command again, when the committed build cannot boot. A build prepared into
  // the target's slot while held (fix forward) replaces the recorded target.
  if (!(pending.verb === verb && pending.phase === "stopped-held"))
    return hold(`ACF is stopped: ${blocked}. Run acf-update ${pending.verb} again once that is fixed, or acf-update status.`)
  const target = state.next && state.next.slot === pending.to.slot && state.slots[state.next.slot] === "ready" ? state.next : pending.to
  if (target.commit !== pending.to.commit || target.prepared_at !== pending.to.prepared_at) say(`Using the build prepared since: ${describe(target)}.`)
  let allow: string[] | undefined
  const targetBlocked = (() => {
    try {
      const set = slotCheck(L, target, true)
      bindingCheck(L, { dbMayBeAbsent: state.fresh_db })
      const outcome = plan(L, state, set)
      if (outcome.kind === "refuse") return outcome.reason
      if (outcome.kind === "migrates") {
        if (!(verb === "apply" && options.migrate)) return `${describe(target)} would migrate the database (${outcome.ids.join(", ")}); acf-update apply --migrate retries`
        allow = outcome.ids
      }
    } catch (error) {
      if (error instanceof Stop) return error.message
      throw error
    }
  })()
  if (targetBlocked !== undefined) return hold(`ACF is stopped: ${blocked}; the retry cannot start ${describe(target)} either: ${targetBlocked}`)
  if (allow) warnMigrating(L, allow, pending.from)
  say(`Retrying the ${verb} to ${describe(target)}.`)
  pending.to = target
  if (allow) pending.migrate = true
  pending.phase = "starting"
  delete pending.fallback
  saveState(L, state)
  const started = await startService(L, cfg, target.slot, bootGuard(L, state, target, allow))
  if (!started.ok) {
    if (started.spawned) {
      try {
        await cleanup(L, cfg, target.slot, started.found)
      } catch (error) {
        if (error instanceof Stop) return hold(error.message)
        throw error
      }
    }
    return hold(started.held ? `held; nothing was started: ${started.reason}` : `ACF is stopped: the retry did not start (${started.reason}).`)
  }
  const last = readyCheck(L, state, target, started.found, allow)
  if (last) {
    try {
      await stopOwner(L, cfg, started.found)
    } catch (error) {
      if (error instanceof Stop) return hold(error.message)
      throw error
    }
    return hold(`ACF is stopped: the retry started, but ${last}.`)
  }
  commit(L, state, target)
  unlock(admission)
  say(`${verb === "rollback" ? "Rolled back to" : "Updated to"} ${describe(target)}.`)
  return 0
}

// ---------- commands

function homeFromLauncher() {
  const home = path.dirname(path.dirname(import.meta.path))
  return fs.existsSync(path.join(home, "launcher", "launcher.json")) ? home : undefined
}

function requireHome() {
  const home = homeFromLauncher() ?? refuse("run this through the launcher home's commands (acf, acf-update, acf-rollback)")
  return layout(home)
}

function platformCheck() {
  // The launcher identifies the service it stops from each process's command line, read on Windows from CIM and on Linux
  // from /proc; it has no such reader for macOS, so a switch there could not tell this home's service from another.
  if (process.platform === "darwin")
    refuse("macOS is not supported: the launcher identifies the service it stops by process discovery. It implements Windows and Linux process discovery and was tested on Windows 10 and Ubuntu 24.04 under WSL 2. It does not implement macOS process discovery.")
}

// OpenCode's own `service stop`, which every switch, test start and acf-update stop runs, signals the service only once
// the system shows that process listening on the service's port; on Linux it asks lsof, and without lsof it refuses to
// stop. Checked before anything is written or started, so no command starts a service it then cannot stop.
function listenerToolCheck() {
  if (WIN) return
  if (!Bun.which("lsof", { PATH: baseEnv.PATH ?? "" }))
    refuse("lsof was not found on PATH. On Linux, OpenCode's service stop needs lsof to confirm which process listens on the service's port, and refuses to stop the service without it, so the launcher could start a service it then cannot stop. Install lsof (for example: sudo apt install lsof), then run this again. Nothing was changed.")
}

function resolveRef(clone: string, ref: string) {
  const out = git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], clone)
  if (out.code !== 0 || !/^[0-9a-f]{40,64}$/.test(out.text)) refuse(`${ref} does not resolve to a commit in ${clone} (for a release, run git -C "${clone}" fetch --tags)`)
  const tag = git(["rev-parse", "--verify", "--quiet", "--end-of-options", `refs/tags/${ref}^{commit}`], clone)
  const isTag = tag.code === 0 && tag.text === out.text
  const branch = git(["symbolic-ref", "--quiet", "--short", "HEAD"], clone).text
  if (ref === "HEAD" || (branch && (ref === branch || ref === `refs/heads/${branch}`))) {
    if (git(["status", "--porcelain", "--untracked-files=no"], clone).text) say("Note: the clone has uncommitted changes to tracked files; they are not included.")
  }
  const base = isTag ? /^v(.+)-acf\.\d+$/.exec(ref)?.[1] : undefined
  return { commit: out.text, tag: isTag ? ref : undefined, base }
}

function declaredBun(clone: string, commit: string, bin: string, remedy: string) {
  const out = git(["show", `${commit}:package.json`], clone)
  const declared = (() => {
    try {
      return /^bun@(.+)$/.exec(JSON.parse(out.text).packageManager ?? "")?.[1]
    } catch {
      return undefined
    }
  })()
  if (!declared) return refuse(`cannot find the Bun version ${commit.slice(0, 10)} declares (packageManager in package.json), so the Bun it needs cannot be checked`)
  // The Bun that installs and runs the build is the configured one.
  const runs = bunVersion(bin)
  if (!bunFits(declared, runs)) refuse(`${commit.slice(0, 10)} needs ${bunNeeds(declared)}; the launcher's Bun (${bin}) is ${runs ?? "unreadable"}. Nothing was changed. ${remedy}`)
  return declared
}

// Measured in the launcher's qualification (CP-ocp-118 13), in GB of 1024^3 bytes as the note prints them: a new slot
// took about 2.5 on Windows, where Bun copies its packages, and about 0.2 on Linux, where Bun links them from its package
// cache; that cache, which the first install fills, took about 2.3 on Windows and 2.5 on Linux.
const SLOT_GB = { win32: 2.5, linux: 0.2 }
const CACHE_GB = { win32: 2.3, linux: 2.5 }

function freeSpace(dir: string) {
  // Tests stand in a free-space figure.
  const injected = baseEnv.ACF_LAUNCHER_TEST_HOOKS ? path.join(baseEnv.ACF_LAUNCHER_TEST_HOOKS, "free-bytes") : undefined
  if (injected && fs.existsSync(injected)) return Number(fs.readFileSync(injected, "utf8"))
  try {
    const stat = (fs as any).statfsSync(dir)
    return Number(stat.bavail) * Number(stat.bsize)
  } catch {
    return undefined
  }
}

// A slot is the launcher's when this home recorded it and it is the worktree of the clone that Git made there: its .git
// file names a folder in the clone's worktrees folder, and that folder's gitdir file names this slot's .git back. Git
// keeps that pair for each worktree it makes. A checkout put in the slot's place later, or a worktree of the same clone
// that the user made (no record in this home), fails one side. The slot's path has no link on it.
function ownSlot(L: Layout, clone: string, slot: Slot, state: State | undefined) {
  if (state?.slots[slot] === undefined) return false
  const dir = slotDir(L, slot)
  const file = path.join(dir, ".git")
  try {
    if (!same(fs.realpathSync.native(dir), dir) || !fs.lstatSync(file).isFile()) return false
    const admin = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(file, "utf8"))?.[1]
    const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], clone)
    if (!admin || common.code !== 0) return false
    const folder = fs.realpathSync.native(path.resolve(dir, admin))
    if (!same(path.dirname(folder), path.join(fs.realpathSync.native(common.text.trim()), "worktrees"))) return false
    // Each link is relative to the folder of the file that holds it when Git writes relative links.
    const back = fs.readFileSync(path.join(folder, "gitdir"), "utf8").trim()
    return same(path.resolve(folder, back), file)
  } catch {
    return false
  }
}

// Prepare steps 2-4 and 6-9: the commit, the slot, the packages, the migration set and a private smoke start.
async function prepareSlot(L: Layout, cfg: Config, state: State, ref: string, slot: Slot, options: { yes: boolean; note?: string; install: boolean }) {
  const resolved = resolveRef(cfg.clone, ref)
  const dir = slotDir(L, slot)
  const { procs, unknown } = await processes()
  const users = procs.filter((proc) => uses(L, proc, dir))
  if (users.length) refuse(`slot ${slot} is in use (${users.map((proc) => summary(L, proc)).join("; ")}); close it and run again`)
  if (unknown.length && fs.existsSync(dir)) refuse(`Bun processes ${unknown.join(", ")} could not be read; the launcher cannot tell whether they use slot ${slot}`)
  const exists = fs.existsSync(path.join(dir, ".git"))
  if (exists && !ownSlot(L, cfg.clone, slot, state))
    refuse(`${dir} is not a slot this launcher made: this home has no record of it, or the clone (${cfg.clone}) has no worktree registered there. It may be a checkout of yours, which prepare would change; move it out of the home, then run again.`)
  if (exists) {
    const status = git(["status", "--porcelain", "--untracked-files=no"], dir)
    if (status.code !== 0) refuse(`slot ${slot} is not a usable worktree (${status.err}); run git -C "${cfg.clone}" worktree repair, or remove ${dir}`)
    if (status.text) refuse(`slot ${slot} has changes to tracked files; nothing was changed:\n${status.text}`)
  } else if (fs.existsSync(dir) && fs.readdirSync(dir).length) refuse(`${dir} exists but is not a worktree; remove it and run again`)
  const room = freeSpace(L.home)
  // Low disk is not refused: a prepare into a slot that already holds packages needs far less, and bun install failing
  // for lack of space leaves the slot incomplete, which prepare reports and a later prepare repairs. The note gives the
  // sizes measured in the launcher's qualification (CP-ocp-118 13).
  const typical = WIN ? SLOT_GB.win32 : SLOT_GB.linux
  const cache = WIN ? CACHE_GB.win32 : CACHE_GB.linux
  if (room !== undefined && room < (typical + cache) * 1024 ** 3)
    say(`Note: ${(room / 1024 ** 3).toFixed(1)} GB is free. In the launcher's qualification a new slot took about ${typical} GB on ${WIN ? "Windows" : "Linux"}, and Bun's package cache, which the first install fills, about ${cache} GB: about ${(typical + cache).toFixed(1)} GB in all when that cache does not yet hold the packages and is on this disk. If the disk fills, bun install fails and slot ${slot} stays incomplete.`)
  const held = state.pending && state.pending.operation !== "install"
  const bun = declaredBun(
    cfg.clone,
    resolved.commit,
    cfg.bun,
    held
      ? `While an update is held, install cannot change the launcher's Bun: replace the Bun at ${cfg.bun} with such a Bun, or prepare a build whose declared Bun the launcher's Bun satisfies.`
      : `Install such a Bun, then run install again with it, from your clone:${installAgain(L, state.current?.ref ?? ref)}`,
  )
  if (bunVersion(cfg.bun) !== bun) say(`Note: ${ref} declares Bun ${bun}; the launcher runs Bun ${bunVersion(cfg.bun)}.`)
  const migrations = commitMigrations(cfg.clone, resolved.commit)
  // The plan reads the database only through checked folders.
  bindingCheck(L, { dbMayBeAbsent: state.fresh_db, settingsMayBeAbsent: options.install })
  const outcome = plan(L, state, migrations)
  if (options.install) {
    if (outcome.kind === "refuse") refuse(`${outcome.reason}; install the build that matches the database, then use acf-update`)
    if (outcome.kind === "migrates") refuse(`${ref} would migrate the existing database (${outcome.ids.join(", ")}); install the build that matches it, then use acf-update`)
  } else if (outcome.kind === "refuse") refuse(`${outcome.reason}; nothing was changed`)
  // Step 5: the previous build lives in this slot; rollback to it ends now.
  if (state.previous?.slot === slot) {
    if (!(await ask(`Preparing replaces ${describe(state.previous)} in slot ${slot}; acf-rollback to it ends now. Continue?`, options.yes))) refuse("Nothing was changed.")
    delete state.previous
  }
  if (state.next?.slot === slot) delete state.next
  state.slots[slot] = "incomplete"
  saveState(L, state)
  // Step 6: check out.
  fs.mkdirSync(L.slots, { recursive: true })
  const checkout = exists
    ? git(["checkout", "--quiet", "--detach", resolved.commit], dir)
    : git(["worktree", "add", "--quiet", "--detach", dir, resolved.commit], cfg.clone)
  if (checkout.code !== 0) refuse(`git could not check out ${ref} into slot ${slot}: ${checkout.err}`)
  if (slotHead(dir) !== resolved.commit) refuse(`slot ${slot} is not at ${resolved.commit} after checkout`)
  // Step 7: packages.
  say(`Installing packages in slot ${slot}...`)
  // The slot's folder is in the arguments too, so a later prepare sees this install while it runs.
  const install = Bun.spawn({
    cmd: [cfg.bun, "install", "--cwd", dir, "--frozen-lockfile", ...(WIN ? ["--backend=copyfile"] : [])],
    cwd: dir,
    env: { ...gitEnv(), HUSKY: "0" },
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  })
  if ((await install.exited) !== 0) refuse(`bun install failed in slot ${slot}; slot ${slot} stays incomplete`)
  await hook("prepare-installed")
  // Step 8: the files on disk carry the same migrations; then the smoke start.
  const onDisk = slotMigrations(L, slot)
  if (JSON.stringify(Object.entries(onDisk).sort()) !== JSON.stringify(Object.entries(migrations).sort()))
    refuse(`slot ${slot}'s migration files differ from ${resolved.commit.slice(0, 10)}'s after install`)
  await smoke(L, cfg, slot, migrations)
  const build: Build = {
    slot,
    commit: resolved.commit,
    ref,
    ...(resolved.tag ? { tag: resolved.tag } : {}),
    ...(resolved.base ? { base: resolved.base } : {}),
    ...(options.note ? { note: options.note } : {}),
    prepared_at: new Date().toISOString(),
    migrations,
    bun,
  }
  state.slots[slot] = "ready"
  return { build, outcome }
}

// A private start: its own folders, database and port, an allowlisted environment, no project and no user config.
async function smoke(L: Layout, cfg: Config, slot: Slot, migrations: MigrationSet) {
  // Built first: a build the launcher cannot run refuses here, before any test folder exists.
  const startCommand = cliCommand(L, cfg.bun, slot, ["service", "start"])
  fs.mkdirSync(L.tmp, { recursive: true })
  const dir = fs.mkdtempSync(path.join(L.tmp, "smoke-"))
  const keep = WIN ? ["PATH", "SystemRoot", "ComSpec", "PATHEXT", "WINDIR"] : ["PATH"]
  const env: Record<string, string> = {}
  for (const name of keep) {
    const key = Object.keys(baseEnv).find((item) => same(item, name))
    if (key) env[name] = baseEnv[key]
  }
  const sub = (name: string) => {
    const folder = path.join(dir, name)
    fs.mkdirSync(folder, { recursive: true })
    return folder
  }
  Object.assign(env, {
    HOME: sub("home"),
    TEMP: sub("temp"),
    TMP: path.join(dir, "temp"),
    TMPDIR: path.join(dir, "temp"),
    XDG_CONFIG_HOME: sub("config"),
    XDG_DATA_HOME: sub("data"),
    XDG_STATE_HOME: sub("state"),
    XDG_CACHE_HOME: sub("cache"),
    OPENCODE_DB: path.join(dir, "data", "smoke.db"),
    OPENCODE_TEST_HOME: path.join(dir, "home"),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
  })
  if (WIN) Object.assign(env, { USERPROFILE: env.HOME, APPDATA: sub("appdata"), LOCALAPPDATA: sub("localappdata") })
  const port = await new Promise<number>((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as net.AddressInfo
      server.close(() => resolve(address.port))
    })
  })
  writeJson(path.join(dir, "config", "opencode", "service-local.json"), { port }, 0o600)
  const registration = path.join(dir, "state", "opencode", "service-local.json")
  // Only the test start gets the build's skills document; its stop, like every launcher-owned stop, gets none.
  const run = (args: string[], limit: number, extra: Record<string, string> = {}) =>
    command(opencode(L, cfg.bun, slot, args), { ...env, ...extra }, limit)
  say(`Test-starting slot ${slot} in a private folder...`)
  // The test start runs as `acf` does, from a folder whose own bunfig.toml would fail any process that read it: the
  // client and the service it starts must both use the pinned one and the named preloads.
  const project = sub("project")
  fs.writeFileSync(path.join(project, "bunfig.toml"), 'preload = ["./not-the-launcher-preload.ts"]\n')
  const start = await command(startCommand, { ...env, ...skillsEnv(L, slot, false) }, timing.smoke, project)
  let problem: string | undefined
  // The test service is owned only when its registration's process is slot's service and answers with that
  // registration's password, naming itself.
  const regText = (() => {
    try {
      return fs.readFileSync(registration, "utf8")
    } catch {
      return undefined
    }
  })()
  const reg = (() => {
    try {
      const value = regText ? (JSON.parse(regText) as Registration) : undefined
      return value && typeof value.url === "string" && Number.isInteger(value.pid) && value.pid > 0 ? value : undefined
    } catch {
      return undefined
    }
  })()
  let owned = false
  let answer: Awaited<ReturnType<typeof probe>>
  if (reg && alive(reg.pid)) {
    const proc = (await processes()).procs.find((item) => item.pid === reg.pid)
    const r = proc ? role(L, proc) : undefined
    answer = r?.service === true && r.slot === slot && loopback(reg.url) ? await probe(reg, 5_000) : undefined
    owned = answer !== undefined && answer.pid === reg.pid && [200, 500, 503].includes(answer.status)
    if (!owned) problem = `the test registration names process ${reg.pid}, which could not be identified as slot ${slot}'s test service`
  } else if (regText !== undefined && !reg) problem = "the test registration cannot be read"
  if (!problem && (start.code !== 0 || !reg)) problem = `the test start failed${start.err ? `: ${start.err}` : ""}`
  if (!problem && reg) {
    if (answer?.status !== 200 || answer.pid !== reg.pid) problem = `the test service did not answer as ready (${answer ? `HTTP ${answer.status}` : "no answer"})`
    else {
      // The build's own bootstrap wrote its migration ids: they must be the set the launcher read from its files.
      const ledger = readLedgerAt(path.join(dir, "data", "smoke.db"))
      if (ledger.kind !== "ok") problem = `the test service's database cannot be read (${ledger.kind === "absent" ? "it was not created" : ledger.reason})`
      else if (!sameIds(ledger.ids, migrations))
        problem = `the test database's migrations differ from the ones read from slot ${slot}'s files; the launcher cannot check this build's database safely`
    }
  }
  // OpenCode's own stop, only for the identified test service and only while its registration is unchanged; then
  // nothing of the slot, and nothing unreadable, may remain.
  // What OpenCode's stop said when it failed, for the report if the test service then outlives it.
  let stopSaid: string | undefined
  if (owned) {
    let now: string | undefined
    try {
      now = fs.readFileSync(registration, "utf8")
    } catch {}
    if (now === regText) {
      const stopped = await run(["service", "stop"], timing.stop)
      if (stopped.code !== 0) stopSaid = stopped.err || `exit code ${stopped.code}`
    } else problem ??= "the test registration changed before it could be stopped"
  }
  const until = Date.now() + timing.exit
  for (;;) {
    const listing = await processes()
    const left = listing.procs.filter((proc) => role(L, proc)?.slot === slot || uses(L, proc, dir))
    if (left.length === 0 && listing.unknown.length === 0 && !(reg && alive(reg.pid))) break
    if (Date.now() > until) {
      problem ??= `test processes did not exit (${left.map((proc) => summary(L, proc)).join("; ") || (listing.unknown.length ? `unreadable Bun processes ${listing.unknown.join(", ")}` : `process ${reg?.pid}`)})${stopSaid ? `; OpenCode's service stop failed: ${stopSaid}` : ""}`
      break
    }
    await sleep(timing.poll)
  }
  if (!problem) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  if (problem) refuse(`${problem}; slot ${slot} stays incomplete${fs.existsSync(dir) ? ` (test folder kept: ${dir})` : ""}`)
}

function consoleLines(L: Layout, cfg: Config) {
  const files = ["opencode.json", "opencode.jsonc"].filter((name) => fs.existsSync(path.join(L.config, name)))
  say(`Configuration folder: ${L.config}`)
  say(
    files.length
      ? `  config files there: ${files.join(", ")}`
      : `  no config file yet; save acf/config/opencode.example.jsonc from the clone as ${path.join(L.config, "opencode.jsonc")}`,
  )
  const current = loadState(L).current
  if (current) {
    const skills = fs.statSync(slotSkills(L, current.slot), { throwIfNoEntry: false })?.isDirectory() ? slotSkills(L, current.slot) : undefined
    say(
      skills
        ? `Skills: ${skills} (the bundled skills of the current build; the launcher adds this folder to OpenCode's skills each time it starts that build and writes no config file)`
        : `Skills: ${describe(current)} bundles none`,
    )
    // A home first set up by the manual first-run guide may list the clone's copy. A note only: skills only the clone has
    // still come from that entry, and for a skill of the same name the launcher's later entry is normally the one used.
    const clone = path.join(cfg.clone, "acf", "skills")
    const forms = [clone, JSON.stringify(clone).slice(1, -1), clone.replace(/\\/g, "/")]
    for (const name of files) {
      const text = (() => { try { return fs.readFileSync(path.join(L.config, name), "utf8") } catch { return "" } })()
      if (skills && forms.some((form) => text.includes(form)))
        say(`  ${name} mentions ${clone}; for a skill of the same name, OpenCode normally uses the current build's copy, which the launcher adds after your configuration`)
    }
  }
  say(`ISC's settings file: ${path.join(L.config, "isc.jsonc")} (ISC's own file, not your OpenCode config)`)
  say("  in that file, under the console key, set launcher to:")
  say("  " + JSON.stringify([cfg.bun, "--cwd", L.launcher, "--no-env-file", "--no-install", path.join(L.launcher, "launcher.ts"), "run", "{folder}", "--session", "{session}"]))
}

function shellQuote(value: string) {
  return "'" + value.replace(/'/g, "'\\''") + "'"
}

// A .cmd file is read in the console's code page, so only plain characters are written into it: a path inside the
// user's profile folder is written through %USERPROFILE%, and any other character cmd would change refuses.
function cmdPath(file: string) {
  const profile = os.homedir()
  const rest = inside(file, profile) ? file.slice(profile.length) : file
  if (/[^\x20-\x7e]|[%"^&!]/.test(rest)) return undefined
  return inside(file, profile) ? `%USERPROFILE%${rest}` : rest
}

// Why a path cannot go into a .cmd file, for refusals: the characters the caller's rule rejects, and the way round them.
// Both rules take only printable ASCII, without % ^ & ! and ", beyond the user's profile folder, which is written as
// %USERPROFILE%; the home's rule (`anywhere`) also rejects those five inside the profile folder. Deferred past acf.1:
// a wrapper that keeps paths out of batch source (CP-ocp-118 §13).
function cmdRefusal(what: string, file: string, remedy: string, anywhere: boolean) {
  const profile = os.homedir()
  const rest = inside(file, profile) ? file.slice(profile.length) : file
  const special = /[%"^&!]/
  const bad = [...new Set([...(anywhere ? file : rest)].filter((ch) => special.test(ch)).concat([...rest].filter((ch) => /[^\x20-\x7e]/.test(ch))))]
  return `${what} ${file} contains ${bad.map((ch) => `"${ch}"`).join(", ")}: the launcher's .cmd files run through cmd, which reads % ^ & ! and " itself and reads other characters in the console's code page, so they could not reach that path. ${remedy}`
}

function writeAtomic(file: string, text: string, mode?: number) {
  const temp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temp, text, mode === undefined ? undefined : { mode })
  if (mode !== undefined) fs.chmodSync(temp, mode)
  fs.renameSync(temp, file)
}

function writeWrappers(L: Layout, bun: string) {
  const entry = path.join(L.launcher, "launcher.ts")
  if (WIN) {
    const [b, launcher, script] = [cmdPath(bun), cmdPath(L.launcher), cmdPath(entry)]
    if (!b) refuse(cmdRefusal("Bun's path", bun, BUN_PATH_REMEDY, false))
    if (!launcher || !script) refuse(cmdRefusal("the home folder", L.home, HOME_PATH_REMEDY, true))
    const head = `@echo off\r\nsetlocal DisableDelayedExpansion\r\n`
    const call = (verb: string) => `"${b}" --cwd "${launcher}" --no-env-file --no-install "${script}" ${verb}`
    writeAtomic(path.join(L.home, "acf.cmd"), `${head}set "ACF_CALLER_CWD=%CD%"\r\n${call("run")} %*\r\nexit /b %ERRORLEVEL%\r\n`)
    writeAtomic(path.join(L.home, "acf-update.cmd"), `${head}set "ACF_CALLER_CWD=%CD%"\r\n${call("")}%*\r\nexit /b %ERRORLEVEL%\r\n`)
    writeAtomic(
      path.join(L.home, "acf-rollback.cmd"),
      `${head}${call("rollback")} %*\r\nset "ACF_CODE=%ERRORLEVEL%"\r\nif not defined ACF_NO_PAUSE pause\r\nexit /b %ACF_CODE%\r\n`,
    )
    return
  }
  const call = (verb: string) => `exec ${shellQuote(bun)} --cwd ${shellQuote(L.launcher)} --no-env-file --no-install ${shellQuote(entry)} ${verb}`
  for (const [name, body] of [
    ["acf", `ACF_CALLER_CWD="$PWD" ${call("run")} "$@"`],
    ["acf-update", `ACF_CALLER_CWD="$PWD" ${call("")}"$@"`],
    ["acf-rollback", `${call("rollback")} "$@"`],
  ]) writeAtomic(path.join(L.home, name), `#!/bin/sh\n${body}\n`, 0o755)
}

async function freePort(start: number) {
  for (let port = start; port < start + 200; port++) {
    const free = await new Promise<boolean>((resolve) => {
      const server = net.createServer()
      server.once("error", () => resolve(false))
      server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)))
    })
    if (free) return port
  }
  return refuse(`no free port found from ${start}`)
}

const INSTALL_USAGE = "usage: launcher.ts install <release> [--home <folder>] [--fresh] [--yes]"
// The home holds the database with saved sign-ins and the service's password, and the code ACF runs: a new folder at a
// drive root inherits access for every account on the computer, so the remedy names a private folder, not a root.
const HOME_PATH_REMEDY =
  'Choose a home folder whose path uses printable ASCII characters other than % ^ & ! and ", with --home. Choose one only your account can read and change: the home holds your sign-ins, and other accounts on this computer can read and change a new folder at a drive root such as C:\\ (docs/acf/launcher.md, "Installing", shows how to make a folder private).'
const BUN_PATH_REMEDY = 'Install Bun in a folder whose path, beyond your profile folder, uses printable ASCII characters other than % ^ & ! and ", and run install with that Bun.'
// Why a launcher command that switches builds refuses in a shell inside OpenCode (CP-ocp-118 §13 defers narrowing it).
const SHELL_INSTALL =
  "run install in a terminal of your own, not in a shell inside OpenCode: OpenCode ends a shell command that is cancelled or runs past its time-out (agents' shell commands have one), and that would interrupt the install part-way. Refreshing the launcher files of a home that has a build current starts nothing and runs there."

async function install(args: string[]) {
  const parsed = parseArgs(args, { flags: ["--fresh", "--yes"], values: ["--home"], positional: 1, usage: INSTALL_USAGE })
  listenerToolCheck()
  userContent()
  const ref = parsed.positional[0]
  const fresh = parsed.flags.has("--fresh")
  const yes = parsed.flags.has("--yes")
  // Real paths throughout: a clone or home reached through a link or junction is the folder it leads to, and the
  // launcher records and checks that folder, so a link changed later cannot point the home at other data. A path that
  // cannot be resolved refuses before anything is written.
  const real = (file: string) => {
    try {
      return fs.realpathSync.native(file)
    } catch (error) {
      return refuse(`cannot find the real folder of ${file} (${error instanceof Error ? error.message : String(error)}); nothing was changed`)
    }
  }
  const source = real(import.meta.path)
  // The copy in a launcher home has the home's launcher.json beside it; only a clone's own copy installs.
  const fromClone = "run install from your clone of acf-opencode: bun --no-env-file --no-install acf/launcher/launcher.ts install <release>"
  if (fs.existsSync(path.join(path.dirname(source), "launcher.json"))) refuse(fromClone)
  const clone = path.resolve(path.dirname(source), "..", "..")
  const top = git(["rev-parse", "--show-toplevel"], clone)
  if (top.code !== 0 || !same(real(path.resolve(top.text)), clone)) refuse(fromClone)
  const insideClone = (home: string) => {
    if (inside(home, clone) || same(home, clone)) refuse("the launcher home cannot be inside the clone: its slots are worktrees of the clone, and its data would sit in the clone's working tree, where Git commands such as git clean can delete it")
  }
  const requested = path.resolve(parsed.values["--home"] ?? path.join(os.homedir(), "acf-oc-home"))
  if (fs.existsSync(requested) && !fs.statSync(requested).isDirectory()) refuse(`${requested} exists and is not a folder; give --home a folder, new or existing`)
  // The folder the home will be, found before anything is created: the nearest existing folder's real path, then the rest.
  const target = (() => {
    const rest: string[] = []
    let dir = requested
    while (!fs.existsSync(dir) && path.dirname(dir) !== dir) {
      rest.unshift(path.basename(dir))
      dir = path.dirname(dir)
    }
    return path.join(real(dir), ...rest)
  })()
  // A link to the home inside the clone is refused too: Git for Windows can follow a junction when it cleans.
  insideClone(requested)
  insideClone(target)
  if (WIN && (/[%"^&!]/.test(target) || !cmdPath(target))) refuse(cmdRefusal("the home folder", target, HOME_PATH_REMEDY, true))
  homeReferences(target)
  if (WIN && !cmdPath(process.execPath)) refuse(cmdRefusal("Bun's path", process.execPath, BUN_PATH_REMEDY, false))
  // From a shell inside OpenCode only the refresh of a home with a build current runs: it starts and stops nothing.
  const refreshOnly = (state?: State) => !!state?.current && !state.pending
  if (inShell() && !refreshOnly(readJson<State>(layout(target).stateFile))) refuse(SHELL_INSTALL)
  fs.mkdirSync(requested, { recursive: true })
  const home = real(requested)
  if (!same(home, target)) refuse(`${requested} now leads to ${home}, not ${target}; nothing was installed. Run install again.`)
  if (!same(home, requested)) say(`${requested} leads to ${home}; the launcher uses ${home} as the home.`)
  const L = layout(home)
  const change = (await lock(L, "change")) ?? refuse("another launcher command is running in this home; try again when it ends")
  const admission = await lock(L, "admission", "Waiting for an ACF window that is opening...")
  let state = readJson<State>(L.stateFile)
  if (state && state.schema !== SCHEMA) refuse(`${L.stateFile} has schema ${state.schema}; this launcher reads ${SCHEMA}`)
  if (inShell() && !refreshOnly(state)) refuse(SHELL_INSTALL)
  // A newer clone with a build current replaces only the launcher files and wrappers, and records the Bun it runs on.
  if (state?.current && !state.pending) {
    const cfg = loadConfig(L)
    if (!same(cfg.bun, process.execPath)) {
      cfg.bun = process.execPath
      writeJson(L.configFile, cfg)
      say(`The launcher now runs on Bun ${Bun.version} at ${process.execPath}.`)
    }
    writeAtomic(path.join(L.launcher, "launcher.ts"), fs.readFileSync(source, "utf8"))
    writeWrappers(L, cfg.bun)
    say(`A build is current (${describe(state.current)}); updated the launcher files and wrappers only.`)
    if (state.current.bun && !bunFits(state.current.bun, Bun.version))
      say(`Note: ${describe(state.current)} needs ${bunNeeds(state.current.bun)}, and the launcher now runs on Bun ${Bun.version}: acf refuses to start it until the launcher runs on such a Bun. Install one and run install again with it, or prepare and apply a build whose declared Bun this one satisfies.`)
    say("To change builds: acf-update prepare <release>, then acf-update apply.")
    unlock(admission)
    unlock(change)
    return 0
  }
  // An unfinished first install continues only from the clone it began from: its slot is a worktree of that clone, and
  // launcher.json would otherwise be rewritten before the slot is checked.
  const recorded = state && !state.current ? readJson<Config>(L.configFile)?.clone : undefined
  if (recorded !== undefined && !same(recorded, clone))
    refuse(`this home's install was started from the clone ${recorded}; nothing was changed. Run install again from that clone:${installAgain(L, state?.pending?.to.ref ?? ref)}`)
  // An interrupted first install is handled before anything else, and only for the release it was installing.
  let resumed: Build | undefined
  let resuming = false
  if (state?.pending) {
    if (state.pending.operation !== "install") refuse("a switch was interrupted in this home; run acf-update status")
    const cfg = loadConfig(L)
    const to = state.pending.to
    if (to.ref !== ref) refuse(`an install of ${describe(to)} was interrupted; run install ${to.ref} again to finish it`)
    stateBinding(L)
    // A database seen now is recorded before the record can be cleared, so a later absence reads as missing.
    noteDb(L, state)
    const helpers = await clients(L)
    if (helpers.procs.length) refuse(`held: ${helpers.procs.map((proc) => summary(L, proc)).join("; ")} still running; wait for it to end, then run install again`, 3)
    if (helpers.unknown.length) refuse(`held: ${unreadable(helpers.unknown)}; wait for them to end, then run install again`, 3)
    const found = await identifyClean(L)
    if (found.kind === "held") refuse(`held: ${found.reason}`, 3)
    if (found.kind === "ok") {
      if (found.slot !== to.slot) refuse(`held: a service of slot ${found.slot} is running, which this install did not start; stop it through the route that started it (acf-update stop does not stop it), then run install again`, 3)
      // Its slot must still be the worktree this install made before the launcher commits it or runs its stop command.
      if (!ownSlot(L, cfg.clone, to.slot, state))
        refuse(`held: slot ${to.slot} is not the worktree this install made, and a service runs from it (process ${found.reg.pid}); the launcher did not stop it or make this build current. End that process, move the folder out of the home, then run install again.`, 3)
      // A ready service of the build being installed is kept only if every check of a boot holds for it now.
      if (found.state === "ready" && (await settle(L, found)).ok && readyCheck(L, state, to, found) === undefined) {
        commit(L, state, to)
        say(`Installed ${describe(state.current!)}.`)
        return finishInstall(L, admission, change)
      }
      await stopOwner(L, cfg, found)
    }
    // The record goes only once the resume is known to be allowed. A first start that was dispatched may have created
    // the database before the launcher saw it: its absence then is not "never created".
    const dispatched = state.pending.phase === "starting" || state.pending.phase === "stopped-held"
    if (!present(L.db)) {
      if (!state.fresh_db) refuse(`database missing at ${L.db}; this home had one. Put it back, or install into a new home with --home and --fresh.`)
      if (dispatched && !fresh)
        refuse(`the interrupted install had started ACF, which may have created a database at ${L.db} that is missing now. Put it back; if you are sure none was created, run install again with --fresh.`)
    }
    resuming = true
    say("Resuming the interrupted install.")
    // The record stays until this attempt's own switch replaces it or commits, so a refusal below leaves the same
    // command able to resume again.
    if (state.slots[to.slot] === "ready" && slotHead(slotDir(L, to.slot)) === to.commit && ownSlot(L, cfg.clone, to.slot, state)) resumed = to
  }
  // The home's folders must be real, and nothing of this home may be running.
  bindingCheck(L, { settingsMayBeAbsent: true, dbMayBeAbsent: true, foldersMayBeAbsent: true })
  const found = await identifyClean(L)
  if (found.kind !== "none") refuse(`this home's service is running; stop it first with the route that started it, and close its windows${found.kind === "held" ? ` (${found.reason})` : ""}`)
  if (fs.existsSync(L.registration)) refuse(`${L.registration} names a running service; stop it first`)
  const { procs } = await processes()
  const others = procs.filter((proc) => (proc.argv ?? []).some((arg) => inside(arg, home)) && proc.argv!.includes("--service"))
  if (others.length) refuse(`a service uses this home (${others.map((proc) => summary(L, proc)).join("; ")}); stop it first`)
  const hasDb = present(L.db)
  // --fresh is for a new home, or one whose fresh install the launcher began and did not finish.
  // --fresh resuming the interrupted first install keeps the database that install created.
  if (fresh && hasDb && state?.fresh_db !== true && !resuming) refuse(`--fresh needs a home without a database; ${L.db} exists`)
  if (!hasDb && state && !state.fresh_db) refuse(`database missing at ${L.db}; this home had one. Put it back, or install into a new home with --home and --fresh.`)
  const defaultDb = path.join(os.homedir(), ".local", "share", "opencode", "opencode-local.db")
  if (!hasDb && !fresh && !state && fs.existsSync(defaultDb))
    refuse(`ACF data was found in OpenCode's default folders (${defaultDb}). The launcher does not use or move it. Run install again with --fresh to start a separate home at ${home}.`)
  // A home the first-run guide set up without its OPENCODE_DB line keeps its database where OpenCode puts one by default,
  // under the home's data folder. Adopting it would start ACF on a new, empty acf.db and leave that data unseen.
  const guideDb = path.join(L.data, "opencode", "opencode-local.db")
  if (!hasDb && !fresh && !state && present(guideDb))
    refuse(`${guideDb} holds an OpenCode database, and ${L.db}, the one the launcher uses, does not exist: installing now would start ACF on a new, empty database and leave that data unseen. Nothing was written. With nothing of this home running, copy that file to ${L.db}, and its -wal and -shm files, if they are there, to acf.db-wal and acf.db-shm beside it (under their old names, changes a -wal file holds would be missed), then run install again, keeping the originals until ACF shows your sessions; or run install with --home for the home you meant, or with --fresh to start this home on a new database and leave that file where it is.`)
  // Install's own slot, before anything is written: a folder of the user's there is never used or replaced.
  const slotA = slotDir(L, "a")
  // A .git entry is no proof that a folder is the launcher's: an independent checkout of the fork has one, and install
  // would check it out and install packages in it. A first install takes only an absent or empty, real folder; a slot
  // this home recorded is taken again only if the clone has a worktree registered at exactly that folder.
  const slotStat = fs.lstatSync(slotA, { throwIfNoEntry: false })
  const slotFree = !slotStat || (slotStat.isDirectory() && !slotStat.isSymbolicLink() && fs.readdirSync(slotA).length === 0)
  if (!resumed && !slotFree && !ownSlot(L, clone, "a", state))
    refuse(`${slotA} is in the way: it exists and is not a slot this launcher made, which install would create there. Nothing was written. Move it out of the home, then run install again.`)
  // The port, before anything is written, so a home with no free port is left as it was; likewise the listening address.
  loopbackSettingCheck(L)
  const settings = readJson<Record<string, unknown>>(L.settings) ?? {}
  const port = settings.port === undefined ? await freePort(28911) : undefined
  // The release must open the existing database before anything is written.
  const draft: State = state ?? { schema: SCHEMA, fresh_db: !hasDb, migrated: [], slots: {} }
  if (!resumed) {
    const resolved = resolveRef(clone, ref)
    declaredBun(clone, resolved.commit, process.execPath, `Install such a Bun, then run install again with it, from your clone:${installAgain(L, ref)}`)
    const outcome = plan(L, draft, commitMigrations(clone, resolved.commit))
    if (outcome.kind === "refuse") refuse(`${outcome.reason}; install the build that matches the database, then use acf-update`)
    if (outcome.kind === "migrates") refuse(`${ref} would migrate the existing database (${outcome.ids.join(", ")}); install the build that matches it, then use acf-update`)
  }
  // Layout, launcher files, wrappers, marker, port.
  for (const dir of [L.launcher, L.config, L.data, L.state, L.cache, L.slots, L.tmp]) fs.mkdirSync(dir, { recursive: true })
  const cfg: Config = { schema: SCHEMA, clone, bun: process.execPath }
  writeJson(L.configFile, cfg)
  writeAtomic(path.join(L.launcher, "launcher.ts"), fs.readFileSync(source, "utf8"))
  if (!fs.existsSync(path.join(L.launcher, "bunfig.toml"))) fs.writeFileSync(path.join(L.launcher, "bunfig.toml"), "")
  writeWrappers(L, cfg.bun)
  writeJson(L.marker, { tool: "acf-launcher", home, clone, written: new Date().toISOString() })
  if (port !== undefined) writeJson(L.settings, { ...settings, port }, 0o600)
  state = draft
  saveState(L, state)
  unlock(admission)
  const build = resumed ?? (await prepareSlot(L, cfg, state, ref, "a", { yes, install: true })).build
  saveState(L, state)
  await switchTo(L, cfg, state, "install", build, { yes, migrate: false })
  return finishInstall(L, undefined, change)
}

function finishInstall(L: Layout, admission: net.Server | undefined, change: net.Server | undefined) {
  const cfg = loadConfig(L)
  unlock(admission)
  unlock(change)
  say("")
  // A persistent PATH change reaches new terminals only, so the line for this terminal comes first.
  const quoted = WIN ? `'${L.home.replace(/'/g, "''")}'` : shellQuote(L.home)
  say(`Add ${L.home} to your PATH, then run acf, acf-update and acf-rollback from any terminal. In this terminal, now:`)
  say(WIN ? `  $env:Path += ';' + ${quoted}` : `  export PATH=${quoted}:"$PATH"`)
  say(WIN ? "For new terminals as well (open a new terminal afterwards):" : "For new terminals as well, add that line to ~/.profile (it takes effect at your next login).")
  if (WIN) say(`  [Environment]::SetEnvironmentVariable('Path', [Environment]::GetEnvironmentVariable('Path', 'User') + ';' + ${quoted}, 'User')`)
  say("If your shell profile defines an acf function from the first-run guide, remove it.")
  consoleLines(L, cfg)
  return 0
}

const PREPARE_USAGE = "usage: acf-update prepare <release, branch or commit> [--note <text>] [--yes]"

async function prepare(args: string[]) {
  platformCheck()
  const parsed = parseArgs(args, { flags: ["--yes"], values: ["--note"], positional: 1, usage: PREPARE_USAGE })
  listenerToolCheck()
  const L = requireHome()
  homeReferences(L.home)
  const change = (await lock(L, "change")) ?? refuse("another launcher command is running in this home; try again when it ends")
  const cfg = loadConfig(L)
  const state = loadState(L)
  if (!state.current) refuse(`no build is current; from your clone, run:${installAgain(L, state.pending?.to.ref)}`)
  let slot: Slot = state.current.slot === "a" ? "b" : "a"
  const held = state.pending
  if (held) {
    // Fix forward: while an update is held with ACF stopped, a replacement for its build can be prepared in its slot.
    if (held.operation === "install" || held.phase !== "stopped-held") refuse("an update was interrupted; run acf-update status")
    if (held.verb !== "apply") refuse(`a held ${held.verb} is resolved by running it again (acf-update status says why it is held); nothing was prepared`)
    const blocked = bootable(L, state, state.current)
    if (blocked === undefined) refuse("the held update can be resolved without a new build: run acf-update apply again, then prepare; nothing was prepared")
    const found = await identify(L)
    if (found.kind !== "none" && found.kind !== "stale")
      refuse(`ACF must be stopped to prepare while an update is held (${found.kind === "held" ? found.reason : `process ${found.reg.pid} is running`})`)
    slot = held.to.slot
    if (slot === state.current.slot) refuse("the held update's slot holds the current build; run acf-update status")
    say(`An ${held.verb} to ${describe(held.to)} is held; preparing a replacement in slot ${slot}.`)
  }
  const prepared = await prepareSlot(L, cfg, state, parsed.positional[0], slot, { yes: parsed.flags.has("--yes"), note: parsed.values["--note"], install: false })
  state.next = prepared.build
  saveState(L, state)
  unlock(change)
  say(`Prepared ${describe(prepared.build)} in slot ${slot}.`)
  const migrates = prepared.outcome.kind === "migrates"
  if (migrates)
    say(`Note: this build migrates your database (${(prepared.outcome as { ids: string[] }).ids.join(", ")}); acf-update apply --migrate is needed, and afterwards acf-rollback cannot return to ${describe(state.current)}.`)
  else {
    // Both ways only when the current build opens the database as it is too, which it need not after a copy made
    // before a migration is put back: it would migrate the copy again, and acf-rollback refuses that.
    // acf-rollback also goes by the launcher's record of a migration made from the current build.
    const back = held ? undefined : plan(L, state, state.current.migrations)
    const recorded = held ? undefined : migrationLine(state, state.current)
    say(
      !back
        ? "Database: this build opens it as it is."
        : back.kind !== "boot"
          ? `Database: this build opens it as it is; ${describe(state.current)} does not (${back.kind === "migrates" ? `it would migrate it: ${back.ids.join(", ")}` : back.reason}), so once you apply, acf-rollback cannot return to it.`
          : recorded
            ? `Database: this build opens it as it is. Once you apply, acf-rollback will not return to ${describe(state.current)}: the launcher recorded a migration made from it, and goes by that record.`
            : "Database: this build opens it as it is; it can switch both ways.",
    )
  }
  for (const id of changedMigrations(state.current.migrations, prepared.build.migrations))
    say(`Warning: this release changed migration ${id} after it shipped; databases that ran the earlier version keep it.`)
  pairNote(state.current, prepared.build)
  say(held ? `Then run acf-update ${held.verb}${migrates ? " --migrate" : ""}; it retries with this build.` : "Run acf-update apply when your work allows.")
  return 0
}

async function switchCommand(verb: "apply" | "rollback", args: string[]) {
  platformCheck()
  if (inShell())
    refuse(`run ${verb === "apply" ? "acf-update apply" : "acf-rollback"} in a terminal of your own, not in a shell inside OpenCode: OpenCode ends a shell command that is cancelled or runs past its time-out (agents' shell commands have one), which would interrupt the switch part-way, and when the shell belongs to this home's service, stopping that service ends it mid-switch`)
  if (verb === "rollback" && args.includes("--migrate")) refuse("acf-rollback does not accept --migrate")
  userContent()
  const parsed = parseArgs(
    args,
    verb === "apply"
      ? { flags: ["--yes", "--migrate"], positional: 0, usage: "usage: acf-update apply [--migrate] [--yes]" }
      : { flags: ["--yes"], positional: 0, usage: "usage: acf-rollback [--yes]" },
  )
  const options = { yes: parsed.flags.has("--yes"), migrate: parsed.flags.has("--migrate") }
  listenerToolCheck()
  const L = requireHome()
  homeReferences(L.home)
  const change = (await lock(L, "change")) ?? refuse("another launcher command is running in this home; try again when it ends")
  const cfg = loadConfig(L)
  const state = loadState(L)
  if (state.pending) return recover(L, cfg, state, verb, options).finally(() => unlock(change))
  const target = verb === "apply" ? state.next : state.previous
  if (!target) refuse(verb === "apply" ? "no update is prepared; run acf-update prepare <release>" : "there is no previous build to return to")
  if (verb === "rollback") {
    const line = migrationLine(state, target!)
    if (line) refuse(line)
  }
  if (state.slots[target!.slot] !== "ready") refuse(`slot ${target!.slot} is not ready; run acf-update prepare again`)
  return switchTo(L, cfg, state, verb, target!, options).finally(() => unlock(change))
}

// The launcher's own stop: the identified stop a switch uses. It works while a switch is interrupted, as the way to
// stop ACF then, and waits while a switch runs.
async function stopCommand(args: string[]) {
  parseArgs(args, { positional: 0, usage: "usage: acf-update stop" })
  listenerToolCheck()
  const L = requireHome()
  const admission = await lock(L, "admission", "ACF is switching builds; acf-update stop runs when it is done (Ctrl+C to leave).")
  try {
    const cfg = loadConfig(L)
    const state = loadState(L)
    stateBinding(L)
    if (state.pending) {
      // A start or stop command of the interrupted switch may still be running; it could start a service after
      // this one reports none.
      const listing = await processes()
      const helpers = listing.procs.filter((proc) => {
        const r = role(L, proc)
        return r !== undefined && !r.service
      })
      if (helpers.length || listing.unknown.length)
        refuse(`not stopped: ${helpers.length ? `${helpers.map((proc) => summary(L, proc)).join("; ")} still running` : unreadable(listing.unknown)}; a step of the interrupted switch may be finishing. Wait for it to end, then run acf-update stop again.`)
    }
    const found = await identifyClean(L)
    if (found.kind === "held") refuse(`not stopped: ${found.reason}`)
    // ACF windows and OpenCode commands of this home can start the service again (a restart between its stop and its
    // start, a window reconnecting): "not running" is reported only when none runs.
    const others = async () => {
      const listing = await clients(L)
      return [...listing.procs.map((proc) => summary(L, proc)), ...(listing.unknown.length ? [unreadable(listing.unknown)] : [])]
    }
    if (found.kind !== "ok") {
      await hook("stop-checked")
      const open = await others()
      if (open.length)
        refuse(`not confirmed: no service is registered now, but ${open.join("; ")} can start one. Close or wait for them, then run acf-update stop again.`, 3)
      // A command that registered a service and ended between the first check and the listing is seen only here.
      const again = await identifyClean(L)
      if (again.kind !== "none")
        refuse(`not confirmed: a service ${again.kind === "ok" ? `(process ${again.reg.pid}) ` : ""}appeared while checking; run acf-update stop again.`, 3)
      return say("ACF's service is not running."), 0
    }
    const known = [state.current?.slot, state.pending?.to.slot].filter(Boolean)
    if (!known.includes(found.slot)) refuse(`not stopped: the running service is slot ${found.slot}'s, which is not this home's current build`)
    try {
      await stopService(L, cfg, found)
    } catch (error) {
      if (error instanceof Stop && error.code === 3) throw error
      // The configured Bun may not start at all (moved or removed): then no stop was issued.
      refuse(`not confirmed: the launcher could not issue or confirm the stop: ${error instanceof Error ? error.message : String(error)}`, 3)
    }
    say("ACF's service is stopped.")
    const open = await others().catch((err) => {
      say(`Could not check for windows or commands that could start it again: ${err instanceof Error ? err.message : String(err)}`)
      return []
    })
    if (open.length) say(`Still open, and able to start it again: ${open.join("; ")}.`)
    return 0
  } finally {
    unlock(admission)
  }
}

// OpenCode's root options that take a value in the next argument, which is then not a command: Root's string flags and
// the Server global flag in packages/cli/src/commands/commands.ts, and effect/cli's built-in --log-level and
// --completions. A --name=value or -s=value form carries its value inline.
const VALUED_LONG = ["server", "session", "prompt", "log-level", "completions"]
const VALUED_SHORT = ["s"]

// The command OpenCode's parser (effect/cli) selects: the first positional argument before any "--" (what follows "--"
// is never a command), skipping options and the values of the options above. A lone "-" and a negative number are
// positional, and in a cluster such as -cs only the last letter can take the next argument.
function openCodeCommand(args: string[]) {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === "--") return undefined
    if (arg === "-" || !arg.startsWith("-") || /^-(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(arg)) return arg
    if (arg.includes("=")) continue
    const valued = arg.startsWith("--") ? VALUED_LONG.includes(arg.slice(2)) : VALUED_SHORT.includes(arg.slice(-1))
    if (valued) index++
  }
  return undefined
}

// `acf`: OpenCode's own commands on the current build, unchanged. They include OpenCode's service commands (`acf service
// stop`, `restart`, `set`, ...), which act on this home's registered service through OpenCode's own checks, as they
// would without the launcher; the launcher's identification is for its own stops. A window waits at the door while a
// switch runs, and nothing runs while a switch is interrupted.
async function run(args: string[]) {
  platformCheck()
  // OpenCode's upgrade command, also named update, can install or update upstream OpenCode (with --method it does not
  // need to detect an install): a build run from a clone has no install of its own for it to update, and ACF's
  // compiled-build refusal does not cover source runs. New ACF builds come through acf-update.
  const named = openCodeCommand(args)
  if (named === "upgrade" || named === "update")
    refuse(`acf ${named} is OpenCode's own upgrade command: it can install or update a separate copy of upstream OpenCode, but it does not update ACF. ACF's updater is acf-update, with a hyphen: fetch the release into your clone, then run acf-update prepare <release> and acf-update apply (docs/acf/launcher.md). Nothing was changed.`)
  const L = requireHome()
  homeReferences(L.home)
  userContent()
  const admission = await lock(L, "admission", "ACF is switching builds; this window opens when it is done (Ctrl+C to leave).")
  await hook("run-admitted")
  const cfg = loadConfig(L)
  const state = loadState(L)
  // The checks before OpenCode runs the current build.
  const checkCurrent = () => {
    if (state.pending) refuse("an update was interrupted; run acf-update status (acf-update stop stops ACF meanwhile)")
    if (!state.current) refuse(`not installed; from your clone, run:${installAgain(L)}`)
    const set = slotCheck(L, state.current, false)
    bindingCheck(L, { dbMayBeAbsent: state.fresh_db })
    const outcome = plan(L, state, set)
    if (outcome.kind === "migrates") refuse(`${describe(state.current)} would migrate the database (${outcome.ids.join(", ")}); run acf-update status`)
    if (outcome.kind === "refuse") refuse(`${outcome.reason}; run acf-update status`)
    return state.current
  }
  const current = checkCurrent()
  // The Bun range holds for every start of a build, this one included: an earlier Bun may lack what the build uses, and
  // another major version may change what it relies on.
  const runs = bunVersion(cfg.bun)
  if (current.bun && !bunFits(current.bun, runs))
    refuse(`${describe(current)} needs ${bunNeeds(current.bun)}; the launcher's Bun (${cfg.bun}) is ${runs ?? "unreadable"}. Install such a Bun, then run install again with it, from your clone:${installAgain(L, current.ref)}`)
  if (state.next) say(`An update is prepared: ${state.next.note ?? describe(state.next)}. Run acf-update apply when your work allows.`)
  // One working folder, the caller's: the wrappers name it; the Bun-direct form the ISC console uses names none and runs
  // in the user's folder (the console gives an absolute folder). OpenCode's arguments pass unchanged: OpenCode reads a
  // folder argument from this folder and changes to it before it starts any service.
  const caller = baseEnv.ACF_CALLER_CWD ?? os.homedir()
  if (!fs.statSync(caller, { throwIfNoEntry: false })?.isDirectory()) refuse(`the folder acf was started from, ${caller}, is not an existing folder; start acf from one`)
  await hook("run-spawning")
  const child = Bun.spawn({
    cmd: cliCommand(L, cfg.bun, current.slot, args),
    cwd: caller,
    env: layoutEnv(L, current.slot),
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  })
  unlock(admission)
  process.on("SIGINT", () => {})
  process.on("SIGTERM", () => child.kill("SIGTERM"))
  const code = await child.exited
  return child.signalCode ? 128 + (os.constants.signals[child.signalCode as keyof typeof os.constants.signals] ?? 0) : code
}

async function status() {
  const L = requireHome()
  const cfg = loadConfig(L)
  const state = loadState(L)
  // A read-only report, not a snapshot taken at one moment.
  const folders = (() => {
    try {
      bindingCheck(L, { dbMayBeAbsent: state.fresh_db })
    } catch (error) {
      if (error instanceof Stop) return error.message
      throw error
    }
  })()
  say(`Launcher home: ${L.home}  (clone ${cfg.clone}; Bun ${cfg.bun})`)
  if (folders) say(`Folders: ${folders}`)
  const ledger = folders ? undefined : readLedger(L)
  say(
    `Database: ${L.db}: ${!ledger ? "not checked (see Folders)" : ledger.kind === "ok" ? `${ledger.ids.length} migrations` : ledger.kind === "absent" ? (state.fresh_db ? "not created yet" : "missing") : ledger.reason}`,
  )
  for (const [label, build] of [["current", state.current], ["previous", state.previous], ["next", state.next]] as const) {
    if (!build) {
      say(`${label}: none`)
      continue
    }
    const outcome = (() => {
      if (folders) return "database not checked"
      try {
        const result = plan(L, state, slotMigrations(L, build.slot))
        return result.kind === "boot" ? "opens the database as it is" : result.kind === "migrates" ? `would migrate it (${result.ids.join(", ")})` : result.reason
      } catch (error) {
        if (error instanceof Stop) return error.message
        throw error
      }
    })()
    const head = slotHead(slotDir(L, build.slot))
    say(`${label}: ${describe(build)} in slot ${build.slot} (${state.slots[build.slot] ?? "unknown"}${head === build.commit ? "" : `, slot is at ${head ?? "nothing"}`}); ${outcome}${build.note ? `; note: ${build.note}` : ""}`)
  }
  if (state.current && state.next) pairNote(state.current, state.next)
  if (state.previous) {
    const line = migrationLine(state, state.previous)
    if (line) say(line)
  }
  if (state.pending) {
    const p = state.pending
    say(`An interrupted ${p.verb} was recorded (phase ${p.phase}).`)
    if (p.reason) say(`  Why: ${p.reason}`)
    say(
      p.operation === "install"
        ? `  To resume it, run install again from your clone:${installAgain(L, p.to.ref)}`
        : `  acf-update ${p.verb} again recovers it: it stops only what it identifies and starts nothing unless the database check passes.${p.verb === "apply" && p.phase === "stopped-held" && bootable(L, state, state.current) !== undefined ? ` To fix forward, acf-update prepare <ref> puts a corrected build in slot ${p.to.slot} first.` : ""}`,
    )
  }
  const found = await identify(L)
  say(
    found.kind === "ok"
      ? `Service: process ${found.reg.pid}, slot ${found.slot}, ${found.state}, at ${found.reg.url}`
      : found.kind === "none"
        ? "Service: not running"
        : found.kind === "stale"
          ? `Service: not running (an old registration names process ${found.reg.pid})`
          : `Service: ${found.reason}`,
  )
  consoleLines(L, cfg)
  return 0
}

const usage = `ACF launcher
  acf [OpenCode arguments]            run the current build (no arguments, or ".": the current folder)
  acf-update install <release>        set up the launcher home (from your clone: bun --no-env-file --no-install acf/launcher/launcher.ts install <release>)
  acf-update prepare <ref> [--note <text>] [--yes]
                                      check out a release tag, branch or commit into the idle slot, install and test-start it
  acf-update apply [--migrate] [--yes]
                                      switch to the prepared build
  acf-update status                   show the builds, the database and the service
  acf-update stop                     stop ACF's service, identified as this home's (also while a switch is interrupted)
  acf-rollback [--yes]                return to the previous build`

async function main(argv: string[]) {
  const [verb, ...args] = argv
  switch (verb) {
    case "run":
      return run(args)
    case "install":
      platformCheck()
      return install(args)
    case "prepare":
      return prepare(args)
    case "apply":
      return switchCommand("apply", args)
    case "rollback":
      return switchCommand("rollback", args)
    case "status":
      return status()
    case "stop":
      return stopCommand(args)
    default:
      say(usage)
      return verb === undefined || verb === "help" || verb === "--help" ? 0 : 1
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code ?? 0),
    (error) => {
      if (error instanceof Stop) {
        console.error(error.message)
        process.exit(error.code)
      }
      console.error(error?.stack ?? String(error))
      // An unexpected error in a command that changes builds may have come after a change: exit 3, not "nothing changed".
      const changing = ["install", "apply", "rollback", "prepare"].includes(process.argv[2] ?? "")
      if (changing) console.error("The launcher stopped on an unexpected error. Run acf-update status to see where things stand.")
      process.exit(changing ? 3 : 1)
    },
  )
}

export const internal = { splitWindows, parseMigrations, plan, readLedger, layout, role, uses, alive, parseArgs, cmdPath, cmdRefusal, command, Stop, homeReferences, installAgain, ownSlot, HOME_PATH_REMEDY, openCodeCommand, VALUED_LONG, VALUED_SHORT }
