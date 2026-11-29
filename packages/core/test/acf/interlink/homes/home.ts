// Controller-side only. The ordinary lane invokes the prepared native CLI, not a server import.
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { appendFile, type FileHandle, link, lstat, mkdir, open, readdir, readFile, realpath, rename, rmdir, symlink, unlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import {
  type Birth,
  hasLinuxFixtureToken,
  namesEntry,
  readBirth,
  sameBirth,
  signalLinuxFixture,
} from "../../../../../cli/test/fixture/owned-process"
import { s74PluginName, s74PluginSource } from "../../../../../cli/script/interlink-homes-first-prompt"
import {
  makeVariant, objectAt, type PlantChange, plantFile, type Proof, readProved, requireFolder, sameObject, undoVariant,
  unplantFile, type Variant, type VariantChange,
} from "./registration-fixture"
import {
  beneath, canonical, canonicalDatabase, entry, hashFile, homeEnv, homeRoots, launcherEnv, launcherShapeProblems, object,
  profileFolder, registerSecondName, releaseSecondName, type Roots, type Run, secondName, writeNew,
} from "./manifest"

export type Registration = {
  readonly pid: number
  readonly id: string
  readonly url: string
  readonly password: string
}
export type Home = {
  readonly name: string
  readonly roots: Roots
  readonly env: Readonly<Record<string, string>>
  readonly origin: string
  readonly port: number
  readonly password: string
  readonly registration: string
  readonly serviceConfig: string
  readonly configuration: string
  readonly reference: string
  readonly offProject?: string
  readonly s74Project?: true
}

export function matchesRegistration(
  record: unknown,
  pid: number,
  origin: string,
  password: string,
): record is Registration {
  if (!record || typeof record !== "object" || Array.isArray(record)) return false
  const value = object(record)
  return (
    value.pid === pid &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    value.url === origin &&
    value.password === password
  )
}

/** A missing record is not a deletion; any change to the witnessed registration is a refusal. */
export function crashRegistrationDisposition(record: unknown, original: Registration) {
  if (record === undefined) return "already-absent" as const
  if (!isDeepStrictEqual(record, original)) throw new Error("Dead fixture registration no longer matches the live witness; retained")
  return "removed" as const
}

async function newHome(
  run: Run,
  name: string,
  port: number,
  password: string,
  config: unknown,
  projectControl: boolean,
  s74Project?: true,
): Promise<Home> {
  if (s74Project && (name !== "FixtureA" || !projectControl)) throw new Error("Only S74's owned project A can contain the first-prompt hook")
  const roots = homeRoots(run.root, name)
  await mkdir(roots.home, { mode: 0o700 })
  for (const folder of [roots.data, roots.state, roots.config, roots.cache, roots.project, roots.tmp, roots.work])
    await mkdir(folder, { recursive: true, mode: 0o700 })
  const { ServiceConfig } = await import("../../../../../cli/src/services/service-config")
  const filename = ServiceConfig.filename(run.channel)
  const serviceConfig = path.join(roots.config, filename)
  const configuration = path.join(roots.config, "opencode.json")
  await writeNew(serviceConfig, { hostname: "127.0.0.1", port, password, env: { OPENCODE_DB: roots.database } })
  await writeNew(configuration, config)
  const offProject = projectControl ? path.join(roots.project, "FixtureInterlinkOff") : undefined
  if (offProject) {
    await noAncestorConfig(roots.project)
    await mkdir(offProject, { mode: 0o700 })
    await writeNew(path.join(offProject, "opencode.json"), { interlink: { enabled: false } })
  }
  if (s74Project) {
    const plugins = path.join(roots.project, ".opencode", "plugins")
    await mkdir(plugins, { recursive: true, mode: 0o700 })
    await writeFile(path.join(plugins, s74PluginName), s74PluginSource, { flag: "wx", mode: 0o600 })
  }
  return Object.freeze({
    name,
    roots: Object.freeze(roots),
    env: Object.freeze({ ...homeEnv(run, roots), ...(offProject ? { OPENCODE_CONFIG_PROJECT_DISABLE: "0" } : {}) }),
    origin: `http://127.0.0.1:${port}`,
    port,
    password,
    registration: path.join(roots.state, filename),
    serviceConfig,
    configuration,
    reference: path.join(roots.state, "interlink-peer.json"),
    offProject,
    s74Project,
  })
}

/** The copy's two rewritten documents may differ from their source's only at these paths (the labelled deviation). */
export const copyRewrites = {
  serviceConfig: ["env.OPENCODE_DB", "password", "port"],
  configuration: ["providers.fixture.settings.baseURL"],
} as const

/** A document's SHA-256 with every named secret string replaced, keys sorted: comparable, and no password recorded. */
/**
 * Native's changed-environment update when a copy resumes a session it inherited (`instructions/builtins.ts:44-70`, the
 * `changed` render). The inherited session keeps its source's absolute project folder; the work and temporary folders
 * are the copy's own (observed on the copy's stored row in the first NH10 exposed diagnostic). The fixture project is
 * not a Git repository and the copy runs on the controller's platform.
 */
export function copyEnvironment(source: Home, copy: Home) {
  return [
    "The environment you are running in is now:",
    "<env>",
    `  Working directory: ${source.roots.project}`,
    `  Workspace root folder: ${source.roots.project}`,
    "  Is directory a git repo: no",
    `  Platform: ${process.platform}`,
    `  Working files: ${copy.roots.work} is the default for your working files: run roots and their outputs and dependencies, notes, data copies and evidence. Project deliverables and worktrees keep their usual places. OpenCode does not age-clean this folder or back it up: save files you cannot regenerate to durable, backed-up storage.`,
    `  Temporary files: ${path.join(copy.roots.tmp, "opencode")} is for programs' own temporary files and files you delete in the same command; the operating system may remove its contents.`,
    "</env>",
  ].join("\n")
}

export function redactedDigest(value: unknown, secrets: readonly string[]) {
  const stable = (item: unknown): string => {
    if (typeof item === "string") return JSON.stringify(secrets.includes(item) ? "<redacted>" : item)
    if (Array.isArray(item)) return `[${item.map(stable).join(",")}]`
    if (item !== null && typeof item === "object")
      return `{${Object.keys(item).sort().map((key) => `${JSON.stringify(key)}:${stable((item as Record<string, unknown>)[key])}`).join(",")}}`
    return JSON.stringify(item)
  }
  return createHash("sha256").update(stable(value)).digest("hex")
}

/** Every JSON path whose value differs between two parsed documents, for the copy record. */
export function jsonChanges(before: unknown, after: unknown, at = ""): string[] {
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value)
  if (isObject(before) && isObject(after))
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) =>
      jsonChanges(before[key], after[key], at ? `${at}.${key}` : key))
  return isDeepStrictEqual(before, after) ? [] : [at]
}

async function noAncestorConfig(project: string, s74Project?: true) {
  const names = ["opencode.json", "opencode.jsonc", ".opencode", ".claude", ".agents", "AGENTS.md", "CLAUDE.md"]
  for (let folder = project; ; folder = path.dirname(folder)) {
    for (const name of names) {
      const source = path.join(folder, name)
      if (s74Project && folder === project && name === ".opencode") {
        const plugins = await canonical(path.join(source, "plugins"), "folder")
        const file = await canonical(path.join(plugins, s74PluginName), "file")
        if ((await readdir(source)).join("\n") !== "plugins" || (await readdir(plugins)).join("\n") !== s74PluginName ||
            (await readFile(file, "utf8")) !== s74PluginSource)
          throw new Error("S74 project configuration differs from the single exact fixture hook")
      } else if (await entry(source))
        throw new Error("Project-config control refused: an ancestor source is present")
    }
    if (path.dirname(folder) === folder) return
  }
}

export async function verifyHome(run: Run, home: Home) {
  if ((await canonical(run.root, "folder")) !== run.root) throw new Error("Run root moved")
  for (const dir of Object.values(home.roots).filter((item) => item !== home.roots.database)) {
    if (!beneath(run.root, dir) || (await canonical(dir, "folder")) !== dir)
      throw new Error("Home tuple escaped or changed")
  }
  const db = await entry(home.roots.database)
  if (db) await canonicalDatabase(home.roots.database)
  for (const file of [home.serviceConfig, home.configuration]) await canonical(file, "file")
  if (home.offProject) {
    await noAncestorConfig(home.roots.project, home.s74Project)
    await canonical(home.offProject, "folder")
    await canonical(path.join(home.offProject, "opencode.json"), "file")
  }
  const saved = object(JSON.parse(await readFile(home.serviceConfig, "utf8")))
  const env = object(saved.env)
  if (
    Object.keys(saved).length !== 4 ||
    saved.hostname !== "127.0.0.1" ||
    saved.port !== home.port ||
    saved.password !== home.password ||
    Object.keys(env).length !== 1 ||
    env.OPENCODE_DB !== home.roots.database
  )
    throw new Error("Service config changed; exact loopback and saved environment not verified")
}

/** The prepared source a launch runs: the build under test, or the run's separately verified pre-K source. */
export function sourceOf(run: Run, build?: "pre-K") {
  if (build === undefined) return run.build
  requireBuild(run.prek, "This run has no verified pre-K source")
  return run.prek.build
}

function requireBuild<T>(value: T | undefined, message: string): asserts value is T {
  if (value === undefined) throw new Error(message)
}

export function cliArgv(run: Run, script: string, args: readonly string[], build?: "pre-K") {
  const cli = path.join(sourceOf(run, build), "packages", "cli")
  const file = path.join(cli, script)
  if (!beneath(cli, file)) throw new Error("Entry must belong to the prepared CLI")
  return [
    run.bun,
    "--cwd",
    cli,
    "--no-env-file",
    "--no-install",
    "--define",
    `OPENCODE_CHANNEL:${JSON.stringify(run.channel)}`,
    file,
    ...args,
  ]
}

/** N's stopped-home helper actions that take the full explicit target (`cli/script/interlink-peer.ts`). */
export type HelperAction = "enroll" | "retire" | "inspect" | "renew" | "repair-permissions"

/** `channel`: the target channel operand, the run's own unless a case names a confusable one. */
export function helperArgs(run: Run, home: Home, action: HelperAction, grant?: string, channel = run.channel) {
  if (action === "retire" && !grant?.match(/^grt_[A-Za-z0-9_-]{22}$/))
    throw new Error("Supply the original exact grant")
  return [
    action,
    "--home-root",
    home.roots.home,
    "--data-root",
    home.roots.data,
    "--state-root",
    home.roots.state,
    "--config-root",
    home.roots.config,
    "--database",
    home.roots.database,
    "--vault",
    run.vault,
    "--channel",
    channel,
    ...(action === "retire" ? ["--grant", grant!] : []),
  ]
}

/** N's root operands and the root each names. */
export const rootFlags = [
  ["--data-root", "data"],
  ["--state-root", "state"],
  ["--config-root", "config"],
  ["--database", "database"],
] as const satisfies readonly (readonly [string, keyof Roots])[]
export type RootFlag = (typeof rootFlags)[number][0]
export const rootOf = (home: Home, flag: RootFlag) => home.roots[rootFlags.find(([name]) => name === flag)![1]]

/**
 * A typed, case-specific exception to a helper's operand binding (`Homes.bindOperands`). Each one a launch carries
 * must be needed by that launch: an exception it does not use is a plan error, refused like a wrong operand.
 */
