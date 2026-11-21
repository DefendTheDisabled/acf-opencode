// ACF update and rollback launcher. Keeps two builds of an acf-opencode clone as Git worktrees ("slots") in a
// launcher home, runs the current one, and switches between them with OpenCode's own `service stop` and
// `service start`. It is not part of OpenCode: Bun and Node built-ins only, never an import from packages/.
// Design and test specifications: CP-ocp-118 (ACF). User guide: docs/acf/launcher.md.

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
}
type Incumbent = { id?: string; pid: number }
type Pending = {
  operation: "apply" | "rollback" | "install"
  verb: string
  from?: Build
  to: Build
  incumbent: Incumbent | null
  phase: "admitted" | "stopped" | "starting" | "stopped-held"
  migrate?: boolean
  reason?: string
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
  if (state === undefined) return refuse(`${L.home} is not a launcher home; run acf-update install`)
  if (state.schema !== SCHEMA) refuse(`${L.stateFile} has schema ${state.schema}; this launcher reads ${SCHEMA}`)
  return state
}
const saveState = (L: Layout, state: State) => writeJson(L.stateFile, state)
const loadConfig = (L: Layout) => readJson<Config>(L.configFile) ?? refuse(`${L.configFile} is missing`)

const describe = (build: Build) => `${build.ref} (${build.commit.slice(0, 10)})`

// ---------- locks: a listening named pipe or abstract socket, released by the OS when the holder ends

const held: net.Server[] = []
async function lock(L: Layout, name: "change" | "admission", wait?: string) {
  const hash = crypto
    .createHash("sha256")
    .update(WIN ? L.home.toLowerCase() : L.home)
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
  return parseMigrations((rel) => {
    try {
      return fs.readFileSync(path.join(slotDir(L, slot), ...rel.split("/")), "utf8")
    } catch {
      return undefined
    }
  })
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

function readLedger(L: Layout): Ledger {
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(L.db)
  } catch (error: any) {
    if (error.code === "ENOENT") return { kind: "absent" }
    return { kind: "bad", reason: `cannot read ${L.db}: ${error.message}` }
  }
  if (stat.isSymbolicLink()) return { kind: "bad", reason: `${L.db} is a link; the launcher uses only a real file` }
  if (!stat.isFile()) return { kind: "bad", reason: `${L.db} is not a regular file` }
  let db: Database | undefined
  try {
    db = new Database(L.db, { readonly: true })
    const table = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'migration'").get()
    if (!table) return { kind: "bad", reason: `${L.db} has no migration table (an older format); booting would migrate it` }
    return { kind: "ok", ids: (db.query("SELECT id FROM migration").all() as { id: string }[]).map((row) => row.id) }
  } catch (error: any) {
    return { kind: "bad", reason: `cannot read the migration table of ${L.db}: ${error.message}` }
  } finally {
    db?.close()
  }
}

type Plan = { kind: "boot"; fresh?: boolean } | { kind: "migrates"; ids: string[] } | { kind: "refuse"; reason: string }