export type Allowance =
  /** One root of another home this controller created, in place of the target's own: N's containment refusal. */
  | { readonly type: "foreign-root"; readonly flag: RootFlag; readonly from: Home }
  /** The run's sibling `VaultOther`, which must not exist: the escape's other-vault refusal. */
  | { readonly type: "absent-vault" }
  /** A confusable fixture channel name in place of the run's own. */
  | { readonly type: "channel"; readonly channel: string }
  /** A helper aimed at a home this controller is running, for a running-target refusal row. */
  | { readonly type: "live-target" }
  /** The escape's `--confirm-stopped` for a home this controller is running: the deliberate false attestation. */
  | { readonly type: "false-attestation" }
  /**
   * A target whose registration this controller's own intended kill left behind (CP-ocp-114 §14.22's present-but-dead
   * row): no live child runs it, its latest boot is this controller's killed, exited and unretired child, and that
   * child's PID is no longer occupied. The registration's content is the row's variable, so it is not checked here.
   */
  | { readonly type: "crashed-target" }
  /**
   * Another spelling or folder inside the target home in place of one of its folder roots, for N's native-folder shape
   * rows: it must resolve to one of the target's own roots, their base folders or a fixture folder made here, and pass
   * through no link but one made here (`Homes.fixtureEntries`).
   */
  | { readonly type: "root-variant"; readonly flag: VariantFlag; readonly value: string }
export type Operands = { readonly args: readonly string[]; readonly allow: readonly Allowance[] }
/** The folder roots a root variant may replace; never the database. */
export type VariantFlag = "--data-root" | "--state-root" | "--config-root"
/** A fixture folder, or (with `link`) a junction or directory symlink naming that folder, made inside a home. */
export type FixtureEntry = { readonly path: string; readonly link?: string }

/** N's FFI-free startup escape (`interlink-peer-startup.ts` `recover`): only the home, its state, the vault, the channel. */
export function escapeArgs(run: Run, home: Home, action: "disable-startup" | "enable-startup", channel = run.channel) {
  return [action, "--home-root", home.roots.home, "--state-root", home.roots.state, "--vault", run.vault, "--channel", channel,
    "--confirm-stopped"]
}

/** A poll's clock and pause: the real monotonic clock by default; a test supplies its own. */
export type PollClock = { readonly now: () => number; readonly sleep: (ms: number) => Promise<unknown> }
const realClock: PollClock = { now: () => performance.now(), sleep: (ms) => Bun.sleep(ms) }

/**
 * Poll `read` every 80 ms until it answers or `ms` ends. With `backoff` (for reads that each cost a model turn), each
 * pause grows by half up to `maxMs`, but once no more than `tailMs` plus the next pause remains, polling returns to the
 * steady 80 ms: the deadline and the window's tail are sampled exactly as before, only the earlier span more sparsely.
 */
export async function until<T>(
  read: () => Promise<T | undefined>,
  ms: number,
  description: string,
  backoff?: { readonly maxMs: number; readonly tailMs: number },
  clock: PollClock = realClock,
): Promise<T> {
  const deadline = clock.now() + ms
  let pause = 80
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    const now = clock.now()
    if (now >= deadline) throw new Error(`Timed out: ${description}`)
    if (!backoff || deadline - now <= backoff.tailMs + pause) {
      await clock.sleep(80)
      continue
    }
    await clock.sleep(pause)
    pause = Math.min(Math.round(pause * 1.5), backoff.maxMs)
  }
}

async function deadline<T>(result: Promise<T>, ms: number) {
  let cancel: (() => void) | undefined
  try {
    return await Promise.race([
      result,
      new Promise<undefined>((resolve) => {
        const timer = setTimeout(resolve, ms)
        cancel = () => clearTimeout(timer)
      }),
    ])
  } finally {
    cancel?.()
  }
}

async function available(port: number) {
  // Do not query or identify the holder if bind fails; it is outside the run's authority.
  const socket = Bun.serve({
    hostname: "127.0.0.1",
    port,
    reusePort: false,
    fetch: () => new Response(null, { status: 404 }),
  })
  await socket.stop(true)
}

export type Owned = {
  readonly process: Bun.Subprocess
  readonly home: Home
  readonly log: { readonly stdout: string; readonly stderr: string }
  readonly startedAt: number
  birth?: Birth
  birthFailure?: "unavailable" | "mismatch"
  /** Set only with `birthFailure: "unavailable"`, and only when the retained handle was terminal at the birth result. */
  exitAtFailure?: ExitAtFailure
  binding?: Registration
  intendedCrash?: boolean
}

/**
 * Why a child whose birth could not be read may still be accounted for by its retained handle alone ("handle-only"):
 * the retained handle already held a terminal status (exit code or signal) when the controller handled the birth read's
 * result, sampled in the same reaction that first handles it (no settle, no second sample). It does not date an earlier
 * OS query. A child whose handle was not terminal then gets nothing, whatever happens later: it may have been running
 * unwitnessed, and capture refuses it as handle-only.
 */
export type ExitAtFailure = {
  readonly read: "absent" | "error"
  readonly order: "terminal-at-birth-result"
  readonly code: number | null
  readonly signal: string | null
}

type Exiting = Pick<Bun.Subprocess, "exitCode" | "signalCode">

/** Synchronous: the handle's own recorded terminal status now, or nothing. */
export function terminalAt(child: Exiting, read: "absent" | "error"): ExitAtFailure | undefined {
  const code = child.exitCode
  const signal = child.signalCode === null ? null : String(child.signalCode)
  if (code === null && signal === null) return
  if (code !== null && signal !== null) return
  return { read, order: "terminal-at-birth-result", code, signal }
}

/**
 * Settles a birth read, sampling the handle inside the reaction that first handles a missing birth (`absent`) or a
 * failed read (`error`). A found birth needs no sample.
 */
export function classifyBirthRead(
  reading: Promise<Birth | undefined>,
  child: Exiting,
): Promise<{ birth?: Birth; exitAtFailure?: ExitAtFailure }> {
  return reading.then(
    (birth) => (birth ? { birth } : { exitAtFailure: terminalAt(child, "absent") }),
    () => ({ exitAtFailure: terminalAt(child, "error") }),
  )
}
export type Launch = {
  readonly argv: string[]
  readonly entry: string
  /** `pre-K`: the run's verified pre-K source (K's downgrade plans). Otherwise the build under test. */
  readonly build?: "pre-K"
  readonly ipc?: (message: unknown, subprocess: Bun.Subprocess) => void
  /**
   * The pre-effect hook of a controlled child. It calls `admit` immediately before it delivers anything (no await
   * between): `admit` throws once teardown has begun, so no plan reaches a child after `close` took stock.
   */
  readonly begin?: (child: Owned, admit: () => void) => Promise<void>
  /** A stopped-home helper's or startup escape's explicit operands, bound by `Homes` before it may spawn. */
  readonly operands?: Operands
  /**
   * `launcher`: a service start in the ACF launcher's environment shape (`launcherEnv`, CP-ocp-114 §14.21
   * H-NO-TEST-HOME), not the fixture's; never a helper, an auxiliary or a pre-K start.
   */
  readonly shape?: "launcher"
}

/**
 * What established a finished child's facts: its creation witness (`birth`, or why there is none: a short helper can
 * exit before the probe) and its exit, which is always the retained handle of that exact subprocess, never a PID.
 */
export function witnessOf(child: Owned) {
  return {
    birth: child.birth ? ("witnessed" as const) : (child.birthFailure ?? ("unavailable" as const)),
    exit: "retained subprocess handle" as const,
  }
}

export class ForcedFixtureStop extends Error {}

type Identity = { readonly dev: bigint; readonly ino: bigint }

async function identityOf(file: string): Promise<Identity> {
  const { dev, ino } = await lstat(file, { bigint: true })
  return { dev, ino }
}

/**
 * A rename's saved service config: its bytes before and after the rename, and the one file object holding them (a
 * rewrite keeps the object), which every later read or write through the saved path must prove it reached.
 */
type SavedConfig = { readonly original: string; readonly written: string; readonly object: Identity }

/**
 * A journaled fixture filesystem change of N's suites, open until exactly undone. `made`: its link exists (a rename
 * finds its folder by object identity instead, at whichever journaled name holds it).
 */
type Change = { readonly seq: number; made: boolean } & (
  | {
      readonly kind: "rename"
      readonly from: Home
      readonly to: Home
      readonly through: string | undefined
      /** The undo's own temporary name (a case-only restore), recorded before the folder moves there. */
      restoring?: string
      readonly config: SavedConfig
      /** The run root folder object every journaled name is in. */
      readonly parent: Identity
    }
  | { readonly kind: "alias"; readonly alias: Home; readonly target: Home }
  /**
   * CP-ocp-114 §14.21's renamed data or state folder: the base folder `<home>/<base>` (the launcher's XDG folder) moved
   * to `<base>-renamed` inside the same home, by object; a data rename also rewrote the saved database path.
   */
  | {
      readonly kind: "root-rename"
      readonly from: Home
      readonly to: Home
      readonly base: "data" | "state"
      readonly object: Identity
      /** The home folder object the base folder was renamed in. */
      readonly parent: Identity
      readonly config?: SavedConfig
    }
  | { readonly kind: "second-name"; readonly home: Home; readonly database: string; readonly second: string }
  /**
   * `done`: how many of `entries`, in order, were made; `proofs[i]`: the object entry `i` was made as and the path it
   * resolved to then (missing if that reading failed, which holds the entry).
   */
  | {
      readonly kind: "entries"
      readonly home: Home
      readonly entries: readonly FixtureEntry[]
      done: number
      readonly proofs: { readonly dev: bigint; readonly ino: bigint; readonly resolved: string }[]
    }
  /** H-CRASH-RECOVERY's present-but-dead row: an unjudgeable variant in place of a crashed home's own registration. */
  | { readonly kind: "registration-variant"; readonly home: Home; readonly change: VariantChange }
  /** The same row's other-channel registration file, created exclusively beside the crashed home's own. */
  | { readonly kind: "registration-plant"; readonly home: Home; readonly change: PlantChange }
)

function changePaths(change: Change) {
  if (change.kind === "rename")
    return { from: change.from.roots.home, through: change.through ?? null, to: change.to.roots.home, restoring: change.restoring ?? null }
  if (change.kind === "alias") return { alias: change.alias.roots.home, target: change.target.roots.home }
  if (change.kind === "root-rename")
    return { from: path.join(change.from.roots.home, change.base), to: path.join(change.from.roots.home, `${change.base}-renamed`) }
  if (change.kind === "entries") return { home: change.home.roots.home, entries: change.entries }
  if (change.kind === "registration-variant")
    return { registration: path.join(change.change.folder, change.change.name), stash: change.change.stash, variant: change.change.variant }
  if (change.kind === "registration-plant") return { planted: path.join(change.change.folder, change.change.name) }
  return { database: change.database, second: change.second }
}

export class Homes {
  #homes = new Set<Home>()
  #passwords = new Set<string>()
  #children: Owned[] = []
  /**
   * Set when teardown begins. A launch still in its asynchronous checks then refuses before it spawns, so the
   * snapshot `close` stops is every child this controller will ever have; one spawned earlier is already in it.
   */
  #closing = false
  #auxiliary = new Set<Owned>()
  #recentBoot = new WeakMap<Home, Owned>()
  #unretiredCrashes = new WeakSet<Owned>()
  /** A killed child's registration as it was left, witnessed once against its live binding (`witnessCrashRegistration`). */
  #crashRegistrations = new WeakMap<Owned, { readonly parent: Proof; readonly original: Proof }>()
  /** N's C-4 alias homes, each to the real home its link names. */
  #aliases = new Map<Home, Home>()
  /** Each real home's folder object as this controller created it (a rename keeps it): what a helper target must be. */
  #identities = new Map<Home, Identity>()
  /** N's fixture filesystem changes not yet undone, oldest first; `close` undoes or holds them newest first. */
  #open: Change[] = []
  #settled = 0
  /** Helper launches whose operands were bound, each spawned at most once. */
  #bound = new WeakSet<Launch>()
  constructor(readonly run: Run) {}

  async create(name: string, port: number, config: unknown, options?: { readonly projectControl?: boolean; readonly s74Project?: true }) {
    if (![this.run.ports.a, this.run.ports.b].includes(port) || [...this.#homes].some((home) => home.port === port))
      throw new Error("Home port must be an unassigned port from the manifest")
    const password = randomBytes(32).toString("base64url")
    this.#passwords.add(password)
    const home = await newHome(this.run, name, port, password, config, options?.projectControl ?? false, options?.s74Project)
    this.#homes.add(home)
    await this.#remember(home)
    return home
  }

  async #remember(home: Home) {
    const { dev, ino } = await lstat(home.roots.home, { bigint: true })
    this.#identities.set(home, { dev, ino })
  }

  /** A real home this controller created, by its exact spelling; never an alias of one. */
  #created(spelling: string | undefined) {
    const home = [...this.#homes].find((item) => !this.#aliases.has(item) && item.roots.home === spelling)
    if (!home) throw new Error("The helper's home names no home this controller created")
    return home
  }

  /**
   * CP-ocp-114 §14.21: the name a home-lease probe or holder child is given, bound here before any child is made: a
   * real home this controller created, by its current spelling, beside `anchor`'s own (the child's own sibling rule),
   * never an alias, a home nested in another, or a Home value made elsewhere. Both are this run's top-level homes, at
   * the spelling `homeRoots` gives their names under the run root: a nested copy is beside nothing, even itself.
   */
  leaseTarget(anchor: Home, target: Home) {
    const created = [...this.#homes].find((item) => !this.#aliases.has(item) && item.roots.home === target.roots.home)
    const topLevel = (home: Home) => homeRoots(this.run.root, home.name).home === home.roots.home
    if (created !== target || !this.#homes.has(anchor) || this.#aliases.has(anchor) || !topLevel(anchor) || !topLevel(target))
      throw new Error("A home-lease child names only a real home this controller created at the run's top level, beside its anchor")
    return target.name
  }

  /** The home's canonical tuple, and its folder still the very object this controller created. */
  async #identity(home: Home) {
    await verifyHome(this.run, home)
    const known = this.#identities.get(home)
    const { dev, ino } = await lstat(home.roots.home, { bigint: true })
    if (!known || known.dev !== dev || known.ino !== ino)
      throw new Error("The helper's home is not the folder object this controller created")
  }

  /**
   * N's helper and escape name their target explicitly and resolve it independently of the environment they run in
   * (`cli/script/interlink-peer.ts:95-128`), so the caller's ownership does not bind them. Before any helper may spawn:
   * its operands are exactly its action's; its home is a real home created here (spelling, canonical tuple and the
   * folder object recorded at creation); each root is that home's own and resolves to itself; the vault and channel are
   * the run's; and a target this controller is running is refused. Each departure needs its typed `Allowance`, and
   * every allowance given must be needed. Returns the bound target.
   */
  async bindOperands({ args, allow }: Operands) {
    const [action, ...rest] = args
    const escape = action === "disable-startup" || action === "enable-startup"
    if (!escape && !["enroll", "retire", "inspect", "renew", "repair-permissions"].includes(action ?? ""))
      throw new Error("Not a stopped-home helper or startup-escape action")
    const flags: readonly string[] = escape
      ? ["--home-root", "--state-root", "--vault", "--channel"]
      : ["--home-root", ...rootFlags.map(([flag]) => flag), "--vault", "--channel", ...(action === "retire" ? ["--grant"] : [])]
    const values = new Map<string, string>()
    let attested = false
    for (let at = 0; at < rest.length; at++) {
      const flag = rest[at]!
      if (escape && flag === "--confirm-stopped" && !attested) {
        attested = true
        continue
      }
      const value = rest[++at]
      if (!flags.includes(flag) || values.has(flag) || value === undefined || value.startsWith("--"))
        throw new Error(`The helper's operands are not its action's exact set (${flag})`)
      values.set(flag, value)
    }
    if (values.size !== flags.length || attested !== escape) throw new Error("The helper's operands are not its action's exact set")
    const used = new Set<Allowance>()
    const take = <A extends Allowance>(item: A | undefined) => {
      if (item) used.add(item)
      return item
    }
    const target = this.#created(values.get("--home-root"))
    await this.#identity(target)
    for (const [flag, key] of rootFlags) {
      const value = values.get(flag)
      if (value === undefined) continue
      if (value !== target.roots[key]) {
        const foreign = take(allow.find((item): item is Extract<Allowance, { type: "foreign-root" }> =>
          item.type === "foreign-root" && item.flag === flag && item.from !== target && item.from.roots[key] === value))
        const variant = foreign || key === "database" ? undefined : take(allow.find((item) =>
          item.type === "root-variant" && item.flag === flag && item.value === value))
        if (variant) {
          await this.#variant(target, value)
          continue
        }
        if (!foreign) throw new Error(`The helper's ${flag} is not its target's own`)
        if (this.#created(foreign.from.roots.home) !== foreign.from) throw new Error("The foreign root's home was not created here")
        await this.#identity(foreign.from)
      }
      if (key !== "database") {
        if ((await canonical(value, "folder")) !== value) throw new Error(`The helper's ${flag} does not resolve to itself`)
      } else if (await entry(value)) await canonicalDatabase(value)
      else await canonical(path.dirname(value), "folder")
    }
    const vault = values.get("--vault")!
    if (vault === this.run.vault) {
      if (await entry(vault)) await canonical(vault, "folder")
    } else if (vault !== `${this.run.vault}Other` || (await entry(vault)) || !take(allow.find((item) => item.type === "absent-vault")))
      throw new Error("The helper's vault is not the run's, nor its absent sibling allowed for this case")
    const channel = values.get("--channel")!
    if (channel !== this.run.channel && !take(allow.find((item) => item.type === "channel" && item.channel === channel &&
        /^Fixture[A-Za-z0-9-]+$/.test(channel))))
      throw new Error("The helper's channel is not the run's, nor a fixture channel allowed for this case")
    const grant = values.get("--grant")
    if (grant !== undefined && !/^grt_[A-Za-z0-9_-]{22}$/.test(grant)) throw new Error("Supply the original exact grant")
    if (this.#live(target) || (await entry(target.registration))) {
      const crashed = this.#live(target) ? undefined : allow.find((item) => item.type === "crashed-target")
      if (crashed) {
        await this.#provedCrashed(target)
        take(crashed)
      } else if (!take(allow.find((item) => item.type === (escape ? "false-attestation" : "live-target"))))
        throw new Error("The helper's target is not proved stopped")
    }
    if (allow.some((item) => !used.has(item))) throw new Error("An allowance this launch did not need")
    return target
  }

  /** Bind a launch's helper operands (required for N's CLI entry), and the argv the CLI receives to exactly them. */
  async #bind(launch: Launch) {
    if (this.#closing) throw new Error("Refused: this controller is tearing down; no new child")
    const peer = path.join(this.run.build, "packages", "cli", "script", "interlink-peer.ts")
    const cli = path.relative(peer, launch.entry) === ""
    if (!launch.operands) {
      if (cli) throw new Error("A stopped-home helper launch must carry its operands")
      return
    }
    if (cli && !isDeepStrictEqual(launch.argv.slice(launch.argv.indexOf(launch.entry) + 1), [...launch.operands.args]))
      throw new Error("The helper's argv is not its bound operands")
    await this.bindOperands(launch.operands)
    this.#bound.add(launch)
  }

  /**
   * K's `copy` step (K-FI-NH10, NH10 exposed, END-COPY-OWNER): a whole byte copy of a stopped home's folder into a new
   * marked home on the manifest's `copy` port. Everything is copied unchanged, the database and its WAL, the enrollment
   * reference, project and cache included, except two rewrites: the service config's port, password and database path
   * (the copy's own, as `newHome` writes them), and the model address (`rewriteConfig`, the labelled fixture deviation:
   * neither K nor N reads it). `tmp` and `work` start empty. The inherited sessions keep their stored directories; no
   * database is edited. Every file is hashed on both sides, so the record shows nothing else changed. The fixture vault
   * stays where it is, outside every home: the copied reference names the same one.
   */
  async copy(source: Home, name: string, rewriteConfig: (config: unknown) => unknown, secrets: readonly string[] = [],
      /**
       * CP-ocp-114 §14.21 H-NO-TEST-HOME's nested copy: `within` the source's own home folder (never elsewhere), on the
       * manifest's `b` port when the run has no B home. Default: beside the source, on the copy port.
       */
      options?: { readonly within?: Home; readonly port?: "copy" | "b" }) {
    if (options?.within !== undefined && (options.within !== source || this.#aliases.has(source)))
      throw new Error("A nested copy goes only inside its own real source home")
    const port = options?.port === "b" ? this.run.ports.b : this.run.ports.copy
    if (!this.#homes.has(source) || source.s74Project || port === undefined || [...this.#homes].some((home) => home.port === port))
      throw new Error("A copy needs a home created here and the manifest's unassigned copy port")
    await this.assertStopped(source)
    if (this.#children.some((child) => child.home === source && this.#unretiredCrashes.has(child)))
      throw new Error("A copy waits for the source's exact crash registration to be retired")
    await verifyHome(this.run, source)
    const roots = homeRoots(options?.within ? source.roots.home : this.run.root, name)
    if (await entry(roots.home)) throw new Error("The copy's folder already exists")
    if (beneath(roots.home, this.run.vault) || beneath(source.roots.home, this.run.vault))
      throw new Error("The fixture vault must stay outside every home")
    const startedAt = Date.now()
    const empty = new Set([source.roots.tmp, source.roots.work])
    const rewritten = new Set([source.serviceConfig, source.configuration])
    const files: { path: string; size: number; source: string; copy: string }[] = []
    // A stopped native process leaves its own empty folders in tmp (observed: tmp/opencode). Those carry no state;
    // any file or link there does. The copy starts with both folders empty and records what it left out.
    const leftOut: string[] = []
    const emptyTree = async (dir: string): Promise<void> => {
      for (const item of await readdir(dir, { withFileTypes: true })) {
        const there = path.join(dir, item.name)
        const info = await lstat(there)
        if (!info.isDirectory() || info.isSymbolicLink())
          throw new Error("A copy expects the stopped source's tmp and work folders to hold no files")
        leftOut.push(path.relative(source.roots.home, there))
        await emptyTree(there)
      }
    }
    const walk = async (from: string, to: string) => {
      await mkdir(to, { mode: 0o700 })
      if (empty.has(from)) {
        await emptyTree(from)
        return
      }
      for (const item of await readdir(from, { withFileTypes: true })) {
        const there = path.join(from, item.name)
        const here = path.join(to, item.name)
        // A nested copy's own folder, made inside the source a moment ago, is never part of what it copies.
        if (there === roots.home) continue
        const info = await lstat(there)
        if (info.isSymbolicLink()) throw new Error("A fixture home holds no links; refusing to copy one")
        if (info.isDirectory()) {
          await walk(there, here)
          continue
        }
        if (!info.isFile() || info.nlink !== 1) throw new Error("A fixture home holds only ordinary single-link files")
        if (rewritten.has(there)) continue
        const bytes = await readFile(there)
        await writeFile(here, bytes, { flag: "wx", mode: info.mode & 0o777 })
        files.push({
          path: path.relative(source.roots.home, there),
          size: bytes.length,
          source: createHash("sha256").update(bytes).digest("hex"),
          copy: await hashFile(here),
        })
      }
    }
    await walk(source.roots.home, roots.home)
    if (files.some((file) => file.source !== file.copy)) throw new Error("A copied file differs from its source")
    const { ServiceConfig } = await import("../../../../../cli/src/services/service-config")
    const filename = ServiceConfig.filename(this.run.channel)
    const serviceConfig = path.join(roots.config, filename)
    const configuration = path.join(roots.config, "opencode.json")
    const password = randomBytes(32).toString("base64url")
    this.#passwords.add(password)
    const savedService = object(JSON.parse(await readFile(source.serviceConfig, "utf8")))
    const service = { hostname: "127.0.0.1", port, password, env: { OPENCODE_DB: roots.database } }
    if (JSON.stringify(Object.keys(savedService)) !== JSON.stringify(Object.keys(service)) || savedService.hostname !== service.hostname)
      throw new Error("The source's service config is not the fixture's exact shape")
    await writeNew(serviceConfig, service)
    const savedConfig: unknown = JSON.parse(await readFile(source.configuration, "utf8"))
    const config = rewriteConfig(savedConfig)
    await writeNew(configuration, config)
    // What landed on disk, re-read: exactly the intended documents, differing from the source's only where allowed.
    const writtenService: unknown = JSON.parse(await readFile(serviceConfig, "utf8"))
    const writtenConfig: unknown = JSON.parse(await readFile(configuration, "utf8"))
    const serviceChanged = jsonChanges(savedService, writtenService).sort()
    const configChanged = jsonChanges(savedConfig, writtenConfig).sort()
    if (!isDeepStrictEqual(writtenService, service) || !isDeepStrictEqual(writtenConfig, config) ||
      serviceChanged.join() !== copyRewrites.serviceConfig.join() || configChanged.join() !== copyRewrites.configuration.join())
      throw new Error("The copy's rewritten documents differ from their source's beyond the labelled deviation")
    const hidden = [...secrets, password, typeof savedService.password === "string" ? savedService.password : ""].filter(Boolean)
    const offProject = source.offProject && path.join(roots.project, path.relative(source.roots.project, source.offProject))
    const home: Home = Object.freeze({
      name,
      roots: Object.freeze(roots),
      env: Object.freeze({ ...homeEnv(this.run, roots), ...(offProject ? { OPENCODE_CONFIG_PROJECT_DISABLE: "0" } : {}) }),
      origin: `http://127.0.0.1:${port}`,
      port,
      password,
      registration: path.join(roots.state, filename),
      serviceConfig,
      configuration,
      reference: path.join(roots.state, "interlink-peer.json"),
      offProject,
    })
    this.#homes.add(home)
    await this.#remember(home)
    await verifyHome(this.run, home)
    const record = {
      source: source.name,
      copy: name,
      startedAt,
      endedAt: Date.now(),
      files,
      rewritten: {
        serviceConfig: { path: path.relative(roots.home, serviceConfig), changed: serviceChanged,
          source: redactedDigest(savedService, hidden), copy: redactedDigest(writtenService, hidden) },
        configuration: { path: path.relative(roots.home, configuration), changed: configChanged,
          source: redactedDigest(savedConfig, hidden), copy: redactedDigest(writtenConfig, hidden) },
      },
      emptied: [path.relative(source.roots.home, source.roots.tmp), path.relative(source.roots.home, source.roots.work)],
      emptyFoldersLeftOut: leftOut.sort(),
      vault: { path: this.run.vault, outsideBoth: true },
    }
    await writeNew(path.join(this.run.privateDir, `copy-${name}.json`), record)
    return { home, record }
  }

  // The caller needn't collect passwords piecemeal or guess which homes ever started.
  passwords() {
    return [...this.#passwords].map((bytes) => ({ kind: "text" as const, bytes }))
  }

  /** `created`: told synchronously of the child the moment it exists, so a caller can join it whatever happens next. */
  async #spawn(home: Home, launch: Launch, created?: (child: Owned) => void) {
    const { argv, entry: expectedEntry, ipc, begin, build } = launch
    if (this.#closing) throw new Error("Refused: this controller is tearing down; no new child")
    if (!this.#homes.has(home)) throw new Error("Home was not created by this controller")
    await this.#verify(home)
    // A pre-K launch is the plain managed start only: no IPC, no pre-effect hook, its own verified source.
    if (build !== undefined && (ipc || begin)) throw new Error("A pre-K launch takes no fixture IPC or hook")
    const peer = path.join(this.run.build, "packages", "cli", "script", "interlink-peer.ts")
    if ((launch.operands || path.relative(peer, expectedEntry) === "") && !this.#bound.delete(launch))
      throw new Error("A helper launch must have its operands bound before it spawns")
    if (argv[0] !== this.run.bun || !argv.includes(expectedEntry) || !beneath(sourceOf(this.run, build), expectedEntry))
      throw new Error("Spawn does not name the exact prepared entry and runtime")
    await canonical(expectedEntry, "file")
    const env = launch.shape === "launcher" ? await this.#launcherEnv(home, launch) : { ...home.env }
    const stem = path.join(this.run.privateDir, `${home.name}-${randomUUID()}`)
    const log = { stdout: `${stem}.stdout`, stderr: `${stem}.stderr` }
    const stdout = await open(log.stdout, "wx", 0o600)
    try {
      const stderr = await open(log.stderr, "wx", 0o600)
      try {
        // No await separates this check from the spawn and the push below: close() either sees this child or it
        // was never created.
        if (this.#closing) throw new Error("Refused: this controller is tearing down; no new child")
        const startedAt = Date.now()
        const child = Bun.spawn(argv, {
          env,
          cwd: home.roots.project,
          // No window of its own, whatever console this controller has (a hidden or detached caller included).
          windowsHide: true,
          stdin: "ignore",
          stdout: stdout.fd,
          stderr: stderr.fd,
          ...(ipc ? { ipc } : {}),
        })
        const owned: Owned = { process: child, home, log, startedAt }
        this.#children.push(owned)
        created?.(owned)
        const settled = await classifyBirthRead(readBirth(child.pid, this.run.systemRoot), child)
        const birth = settled.birth
        if (!birth) {
          owned.birthFailure = "unavailable"
          owned.exitAtFailure = settled.exitAtFailure
        } else if (
          birth.parent !== process.pid ||
          !namesEntry(birth, expectedEntry) ||
          !(await runToken(birth, this.run.id))
        )
          owned.birthFailure = "mismatch"
        else owned.birth = birth
        await writeNew(`${stem}.json`, {
          pid: child.pid,
          birth: owned.birth,
          birthFailure: owned.birthFailure,
          exitAtFailure: owned.exitAtFailure ?? null,
          build: build === undefined ? { name: "under test", pin: this.run.pin } : { name: build, pin: this.run.prek?.pin },
          expectedEntry,
          argv,
          roots: home.roots,
          origin: home.origin,
          ...(launch.shape ? { shape: launch.shape, profile: env.HOME, testHome: "OPENCODE_TEST_HOME" in env ? "set" : "absent" } : {}),
        })
        if (begin) {
          if (!owned.birth) throw new Error(`Pre-effect child witness ${owned.birthFailure ?? "unavailable"}`)
          await begin(owned, () => {
            if (this.#closing) throw new Error("Refused: this controller is tearing down; no plan is delivered")
          })
        }
        return owned
      } finally {
        await stderr.close()
      }
    } finally {
      await stdout.close()
    }
  }

  async start(home: Home, launch?: Launch) {
    return this.ready(home, await this.launch(home, launch))
  }

  /**
   * The managed launch alone, for a boot whose plan holds a cut before the service can answer (`n.lease.acquired`):
   * the caller releases that cut, then proves the same exact child ready with `ready`.
   */
  async launch(home: Home, launch?: Launch) {
    // This does not adopt a registration, even when it is in a fixture. A case must establish its own stopped/restart state.
    if (!this.#homes.has(home)) throw new Error("Home was not created by this controller")
    if (this.#live(home) || (await entry(this.#real(home).registration)))
      throw new Error("No fresh managed launch: a child or exact registration remains")
    this.#recentBoot.delete(home)
    await available(home.port)
    const child = await this.#spawn(home, launch ?? this.#managedStart())
    this.#recentBoot.set(home, child)
    return child
  }

  /** The ordinary managed CLI start (`serve --service`) of the build under test. */
  #managedStart(): Launch {
    const script = "src/index.ts"
    return {
      argv: cliArgv(this.run, script, ["serve", "--service"]),
      entry: path.join(this.run.build, "packages", "cli", script),
    }
  }

  /** The ordinary managed CLI start in the ACF launcher's environment shape (CP-ocp-114 §14.21 H-NO-TEST-HOME). */
  launcherStart(): Launch {
    return { ...this.#managedStart(), shape: "launcher" }
  }

  #profileMade: Promise<{ readonly profile: string; readonly folders: readonly (readonly [string, Identity])[] }> | undefined
  /**
   * The run's own user profile for launcher-shaped starts: a plain folder in the run root, beside every home and the
   * vault, with the two Windows application-data folders a profile has, made once and never a real user's profile. Every
   * use re-proves each of the three: canonical (no linked component), and still the very folder object made then.
   */
  async #profile() {
    const made = await (this.#profileMade ??= (async () => {
      const profile = profileFolder(this.run)
      if (await entry(profile)) throw new Error("The run's profile folder already exists")
      await mkdir(profile, { mode: 0o700 })
      for (const part of [["AppData"], ["AppData", "Roaming"], ["AppData", "Local"]])
        await mkdir(path.join(profile, ...part), { mode: 0o700 })
      const folders = [[], ["AppData", "Roaming"], ["AppData", "Local"]].map((part) => path.join(profile, ...part))
      return { profile, folders: await Promise.all(folders.map(async (folder) => [folder, await identityOf(folder)] as const)) }
    })())
    for (const [folder, known] of made.folders) {
      const now = (await canonical(folder, "folder")) === folder ? await identityOf(folder) : undefined
      if (!now || now.dev !== known.dev || now.ino !== known.ino) throw new Error("The run's profile is no longer its own plain folder")
    }
    return made.profile
  }

  /** The run's launcher-shape profile, as a launcher-shaped start receives it (made on first use, re-proved on each). */
  launcherProfile() {
    return this.#profile()
  }

  /** A launcher-shaped start's environment, checked against that shape before any child can have it. */
  async #launcherEnv(home: Home, launch: Launch) {
    if (launch.operands || launch.build !== undefined || this.#aliases.has(home))
      throw new Error("Only a service start of a real home takes the launcher's shape")
    const profile = await this.#profile()
    const env = launcherEnv(home.env, home.roots.home, profile)
    const problems = launcherShapeProblems(env, { home: home.roots.home, vault: this.run.vault, profile })
    if (problems.length) throw new Error(`The launcher-shaped environment is wrong: ${problems.join("; ")}`)
    return env
  }

  /**
   * N's H-LEASE-HANG and H-OFFLINE-ACTS: a second owned process for the same home (an enrolled start by default, or a
   * stopped-home helper) while the home's one live child is its latest launch, unbound and unregistered: a start held
   * at its lease cut. It is spawned and witnessed like every child and awaited within `boundMs`; it never acts on,
   * adopts or replaces the held child.
   */
  async contend(held: Owned, launch: Launch | undefined, boundMs: number) {
    const home = held.home
    if (!this.#children.includes(held) || this.#recentBoot.get(home) !== held || held.binding !== undefined ||
        !held.birth || !alive(held) || this.#children.some((child) => child !== held && child.home === home && alive(child)) ||
        (await entry(home.registration)))
      throw new Error("A contender needs the home's one live, unbound and unregistered latest launch")
    if (launch) await this.#bind(launch)
    // The controller's own monotonic span, from asking for the spawn to seeing the exit: end-to-end, so it includes
    // process start, preparation, IPC and observation latency, and is no measure of the product's one lease window.
    const from = performance.now()
    const child = await this.#spawn(home, launch ?? this.#managedStart())
    const code = await deadline(child.process.exited, boundMs)
    const endToEndMs = performance.now() - from
    const exitedAt = Date.now()
    if (code === undefined) throw new Error("The contender did not exit within its bound")
    return { child, exitedAt, endToEndMs, ...(await this.#finished(child, code)) }
  }

  /**
   * CP-ocp-114 §14.21 H-NO-TEST-HOME's guard-busy row (b): an enrolled start of a stopped home, launched like any start,
   * expected to end on its own (the lease deadline's exit 75) while another owned process holds the home's lease. It is
   * awaited within `boundMs`, with the controller's own monotonic span from asking for the spawn to seeing the exit.
   */
  async startToExit(home: Home, launch: Launch, boundMs: number) {
    const from = performance.now()
    const child = await this.launch(home, launch)
    const code = await deadline(child.process.exited, boundMs)
    const endToEndMs = performance.now() - from
    if (code === undefined) throw new Error("The start did not exit within its bound")
    return { child, endToEndMs, ...(await this.#finished(child, code)) }
  }

  /**
   * K's downgrade boot: the pre-K source's ordinary managed start (`serve --service`) on this home's own roots, port,
   * password and database, the way K's §15.1 boot ran it. The same registration and authenticated ready checks apply.
   */
  preK(home: Home): Launch {
    if (!this.#homes.has(home)) throw new Error("Home was not created by this controller")
    const script = "src/index.ts"
    return {
      argv: cliArgv(this.run, script, ["serve", "--service"], "pre-K"),
      entry: path.join(sourceOf(this.run, "pre-K"), "packages", "cli", script),
      build: "pre-K",
    }
  }

  /** The exact launched child's registration and authenticated readiness; once per launch. */
  async ready(home: Home, child: Owned) {
    if (child.home !== home || this.#recentBoot.get(home) !== child || child.binding !== undefined)
      throw new Error("Readiness must name this home's latest unbound launch")
    child.binding = await until(
      async () => {
        if (!alive(child)) throw new Error("Managed child exited before readiness; see private logs")
        if (!child.birth) throw new Error(`Managed child's creation witness ${child.birthFailure ?? "unavailable"}`)
        const real = this.#real(home)
        const seen = await readRegistration(real.registration)
        if (seen === undefined) return
        if (!matchesRegistration(seen, child.process.pid, home.origin, home.password))
          throw new Error("Registration is not from the created child")
        const response = await request(real, "/api/info").catch(() => undefined)
        if (!response?.ok) return
        const info = object(await response.json())
        const locations = object(info.paths)
        // Native canonicalizes its temporary root, so an alias start reports the real home's spelling.
        if (
          info.pid !== child.process.pid ||
          !Array.isArray(info.urls) ||
          !info.urls.includes(home.origin) ||
          ![home, real].some((named) => path.relative(path.join(named.roots.tmp, "opencode"), String(locations.tmp)) === "")
        )
          throw new Error("Authenticated native ready check selected a different fixture")
        if (!sameBirth(child.birth, await readBirth(child.process.pid, this.run.systemRoot)))
          throw new Error("Birth changed before native ready")
        await canonicalDatabase(real.roots.database)
        return seen
      },
      45_000,
      "created child registration and authenticated readiness",
    )
    return child
  }

  async helper(home: Home, launch: Launch) {
    await this.assertStopped(home)
    await this.#bind(launch)
    const child = await this.#spawn(home, launch)
    const code = await deadline(child.process.exited, 40_000)
    if (code === undefined) throw new Error("Stopped-home helper did not exit within its bound")
    return this.#finished(child, code)
  }

  async #finished(child: Owned, code: number) {
    return {
      code, stdout: await Bun.file(child.log.stdout).text(), stderr: await Bun.file(child.log.stderr).text(),
      witness: witnessOf(child),
    }
  }

  /**
   * N's H-OFFLINE-ACTS race: several stopped-home helpers for one stopped home, spawned together after one stopped-home
   * check (each later one would otherwise meet the first as a live child), each awaited within the helper bound. Every
   * admission is joined, failed or not, and so is every child created, so a sibling's failure never returns while
   * another is still between spawn and readiness (its birth wait, or the plan `begin` delivers).
   */
  async helpers(home: Home, launches: readonly Launch[]) {
    await this.assertStopped(home)
    // Every launch is bound while the target is still stopped, before the first sibling exists.
    for (const launch of launches) await this.#bind(launch)
    const created: Owned[] = []
    const admitted = await Promise.allSettled(launches.map((launch) => this.#spawn(home, launch, (child) => created.push(child))))
    const exits = new Map(await Promise.all(created.map(async (child) => [child, await deadline(child.process.exited, 40_000)] as const)))
    const refused = admitted.find((item) => item.status === "rejected")
    if (refused) throw refused.reason
    if ([...exits.values()].some((code) => code === undefined)) throw new Error("Stopped-home helper did not exit within its bound")
    return Promise.all(admitted.map((item) => {
      if (item.status !== "fulfilled") throw new Error("Unreachable: a refused admission was rethrown")
      return this.#finished(item.value, exits.get(item.value)!)
    }))
  }

  async proveStoppedBoot(child: Owned) {
    if (this.#recentBoot.get(child.home) !== child || !child.binding || !child.birth || child.intendedCrash ||
        child.process.exitCode !== 0 || child.process.signalCode !== null)
      throw new Error("Expected the latest exact, cleanly stopped managed fixture")
    await this.assertStopped(child.home)
    return child.startedAt
  }

  /** Only after our own intentional kill has exited. Leave the exact original home and database intact. */
  async retireCrashRegistration(child: Owned) {
    const { home, birth, binding } = child
    if (this.#recentBoot.get(home) !== child || !this.#unretiredCrashes.has(child) || !binding || !birth ||
        birth.pid !== child.process.pid || binding.pid !== birth.pid || alive(child) ||
        this.#children.some((other) => other.home === home && alive(other)))
      throw new Error("Crash retirement requires the latest exact killed, bound and exited fixture")
    if (this.#open.some((item) => (item.kind === "registration-variant" || item.kind === "registration-plant") && item.home === home))
      throw new Error("Crash retirement waits for the row's registration fixtures to be restored")
    const exit = await child.process.exited
    const signal = child.process.signalCode
    if (exit === 0 && signal === null) throw new Error("No proved abnormal fixture exit")
    await verifyHome(this.run, home)
    const database = await canonical(home.roots.database, "file")
    if (await readBirth(birth.pid, this.run.systemRoot)) throw new Error("Killed fixture PID is still occupied; registration retained")
    await available(home.port)
    // A witnessed crash (the present-but-dead row): the name must hold the very object witnessed, in the very folder,
    // and the PID must answer "no such process"; a replacement, even byte-identical, or a missing file is held.
    const witness = this.#crashRegistrations.get(child)
    if (witness) {
      if (!processGone(birth.pid)) throw new Error("The killed fixture's PID is not proved free; registration retained")
      await requireFolder(home.roots.state, witness.parent)
      if (!sameObject(await objectAt(home.registration), witness.original))
        throw new Error("The witnessed crash registration is not at its name as the same object; held")
    }
    const registration = crashRegistrationDisposition(await readRegistration(home.registration), binding)
    if (registration === "removed") await unlink(home.registration)
    await this.assertStopped(home)
    this.#unretiredCrashes.delete(child)
    this.#crashRegistrations.delete(child)
    return { pid: birth.pid, born: birth.born, registration, registrationID: binding.id, exit, signal, database, at: Date.now() }
  }

  /** A live fixture's distinct programmatic auxiliary child; never used to run a stopped-home helper. */
  async auxiliary(anchor: Owned, launch: Launch) {
    const entry = path.join(this.run.build, "packages", "cli", "script", "interlink-homes-child.ts")
    const binding = anchor.binding
    const birth = anchor.birth
    if (!this.#children.includes(anchor) || !binding || !birth || !alive(anchor) || launch.entry !== entry || !launch.begin || !launch.ipc ||
        launch.shape !== undefined)
      throw new Error("Auxiliary child requires an owned, live and bound fixture and its test entry")
    const current = await readBirth(birth.pid, this.run.systemRoot)
    const registered = await readRegistration(anchor.home.registration)
    if (!current || !sameBirth(birth, current) || !(await runToken(current, this.run.id)) ||
        !matchesRegistration(registered, binding.pid, binding.url, anchor.home.password) || registered.id !== binding.id)
      throw new Error("Auxiliary fixture lost its exact live anchor")
    const child = await this.#spawn(anchor.home, launch)
    this.#auxiliary.add(child)
    return child
  }

  /**
   * Check 1's control alone: the registry guard holder with every fixture home stopped. It runs on the exact stopped
   * anchor home's roots (the shared fixture vault is beside it) and is joined like any auxiliary; it starts no service.
   */
  async stoppedAuxiliary(anchor: Home, launch: Launch) {
    const entry = path.join(this.run.build, "packages", "cli", "script", "interlink-homes-child.ts")
    if (!this.#homes.has(anchor) || launch.entry !== entry || !launch.begin || !launch.ipc || launch.shape !== undefined)
      throw new Error("Stopped auxiliary requires a home created here and the test entry")
    for (const home of this.#homes) await this.assertStopped(home)
    if (this.#children.some((child) => alive(child))) throw new Error("Stopped auxiliary requires no live fixture child")
    const child = await this.#spawn(anchor, launch)
    this.#auxiliary.add(child)
    return child
  }

  async joinAuxiliary(child: Owned) {
    if (!this.#auxiliary.has(child)) throw new Error("Not an auxiliary fixture child")
    if ((await deadline(child.process.exited, 8_000)) !== 0 || child.process.signalCode !== null)
      throw new Error("Auxiliary fixture did not exit cleanly; see private logs")
  }

  /** The stopped snapshot lane is not available to an arbitrary path or to a live fixture. */
  async offlineDatabase(home: Home) {
    await this.assertStopped(home)
    await this.#verify(home)
    return canonicalDatabase(this.#real(home).roots.database)
  }

  /**
   * N's DB-path sanity case: give a stopped home's existing database exactly one second name, beside it, owned by this
   * run. The product refuses that shape (`network/store.ts` `databaseProblem`); this binding accepts only it. Journaled
   * before the link exists; if anything here fails, exactly that link is removed again, or held for `close`.
   */
  async nameDatabase(home: Home) {
    await this.assertStopped(home)
    await verifyHome(this.run, home)
    const database = await canonical(home.roots.database, "file")
    const second = path.join(path.dirname(database), "Fixture-second.db")
    if (await entry(second)) throw new Error("The database's second name already exists")
    const change = await this.#plan<Extract<Change, { kind: "second-name" }>>({ kind: "second-name", home, database, second })
    try {
      await link(database, second)
      change.made = true
      await registerSecondName(database, second)
      await canonicalDatabase(database)
    } catch (error) {
      // Undone now if it can be; otherwise it stays open, and `close` undoes or reports it.
      await this.#settle(change).catch(() => undefined)
      throw error
    }
    await this.#journal(change, "made")
    return second
  }

  /**
   * Remove exactly that one owned second name again; the database keeps its one name. Only once no child of this
   * controller is alive: a helper running in another home's environment can use this database while its home looks
   * stopped, and so can a native writer whose stop did not complete. Otherwise it stays for `close`.
   */
  async unnameDatabase(home: Home) {
    const change = this.#open.find((item) => item.kind === "second-name" && item.home === home)
    if (!change) throw new Error("No owned second name to remove")
    await this.#settle(change)
    return canonical(home.roots.database, "file")
  }

  /** Record a fixture filesystem change before its effect: in memory for its undo, and in the run's private journal. */
  async #plan<C extends Change>(change: Omit<C, "seq" | "made">) {
    const planned = { ...change, seq: this.#open.length + this.#settled++ + 1, made: false } as unknown as C
    this.#open.push(planned)
    await this.#journal(planned, "planned")
    return planned
  }

  async #journal(change: Change, phase: "planned" | "made" | "undone" | "held", detail?: string) {
    await appendFile(path.join(this.run.privateDir, "fixture-changes.jsonl"),
      `${JSON.stringify({ seq: change.seq, kind: change.kind, phase, paths: changePaths(change), at: Date.now(), ...(detail ? { detail } : {}) })}\n`)
  }

  /**
   * Undo one journaled change exactly, once no child of this controller is alive: the one link it made, the alias link
   * it made (never its target), or the renamed folder object back to its first name with its original service config.
   * Anything not as the change left it is never forced, deleted or overwritten: the change stays open and is reported.
   */
  async #settle(change: Change) {
    if (this.#children.some((child) => alive(child)))
      throw new Error("A child of this controller is still alive, so the fixture change is held")
    if (change.kind === "second-name") {
      if (change.made && (await entry(change.second))) {
        // Exactly the name this change made: still a name of the database's own file object.
        const [x, y] = await Promise.all([lstat(change.database, { bigint: true }), lstat(change.second, { bigint: true })])
        if (!y.isFile() || x.dev !== y.dev || x.ino !== y.ino)
          throw new Error("The second name is no longer a link to the database's own file")
        await unlink(change.second)
      }
      if (secondName(change.database) === change.second) releaseSecondName(change.database)
    } else if (change.kind === "alias") {
      if (change.made && (await entry(change.alias.roots.home))) {
        if (!(await lstat(change.alias.roots.home)).isSymbolicLink() ||
            (await realpath(change.alias.roots.home)) !== change.target.roots.home)
          throw new Error("The alias no longer names its home")
        // Only the link: `rmdir` removes a junction itself on Windows, `unlink` a symlink on Linux.
        await (process.platform === "win32" ? rmdir(change.alias.roots.home) : unlink(change.alias.roots.home))
      }
      this.#aliases.delete(change.alias)
      this.#homes.delete(change.alias)
    } else if (change.kind === "entries") {
      // Newest first, each exactly as made. Its parent must still be the plain, link-free folder it was made in (so the
      // name cannot lead elsewhere), and the name must still hold the very object made there: the link, still resolving
      // where it did, or the plain folder, which `rmdir` never removes while it holds anything. A replacement, a
      // redirected parent or a missing proof is held. Progress is kept, so `close` resumes where this stopped.
      for (; change.done > 0; change.done--) {
        const item = change.entries[change.done - 1]!
        const proof = change.proofs[change.done - 1]
        const parent = path.dirname(item.path)
        if ((await canonical(parent, "folder").catch(() => undefined)) !== parent)
          throw new Error("A fixture entry's parent is no longer the plain folder it was made in")
        if (!(await entry(item.path))) continue
        if (!proof) throw new Error("A fixture entry was made but never proved")
        const now = await lstat(item.path, { bigint: true })
        if (now.dev !== proof.dev || now.ino !== proof.ino) throw new Error("A fixture entry's name now holds another object")
        if (item.link !== undefined) {
          if (!now.isSymbolicLink() || (await realpath(item.path)) !== proof.resolved)
            throw new Error("A fixture link no longer names its folder")
          await (process.platform === "win32" ? rmdir(item.path) : unlink(item.path))
        } else {
          if (now.isSymbolicLink() || !now.isDirectory()) throw new Error("A fixture folder is no longer a plain folder")
          await rmdir(item.path)
        }
      }
    } else if (change.kind === "registration-variant") await undoVariant(change.change)
    else if (change.kind === "registration-plant") await unplantFile(change.change)
    else if (change.kind === "root-rename") await this.#unrenameRoot(change)
    else await this.#unrename(change)
    this.#open.splice(this.#open.indexOf(change), 1)
    await this.#journal(change, "undone")
  }

  /** A rename's saved config, recorded before its effect: the canonical one-link file, its object and its bytes. */
  async #saved(home: Home, written: string): Promise<SavedConfig> {
    await canonical(home.serviceConfig, "file")
    const object = await identityOf(home.serviceConfig)
    return { original: await this.#ownedConfig(home.serviceConfig, object, async (_, bytes) => bytes), written, object }
  }

  /** Whether `place` holds the home's own folder object under exactly that on-disk name. */
  async #holds(place: string | undefined, known: Identity) {
    if (place === undefined || !(await entry(place))) return false
    const info = await lstat(place, { bigint: true })
    return !info.isSymbolicLink() && info.dev === known.dev && info.ino === known.ino && (await realpath(place)) === place
  }

  /**
   * Whether the name `to` is free for the folder now at `from`: absent, or (a case-only change on a case-insensitive
   * folder) the very same object still named `from` on disk. A distinct object there, a case twin in a case-sensitive
   * folder included, is never replaced.
   */
  async #slot(from: string, to: string, known: Identity) {
    if (!(await entry(to))) return false
    const info = await lstat(to, { bigint: true })
    if (info.isSymbolicLink() || info.dev !== known.dev || info.ino !== known.ino || (await realpath(to)) !== from)
      throw new Error("The new home name is not free")
    return true
  }

  /**
   * A rename's saved service config, reached only as the very file object the rename recorded: its path canonical (no
   * linked component, a plain file with one link), then opened, and the open file proved that object with one link
   * before its bytes are read, so `use` reads and writes exactly it. A second name, a link or a same-byte file reached
   * through another name is refused here, before any read through it or any write.
   */
  async #ownedConfig<T>(file: string, known: Identity, use: (handle: FileHandle, bytes: string) => Promise<T>) {
    await canonical(file, "file")
    const handle = await open(file, process.platform === "win32" ? "r+" : constants.O_RDWR | constants.O_NOFOLLOW)
    try {
      const info = await handle.stat({ bigint: true })
      if (!info.isFile() || info.nlink !== 1n || info.dev !== known.dev || info.ino !== known.ino)
        throw new Error("The saved service config is no longer the rename's own one-link file")
      return await use(handle, await handle.readFile("utf8"))
    } finally {
      await handle.close()
    }
  }

  /**
   * Rewrite a rename's saved service config from `from` to `to` through its proved object (`#ownedConfig`). Already `to`
   * is done (a retry after an interruption); any other bytes are held with no write.
   */
  async #rewriteConfig(file: string, config: SavedConfig, from: string, to: string) {
    await this.#ownedConfig(file, config.object, async (handle, bytes) => {
      if (bytes === to) return
      if (bytes !== from) throw new Error("The saved service config is not what the rename wrote")
      const written = Buffer.from(to, "utf8")
      await handle.truncate(0)
      await handle.write(written, 0, written.length, 0)
      await handle.sync()
    })
  }

  /** The saved config's bytes, through its proved object, when they are the rename's own (written or original). */
  async #savedConfig(file: string, config: SavedConfig, held: string) {
    const bytes = await this.#ownedConfig(file, config.object, async (_, read) => read)
    if (bytes !== config.written && bytes !== config.original) throw new Error(held)
    return bytes
  }

  async #unrename(change: Extract<Change, { kind: "rename" }>) {
    const known = this.#identities.get(change.to) ?? this.#identities.get(change.from)
    if (!known) throw new Error("No recorded folder object for the renamed home")
    const first = change.from.roots.home
    // Before any effect, every object the undo will touch is re-proved: the run root the names are in, the moved folder
    // at one journaled name, and the saved config at that folder's current name. Anything unexpected is held as it is.
    if (!(await this.#holds(this.run.root, change.parent))) throw new Error("The run root is no longer the folder the home was renamed in")
    const at = await (async () => {
      for (const place of [change.to.roots.home, change.through, change.restoring, first])
        if (await this.#holds(place, known)) return place
    })()
    if (!at) throw new Error("The renamed folder is not at any name its journal gives")
    await this.#savedConfig(path.join(at, path.relative(first, change.from.serviceConfig)), change.config,
      "The renamed home's service config is not what the rename wrote")
    if (at !== first) {
      const through = (await this.#slot(at, first, known)) ? path.join(this.run.root, `${change.from.name}-restore-${randomUUID()}`) : undefined
      // A retry (or `close`'s report) must find the folder at this name if the second hop fails.
      if (through) change.restoring = through
      await this.#journal(change, "planned", `restore ${JSON.stringify({ from: at, through: through ?? null, to: first })}`)
      if (through) {
        await rename(at, through)
        await rename(through, first)
      } else await rename(at, first)
    }
    // Its original bytes again, only over exactly what the rename wrote, through the proved object again at the first
    // name: a retry after an interruption between the move back and this write starts here.
    await this.#rewriteConfig(change.from.serviceConfig, change.config, change.config.written, change.config.original)
    this.#homes.delete(change.to)
    this.#homes.add(change.from)
    this.#identities.delete(change.to)
    this.#identities.set(change.from, known)
    await verifyHome(this.run, change.from)
  }

  private async assertStopped(home: Home) {
    if (!this.#homes.has(home)) throw new Error("Home was not created by this controller")
    if (this.#live(home) || (await entry(this.#real(home).registration)))
      throw new Error("Stopped-home action refused: target not proved stopped")
  }

  /** The real home an alias names (N's C-4 alias start); any other home is its own. */
  #real(home: Home) {
    return this.#aliases.get(home) ?? home
  }

  /**
   * The `crashed-target` allowance's proof, for H-CRASH-RECOVERY's present-but-dead row only: `home` (never an alias) has
   * no live child; its latest boot is this controller's own intended kill, exited abnormally, bound to its
   * registration's PID, not yet retired, and its registration witnessed after the kill; the PID now answers "no such
   * process" to a no-signal query (any other answer refuses); and the registration name holds exactly what this
   * controller journaled there: the witnessed original, or the one open variant's own object. Scoped to that serial row:
   * it reserves nothing against a concurrent launch, which this row never makes while the allowance is in use.
   */
  async #provedCrashed(home: Home) {
    const child = this.#recentBoot.get(home)
    if (this.#aliases.has(home) || this.#live(home) || !child || !this.#unretiredCrashes.has(child) || !child.intendedCrash ||
        alive(child) || !child.birth || !child.binding || child.binding.pid !== child.birth.pid ||
        child.birth.pid !== child.process.pid || (child.process.exitCode === 0 && child.process.signalCode === null))
      throw new Error("A crashed-target helper needs this controller's own killed, exited latest boot of that home")
    const witness = this.#crashRegistrations.get(child)
    if (!witness) throw new Error("A crashed-target helper needs the crash's registration witnessed first")
    if (!processGone(child.birth.pid)) throw new Error("The killed fixture's PID is not proved free")
    await requireFolder(home.roots.state, witness.parent)
    const variant = this.#open.find((item): item is Extract<Change, { kind: "registration-variant" }> =>
      item.kind === "registration-variant" && item.home === home)
    const expected = variant ? (variant.change.stage === "made" ? variant.change.object : undefined) : witness.original
    if (!sameObject(await objectAt(home.registration), expected))
      throw new Error("The registration name holds an object this controller did not journal there")
  }

  /**
   * After this controller's own kill of `child` (`stop(child, "crash")`): its home's registration as the crash left it,
   * a plain one-link file whose record is the live binding's, proved by the handle it is read through. Recorded once, as
   * the object the present-but-dead row's journaled changes return to. Only its size and digest leave here.
   */
  async witnessCrashRegistration(child: Owned) {
    const { home, binding } = child
    if (this.#recentBoot.get(home) !== child || !this.#unretiredCrashes.has(child) || !binding || alive(child) ||
        this.#aliases.has(home) || this.#crashRegistrations.has(child))
      throw new Error("A crash registration is witnessed once, after this controller's own kill of the home's latest boot")
    const file = await canonical(home.registration, "file")
    const original = await objectAt(file)
    const parent = await objectAt(home.roots.state)
    if (original?.kind !== "file" || !("dev" in original) || parent?.kind !== "directory" || !("dev" in parent))
      throw new Error("The crash registration is not a plain file in a plain state folder")
    const bytes = await readProved(file, original)
    const record: unknown = JSON.parse(bytes.toString("utf8"))
    if (!matchesRegistration(record, binding.pid, binding.url, home.password) || record.id !== binding.id)
      throw new Error("The crash registration is not the one its live boot published")
    this.#crashRegistrations.set(child, { parent, original })
    return { size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }
  }

  #crashFixture(child: Owned, kind: "registration-variant" | "registration-plant") {
    const witness = this.#crashRegistrations.get(child)
    if (!witness || this.#recentBoot.get(child.home) !== child || !this.#unretiredCrashes.has(child))
      throw new Error("A registration fixture needs this controller's own witnessed, unretired crash")
    if (this.#open.some((item) => item.kind === kind && item.home === child.home))
      throw new Error("One registration fixture of a kind at a time")
    return witness
  }

  /** One unjudgeable variant in place of the crash's registration, journaled before its effect; undone by `restoreRegistration`. */
  async registrationVariant(child: Owned, variant: Variant) {
    await this.#provedCrashed(child.home)
    const witness = this.#crashFixture(child, "registration-variant")
    const change = await this.#plan<Extract<Change, { kind: "registration-variant" }>>({
      kind: "registration-variant", home: child.home,
      change: {
        folder: child.home.roots.state, name: path.basename(child.home.registration), stash: crashStash(child.home),
        parent: witness.parent, original: witness.original, variant, stage: "planned",
      },
    })
    try {
      await makeVariant(change.change)
      change.made = true
    } catch (error) {
      await this.#settle(change).catch(() => undefined)
      throw error
    }
    await this.#journal(change, "made")
    return change as object
  }

  /** Another channel's registration-shaped file beside the crash's, recording `pid`, created exclusively and journaled. */
  async plantRegistration(child: Owned, name: string, pid: number) {
    await this.#provedCrashed(child.home)
    const witness = this.#crashFixture(child, "registration-plant")
    if (!/^service-Fixture[A-Za-z0-9-]+\.json$/.test(name) || name === path.basename(child.home.registration) ||
        !Number.isInteger(pid) || pid <= 0)
      throw new Error("A planted registration is another fixture channel's name recording a positive PID")
    const change = await this.#plan<Extract<Change, { kind: "registration-plant" }>>({
      kind: "registration-plant", home: child.home, change: { folder: child.home.roots.state, name, parent: witness.parent },
    })
    try {
      await plantFile(change.change, Buffer.from(JSON.stringify({ url: "http://127.0.0.1:9", pid })))
      change.made = true
    } catch (error) {
      await this.#settle(change).catch(() => undefined)
      throw error
    }
    await this.#journal(change, "made")
    return change as object
  }

  /** Undo exactly one open registration fixture of this controller; one that cannot be is held and reported by `close`. */
  async restoreRegistration(handle: object) {
    const change = this.#open.find((item) => item === handle && (item.kind === "registration-variant" || item.kind === "registration-plant"))
    if (!change) throw new Error("Not an open registration fixture of this controller")
    await this.#settle(change)
  }

  /** Every open registration fixture of `home`, newest first (a row's cleanup); each held one stays for `close`. */
  async restoreRegistrations(home: Home) {
    const errors: string[] = []
    for (const change of this.#open.toReversed())
      if ((change.kind === "registration-variant" || change.kind === "registration-plant") && change.home === home)
        await this.#settle(change).catch((error: Error) => errors.push(error.message))
    if (errors.length) throw new Error(`Registration fixtures held: ${errors.join("; ")}`)
  }

  /** Whether any live child runs this home's folder: under its own name or any alias of it. */
  #live(home: Home) {
    const real = this.#real(home)
    return this.#children.some((child) => this.#real(child.home) === real && alive(child))
  }

  /** The tuple check; for an alias, that it still names its exact real home beside it, then that home's own check. */
  async #verify(home: Home) {
    const real = this.#aliases.get(home)
    if (real === undefined) return verifyHome(this.run, home)
    if (!(await lstat(home.roots.home)).isSymbolicLink() || (await realpath(home.roots.home)) !== real.roots.home ||
        path.dirname(home.roots.home) !== this.run.root)
      throw new Error("The alias no longer names its exact fixture home")
    return verifyHome(this.run, real)
  }

  /**
   * N's C-4 rename case: move a stopped home's whole folder to a new name in the run root, rewriting only the saved
   * database path to the new spelling, as an operator moving a home would. The new name is a new home here; the old one
   * is no longer usable. A case-only change on a case-insensitive folder, whose new name already resolves to this very
   * object, goes through a temporary name. Journaled before any effect; renaming back to the first name of an open
   * rename is that rename's exact undo and returns the original home.
   */
  async renameHome(home: Home, name: string) {
    if (!this.#homes.has(home) || this.#aliases.has(home) || [...this.#aliases.values()].includes(home) || home.s74Project)
      throw new Error("Only a home created here, with no alias, can be renamed")
    await this.assertStopped(home)
    const roots = homeRoots(this.run.root, name)
    const back = this.#open.find((item): item is Extract<Change, { kind: "rename" }> =>
      item.kind === "rename" && item.to === home && item.from.roots.home === roots.home)
    // The undo re-proves everything it touches itself, wherever an interrupted earlier undo left the folder.
    if (back) {
      await this.#settle(back)
      return back.from
    }
    await verifyHome(this.run, home)
    const known = this.#identities.get(home)
    if (!known || roots.home === home.roots.home) throw new Error("The new home name is not free")
    const through = (await this.#slot(home.roots.home, roots.home, known))
      ? path.join(this.run.root, `${home.name}-rename-${randomUUID()}`) : undefined
    const renamed = this.#named(home, name, roots)
    const service = { hostname: "127.0.0.1", port: home.port, password: home.password, env: { OPENCODE_DB: roots.database } }
    const config = await this.#saved(home, `${JSON.stringify(service, null, 2)}\n`)
    const parent = await identityOf(this.run.root)
    const change = await this.#plan<Extract<Change, { kind: "rename" }>>({ kind: "rename", from: home, to: renamed, through, config, parent })
    change.made = true
    if (through) {
      await rename(home.roots.home, through)
      await rename(through, roots.home)
    } else await rename(home.roots.home, roots.home)
    await this.#rewriteConfig(renamed.serviceConfig, config, config.original, config.written)
    this.#homes.delete(home)
    this.#homes.add(renamed)
    // The same folder object under its new name: what binds the home's helpers from here on.
    this.#identities.set(renamed, known)
    this.#identities.delete(home)
    if (!(await this.#holds(roots.home, known))) throw new Error("The renamed folder is not the home's own object")
    await verifyHome(this.run, renamed)
    await this.#journal(change, "made")
    return renamed
  }

  /**
   * N's C-4 alias start: a junction (Windows) or directory symlink (Linux) beside a stopped home, naming it. Launching
   * the returned alias home gives the start every root through the alias; files are still checked at the real home.
   * Journaled before the link exists; `unaliasHome` removes it, and `close` does if a case could not.
   */
  async aliasHome(target: Home, name: string) {
    if (!this.#homes.has(target) || this.#aliases.has(target)) throw new Error("Alias only a real home created here")
    await this.assertStopped(target)
    await verifyHome(this.run, target)
    const roots = homeRoots(this.run.root, name)
    if (await entry(roots.home)) throw new Error("The alias name is not free")
    const alias = this.#named(target, name, roots)
    const change = await this.#plan<Extract<Change, { kind: "alias" }>>({ kind: "alias", alias, target })
    await symlink(target.roots.home, roots.home, process.platform === "win32" ? "junction" : "dir")
    change.made = true
    this.#aliases.set(alias, target)
    this.#homes.add(alias)
    await this.#verify(alias)
    await this.#journal(change, "made")
    return alias
  }

  /**
   * CP-ocp-114 §14.21 H-NO-TEST-HOME's renamed data or state folder: move a stopped real home's base folder `<base>`
   * (the folder the launcher's XDG variable names, holding native's `opencode` folder) to `<base>-renamed` in the same
   * home, by object, and return the home as a start pointed at the new name sees it. A data rename rewrites only the saved
   * database path, as an operator would. One open root rename per home; journaled before any effect; `restoreRoot`
   * moves it back, and `close` does if a case could not.
   */
  async renameRoot(home: Home, base: "data" | "state") {
    if (!this.#homes.has(home) || this.#aliases.has(home) || [...this.#aliases.values()].includes(home) || home.s74Project ||
        this.#open.some((item) => (item.kind === "root-rename" || item.kind === "rename") && (item.to === home || item.from === home)))
      throw new Error("Only a real home created here, with no alias or open rename, can have a folder renamed")
    await this.assertStopped(home)
    await verifyHome(this.run, home)
    const from = path.join(home.roots.home, base)
    const to = `${from}-renamed`
    if ((await canonical(from, "folder")) !== from || (await entry(to))) throw new Error("The folder's new name is not free")
    const { dev, ino } = await lstat(from, { bigint: true })
    const root = path.join(to, "opencode")
    const roots: Roots = Object.freeze(base === "data"
      ? { ...home.roots, data: root, database: path.join(root, "Fixture.db") }
      : { ...home.roots, state: root })
    const renamed = this.#named(home, home.name, roots)
    const service = { hostname: "127.0.0.1", port: home.port, password: home.password, env: { OPENCODE_DB: roots.database } }
    const config = base === "data" ? await this.#saved(home, `${JSON.stringify(service, null, 2)}\n`) : undefined
    const parent = await identityOf(home.roots.home)
    const change = await this.#plan<Extract<Change, { kind: "root-rename" }>>({
      kind: "root-rename", from: home, to: renamed, base, object: { dev, ino }, parent, ...(config ? { config } : {}),
    })
    await rename(from, to)
    change.made = true
    if (config) await this.#rewriteConfig(renamed.serviceConfig, config, config.original, config.written)
    this.#homes.delete(home)
    this.#homes.add(renamed)
    // The home folder itself did not move: the same object binds its helpers.
    const known = this.#identities.get(home)
    if (known) this.#identities.set(renamed, known)
    this.#identities.delete(home)
    await verifyHome(this.run, renamed)
    await this.#journal(change, "made")
    return renamed
  }

  /** Move a renamed data or state folder back, once no child of this controller is alive; returns the original home. */
  async restoreRoot(renamed: Home) {
    const change = this.#open.find((item): item is Extract<Change, { kind: "root-rename" }> => item.kind === "root-rename" && item.to === renamed)
    if (!change) throw new Error("Not an open folder rename of this controller")
    await this.#settle(change)
    return change.from
  }

  /**
   * The renamed folder back to its first name. Before any effect: the home it was renamed in is still that plain folder
   * object at its name, the moved folder is the recorded object at one of its two names (plain, at exactly that name),
   * the first name is free, and the saved service config is the rename's own file holding what the rename wrote (or
   * still the original). Anything else is held where it is. A retry after the move back restores only the config.
   */
  async #unrenameRoot(change: Extract<Change, { kind: "root-rename" }>) {
    const from = path.join(change.from.roots.home, change.base)
    const to = `${from}-renamed`
    if (change.made) {
      if (!(await this.#holds(change.from.roots.home, change.parent)))
        throw new Error("The renamed folder's home is no longer the folder it was renamed in")
      const at = (await this.#holds(to, change.object)) ? to : (await this.#holds(from, change.object)) ? from : undefined
      if (!at) throw new Error("The renamed folder is at neither name")
      if (change.config)
        await this.#savedConfig(change.from.serviceConfig, change.config, "The saved service config is not what the folder rename wrote")
      if (at === to) {
        if (await entry(from)) throw new Error("The folder's first name is taken")
        await rename(to, from)
      }
      if (change.config) await this.#rewriteConfig(change.from.serviceConfig, change.config, change.config.written, change.config.original)
    }
    this.#homes.delete(change.to)
    this.#homes.add(change.from)
    const known = this.#identities.get(change.to)
    if (known) this.#identities.set(change.from, known)
    this.#identities.delete(change.to)
    await verifyHome(this.run, change.from)
  }

  /** Remove the alias link again (never its target), once no child of this controller is alive. */
  async unaliasHome(alias: Home) {
    const change = this.#open.find((item) => item.kind === "alias" && item.alias === alias)
    if (!change) throw new Error("Not an open alias of this controller")
    await this.#settle(change)
  }

  /**
   * N's native-folder shape rows: plain folders and links made inside a stopped real home, in order, each name free
   * beforehand, each link naming a plain folder inside that home: one that exists, or one an earlier entry of the same
   * call makes. Every link's folder is proved again just before the link is made. Journaled before the first exists;
   * `removeFixtureEntries` removes exactly them, and `close` does if a case could not. Returns the change's handle.
   */
  async fixtureEntries(home: Home, entries: readonly FixtureEntry[]) {
    if (!this.#homes.has(home) || this.#aliases.has(home)) throw new Error("Fixture entries go only in a real home created here")
    await this.assertStopped(home)
    await this.#identity(home)
    const real = await realpath(home.roots.home)
    const made = new Set<string>()
    /** A plain folder inside the real home, now. */
    const plainFolder = async (folder: string) => {
      const info = await entry(folder)
      return Boolean(info && info.isDirectory() && !info.isSymbolicLink() && beneath(real, await realpath(folder)))
    }
    for (const item of entries) {
      if (!path.isAbsolute(item.path) || path.normalize(item.path) !== item.path || !beneath(home.roots.home, item.path))
        throw new Error("A fixture entry must be a normalized path inside its home")
      if (await entry(item.path)) throw new Error("A fixture entry's name is not free")
      const parent = path.dirname(item.path)
      if (!made.has(parent) && (await canonical(parent, "folder")) !== parent)
        throw new Error("A fixture entry's parent is not a plain folder of its home")
      if (item.link !== undefined) {
        if (!beneath(home.roots.home, item.link) || (!made.has(item.link) && !(await plainFolder(item.link))))
          throw new Error("A fixture link must name a folder inside its home")
      } else made.add(item.path)
    }
    const change = await this.#plan<Extract<Change, { kind: "entries" }>>({
      kind: "entries", home, entries: [...entries], done: 0, proofs: [],
    })
    try {
      for (const item of entries) {
        if (item.link === undefined) await mkdir(item.path)
        else {
          if (!(await plainFolder(item.link))) throw new Error("A fixture link's folder is not a plain folder inside its home")
          await symlink(item.link, item.path, process.platform === "win32" ? "junction" : "dir")
        }
        change.done++
        change.made = true
        // What exactly was made: the object at the name, and where it resolves.
        const { dev, ino } = await lstat(item.path, { bigint: true })
        change.proofs.push({ dev, ino, resolved: await realpath(item.path) })
      }
    } catch (error) {
      // Undo what exists now; what cannot be undone stays open for `close`.
      await this.#settle(change).catch(() => undefined)
      throw error
    }
    await this.#journal(change, "made")
    return change as object
  }

  /** Remove exactly the entries a `fixtureEntries` call made, once no child of this controller is alive. */
  async removeFixtureEntries(handle: object) {
    const change = this.#open.find((item) => item === handle && item.kind === "entries")
    if (!change) throw new Error("Not open fixture entries of this controller")
    await this.#settle(change)
  }

  /**
   * A root variant's own proof: a normalized path strictly inside the target home; below the home every component a
   * plain folder or a link one of this home's open fixture entries made, still that very object resolving where it did;
   * the whole resolving inside the real home, to one of the target's own folder roots, the base folder of one, or a
   * fixture folder made in it and still that folder. The helper itself then decides its shape.
   */
  async #variant(target: Home, value: string) {
    if (!path.isAbsolute(value) || path.normalize(value) !== value || !beneath(target.roots.home, value))
      throw new Error("A root variant must be a normalized path inside its target home")
    const made = this.#open.flatMap((item) => (item.kind === "entries" && item.home === target
      ? item.entries.slice(0, item.done).flatMap((one, index) => (item.proofs[index] ? [{ ...one, proof: item.proofs[index]! }] : []))
      : []))
    const same = (info: { dev: bigint; ino: bigint }, proof: { dev: bigint; ino: bigint }) => info.dev === proof.dev && info.ino === proof.ino
    let at = target.roots.home
    for (const part of path.relative(target.roots.home, value).split(path.sep)) {
      at = path.join(at, part)
      const info = await lstat(at, { bigint: true })
      const link = info.isSymbolicLink() ? made.find((item) => item.link !== undefined && item.path === at) : undefined
      if (info.isSymbolicLink()
          ? !link || !same(info, link.proof) || (await realpath(at)) !== link.proof.resolved
          : !info.isDirectory())
        throw new Error("A root variant passes through something other than a plain folder or a link made here")
    }
    const resolved = await realpath(value)
    if (!beneath(await realpath(target.roots.home), resolved)) throw new Error("A root variant resolves outside its target home")
    const own = await Promise.all([target.roots.data, target.roots.state, target.roots.config].map((root) => realpath(root)))
    const folder = made.find((item) => item.link === undefined && item.proof.resolved === resolved)
    if (![...own, ...own.map((root) => path.dirname(root))].includes(resolved) &&
        !(folder && same(await lstat(resolved, { bigint: true }), folder.proof)))
      throw new Error("A root variant resolves to no root, base folder or fixture folder of its target")
  }

  /** A home's frozen record under other root spellings: same port, password and fixture project shape. */
  #named(home: Home, name: string, roots: Roots): Home {
    const offProject = home.offProject && path.join(roots.project, path.relative(home.roots.project, home.offProject))
    return Object.freeze({
      name,
      roots: Object.freeze(roots),
      env: Object.freeze({ ...homeEnv(this.run, roots), ...(offProject ? { OPENCODE_CONFIG_PROJECT_DISABLE: "0" } : {}) }),
      origin: home.origin,
      port: home.port,
      password: home.password,
      registration: path.join(roots.state, path.basename(home.registration)),
      serviceConfig: path.join(roots.config, path.basename(home.serviceConfig)),
      configuration: path.join(roots.config, path.basename(home.configuration)),
      reference: path.join(roots.state, path.basename(home.reference)),
      offProject,
    })
  }

  async stop(child: Owned, mode: "graceful" | "crash" = "graceful") {
    if (!this.#children.includes(child)) throw new Error("Refused: child is not a creation of this controller")
    const requireZeroExit = (code: number | undefined) => {
      if (code !== 0 || child.process.signalCode !== null)
        throw new Error(`Managed service exited ungracefully (code ${code}, signal ${child.process.signalCode})`)
    }
    if (!alive(child)) {
      if (mode === "graceful" && child.binding && !child.intendedCrash) requireZeroExit(await child.process.exited)
      return "already-exited" as const
    }
    const confirm = async () => {
      if (!child.birth) throw new Error(`Refused: creation witness ${child.birthFailure ?? "unavailable"}`)
      const current = await readBirth(child.process.pid, this.run.systemRoot)
      if (!current) throw new Error("Refused: fresh birth query unavailable")
      if (!sameBirth(child.birth, current) || !(await runToken(current, this.run.id)))
        throw new Error("Refused: fresh witness differs from creation")
      return child.birth
    }
    const signal = async (intent: "SIGKILL" | "SIGTERM") => {
      const original = await confirm()
      if (process.platform === "linux") {
        if (!(await signalLinuxFixture(original, this.run.id, intent)))
          throw new Error("Refused: pidfd did not signal the exact fixture incarnation")
      } else child.process.kill(intent) // Bun's Windows subprocess uses the retained libuv process handle.
    }
    await confirm()
    const binding = child.binding
    const registration = this.#real(child.home).registration
    const seen = mode === "graceful" && binding ? await readRegistration(registration) : undefined
    if (binding && matchesRegistration(seen, binding.pid, binding.url, child.home.password) && seen.id === binding.id) {
      // The native registration watcher initiates shutdown. Do not use CLIENT's fallback PID signal path.
      await unlink(registration)
      const exit = await deadline(child.process.exited, 12_000)
      if (exit !== undefined) {
        requireZeroExit(exit)
        return "registration" as const
      }
    }
    if (mode === "graceful" && process.platform === "linux") {
      await signal("SIGTERM")
      const exit = await deadline(child.process.exited, 8_000)
      if (exit !== undefined) {
        requireZeroExit(exit)
        return "sigterm" as const
      }
    }
    if (!alive(child)) {
      if (mode === "graceful") requireZeroExit(await child.process.exited)
      return "already-exited" as const
    }
    await signal("SIGKILL")
    await appendFile(
      path.join(this.run.privateDir, "forced.jsonl"),
      `${JSON.stringify({ pid: child.process.pid, mode })}\n`,
    )
    if ((await deadline(child.process.exited, 8_000)) === undefined) throw new Error("Owned child exit not established")
    if (mode === "graceful") throw new ForcedFixtureStop("Graceful teardown failed; child exited after forced termination")
    child.intendedCrash = true
    this.#unretiredCrashes.add(child)
    return "crash" as const
  }

  async close() {
    this.#closing = true
    const unresolved: { pid: number; reason: string; exited?: boolean }[] = []
    for (const child of this.#children.toReversed()) {
      await this.stop(child).catch((error: Error) => {
        child.process.unref()
        unresolved.push({ pid: child.process.pid, reason: error.message, exited: !alive(child) })
      })
    }
    // N's journaled fixture changes, newest first: each exactly undone now that the children have ceased, or held.
    for (const change of this.#open.toReversed())
      await this.#settle(change).catch(async (error: Error) => {
        await this.#journal(change, "held", error.message).catch(() => undefined)
        unresolved.push({ pid: 0, reason: `Fixture ${change.kind} held: ${JSON.stringify(changePaths(change))}: ${error.message}` })
      })
    // Read after every journaled undo, which can return a registration to its name (the present-but-dead row's stash).
    for (const home of new Set(this.#children.map((child) => this.#real(child.home)))) {
      if (await entry(home.registration))
        unresolved.push({ pid: 0, reason: `Registration retained: ${home.registration}` })
      await available(home.port).catch(() =>
        unresolved.push({ pid: 0, reason: `Loopback port ${home.port} not released` }),
      )
    }
    await writeNew(path.join(this.run.privateDir, "cleanup.json"), {
      scope: "Direct child exit, home port and registration, and N's journaled renames (with any restore name), aliases, " +
        "second names and fixture entries; vault/descendants need case evidence",
      unresolved,
    })
    return unresolved
  }
}

async function runToken(birth: Birth, id: string) {
  return process.platform !== "linux" || (await hasLinuxFixtureToken(birth, id).catch(() => false))
}

function alive(child: Owned) {
  return child.process.exitCode === null && child.process.signalCode === null
}

/** A no-signal existence query for `pid`: only "no such process" (ESRCH) is gone; EPERM or any other answer is not. */
export function processGone(pid: number) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
  }
}

/** The one name a crashed home's registration is moved aside to while a variant stands in its place. */
export const crashStash = (home: Home) => path.join(home.roots.state, "cp115-crash-registration-stash.json")

async function readRegistration(file: string): Promise<unknown> {
  if (!(await entry(file))) return
  await canonical(file, "file")
  return JSON.parse(await readFile(file, "utf8"))
}

export function request(home: Home, endpoint: `/${string}`, init: RequestInit = {}, directory = home.roots.project) {
  const url = new URL(endpoint, home.origin)
  if (
    url.origin !== home.origin ||
    url.searchParams.has("location[directory]") ||
    (directory !== home.roots.project && directory !== home.offProject)
  )
    throw new Error("Request escaped the exact fixture origin or project")
  const headers = new Headers(init.headers)
  headers.set("authorization", `Basic ${Buffer.from(`opencode:${home.password}`).toString("base64")}`)
  headers.set("x-opencode-directory", encodeURIComponent(directory))
  return fetch(url, { ...init, headers, redirect: "error", signal: init.signal ?? AbortSignal.timeout(3_000) })
}