function plan(L: Layout, state: State, build: MigrationSet): Plan {
  const ledger = readLedger(L)
  if (ledger.kind === "absent") {
    const sidecars = ["-wal", "-shm", "-journal"].filter((suffix) => fs.existsSync(L.db + suffix))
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
      refuse(`the service settings set ${moved.join(", ")}, which would move ACF's folders; remove them with acf service unset env <name>`)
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

// All three checks, as one answer for a fallback, recovery or retry start.
function bootable(L: Layout, state: State, build: Build | undefined): string | undefined {
  if (!build) return "there is no build to start"
  try {
    const set = slotCheck(L, build, true)
    bindingCheck(L, { dbMayBeAbsent: state.fresh_db })
    const outcome = plan(L, state, set)
    if (outcome.kind === "boot") return undefined
    if (outcome.kind === "migrates") return `${describe(build)} would migrate the database (${outcome.ids.join(", ")})`
    return outcome.reason
  } catch (error) {
    if (error instanceof Stop) return error.message
    throw error
  }
}

// ---------- processes

type Proc = { pid: number; name?: string; exe?: string; argv?: string[] }

// CommandLineToArgvW's rules.
function splitWindows(line: string) {
  const out: string[] = []
  let i = 0
  const space = (c: string | undefined) => c === " " || c === "\t"
  while (space(line[i])) i++
  let word = ""
  let quoted = false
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
// Such entries are unknown only if they are still there, still unreadable, a moment later.
async function processes(): Promise<{ procs: Proc[]; unknown: number[] }> {
  let result = await listOnce()
  for (let attempt = 0; attempt < 4 && result.unknown.length > 0; attempt++) {
    await sleep(250)
    const next = await listOnce()
    result = { procs: next.procs, unknown: next.unknown.filter((pid) => result.unknown.includes(pid)) }
  }
  return result
}

async function listOnce(): Promise<{ procs: Proc[]; unknown: number[] }> {
  if (WIN) {
    const script =
      "$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process | Select-Object ProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress"
    let rows: any
    for (let attempt = 1; ; attempt++) {
      const child = Bun.spawn({
        cmd: ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
        windowsHide: true,
      })
      const [text, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
      const code = await child.exited
      try {
        if (code !== 0) throw new Error(err.trim().split("\n")[0] || `exit ${code}`)
        rows = JSON.parse(text)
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
const uses = (L: Layout, proc: Proc, dir: string) => inside(proc.exe, dir) || (proc.argv ?? []).some((arg) => inside(arg, dir))

const summary = (proc: Proc) => `process ${proc.pid}: ${(proc.argv ?? []).slice(1).join(" ").slice(0, 160)}`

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
  const { procs, unknown } = await processes()
  const services = procs.filter((proc) => role(L, proc)?.service)
  let text: string
  try {
    text = fs.readFileSync(L.registration, "utf8")
  } catch (error: any) {
    if (error.code !== "ENOENT") return { kind: "held", reason: `cannot read ${L.registration}: ${error.message}` }
    if (services.length)
      return { kind: "held", reason: `a service of this home is running but not registered (${services.map(summary).join("; ")})` }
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
  const proc = procs.find((item) => item.pid === reg.pid)
  if (!proc) {
    if (unknown.includes(reg.pid)) return { kind: "held", reason: `process ${reg.pid} named by the registration could not be read` }
    return { kind: "stale", reg, text }
  }
  const found = role(L, proc)
  if (!found?.service)
    return { kind: "held", reason: `the registration names ${summary(proc)}, which is not this home's ACF service; nothing was changed` }
  if (!loopback(reg.url)) return { kind: "held", reason: `the registration's address ${reg.url} is not this computer; nothing was sent to it` }
  const answer = await probe(reg, 2_000)
  if (!answer || answer.pid !== reg.pid || ![200, 500, 503].includes(answer.status))
    return { kind: "held", reason: `process ${reg.pid} does not answer as ACF's service (${answer ? `HTTP ${answer.status}` : "no answer"})` }
  return { kind: "ok", reg, text, slot: found.slot, state: answer.status === 200 ? "ready" : answer.status === 500 ? "failed" : "waiting" }
}

const sameService = (a: Registration | Incumbent, b: Registration | Incumbent) => a.id === b.id && a.pid === b.pid

// A registration whose process has ended is removed only if its content is still the same at removal.
async function removeStale(L: Layout, found: { reg: Registration; text: string }) {
  const now = fs.existsSync(L.registration) ? fs.readFileSync(L.registration, "utf8") : undefined
  if (now !== found.text) return false
  if ((await processes()).procs.some((proc) => proc.pid === found.reg.pid)) return false
  fs.rmSync(L.registration, { force: true })
  return true
}

function layoutEnv(L: Layout) {
  return {
    // OPENCODE_SERVICE_FILE names the service of the shell the launcher was started from, which may be another home's.
    ...without(baseEnv, [...LAYOUT_NAMES, "OPENCODE_SERVICE_FILE"]),
    XDG_CONFIG_HOME: path.join(L.home, "config"),
    XDG_DATA_HOME: L.data,
    XDG_STATE_HOME: path.join(L.home, "state"),
    XDG_CACHE_HOME: L.cache,
    OPENCODE_DB: L.db,
  }
}

function opencode(L: Layout, bun: string, slot: Slot, args: string[]) {
  return [bun, "--cwd", slotCli(L, slot), "--no-env-file", "--no-install", slotEntry(L, slot), ...args]
}

async function command(cmd: string[], env: Record<string, string>, limit: number, cwd?: string) {
  const child = Bun.spawn({ cmd, env, cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true })
  const timer = setTimeout(() => child.kill(), limit)
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  const code = await child.exited
  clearTimeout(timer)
  return { code, out: out.trim(), err: err.trim(), timedOut: child.signalCode !== null && code !== 0 }
}

async function gone(pid: number, limit: number) {
  const until = Date.now() + limit
  for (;;) {
    if (!(await processes()).procs.some((proc) => proc.pid === pid)) return true
    if (Date.now() > until) return false
    await sleep(timing.poll)
  }
}

// Runs the identified service's own `service stop`. Throws a hold when the process cannot be confirmed stopped.
async function stopService(L: Layout, cfg: Config, found: Extract<Found, { kind: "ok" }>) {
  const result = await command(opencode(L, cfg.bun, found.slot, ["service", "stop"]), layoutEnv(L), timing.stop)
  if (!(await gone(found.reg.pid, timing.exit)))
    refuse(`held; service state unknown: process ${found.reg.pid} did not exit after service stop${result.err ? ` (${result.err.slice(-300)})` : ""}`, 3)
  if (fs.existsSync(L.registration)) await removeStale(L, found)
}

// Quiet period after readiness: answers within a second for a stretch of time, bounded overall.
async function settle(L: Layout, found: Extract<Found, { kind: "ok" }>): Promise<{ ok: true; slow: boolean } | { ok: false; reason: string }> {
  const started = Date.now()
  let quietSince = Date.now()
  let slow = false
  for (;;) {
    const text = fs.existsSync(L.registration) ? fs.readFileSync(L.registration, "utf8") : undefined
    if (text !== found.text) return { ok: false, reason: "the service's registration changed while it settled" }
    if (!(await processes()).procs.some((proc) => proc.pid === found.reg.pid)) return { ok: false, reason: "the service exited while it settled" }
    if (Date.now() - started >= timing.limit) {
      const last = await probe(found.reg, 2_000)
      if (last?.status === 200 && last.pid === found.reg.pid) return { ok: true, slow: true }
      return { ok: false, reason: `the service did not answer as ready after ${Math.round(timing.limit / 1000)} s` }
    }
    const answer = await probe(found.reg, timing.answer)
    if (answer?.status === 500) return { ok: false, reason: "the service reported that it failed (HTTP 500)" }
    if (answer && answer.pid !== undefined && answer.pid !== found.reg.pid) return { ok: false, reason: "another process answered at the service's address" }
    if (answer?.status === 200) {
      if (Date.now() - quietSince >= timing.quiet) return { ok: true, slow }
    } else {
      quietSince = Date.now()
      slow = true
    }
    await sleep(timing.poll)
  }
}

// Confirms nothing is registered or running, runs the slot's own `service start`, and waits for readiness.
async function startService(L: Layout, cfg: Config, slot: Slot): Promise<{ ok: true; found: Extract<Found, { kind: "ok" }>; slow: boolean } | { ok: false; reason: string; held?: boolean }> {
  const before = await identify(L)
  if (before.kind === "stale") await removeStale(L, before)
  else if (before.kind !== "none")
    return { ok: false, held: true, reason: before.kind === "held" ? before.reason : `a service is already registered (process ${before.reg.pid}); nothing was started` }
  if (fs.existsSync(L.registration)) return { ok: false, held: true, reason: "a registration appeared before start; nothing was started" }
  const result = await command(opencode(L, cfg.bun, slot, ["service", "start"]), layoutEnv(L), timing.start)
  const found = await identify(L)
  if (found.kind !== "ok") {
    const reason = result.code === 0 ? (found.kind === "held" ? found.reason : "no service registered") : `service start failed${result.err ? `: ${result.err.split("\n").slice(-3).join(" ")}` : ""}`
    return { ok: false, reason }
  }
  if (found.slot !== slot) return { ok: false, held: true, reason: `the service that answered runs slot ${found.slot}, not slot ${slot}` }
  if (result.code !== 0 || found.state !== "ready") return { ok: false, reason: `service start failed${result.err ? `: ${result.err.split("\n").slice(-3).join(" ")}` : ` (service ${found.state})`}` }
  const settled = await settle(L, found)
  if (!settled.ok) return { ok: false, reason: settled.reason }
  return { ok: true, found, slow: settled.slow }
}

// Stops a candidate this home started, if it is identified, and waits until no service of its slot remains.
async function stopCandidate(L: Layout, cfg: Config, slot: Slot) {
  const found = await identify(L)
  if (found.kind === "held") refuse(`held; service state unknown: ${found.reason}`, 3)
  if (found.kind === "stale") await removeStale(L, found)
  if (found.kind === "ok") {
    if (found.slot !== slot) refuse(`held: a service of slot ${found.slot} is running (process ${found.reg.pid}), not the one this switch started`, 3)
    await stopService(L, cfg, found)
  }
  const until = Date.now() + timing.exit
  for (;;) {
    const left = (await processes()).procs.filter((proc) => { const r = role(L, proc); return r?.service && r.slot === slot })
    if (left.length === 0) return
    if (Date.now() > until) refuse(`held; service state unknown: ${left.map(summary).join("; ")} did not exit`, 3)
    await sleep(timing.poll)
  }
}

async function clients(L: Layout) {
  return (await processes()).procs.filter((proc) => {
    const r = role(L, proc)
    return r !== undefined && !r.service
  })
}

async function activity(found: Extract<Found, { kind: "ok" }>) {
  try {
    const response = await fetch(new URL("/api/session/active", found.reg.url), { headers: auth(found.reg), signal: AbortSignal.timeout(2_000), redirect: "manual" })
    if (response.status !== 200) return undefined
    const body = (await response.json()) as { data?: Record<string, { type?: string }> }
    if (typeof body?.data !== "object" || body.data === null) return undefined
    return Object.values(body.data).filter((item) => item?.type === "running").length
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

function migrationLine(state: State, build: Build) {
  const record = [...state.migrated].reverse().find((item) => item.from === build.commit)
  if (!record) return undefined
  const by = [state.current, state.previous, state.next].find((item) => item?.commit === record.by)
  return `acf-rollback cannot return to ${describe(build)}: ${by ? by.ref : record.by.slice(0, 10)} migrated this database on ${record.at.slice(0, 10)} (${record.ids.join(", ")}), and ${build.ref} cannot open it. The launcher does not restore databases.`
}

async function switchTo(L: Layout, cfg: Config, state: State, verb: "apply" | "rollback" | "install", target: Build, options: Options) {
  // Step 2: the target slot and the bindings.
  const set = slotCheck(L, target, true)
  bindingCheck(L, { dbMayBeAbsent: state.fresh_db, settingsMayBeAbsent: false })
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
    const from = state.current
    say(`This build migrates your database (${migrating.join(", ")}).`)
    say(`After it, acf-rollback cannot return to ${from ? describe(from) : "the build you have"}.`)
    say(`The launcher makes no copy; if you want a way back, stop now and copy ${L.data} yourself with ACF stopped.`)
  } else if (options.migrate) say("Note: --migrate is not needed; this build does not migrate the database.")
  for (const id of changedMigrations(state.current?.migrations, set))
    say(`Warning: this release changed migration ${id} after it shipped; databases that ran the earlier version keep it.`)
  // Step 4: identify what runs, take the admission lock, record the switch.
  const first = await identify(L)
  if (first.kind === "held") refuse(`${first.reason}; nothing was changed`)
  if (first.kind === "ok" && verb === "install") refuse("a service of this home is running; stop it first (acf service stop)")
  const admission = await lock(L, "admission", "Waiting for an ACF window that is opening...")
  const pending: Pending = {
    operation: verb,
    verb,
    from: state.current,
    to: target,
    incumbent: first.kind === "ok" ? { id: first.reg.id, pid: first.reg.pid } : null,
    phase: "admitted",
    migrate: migrating !== undefined,
  }
  state.pending = pending
  saveState(L, state)
  await hook("switch-admitted")
  // Step 5: open windows close; running sessions are asked about.
  let interrupted = false
  const onInterrupt = () => (interrupted = true)
  process.on("SIGINT", onInterrupt)
  let listed = ""
  for (;;) {
    if (interrupted) break
    const open = await clients(L)
    if (open.length === 0) break
    const text = open.map(summary).join("\n  ")
    if (text !== listed) say(`Waiting for these ACF windows to close (Ctrl+C to stop; nothing has changed):\n  ${text}`)
    listed = text
    await sleep(timing.poll)
  }
  process.off("SIGINT", onInterrupt)
  const abandon = (message: string, code: number) => {
    delete state.pending
    saveState(L, state)
    unlock(admission)
    return refuse(message, code)
  }
  if (interrupted) abandon("Stopped before anything changed.", 130)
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
  const now = await identify(L)
  if (now.kind === "held") abandon(`${now.reason}; nothing was changed`, 1)
  if (first.kind === "ok") {
    if (now.kind !== "ok" || !sameService(now.reg, first.reg))
      abandon(`the running service changed during the wait (it was process ${first.reg.pid}); nothing was stopped`, 1)
    await stopService(L, cfg, now as Extract<Found, { kind: "ok" }>)
  } else if (now.kind === "ok") abandon(`a service started during the wait (process ${now.reg.pid}); nothing was stopped`, 1)
  else if (now.kind === "stale") await removeStale(L, now)
  pending.phase = "stopped"
  saveState(L, state)
  await hook("switch-stopped")
  // Step 7: the bindings and the plan again, on the stopped database.
  const again = (() => {
    try {
      bindingCheck(L, { dbMayBeAbsent: state.fresh_db })
      const recheck = plan(L, state, slotCheck(L, target, false))
      if (recheck.kind === "refuse") return recheck.reason
      if (recheck.kind === "migrates" && !(migrating && recheck.ids.every((id) => migrating!.includes(id)))) return `the build would migrate the database (${recheck.ids.join(", ")})`
    } catch (error) {
      if (error instanceof Stop) return error.message
      throw error
    }
  })()
  if (again !== undefined) return failed(L, cfg, state, again, admission)
  // Step 8: start the target and wait for readiness.
  pending.phase = "starting"
  saveState(L, state)
  await hook("switch-starting")
  const started = await startService(L, cfg, target.slot)
  if (!started.ok && started.held) {
    // Something registered or runs that this switch did not start: no lifecycle call is made against it.
    pending.phase = "stopped-held"
    pending.reason = started.reason
    saveState(L, state)
    unlock(admission)
    return refuse(`held; nothing was started: ${started.reason}. Stop it (acf service stop), then run acf-update ${verb} again.`, 3)
  }
  if (!started.ok) return failed(L, cfg, state, started.reason, admission)
  await hook("switch-ready")
  // Step 9: commit.
  commit(L, state, target, migrating)
  unlock(admission)
  say(`${verb === "rollback" ? "Rolled back to" : verb === "install" ? "Installed" : "Updated to"} ${describe(target)}.${started.slow ? " The service was slow to settle." : ""}`)
  return 0
}

function commit(L: Layout, state: State, target: Build, migrating: string[] | undefined) {
  const pending = state.pending!
  if (migrating && pending.from) state.migrated.push({ by: target.commit, from: pending.from.commit, ids: migrating, at: new Date().toISOString() })
  if (pending.from && pending.from.slot !== target.slot) state.previous = pending.from
  else delete state.previous
  state.current = target
  if (state.next?.slot === target.slot || state.next?.slot === pending.from?.slot) delete state.next
  state.slots[target.slot] = "ready"
  state.fresh_db = false
  delete state.pending
  saveState(L, state)
}

// Failure before commit: stop the candidate, then start the build the user had only if it can safely boot.
async function failed(L: Layout, cfg: Config, state: State, reason: string, admission: net.Server | undefined): Promise<number> {
  const pending = state.pending!
  say(`The new build did not start: ${reason}`)
  const hold = (message: string) => {
    pending.phase = "stopped-held"
    pending.reason = message
    saveState(L, state)
    unlock(admission)
    return refuse(message, 3)
  }
  try {
    await stopCandidate(L, cfg, pending.to.slot)
  } catch (error) {
    if (error instanceof Stop) return hold(error.message)
    throw error
  }
  if (!pending.from) return hold(`ACF is stopped; install did not complete (${reason}). Run acf-update install again once the cause is fixed.`)
  const blocked = bootable(L, state, pending.from)
  if (blocked !== undefined) {
    const migrated = pending.migrate && readLedger(L).kind === "ok" && plan(L, state, pending.from.migrations).kind === "refuse"
    return hold(
      migrated
        ? `ACF is stopped: the new build migrated the database before it failed; the build you had cannot open it; fix forward with a build carrying these migrations (acf-update apply --migrate retries).`
        : `ACF is stopped: the build you had cannot start safely (${blocked}). Fix that, then run acf-update ${pending.verb === "rollback" ? "rollback" : "apply"} again or acf-update status.`,
    )
  }
  const back = await startService(L, cfg, pending.from.slot)
  if (!back.ok) {
    try {
      await stopCandidate(L, cfg, pending.from.slot)
    } catch (error) {
      if (error instanceof Stop) return hold(error.message)
      throw error
    }
    return hold(`ACF is stopped: the build you had did not start either (${back.reason}).`)
  }
  delete state.pending
  saveState(L, state)
  unlock(admission)
  return refuse(`Not updated; running the build you had, ${describe(pending.from)}.`, 2)
}

// The next apply or acf-rollback after an interrupted switch.
async function recover(L: Layout, cfg: Config, state: State, verb: "apply" | "rollback", options: Options): Promise<number> {
  const pending = state.pending!
  if (pending.operation === "install") refuse("a first install was interrupted; run acf-update install again")
  const admission = await lock(L, "admission", "Waiting for an ACF window that is opening...")
  const hold = (message: string) => {
    pending.phase = "stopped-held"
    pending.reason = message
    saveState(L, state)
    unlock(admission)
    return refuse(message, 3)
  }
  say(`An interrupted ${pending.verb} (phase ${pending.phase}) from ${pending.from ? describe(pending.from) : "no build"} to ${describe(pending.to)} was found.`)
  let found = await identify(L)
  if (found.kind === "held") {
    unlock(admission)
    return refuse(`held: ${found.reason}`, 3)
  }
  if (found.kind === "stale") {
    await removeStale(L, found)
    found = { kind: "none" }
  }
  if (found.kind === "ok") {
    if (pending.phase === "admitted" && pending.incumbent && sameService(found.reg, pending.incumbent)) {
      delete state.pending
      saveState(L, state)
      unlock(admission)
      say("Nothing had been stopped; the record is cleared. Run the command again.")
      return 0
    }
    if (found.slot !== pending.to.slot || (pending.from && pending.from.slot === pending.to.slot)) {
      unlock(admission)
      return refuse(`held: a service (process ${found.reg.pid}, slot ${found.slot}) is running that the interrupted ${pending.verb} did not leave; stop it with acf service stop, then run acf-update ${verb} again`, 3)
    }
    try {
      await stopCandidate(L, cfg, pending.to.slot)
    } catch (error) {
      if (error instanceof Stop) return hold(error.message)
      throw error
    }
  }
  const blocked = bootable(L, state, state.current)
  if (blocked === undefined) {
    delete state.pending
    saveState(L, state)
    unlock(admission)
    say(`Recovered: ACF is stopped and ${describe(state.current!)} can start. Open ACF with acf, or run acf-update ${verb} again.`)
    return 0
  }
  // Retry from stopped-held: the recorded command again, when the committed build cannot boot.
  const recorded = pending.verb === verb && pending.phase === "stopped-held"
  if (!recorded) return hold(`ACF is stopped: ${blocked}. Run acf-update ${pending.verb} again once that is fixed, or acf-update status.`)
  const targetBlocked = (() => {
    try {
      const set = slotCheck(L, pending.to, true)
      bindingCheck(L, { dbMayBeAbsent: state.fresh_db })
      const outcome = plan(L, state, set)
      if (outcome.kind === "refuse") return outcome.reason
      if (outcome.kind === "migrates" && !(verb === "apply" && options.migrate)) return `${describe(pending.to)} would migrate the database (${outcome.ids.join(", ")}); acf-update apply --migrate retries`
    } catch (error) {
      if (error instanceof Stop) return error.message
      throw error
    }
  })()
  if (targetBlocked !== undefined) return hold(`ACF is stopped: ${blocked}; the retry cannot start ${describe(pending.to)} either: ${targetBlocked}`)
  // The update's migrations: every id the target has that the build it replaced did not.
  const migrates = plan(L, state, pending.to.migrations).kind === "migrates"
  if (migrates) pending.migrate = true
  const migrating = pending.migrate ? Object.keys(pending.to.migrations).filter((id) => !(pending.from && id in pending.from.migrations)) : undefined
  say(`Retrying the ${verb} to ${describe(pending.to)}.`)
  pending.phase = "starting"
  saveState(L, state)
  const started = await startService(L, cfg, pending.to.slot)
  if (!started.ok && started.held) return hold(`held; nothing was started: ${started.reason}`)
  if (!started.ok) {
    try {
      await stopCandidate(L, cfg, pending.to.slot)
    } catch (error) {
      if (error instanceof Stop) return hold(error.message)
      throw error
    }
    return hold(`ACF is stopped: the retry did not start (${started.reason}).`)
  }
  commit(L, state, pending.to, migrating)
  unlock(admission)
  say(`${verb === "rollback" ? "Rolled back to" : "Updated to"} ${describe(pending.to)}.`)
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
  if (process.platform === "darwin") refuse("macOS is not supported yet")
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

function declaredBun(clone: string, commit: string) {
  const out = git(["show", `${commit}:package.json`], clone)
  const declared = (() => {
    try {
      return /^bun@(.+)$/.exec(JSON.parse(out.text).packageManager ?? "")?.[1]
    } catch {
      return undefined
    }
  })()
  if (!declared) refuse(`cannot find the Bun version ${commit.slice(0, 10)} declares (packageManager in package.json)`)
  if (declared !== Bun.version) refuse(`${commit.slice(0, 10)} declares Bun ${declared}; this launcher runs on Bun ${Bun.version}. Install Bun ${declared} and run acf-update install again from the clone.`)
}

function freeSpace(dir: string) {
  try {
    const stat = (fs as any).statfsSync(dir)
    return Number(stat.bavail) * Number(stat.bsize)
  } catch {
    return undefined
  }
}

// Prepare steps 2-4 and 6-9: the commit, the slot, the packages, the migration set and a private smoke start.
async function prepareSlot(L: Layout, cfg: Config, state: State, ref: string, slot: Slot, options: { yes: boolean; note?: string; install: boolean }) {
  const resolved = resolveRef(cfg.clone, ref)
  const dir = slotDir(L, slot)
  const { procs, unknown } = await processes()
  const users = procs.filter((proc) => uses(L, proc, dir))
  if (users.length) refuse(`slot ${slot} is in use (${users.map(summary).join("; ")}); close it and run again`)
  if (unknown.length && fs.existsSync(dir)) refuse(`Bun processes ${unknown.join(", ")} could not be read; the launcher cannot tell whether they use slot ${slot}`)
  const exists = fs.existsSync(path.join(dir, ".git"))
  if (exists) {
    const status = git(["status", "--porcelain", "--untracked-files=no"], dir)
    if (status.code !== 0) refuse(`slot ${slot} is not a usable worktree (${status.err}); run git -C "${cfg.clone}" worktree repair, or remove ${dir}`)
    if (status.text) refuse(`slot ${slot} has changes to tracked files; nothing was changed:\n${status.text}`)
  } else if (fs.existsSync(dir) && fs.readdirSync(dir).length) refuse(`${dir} exists but is not a worktree; remove it and run again`)
  const room = freeSpace(L.home)
  if (room !== undefined && room < 3 * 1024 ** 3) refuse(`about 3 GB of free disk is needed for a build; ${(room / 1024 ** 3).toFixed(1)} GB is free`)
  declaredBun(cfg.clone, resolved.commit)
  const migrations = commitMigrations(cfg.clone, resolved.commit)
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
  const install = Bun.spawn({
    cmd: [cfg.bun, "install", "--frozen-lockfile", ...(WIN ? ["--backend=copyfile"] : [])],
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
  await smoke(L, cfg, slot)
  const build: Build = {
    slot,
    commit: resolved.commit,
    ref,
    ...(resolved.tag ? { tag: resolved.tag } : {}),
    ...(resolved.base ? { base: resolved.base } : {}),
    ...(options.note ? { note: options.note } : {}),
    prepared_at: new Date().toISOString(),
    migrations,
  }
  state.slots[slot] = "ready"
  return { build, outcome }
}

// A private start: its own folders, database and port, an allowlisted environment, no project and no user config.
async function smoke(L: Layout, cfg: Config, slot: Slot) {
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
  const run = (args: string[], limit: number) => command(opencode(L, cfg.bun, slot, args), env, limit)
  say(`Test-starting slot ${slot} in a private folder...`)
  const start = await run(["service", "start"], timing.smoke)
  let problem: string | undefined
  const reg = readJson<Registration>(registration)
  if (start.code !== 0 || !reg) problem = `the test start failed${start.err ? `: ${start.err.split("\n").slice(-3).join(" ")}` : ""}`
  else {
    const answer = await probe(reg, 5_000)
    const proc = (await processes()).procs.find((item) => item.pid === reg.pid)
    if (answer?.status !== 200 || answer.pid !== reg.pid) problem = `the test service did not answer as ready (${answer ? `HTTP ${answer.status}` : "no answer"})`
    else if (!proc || role(L, proc)?.slot !== slot) problem = "the test service is not slot " + slot + "'s"
  }
  await run(["service", "stop"], timing.stop)
  const until = Date.now() + timing.exit
  for (;;) {
    const left = (await processes()).procs.filter((proc) => uses(L, proc, dir))
    if (left.length === 0) break
    if (Date.now() > until) {
      problem ??= `test processes did not exit (${left.map(summary).join("; ")})`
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
  say(`ISC's settings file: ${path.join(L.config, "isc.jsonc")} (ISC's own file, not your OpenCode config)`)
  say("  in that file, under the console key, set launcher to:")
  say("  " + JSON.stringify([cfg.bun, "--cwd", L.launcher, "--no-env-file", "--no-install", path.join(L.launcher, "launcher.ts"), "run", "{folder}", "--session", "{session}"]))
}

function shellQuote(value: string) {
  return "'" + value.replace(/'/g, "'\\''") + "'"
}

function writeWrappers(L: Layout, bun: string) {
  const entry = path.join(L.launcher, "launcher.ts")
  if (WIN) {
    const head = `@echo off\r\nsetlocal\r\n`
    const call = (verb: string) => `"${bun}" --cwd "${L.launcher}" --no-env-file --no-install "${entry}" ${verb}`
    fs.writeFileSync(path.join(L.home, "acf.cmd"), `${head}set "ACF_CALLER_CWD=%CD%"\r\n${call("run")} %*\r\nexit /b %ERRORLEVEL%\r\n`)
    fs.writeFileSync(path.join(L.home, "acf-update.cmd"), `${head}set "ACF_CALLER_CWD=%CD%"\r\n${call("")}%*\r\nexit /b %ERRORLEVEL%\r\n`)
    fs.writeFileSync(
      path.join(L.home, "acf-rollback.cmd"),
      `${head}${call("rollback")}\r\nset "ACF_CODE=%ERRORLEVEL%"\r\nif not defined ACF_NO_PAUSE pause\r\nexit /b %ACF_CODE%\r\n`,
    )
    return
  }
  const call = (verb: string) => `exec ${shellQuote(bun)} --cwd ${shellQuote(L.launcher)} --no-env-file --no-install ${shellQuote(entry)} ${verb}`
  for (const [name, body] of [
    ["acf", `ACF_CALLER_CWD="$PWD" ${call("run")} "$@"`],
    ["acf-update", `ACF_CALLER_CWD="$PWD" ${call("")}"$@"`],
    ["acf-rollback", call("rollback")],
  ]) {
    fs.writeFileSync(path.join(L.home, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    fs.chmodSync(path.join(L.home, name), 0o755)
  }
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

async function install(args: string[]) {
  if (inShell()) refuse("run acf-update install in a terminal of your own, not in a shell inside OpenCode")
  const ref = args.find((arg) => !arg.startsWith("--")) ?? refuse("usage: launcher.ts install <release> [--fresh] [--home <folder>]")
  const homeIndex = args.indexOf("--home")
  const fresh = args.includes("--fresh")
  const yes = args.includes("--yes")
  const source = import.meta.path
  const clone = path.resolve(path.dirname(source), "..", "..")
  const top = git(["rev-parse", "--show-toplevel"], clone)
  if (top.code !== 0 || !same(path.resolve(top.text), clone))
    refuse(`run install from your clone of acf-opencode: bun --no-env-file --no-install acf/launcher/launcher.ts install <release>`)
  const home = path.resolve(homeIndex >= 0 ? (args[homeIndex + 1] ?? refuse("--home needs a folder")) : path.join(os.homedir(), "acf-oc-home"))
  if (WIN && /[%"^&!]/.test(home)) refuse(`the home folder ${home} contains a character cmd treats specially (% " ^ & !); choose another with --home`)
  if (inside(home, clone) || same(home, clone)) refuse("the launcher home cannot be inside the clone")
  fs.mkdirSync(home, { recursive: true })
  const L = layout(home)
  const real = fs.realpathSync.native(home)
  if (!same(real, home)) refuse(`${home} is reached through a link or junction (${real}); choose a real folder with --home`)
  const change = await lock(L, "change") ?? refuse("another launcher command is running in this home; try again when it ends")
  const admission = await lock(L, "admission", "Waiting for an ACF window that is opening...")
  let state = readJson<State>(L.stateFile)
  if (state && state.schema !== SCHEMA) refuse(`${L.stateFile} has schema ${state.schema}; this launcher reads ${SCHEMA}`)
  // A newer clone with a build current replaces only the launcher files and wrappers.
  if (state?.current && !state.pending) {
    const cfg = loadConfig(L)
    fs.copyFileSync(source, path.join(L.launcher, "launcher.ts"))
    writeWrappers(L, cfg.bun)
    say(`A build is current (${describe(state.current)}); updated the launcher files and wrappers only.`)
    say("To change builds: acf-update prepare <release>, then acf-update apply.")
    unlock(admission)
    unlock(change)
    return 0
  }
  // An interrupted first install is handled before anything else.
  let resumed: Build | undefined
  if (state?.pending) {
    if (state.pending.operation !== "install") refuse("a switch was interrupted in this home; run acf-update status")
    const cfg = loadConfig(L)
    const to = state.pending.to
    const found = await identify(L)
    if (found.kind === "held") refuse(`held: ${found.reason}`, 3)
    if (found.kind === "stale") await removeStale(L, found)
    if (found.kind === "ok") {
      if (found.slot !== to.slot) refuse(`held: a service of slot ${found.slot} is running; stop it with acf service stop`, 3)
      if (found.state === "ready") {
        const settled = await settle(L, found)
        if (settled.ok) {
          commit(L, state, to, undefined)
          say(`Installed ${describe(state.current!)}.`)
          return finishInstall(L, admission, change)
        }
      }
      await stopCandidate(L, cfg, to.slot)
    }
    say("Resuming the interrupted install.")
    delete state.pending
    saveState(L, state)
    if (state.slots[to.slot] === "ready" && slotHead(slotDir(L, to.slot)) === to.commit && to.ref === ref) resumed = to
  }
  // Nothing of this home may be running.
  const found = await identify(L)
  if (found.kind === "stale") await removeStale(L, found)
  else if (found.kind !== "none") refuse("this home's service is running; stop it first with the route that started it (acf service stop), and close its windows")
  if (fs.existsSync(L.registration)) refuse(`${L.registration} names a running service; stop it first (acf service stop)`)
  const { procs } = await processes()
  const others = procs.filter((proc) => (proc.argv ?? []).some((arg) => inside(arg, home)) && proc.argv!.includes("--service"))
  if (others.length) refuse(`a service uses this home (${others.map(summary).join("; ")}); stop it first`)
  bindingCheck(L, { settingsMayBeAbsent: true, dbMayBeAbsent: true, foldersMayBeAbsent: true })
  const hasDb = fs.existsSync(L.db)
  if (fresh && hasDb) refuse(`--fresh needs a home without a database; ${L.db} exists`)
  const defaultDb = path.join(os.homedir(), ".local", "share", "opencode", "opencode-local.db")
  if (!hasDb && !fresh && fs.existsSync(defaultDb))
    refuse(`ACF data was found in OpenCode's default folders (${defaultDb}). The launcher does not use or move it. Run install again with --fresh to start a separate home at ${home}.`)
  // Layout, launcher files, wrappers, marker, port.
  for (const dir of [L.launcher, L.config, L.data, L.state, L.cache, L.slots, L.tmp]) fs.mkdirSync(dir, { recursive: true })
  const cfg: Config = { schema: SCHEMA, clone, bun: process.execPath }
  writeJson(L.configFile, cfg)
  fs.copyFileSync(source, path.join(L.launcher, "launcher.ts"))
  fs.writeFileSync(path.join(L.launcher, "bunfig.toml"), "")
  writeWrappers(L, cfg.bun)
  writeJson(L.marker, { tool: "acf-launcher", home, clone, written: new Date().toISOString() })
  const settings = readJson<Record<string, unknown>>(L.settings) ?? {}
  if (settings.port === undefined) writeJson(L.settings, { ...settings, port: await freePort(28911) }, 0o600)
  state ??= { schema: SCHEMA, fresh_db: !hasDb, migrated: [], slots: {} }
  if (!hasDb && !state.current) state.fresh_db = true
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
  say(`Add ${L.home} to your PATH, then run acf, acf-update and acf-rollback from any terminal:`)
  say(WIN ? `  [Environment]::SetEnvironmentVariable('Path', [Environment]::GetEnvironmentVariable('Path','User') + ';${L.home}', 'User')` : `  echo 'export PATH="${L.home}:$PATH"' >> ~/.profile`)
  say("If your shell profile defines an acf function from the first-run guide, remove it.")
  consoleLines(L, cfg)
  return 0
}

async function prepare(args: string[]) {
  platformCheck()
  const L = requireHome()
  const cfg = loadConfig(L)
  const ref = args.find((arg, i) => !arg.startsWith("--") && args[i - 1] !== "--note") ?? refuse("usage: acf-update prepare <release or commit> [--note <text>] [--yes]")
  const noteIndex = args.indexOf("--note")
  const note = noteIndex >= 0 ? args[noteIndex + 1] : undefined
  const change = (await lock(L, "change")) ?? refuse("another launcher command is running in this home; try again when it ends")
  const state = loadState(L)
  if (state.pending) refuse("an update was interrupted; run acf-update status")
  if (!state.current) refuse("no build is current; run acf-update install")
  const slot: Slot = state.current.slot === "a" ? "b" : "a"
  const prepared = await prepareSlot(L, cfg, state, ref, slot, { yes: args.includes("--yes"), note, install: false })
  state.next = prepared.build
  saveState(L, state)
  unlock(change)
  say(`Prepared ${describe(prepared.build)} in slot ${slot}.`)
  if (prepared.outcome.kind === "migrates")
    say(`Note: this build migrates your database (${prepared.outcome.ids.join(", ")}); acf-update apply --migrate is needed, and acf-rollback to ${describe(state.current)} ends with it.`)
  else say("Database: this build opens it as it is; it can switch both ways.")
  for (const id of changedMigrations(state.current.migrations, prepared.build.migrations))
    say(`Warning: this release changed migration ${id} after it shipped; databases that ran the earlier version keep it.`)
  pairNote(state.current, prepared.build)
  say("Run acf-update apply when your work allows.")
  return 0
}

async function switchCommand(verb: "apply" | "rollback", args: string[]) {
  platformCheck()
  if (inShell()) refuse(`run ${verb === "apply" ? "acf-update apply" : "acf-rollback"} in a terminal of your own, not in a shell inside OpenCode`)
  if (verb === "rollback" && args.includes("--migrate")) refuse("acf-rollback does not accept --migrate")
  const L = requireHome()
  const cfg = loadConfig(L)
  const options = { yes: args.includes("--yes"), migrate: args.includes("--migrate") }
  const change = (await lock(L, "change")) ?? refuse("another launcher command is running in this home; try again when it ends")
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

async function run(args: string[]) {
  platformCheck()
  const L = requireHome()
  const cfg = loadConfig(L)
  const admission = await lock(L, "admission", "ACF is switching builds; this window opens when it is done (Ctrl+C to leave).")
  await hook("run-admitted")
  const state = loadState(L)
  if (args.length === 2 && args[0] === "service" && args[1] === "stop") {
    bindingCheck(L, { dbMayBeAbsent: true })
    const found = await identify(L)
    if (found.kind === "none") return say("ACF's service is not running."), 0
    if (found.kind === "stale") return (await removeStale(L, found)) ? (say("ACF's service is not running; removed its old registration."), 0) : refuse("the registration changed; try again")
    if (found.kind === "held") refuse(`not stopped: ${found.reason}`)
    const known = [state.current?.slot, state.pending?.to.slot].filter(Boolean)
    if (!known.includes(found.slot)) refuse(`not stopped: the running service is slot ${found.slot}'s, which is not this home's current build`)
    await stopService(L, cfg, found as Extract<Found, { kind: "ok" }>)
    say("ACF's service is stopped.")
    return 0
  }
  if (state.pending) refuse("an update was interrupted; run acf-update status")
  if (!state.current) refuse("not installed; run acf-update install")
  const set = slotCheck(L, state.current, false)
  bindingCheck(L, { dbMayBeAbsent: state.fresh_db })
  const outcome = plan(L, state, set)
  if (outcome.kind === "migrates") refuse(`${describe(state.current)} would migrate the database (${outcome.ids.join(", ")}); run acf-update status`)
  if (outcome.kind === "refuse") refuse(`${outcome.reason}; run acf-update status`)
  if (state.next) say(`An update is prepared: ${state.next.note ?? describe(state.next)}. Run acf-update apply when your work allows.`)
  const caller = baseEnv.ACF_CALLER_CWD ?? os.homedir()
  const passed = args.length === 0 ? [caller] : args[0] === "." ? [caller, ...args.slice(1)] : args
  const session = passed.indexOf("--session")
  if (session === 1 && !passed[0].startsWith("-")) {
    if (!path.isAbsolute(passed[0]) || !fs.existsSync(passed[0]) || !fs.statSync(passed[0]).isDirectory()) refuse(`${passed[0]} is not an existing full folder path`)
  }
  await hook("run-spawning")
  const child = Bun.spawn({
    cmd: opencode(L, cfg.bun, state.current.slot, passed),
    cwd: fs.existsSync(caller) ? caller : os.homedir(),
    env: layoutEnv(L),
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
  const ledger = readLedger(L)
  say(`Launcher home: ${L.home}  (clone ${cfg.clone}; Bun ${cfg.bun})`)
  say(`Database: ${L.db}: ${ledger.kind === "ok" ? `${ledger.ids.length} migrations` : ledger.kind === "absent" ? (state.fresh_db ? "not created yet" : "missing") : ledger.reason}`)
  for (const [label, build] of [["current", state.current], ["previous", state.previous], ["next", state.next]] as const) {
    if (!build) {
      say(`${label}: none`)
      continue
    }
    const outcome = (() => {
      try {
        const set = slotMigrations(L, build.slot)
        const result = plan(L, state, set)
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
    say(`An interrupted ${p.verb} was recorded (phase ${p.phase}${p.reason ? `: ${p.reason}` : ""}).`)
    say(p.operation === "install" ? "  acf-update install again resumes it." : `  acf-update ${p.verb} again recovers it: it stops only what it identifies and starts nothing unless the database check passes.`)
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
  acf-update prepare <ref>            check out a release tag, branch or commit into the idle slot, install and test-start it
  acf-update apply [--migrate]        switch to the prepared build
  acf-update status                   show the builds, the database and the service
  acf-rollback                        return to the previous build`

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
      process.exit(1)
    },
  )
}

export const internal = { splitWindows, parseMigrations, plan, readLedger, layout, role }
