// CP-ocp-073 C3 only. One home, one recorded child; no native ensure, contender, adoption or daemon.
import { appendFile, lstat, mkdir, open, readFile, unlink } from "node:fs/promises"
import { createHash } from "node:crypto"
import { dirname, isAbsolute, join, parse } from "node:path"
import { spawn } from "node:child_process"
import { closeSync, openSync } from "node:fs"
import { type Platform, type Registration, Target, bootInfo, endpoint, platformFor, readRegistration, unavailable } from "./target.ts"
import { ContractError, type Fetcher, demand, record, stable } from "./wire.ts"
import { type Build, type HomeState, type Identity, type LaunchDescription, type Lock, type ProcessProbe, type ServerLease, type Stamp,
  PORT_TAKEN_BEFORE_LAUNCH, SCRATCH_ROOT_ENV, STATE_ROOT_ENV, TEST_MODE_ENV, assertCreatingDriver, assertFreshHome, assertOwnedLocation, atomicJson, assertLock, currentServer,
  authorityPath, earlierLinuxLaunch, ensureStateRoot, exactPath, exactWithin, homeDirectory, id, nativeFile, noRedirect, processProbe, readHome, requireStateRoot,
  sameAuthorityPath, sameNativePath, sampleProcess, saveHome, scratchHome, scratchPort, scratchRoot, sourceReceipt, stateRoot, withLock } from "./state.ts"
import { bunArgv, captureLaunch, captureLinuxHost, checkoutRoot, driverRecipe, nativeArgv, noteMissingRipgrep, requireManagedHost, samePendingBuild, shellQuote, validateBuild } from "./source.ts"
import { checkPowerShellPolicy, PowerShellPolicyError, windowsProof } from "./windows.ts"
import { requireLocalLinuxPaths } from "./linux.ts"

export { validateBuild }
export const PORTS = Array.from({ length: 40 }, (_, index) => 28920 + index)
const EMPTY = { expectedInstanceId: null, expectedGeneration: null, expectedTransitionVersion: null }
const expectation = (lease: ServerLease, revision: number | null = null) => ({ expectedInstanceId: lease.instanceId,
  expectedGeneration: lease.generation, expectedTransitionVersion: revision })
const digest = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex")
const gone = (value: string): boolean => value === "dead" || value === "alive-mismatch"
const stamp = (value: Stamp): Stamp => ({ pid: value.pid, processStartedAtMs: value.processStartedAtMs })
const exact = (left: unknown, right: unknown): boolean => stable(left) === stable(right)
export type Child = { pid: number; exited: Promise<number>; terminate?: () => boolean; unref?: () => void }
export type ProcessRow = { pid: number; parentPid: number; birth: string | null }
export type KillProof = { rootKilled: boolean; descendantsTerminated: number; skippedUnverified: number; vanished: number; refusal?: string }
export type KillRuntime = { snapshot: () => Promise<ProcessRow[]>;
  terminate: (child: Identity, root: ProcessRow, descendants: ProcessRow[], skipped: number) => Promise<KillProof> }
const knownBirth = (value: string | null): value is string => typeof value === "string" && /^[1-9]\d{0,18}$/.test(value)
// All edge comparisons use CIM CreationDate ticks, never the separate millisecond root stamp.
export function ownedTree(rows: ProcessRow[], root: number, excluded: number[] = []): { nodes: ProcessRow[]; skippedUnverified: number } {
  demand(rows.every((row) => Number.isSafeInteger(row.pid) && row.pid >= 0 && Number.isSafeInteger(row.parentPid) && row.parentPid >= 0) &&
    new Set(rows.map((row) => row.pid)).size === rows.length, "process snapshot malformed/duplicate; no termination")
  const first = rows.find((row) => row.pid === root)
  demand(first && knownBirth(first.birth) && !excluded.includes(root), "root birth unavailable/excluded; no termination")
  const nodes = [first]
  const seen = new Set([root])
  const skipped = new Set<number>()
  for (const parent of nodes) for (const row of rows) {
    if (row.parentPid !== parent.pid || seen.has(row.pid)) continue
    seen.add(row.pid)
    if (row.pid === 0 || excluded.includes(row.pid) || !knownBirth(row.birth) || BigInt(row.birth) <= BigInt(parent.birth!)) {
      skipped.add(row.pid); continue // Its entire subtree is excluded too; do not traverse an unproved edge.
    }
    nodes.push(row)
  }
  return { nodes, skippedUnverified: skipped.size }
}
export async function killOwnedTree(child: Identity, excluded: number[], launch: LaunchDescription, injected?: KillRuntime): Promise<KillProof> {
  demand(injected ? process.env[TEST_MODE_ENV] === "1" : process.env[TEST_MODE_ENV] !== "1", "test kill requires injected effects")
  demand(process.platform === "win32" && !launch.linux && sameNativePath(child.executable, launch.bun), "Windows owned root executable/platform differs; no termination")
  const effects: KillRuntime = injected ?? {
    snapshot: async () => {
      const value = await windowsProof("snapshot", {}, launch.powershell)
      demand(Array.isArray(value) && value.every((row) => record(row) && (row.birth === null || typeof row.birth === "string")), "process snapshot unavailable; no termination")
      return value as ProcessRow[]
    },
    terminate: async (identity, root, descendants, skipped) => {
      const value = record(await windowsProof("terminate", { child: identity, root, descendants, skipped }, launch.powershell))
      demand(value && typeof value.rootKilled === "boolean" && ["descendantsTerminated", "skippedUnverified", "vanished"].every((key) =>
        Number.isSafeInteger(value[key]) && (value[key] as number) >= 0), "termination counts unavailable; stopping retained")
      return value as KillProof
    },
  }
  const selected = await effects.snapshot().then((rows) => ownedTree(rows, child.pid, excluded)).catch(unavailable(undefined))
  if (!selected) return { rootKilled: false, descendantsTerminated: 0, skippedUnverified: 0, vanished: 0,
    refusal: "process snapshot/owned root unavailable; no termination attempted" }
  return effects.terminate(child, selected.nodes[0]!, selected.nodes.slice(1), selected.skippedUnverified)
}
// One syscall boundary, injectable only in fixture mode. No optional production recovery backend.
export type Runtime = { probes: Platform; death: ProcessProbe; absent: (pid: number) => Promise<boolean>;
  launch: (scratchParent: string) => LaunchDescription; build: typeof validateBuild; spawn: (command: string[], env: NodeJS.ProcessEnv, home: string,
    kind: "runner" | "service", generation: string) => Child; kill: (child: Identity, excluded: number[]) => Promise<KillProof>;
  now: () => number; sleep: (ms: number) => Promise<void>; fetcher?: Fetcher }
function runtime(injected?: Runtime, launch?: LaunchDescription): Runtime {
  demand(injected ? process.env[TEST_MODE_ENV] === "1" : process.env[TEST_MODE_ENV] !== "1",
    "TEST SAFETY: lifecycle requires complete injected effects in test mode; production refuses injected effects")
  return injected ?? { probes: platformFor(launch), death: processProbe(launch?.powershell), build: validateBuild, launch: captureLaunch,
    now: () => performance.now(), sleep: (ms) => Bun.sleep(ms),
    absent: async (pid) => !((await sampleProcess(pid, launch?.powershell).catch(unavailable({ present: true, stamp: 0 }))).present),
    spawn: (command, env, home, kind, generation) => {
      // Same Windows hidden/detached primitive as native service-contender.ts, NOT its ensure/pool logic.
      const log = openSync(join(homeDirectory(home), `${generation}-${kind}.log`), "ax", 0o600)
      try {
        const child = spawn(command[0]!, command.slice(1), { cwd: home, env, detached: kind === "runner", windowsHide: true,
          stdio: ["ignore", log, log] })
        const exited = new Promise<number>((done) => {
          child.once("exit", (code) => done(code ?? -1)) // An error event is NOT positive process death.
        })
        child.on("error", () => {}) // Missing PID refuses below; a later kill error never fabricates exit.
        demand(child.pid, "owned process spawn did not return a PID; spawn-intent retained")
        // Only Windows has the qualified retained-handle startup cancellation path. No Linux PID/signal fallback.
        return { pid: child.pid, exited, ...(process.platform === "win32" ? { terminate: () => child.kill("SIGKILL") } : {}), unref: () => child.unref() }
      } finally { closeSync(log) }
    },
    kill: (child, excluded) => { demand(launch, "force requires the exact recorded Windows launch"); return killOwnedTree(child, excluded, launch) } }
}
export function scratchEnvironment(home: string, database: string, build: Build, inherited: NodeJS.ProcessEnv,
  launch: LaunchDescription): NodeJS.ProcessEnv {
  demand(isAbsolute(home) && isAbsolute(database) && exactWithin(home, database), "constructed database escapes home")
  const keep = launch.linux ? /^(TERM|COLORTERM|LANG|LC_[A-Z_]+)$/ : /^(SystemRoot|SystemDrive|WINDIR|COMSPEC|PATHEXT|ProgramFiles|ProgramFiles\(x86\)|ProgramW6432|CommonProgramFiles|CommonProgramW6432|USERNAME|USERDOMAIN|COMPUTERNAME|SESSIONNAME|TERM|COLORTERM|TERM_PROGRAM|TERM_PROGRAM_VERSION|LANG|LC_ALL|OS|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|PROCESSOR_IDENTIFIER)$/i
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(inherited).filter(([key]) => keep.test(key)))
  const drive = parse(home).root
  Object.assign(env, { XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"), XDG_CACHE_HOME: join(home, "cache"),
    XDG_DATA_HOME: join(home, "share"), OPENCODE_CONFIG_DIR: join(home, "config", "opencode"), OPENCODE_TEST_HOME: home,
    HOME: home, ...(launch.linux ? {} : { USERPROFILE: home, APPDATA: home, ProgramData: home,
      HOMEDRIVE: drive.slice(0, 2), HOMEPATH: home.slice(2) }), LOCALAPPDATA: join(home, "local"),
    TEMP: join(home, "tmp"), TMP: join(home, "tmp"), TMPDIR: join(home, "tmp"), BUN_INSTALL: join(home, "bun"),
    BUN_INSTALL_CACHE_DIR: join(home, "cache", "bun"), BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(home, "cache", "bun-transpiler"),
    OPENCODE_DB: database, OPENCODE_PACKAGE_DIR: build.packageDir, COLORTERM: env.COLORTERM || "truecolor", PATH: launch.path,
    NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1",
    OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1" })
  for (const key of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy"]) env[key] = "http://127.0.0.1:9"
  return env // No inherited keys, OPENCODE_CONFIG_CONTENT, parent temp/PTY handoff, NODE_OPTIONS or auth.
}
const ownedEnvironment = (home: string, database: string, lease: ServerLease) => ({
  ...scratchEnvironment(home, database, lease.build, process.env, lease.launch),
  [STATE_ROOT_ENV]: lease.controlRoot, [SCRATCH_ROOT_ENV]: lease.launch.scratchRoot,
})
async function checkServiceConfig(home: string): Promise<void> {
  const file = join(home, "config", "opencode", "service-local.json")
  await noRedirect(file)
  const bytes = await readFile(file, "utf8").catch((error: unknown) => {
    if (record(error)?.code === "ENOENT") return undefined
    throw new Error("scratch service config unavailable")
  })
  if (bytes !== undefined) {
    const config = record(JSON.parse(bytes))
    demand(config && Object.keys(config).every((key) => ["password", "hostname", "port", "cors"].includes(key)) &&
      (config.hostname === undefined || config.hostname === "127.0.0.1"), "scratch service config has an env/remote/unsupported override")
  }
}
async function launchRoots(home: string, database: string, build: Build, launch: LaunchDescription): Promise<void> {
  await checkServiceConfig(home) // Native service config.env executes after our sanitized process environment.
  const env = scratchEnvironment(home, database, build, {}, launch)
  for (const key of ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "OPENCODE_CONFIG_DIR", "LOCALAPPDATA",
    "TEMP", "BUN_INSTALL", "BUN_INSTALL_CACHE_DIR", "BUN_RUNTIME_TRANSPILER_CACHE_PATH"]) {
    const path = env[key]!
    demand(exactWithin(home, await authorityPath(path)), "constructed root escapes canonical home")
    await noRedirect(path); await mkdir(path, { recursive: true }); await noRedirect(path)
  }
  await noRedirect(dirname(database)); await mkdir(dirname(database), { recursive: true }); await noRedirect(database)
}
// Windows tokenizer carried narrowly from v1: quotes/backslashes, never substring source-path matching.
export function windowsTokens(command: string): string[] | undefined {
  const tokens: string[] = []
  let token = "", quoted = false, started = false
  for (let index = 0; index < command.length; index++) {
    const char = command[index]
    if ((char === " " || char === "\t") && !quoted) {
      if (started) tokens.push(token)
      token = ""; started = false; continue
    }
    started = true
    if (char === "\\") {
      const start = index
      while (command[index] === "\\") index++
      const count = index - start
      if (command[index] !== '"') { token += "\\".repeat(count); index--; continue }
      token += "\\".repeat(Math.floor(count / 2))
      if (count % 2) { token += '"'; continue }
    }
    if (command[index] === '"') {
      if (quoted && command[index + 1] === '"') return undefined
      quoted = !quoted; continue
    }
    token += char
  }
  if (quoted) return undefined
  if (started) tokens.push(token)
  return tokens
}
export const serviceCommand = (lease: ServerLease): string[] => [...nativeArgv(lease.build, lease.launch), "serve", "--service", "--hostname", "127.0.0.1", "--port", String(lease.port)]
export const runnerCommand = (home: string, lease: ServerLease): string[] => [...bunArgv(lease.launch), lease.launch.driver,
  "server-runner", "--home", home, "--instance", lease.instanceId, "--generation", lease.generation]
export function commandMatches(actual: Identity, command: string[]): boolean {
  const tokens: unknown = process.platform === "win32" ? windowsTokens(actual.commandLine) :
    (() => { try { return JSON.parse(actual.commandLine) } catch { return undefined } })()
  return Boolean(command[0] && sameNativePath(actual.executable, command[0])) && Array.isArray(tokens) && tokens.length === command.length && tokens.every((value, index) =>
    typeof value === "string" && (isAbsolute(command[index]!) ? sameNativePath(value, command[index]!) : value === command[index]))
}
export function childMatches(lease: ServerLease, child: Identity): boolean {
  return !!lease.runner && child.pid === lease.childPid && child.parentPid === lease.runner.pid &&
    child.processStartedAtMs >= lease.runner.processStartedAtMs && commandMatches(child, serviceCommand(lease))
}
export async function predecessorsDead(state: HomeState, effects: Runtime): Promise<boolean> {
  for (const lease of state.generations) {
    if (lease.deathProven) continue // A later PID incarnation cannot resurrect positively dead history.
    if (earlierLinuxLaunch(lease.launch)) continue // The owned local record predates this kernel. No comparison or signal to its old PIDs.
    // A spawn-intent crash without a recorded runner is indeterminate, not authority to replay boot recovery.
    if (lease.spawnIntent && !lease.runnerPid) return false
    if (lease.childSpawnIntent && !lease.childPid) return false // Crash after native spawn intent can hide an unregistered booting child.
    for (const key of ["runner", "child"] as const) {
      if (key === "child" && lease.childExitProven) continue
      const pid = lease[`${key}Pid`]
      if (pid === undefined) continue
      const identity = lease[key]
      if (identity ? !gone(await effects.death(pid, identity.processStartedAtMs)) : !await effects.absent(pid)) return false
    }
    if (lease.state !== "released" && !lease.spawnIntent && !gone(await effects.death(lease.allocator.pid, lease.allocator.processStartedAtMs))) return false
  }
  return true
}
async function proveDeaths(lock: Lock, state: HomeState, effects: Runtime): Promise<boolean> {
  await assertLock(lock)
  demand(lock.key === "home", "process death publication requires home admission lock")
  if (!await predecessorsDead(state, effects)) return false
  // A prior boot can settle a missing-PID intent without inventing a sampled exit or changing its recorded evidence.
  const recordable = state.generations.filter((lease) => !lease.deathProven &&
    (!lease.spawnIntent || lease.runnerPid) && (!lease.childSpawnIntent || lease.childPid))
  if (recordable.length) {
    for (const lease of recordable) lease.deathProven = true
    await saveHome(lock, state)
  }
  return true
}
async function cleanProcessMarks(state: HomeState, effects: Runtime): Promise<void> {
  for (const mark of state.clients) {
    if (mark.state === "released" || !mark.runner || !mark.child) continue
    if (gone(await effects.death(mark.runner.pid, mark.runner.processStartedAtMs)) &&
      gone(await effects.death(mark.child.pid, mark.child.processStartedAtMs))) mark.state = "released"
  }
  // A dead server or client is not evidence that any session's work finished; the home's rows decide that.
}
function requireLease(state: HomeState | undefined, instance: string, generation: string): ServerLease {
  const lease = state && currentServer(state)
  demand(lease && lease.instanceId === instance && lease.generation === generation, "exact owned generation changed; rediscover, do not resend")
  return lease
}
async function lifecycleAudit(lock: Lock, lease: ServerLease, operation: string, event: "intent" | "outcome",
  action: string, facts: Record<string, unknown> = {}): Promise<void> {
  await assertLock(lock)
  const file = join(lock.directory, "lifecycle-audit.jsonl")
  await noRedirect(file)
  await appendFile(file, JSON.stringify({ schemaVersion: 2, operation, event, action, at: new Date().toISOString(),
    instanceId: lease.instanceId, generation: lease.generation, nativeID: lease.nativeID, state: lease.state, ...facts }) + "\n", "utf8")
  const handle = await open(file, "r+")
  try { await handle.sync() } finally { await handle.close() }
}
// `logs` name the runner/native-service output files in the home, where a failed start leaves its cause.
export function lifecycleReceipt(home: string, lease: ServerLease, owner: string | null = null): Record<string, unknown> {
  return { class: "agent-task", port: lease.port, home, instanceId: lease.instanceId, generation: lease.generation,
    nativeID: lease.nativeID, owner, state: lease.state, packageDir: lease.build.packageDir, commit: lease.build.commit,
    driver: lease.launch.driver, checkoutRoot: checkoutRoot(lease.build), source: sourceReceipt(lease.build),
    ...(lease.launch.ripgrepMissing ? { ripgrep: "unavailable" } : {}),
    registrationFile: nativeFile(home), runnerPid: lease.runnerPid, childPid: lease.childPid, ptyShutdownUnconfirmed: lease.ptyShutdownUnconfirmed,
    deathProven: lease.deathProven === true, childExitProven: lease.childExitProven === true,
    logs: [`${lease.generation}-runner.log`, `${lease.generation}-service.log`].map((name) => join(homeDirectory(home), name)),
    warning: "Native readiness is not recovery settlement. Unfinished work may resume at next service start; recovery is at-least-once and may repeat external effects. Never resend uncertain input." }
}
export class LifecycleError extends Error {
  constructor(readonly receipt: Record<string, unknown>, message = "scratch lifecycle unresolved; exact handles/evidence retained; no automatic restart or resend") { super(message) }
}
async function registrationAbsent(home: string): Promise<boolean> {
  const file = nativeFile(home)
  return noRedirect(file).then(() => lstat(file).then(() => false, (error: unknown) => record(error)?.code === "ENOENT"), () => false)
}
async function portLock<T>(root: string, lease: ServerLease, run: (lock: Lock) => Promise<T>): Promise<T> {
  demand(await sameAuthorityPath(root, lease.controlRoot), "recorded port-lock namespace changed")
  await requireStateRoot(lease.controlRoot)
  return withLock(join(lease.controlRoot, "ports"), expectation(lease), run, `port_${lease.port}`)
}
type Reservation = { schemaVersion: 2; home: string; port: number; instanceId: string; generation: string }
function reservation(value: unknown): Reservation {
  const item = record(value)
  demand(item && item.schemaVersion === 2 && typeof item.home === "string" && isAbsolute(item.home) && scratchPort(item.port as number) &&
    typeof item.instanceId === "string" && typeof item.generation === "string" &&
    Object.keys(item).every((key) => ["schemaVersion", "home", "port", "instanceId", "generation"].includes(key)), "ambiguous port reservation")
  return item as Reservation
}
async function readReservation(file: string): Promise<Reservation | undefined> {
  await noRedirect(file)
  if (process.platform === "linux") await requireLocalLinuxPaths([file])
  return readFile(file, "utf8").then((text) => reservation(JSON.parse(text))).catch((error: unknown) => {
    if (record(error)?.code === "ENOENT") return undefined
    throw new Error("ambiguous port reservation; not reclaimed by age")
  })
}
async function assertReservation(home: string, lease: ServerLease): Promise<void> {
  const found = await readReservation(join(lease.controlRoot, "ports", `port_${lease.port}.json`))
  demand(found && await sameAuthorityPath(found.home, home) && found.port === lease.port && found.instanceId === lease.instanceId &&
    found.generation === lease.generation, "exact port reservation changed/missing; no spawn or lifecycle effect")
}
async function releaseReservation(lock: Lock, home: string, lease: ServerLease): Promise<void> {
  const file = join(lock.directory, `port_${lease.port}.json`)
  const found = await readReservation(file)
  if (!found) return
  demand(await sameAuthorityPath(found.home, home) && found.port === lease.port && found.instanceId === lease.instanceId && found.generation === lease.generation,
    "port reservation changed; preserved")
  await assertLock(lock); await unlink(file)
}
// The recorded generation whose exact child wrote this registration: its bound native ID, or (a child cancelled before
// binding) an unbound child whose spawn-handle exit or death is already proven. Anything else is unrecorded.
function writerOf(state: HomeState, found: Registration): ServerLease | undefined {
  const at = Number(endpoint(found.url).port)
  const matches = state.generations.filter((lease) => lease.childPid === found.pid && lease.port === at)
  // A bound incarnation is stronger evidence than an older unbound row with recycled PID/port numbers.
  return matches.find((lease) => lease.nativeID === found.id) ??
    matches.find((lease) => !lease.nativeID && (lease.childExitProven === true || lease.deathProven === true))
}
async function noUnknownRegistration(home: string, state: HomeState, effects: Runtime): Promise<string | undefined> {
  await noRedirect(nativeFile(home))
  if (!await readFile(nativeFile(home), "utf8").then(() => true).catch((error: unknown) => {
    if (record(error)?.code === "ENOENT") return false
    throw new Error("native registration unreadable")
  })) return
  const found = await readRegistration(nativeFile(home))
  const prior = writerOf(state, found)
  demand(prior, "unrecorded/live/unknown native registration; no adoption, removal or successor")
  if (earlierLinuxLaunch(prior.launch)) {
    // An unbound record has no incarnation ID to establish that the file belongs to the dead writer.
    if (!prior.nativeID) demand(await effects.absent(found.pid),
      `an unbound earlier-boot registration names a PID still present or unknown on this boot (PID ${found.pid}); keep it until that process has exited and the port is free; do not stop the process or edit the registration`)
    const census = await effects.probes.listeners(prior.port)
    demand(census.known, `earlier-boot registration port ${prior.port} has unknown listeners; no removal or successor`)
    demand(!census.pids.includes(found.pid), `earlier-boot registration port ${prior.port} still has PID ${found.pid}; no removal or successor`)
    return found.id // The pending runner must see a *new* registration even if its child gets the same PID.
  }
  demand(prior.deathProven || prior.childExitProven || (prior.child && gone(await effects.death(prior.child.pid, prior.child.processStartedAtMs))),
    "unrecorded/live/unknown native registration; no adoption, removal or successor")
  // Same-boot unbound writer: only PID+port are known, so do not accept one that could still be listening.
  const census = prior.nativeID ? undefined : await effects.probes.listeners(prior.port)
  demand(!census || (census.known && !census.pids.includes(found.pid)), "unbound registration PID may be live on its port; no successor")
}
export async function serveScratch(input: { home: string; database: string; packageDir?: string; port?: number | "auto";
  directory?: string; root?: string; timeoutMs?: number; effects?: Runtime }): Promise<Record<string, unknown>> {
  requireManagedHost()
  runtime(input.effects) // Refuse partial test effects before checking paths.
  const declared = await scratchHome(input.home, input.database)
  const home = declared.home
  const parent = dirname(home), root = await authorityPath(stateRoot())
  demand(input.root === undefined || await sameAuthorityPath(input.root, root), `set ${STATE_ROOT_ENV} to the intended control namespace before invoking the driver`)
  await assertOwnedLocation(home, input.directory ?? home)
  const previous = await readHome(home) // Wrong namespace/driver must refuse before acquiring a home lock.
  if (!previous) await assertFreshHome(home, undefined, declared.database)
  await checkServiceConfig(home)
  const launch = (input.effects?.launch ?? captureLaunch)(parent)
  const effects = runtime(input.effects, launch)
  if (!input.effects && !launch.linux) await checkPowerShellPolicy(launch.powershell)
  const build = await effects.build(input.packageDir, launch)
  noteMissingRipgrep(launch)
  demand(input.port === undefined || input.port === "auto" || scratchPort(input.port), "scratch ports are only 28920..28959")
  const selected = input.port === undefined || input.port === "auto" ? PORTS : [input.port]
  await ensureStateRoot() // Resolve the control marker before writing any home-lock artifact.
  for (const port of selected) {
    const retained: { lease?: ServerLease; owner?: string } = {}
    try {
      const existing = await withLock(homeDirectory(home), EMPTY, async (homeLock) => {
        const found = await readHome(home)
        if (!found) await assertFreshHome(home, homeLock, declared.database) // Only this invocation's lock may precede the first generation.
        const state: HomeState = found ?? { schemaVersion: 2, home, database: declared.database, revision: 0, generations: [], clients: [] }
        demand(await sameAuthorityPath(state.database, declared.database), "home database binding changed")
        const current = currentServer(state)
        if (current?.state === "listening" && current.child && !earlierLinuxLaunch(current.launch) &&
          !gone(await effects.death(current.child.pid, current.child.processStartedAtMs))) {
          demand(await predecessorsDead({ ...state, generations: state.generations.filter((item) => item !== current) }, effects), "older recorded generation remains alive/unknown")
          demand(![current.build, build].some((sample) => sample.source?.partial || sample.source?.digest === "unavailable"),
            "source sample incomplete; cannot prove this is the running build. Use its existing generation to collect or retire it.")
          demand(exact(current.build, build) && (input.port === "auto" || input.port === undefined || current.port === input.port), "recorded home/build/port differs; no replacement")
          return portLock(root, current, async () => {
            await assertReservation(home, current)
            const target = await Target.connect(nativeFile(home), home, { probes: input.effects?.probes, fetcher: effects.fetcher, ownedHome: true })
            return { ...lifecycleReceipt(home, current), reused: true, address: target.address }
          })
        }
        if (!await proveDeaths(homeLock, state, effects)) {
          if (current) throw new LifecycleError({ ...lifecycleReceipt(home, current), refusal: "recorded predecessor alive/draining/unknown; port/registration absence is not death" })
          throw new Error("recorded predecessor is alive/draining/unknown")
        }
        await noUnknownRegistration(home, state, effects)
        await cleanProcessMarks(state, effects)
        // No new port lock is held: HOME -> each PRIOR port -> release -> NEW port. Never overlap port locks.
        for (const prior of state.generations) {
          const held = await readReservation(join(prior.controlRoot, "ports", `port_${prior.port}.json`))
          if (!held || !await sameAuthorityPath(held.home, home) || held.port !== prior.port || held.instanceId !== prior.instanceId || held.generation !== prior.generation) continue
          await portLock(prior.controlRoot, prior, (lock) => releaseReservation(lock, home, prior)) // Locked recheck still guards removal.
        }
        const allocator = await effects.probes.process(process.pid)
        demand(allocator, "allocator PID/start unknown; nothing spawned")
        const lease: ServerLease = { instanceId: id("inst"), generation: id("gen"), creator: id("owner"), port, build, launch, controlRoot: root, spawnOperation: id("op"),
          state: "reserved", nativeID: null, allocator: stamp(allocator), spawnIntent: false, childSpawnIntent: false,
          handed: false, ptyShutdownUnconfirmed: false, deathProven: false, childExitProven: false, createdAt: new Date().toISOString() }
        return portLock(root, lease, async (lock) => {
          const occupied = await effects.probes.listeners(port)
          demand(occupied.known, "port census unknown")
          const file = join(lock.directory, `port_${port}.json`)
          const held = await readReservation(file)
          if (occupied.pids.length || (held && !await sameAuthorityPath(held.home, home))) return undefined
          if (held) {
            const old = state.generations.find((item) => item.instanceId === held.instanceId && item.generation === held.generation && item.port === port)
            demand(old, "unrecorded same-home reservation; refusing")
          }
          await assertOwnedLocation(home, input.directory ?? home)
          demand(samePendingBuild(build, await effects.build(input.packageDir, launch)), "source changed before runner launch or its earlier clean sample could not be confirmed")
          // Mark every old process generation released, but preserve its identities and ALL work/hold evidence.
          for (const prior of state.generations) prior.state = "released"
          state.current = lease.generation; state.generations.push(lease)
          retained.lease = lease; retained.owner = lease.creator // Set before any possibly committed publication.
          await saveHome(homeLock, state)
          await atomicJson(lock, file, { schemaVersion: 2, home, port, instanceId: lease.instanceId, generation: lease.generation }, reservation)
          await lifecycleAudit(homeLock, lease, lease.spawnOperation, "intent", "spawn")
          lease.spawnIntent = true; await saveHome(homeLock, state)
          const runner = effects.spawn(runnerCommand(home, lease), ownedEnvironment(home, declared.database, lease), home, "runner", lease.generation)
          lease.runnerPid = runner.pid; await saveHome(homeLock, state)
          runner.unref?.()
          return { ...lifecycleReceipt(home, lease, lease.creator), reused: false }
        })
      }, "home")
      if (existing?.reused) return existing
      if (!retained.lease) { if (selected.length === 1) throw new Error("scratch port reserved/occupied; no displacement"); continue }
      const lease = retained.lease
      const deadline = effects.now() + Math.min(120_000, Math.max(1, input.timeoutMs ?? 60_000))
      do {
        const state = await readHome(home)
        const current = requireLease(state, lease.instanceId, lease.generation)
        if (current.state === "listening") {
          const target = await Target.connect(nativeFile(home), home, { probes: input.effects?.probes, fetcher: effects.fetcher, ownedHome: true })
          return { ...lifecycleReceipt(home, current, retained.owner), reused: false, address: target.address }
        }
        if (state && await predecessorsDead(state, effects)) {
          const occupancy = await effects.probes.listeners(port)
          if (current.startFailure === PORT_TAKEN_BEFORE_LAUNCH && await registrationAbsent(home) &&
            await assertReservation(home, current).then(() => true, () => false)) {
            const refusal = `Port ${port} was taken by another process before launch. No test service or session started, and no prompt was sent. The reservation is held.`
            const recover = `${driverRecipe(current.launch)} recover-instance --home ${shellQuote(home)} --instance ${shellQuote(current.instanceId)} --generation ${shellQuote(current.generation)}`
            throw new LifecycleError({ ...lifecycleReceipt(home, current, retained.owner), outcome: current.startFailure, refusal,
              next: `Once the port is free, recover this generation using the same control and scratch roots: ${recover}` }, refusal)
          }
          // Auto may skip a failed bind ONLY with no native publication/listener and positive child+runner death.
          if (!current.childPid || !current.child) throw new LifecycleError({ ...lifecycleReceipt(home, current, retained.owner),
            refusal: "runner ended before a verified native child was recorded; auto port-skip refused, not a no-free-port result" })
          if (!current.nativeID && occupancy.known && occupancy.pids.length === 0 &&
            !await readFile(nativeFile(home), "utf8").then(() => true).catch((error: unknown) => {
              if (record(error)?.code === "ENOENT") return false
              throw error
            })) {
            await recoverScratch({ home, instanceId: current.instanceId, generation: current.generation, effects: input.effects })
            if (selected.length > 1) break
          }
          throw new LifecycleError(lifecycleReceipt(home, current, retained.owner))
        }
        await effects.sleep(200)
      } while (effects.now() < deadline)
      const state = await readHome(home)
      const current = requireLease(state, lease.instanceId, lease.generation)
      if (current.state !== "released") throw new LifecycleError(lifecycleReceipt(home, current, retained.owner))
    } catch (error) {
      if (error instanceof LifecycleError) throw error
      if (retained.lease) throw new LifecycleError({ ...lifecycleReceipt(home, retained.lease, retained.owner),
        refusal: error instanceof ContractError || error instanceof PowerShellPolicyError ? error.message : "source/environment/record/launch I/O failed; exact reservation retained" })
      throw error
    }
  }
  throw new Error("no free port in scratch class 28920..28959; nothing displaced")
}
class BindingRefusal extends ContractError {}
class StartupTimeout extends BindingRefusal {}
export async function serverRunner(home: string, instanceId: string, generation: string, injected?: Runtime): Promise<void> {
  requireManagedHost()
  const declared = await scratchHome(home)
  home = declared.home
  const initial = await readHome(declared.home)
  const original = requireLease(initial, instanceId, generation)
  await assertCreatingDriver(original.launch) // Only the current launch may allocate or identify a live process.
  const effects = runtime(injected, original.launch)
  if (!injected && !original.launch.linux) await checkPowerShellPolicy(original.launch.powershell)
  const owned: { child?: Child; publishing: boolean; earlierRegistration?: string } = { publishing: false }
  try {
    // The port namespace is bound in the home record; a different caller override cannot split admission.
    const child = await withLock(homeDirectory(home), expectation(original), async (lock) => portLock(original.controlRoot, original, async () => {
      const state = await readHome(home)
      const lease = requireLease(state, instanceId, generation)
      await assertReservation(home, lease)
      demand(lease.state === "reserved" && lease.spawnIntent && !lease.childPid, "runner reservation closed or child already allocated")
      const runner = await effects.probes.process(process.pid) as Identity | undefined
      demand(runner && commandMatches(runner, runnerCommand(home, lease)) && runner.parentPid === lease.allocator.pid &&
        runner.processStartedAtMs >= lease.allocator.processStartedAtMs &&
        await effects.death(lease.allocator.pid, lease.allocator.processStartedAtMs) === "alive-match" &&
        (lease.runnerPid === undefined || lease.runnerPid === runner.pid), "runner PID/start/source/allocator lineage unknown")
      const build = await effects.build(lease.build.packageDir, lease.launch, { quietBunNote: true })
      demand(samePendingBuild(lease.build, build), "source changed before child launch or its earlier clean sample could not be confirmed")
      lease.runnerPid = runner.pid; lease.runner = runner
      lease.state = "starting"; await saveHome(lock, state!)
      // Recheck EVERY predecessor, including a draining child whose native registration is already gone.
      const prior = { ...state!, generations: state!.generations.filter((item) => item.generation !== generation) }
      demand(await predecessorsDead(prior, effects), "predecessor became ambiguous before real child spawn")
      const occupancy = await effects.probes.listeners(lease.port)
      if (occupancy.known && occupancy.pids.some((pid) => pid > 0 && pid !== runner.pid && pid !== lease.allocator.pid) &&
        !lease.childSpawnIntent && lease.childPid === undefined && lease.nativeID === null && await registrationAbsent(home)) {
        // Evidence for the receipt only. Failure to publish it leaves the old refusal and retry behavior intact.
        lease.startFailure = PORT_TAKEN_BEFORE_LAUNCH
        await saveHome(lock, state!).catch(() => undefined)
      }
      demand(occupancy.known && occupancy.pids.length === 0, "listener appeared before owned child spawn")
      if (prior.generations.some((item) => earlierLinuxLaunch(item.launch))) {
        owned.earlierRegistration = await noUnknownRegistration(home, prior, effects)
      }
      await assertOwnedLocation(home, home)
      await launchRoots(home, declared.database, build, lease.launch)
      lease.childSpawnIntent = true; await saveHome(lock, state!)
      const child = effects.spawn(serviceCommand(lease), ownedEnvironment(home, declared.database, lease), home, "service", generation)
      owned.child = child // Retain the actual spawn handle BEFORE PID publication or verification can fail.
      lease.childPid = child.pid; await saveHome(lock, state!) // Identity is sampled and published only in the retrying loop below.
      return child
    }), "home")
    const deadline = effects.now() + 60_000
    while (effects.now() < deadline) {
      const state = await readHome(home).catch(() => undefined)
      if (!state) { await effects.sleep(200); continue } // Unavailable storage is not publication or cancellation proof.
      const lease = requireLease(state, instanceId, generation)
      if (lease.state !== "starting" || await effects.absent(child.pid)) break
      const ready = await withLock(homeDirectory(home), expectation(lease), async (lock) => portLock(lease.controlRoot, lease, async () => {
        const fresh = await readHome(home)
        const current = requireLease(fresh, instanceId, generation)
        if (current.state !== "starting") return true // Retirement owns shutdown, including its full graceful deadline.
        await assertReservation(home, current)
        const identity = await effects.probes.process(child.pid) as Identity | undefined
        if (!identity) return false
        if (!childMatches(current, identity) || (current.child && !exact(current.child, identity))) throw new BindingRefusal("spawned child identity drift")
        if (!current.child) { owned.publishing = true; current.child = identity; await saveHome(lock, fresh!) }
        const registration = await readRegistration(nativeFile(home)).catch(() => undefined)
        if (!registration) return false
        if (!current.nativeID && registration.id === owned.earlierRegistration) return false
        if (!current.nativeID && registration.pid !== child.pid) { // A recorded predecessor's stale file: only positive life refuses.
          const old = writerOf(fresh!, registration)
          if (old && (earlierLinuxLaunch(old.launch) || old.deathProven || old.childExitProven || !old.child ||
            await effects.death(old.child.pid, old.child.processStartedAtMs) !== "alive-match")) return false
        }
        if (registration.pid !== child.pid || Number(endpoint(registration.url).port) !== current.port ||
          (current.nativeID && current.nativeID !== registration.id)) throw new BindingRefusal("native publication is not the actual spawned child")
        // Authenticate inside this connection boundary BEFORE first binding; no fabricated native incarnation.
        const occupancy = await effects.probes.listeners(current.port)
        const info = await bootInfo(registration, home, effects.fetcher).catch(() => undefined)
        if (!info) return false
        const confirmed = await effects.probes.process(child.pid)
        if (!occupancy.known || !confirmed) return false // Missing evidence retries; only positive drift refuses.
        if (!(occupancy.pids.length === 1 && occupancy.pids[0] === child.pid && info.pid === child.pid &&
          (registration.version === undefined || registration.version === info.version) &&
          exact(registration, await readRegistration(nativeFile(home))) && exact(identity, confirmed)))
          throw new BindingRefusal("native registration/listener/authenticated info/child binding drift")
        if (registration.password && identity.commandLine.includes(registration.password)) throw new BindingRefusal("credential appears in child argv")
        current.nativeID = registration.id; current.state = info.ready ? "listening" : "starting"
        await saveHome(lock, fresh!)
        if (!info.ready) return false // Bound native generation, but boot can still fail/owe recovery; no ready receipt.
        await lifecycleAudit(lock, current, current.spawnOperation, "outcome", "spawn", { ready: true, recoverySettled: false })
        return true
      }), "home").catch((error: unknown) => {
        if (error instanceof BindingRefusal) throw error
        return false // Coordination/probe/I/O uncertainty keeps waiting until the startup deadline.
      })
      if (ready) break
      await effects.sleep(200)
    }
    // The deadline re-read repeats until definitive: contention or a read failure is no reason to abandon an unbound child.
    while (effects.now() >= deadline && !await effects.absent(child.pid)) {
      const settled = await withLock(homeDirectory(home), expectation(original), async () => {
        const lease = requireLease(await readHome(home), instanceId, generation)
        // Publication means a bound native generation, not merely a recorded PID/birth. Never cancel a published child here.
        if (lease.state === "starting" && !lease.nativeID) throw new StartupTimeout("startup timed out; child cancellation pending")
        return true
      }, "home").catch((error: unknown) => { if (error instanceof StartupTimeout) throw error; return false })
      if (settled) break
      await effects.sleep(200)
    }
  } catch (error) {
    if (!owned.child) throw error
    const child = owned.child
    if (error instanceof BindingRefusal || !owned.publishing) {
      // A refused binding/unpublished child grants no PID/tree kill authority: only our retained spawn handle.
      await withLock(homeDirectory(home), expectation(original), async (lock) => {
        const state = await readHome(home)
        const lease = requireLease(state, instanceId, generation)
        lease.state = "stopping"; await saveHome(lock, state!)
      }, "home").catch(() => undefined)
      const cancelled = (() => { try { return child.terminate?.() === true } catch { return false } })()
      if (error instanceof StartupTimeout) error.message = cancelled ? "startup timed out; child cancelled through exact spawn handle" :
        "startup timed out; cancellation unconfirmed; waiting for exact child exit, no PID fallback"
    }
    throw error
  } finally {
    const child = owned.child
    if (child) {
      // Coordination failure, closed admission and startup timeout keep this owner until the ACTUAL exit.
      await child.exited
      await withLock(homeDirectory(home), expectation(original), async (lock) => {
        const state = await readHome(home)
        const lease = requireLease(state, instanceId, generation)
        demand(lease.childSpawnIntent && (lease.childPid === undefined || lease.childPid === child.pid), "actual child exit does not match recorded generation")
        lease.childPid = child.pid // Complete a failed PID publication from the retained spawn, never a lookup.
        lease.childExitProven = true; await saveHome(lock, state!)
        await lifecycleAudit(lock, lease, lease.spawnOperation, "outcome", "spawn", { childExitProven: true })
      }, "home").catch(() => undefined) // Best effort; do not replace the original failure or fabricate death on record I/O loss.
    }
  }
}
export async function connectScratch(home: string, directory: string, expected: { instanceId?: string; generation?: string } = {},
  injected?: Runtime, stopping = false): Promise<Target> {
  requireManagedHost()
  const effects = runtime(injected)
  const declared = await scratchHome(home)
  demand(isAbsolute(directory), "explicit absolute project directory required; no source/cwd fallback")
  return Target.connect(nativeFile(declared.home), directory, { ...expected, probes: injected?.probes, fetcher: effects.fetcher,
    ownedHome: true, stopping })
}
type RecoverInput = { home: string; instanceId: string; generation: string; effects?: Runtime }
async function recoverRecorded(input: RecoverInput, retiring?: { owner?: string; reason?: string }): Promise<Record<string, unknown>> {
  requireManagedHost()
  const declared = await scratchHome(input.home)
  const selected = requireLease(await readHome(declared.home), input.instanceId, input.generation)
  const earlier = earlierLinuxLaunch(selected.launch)
  demand(!retiring || earlier, "the earlier-boot generation changed; no retirement")
  // A previous boot's ss path need not still exist. Probe current listeners with the current native tool, never the old path.
  const effects = runtime(input.effects, earlier && !input.effects ? { ...selected.launch, linux: captureLinuxHost() } : selected.launch)
  if (!input.effects && !selected.launch.linux) await checkPowerShellPolicy(selected.launch.powershell)
  return withLock(homeDirectory(declared.home), EMPTY, async (homeLock) => {
    const state = await readHome(declared.home)
    const lease = requireLease(state, input.instanceId, input.generation)
    return portLock(lease.controlRoot, lease, async (lock) => {
      const authority = retiring ? retirementAuthority(lease, state!, retiring.owner, retiring.reason) : undefined
      demand(!retiring || earlierLinuxLaunch(lease.launch), "the earlier-boot generation changed; no retirement")
      demand(await proveDeaths(homeLock, state!, effects), "recorded process/runner alive or unknown; work and records kept")
      await noUnknownRegistration(declared.home, state!, effects)
      const listeners = await effects.probes.listeners(lease.port)
      demand(listeners.known && listeners.pids.length === 0, "recovery listener census not positively empty")
      const operation = id("op")
      const facts = retiring ? { requested: "retire", authority, earlierBoot: true } : earlier ? { earlierBoot: true } : {}
      await lifecycleAudit(homeLock, lease, operation, "intent", "recover", facts)
      await cleanProcessMarks(state!, effects)
      lease.state = "released"; await saveHome(homeLock, state!)
      await releaseReservation(lock, declared.home, lease)
      await lifecycleAudit(homeLock, lease, operation, "outcome", "recover", { ...facts, processReleased: true })
      return { ...lifecycleReceipt(declared.home, lease), recovered: true, ...(earlier ? { earlierBoot: true } : {}), ...(retiring ? {
        retired: true, killed: false, rootKilled: false, descendantsTerminated: 0, skippedUnverified: 0, vanished: 0,
        results: "The recorded service was already gone after the Linux kernel restarted. No service was contacted or stopped; the exact dead records were settled." } : {}) }
    })
  }, "home")
}
export const recoverScratch = (input: RecoverInput): Promise<Record<string, unknown>> => recoverRecorded(input)
export type Acceptance = { dependencies: string[]; active: string[]; incomplete: string[] }
export type UseReport = Acceptance & { revision: number }
// CP-ocp-088: open viewers, sessions running now and unknown states. Interlink keeps no work records: replies nobody
// collected stay in the home's database and are read again by serving the home (§1, retirement receipt).
async function useReport(target: Target, state: HomeState): Promise<UseReport> {
  const dependencies = state.clients.filter((client) => client.state !== "released").map((client) => client.dependencyId).sort()
  const incomplete = new Set<string>()
  if (currentServer(state)?.ptyShutdownUnconfirmed) incomplete.add(target.directory)
  const active: string[] = []
  const execution = await target.client.active().catch(() => { incomplete.add(target.directory); return undefined })
  for (const sessionId of Object.keys(execution ?? {})) {
    const info = await target.client.getSession(sessionId).catch(() => undefined)
    if (!info || !isAbsolute(info.location.directory)) { incomplete.add(target.directory); continue }
    active.push(encodeURIComponent(`${info.location.directory}\0${sessionId}\0running`))
  }
  return { dependencies, active: active.sort(), incomplete: [...incomplete].sort(), revision: state.revision }
}
export function retirementAuthority(lease: ServerLease, state: HomeState, owner?: string, reason?: string): string {
  demand(!(owner !== undefined && reason !== undefined), "owner and reason are mutually exclusive")
  if (owner !== undefined) {
    demand(owner === lease.creator && !lease.handed && !state.clients.some((client) => client.state !== "released"),
      "creator ineligible or nonreleased client exists; reason alone required")
    return "creator"
  }
  const match = /^(user-approved|user-unavailable):\s*\S[\s\S]*$/.exec(reason ?? "")
  demand(match, "eligible creator or user-approved/user-unavailable reason alone required")
  return match[1]!
}
export function accepts(report: UseReport, accepted: Acceptance): boolean {
  return (["dependencies", "active", "incomplete"] as const).every((key) => new Set(accepted[key]).size === accepted[key].length &&
    exact([...accepted[key]].sort(), [...report[key]].sort()))
}
async function guardedChild(lease: ServerLease, home: string, effects: Runtime, allowEmpty = false): Promise<void> {
  demand(lease.child && childMatches(lease, lease.child) && lease.runner && commandMatches(lease.runner, runnerCommand(home, lease)), "owned child/runner grammar or prior lineage missing")
  demand(exact(await effects.probes.process(lease.child.pid), lease.child), "owned PID/start/executable/argv changed")
  const listeners = await effects.probes.listeners(lease.port)
  demand(listeners.known && ((allowEmpty && listeners.pids.length === 0) ||
    (listeners.pids.length === 1 && listeners.pids[0] === lease.child.pid)), "foreign/unknown listener blocks owned termination")
}
async function waitDead(child: Identity, effects: Runtime, deadline: number): Promise<boolean> {
  do {
    if (gone(await effects.death(child.pid, child.processStartedAtMs))) return true
    if (effects.now() >= deadline) return false
    await effects.sleep(Math.min(200, deadline - effects.now()))
  } while (effects.now() <= deadline)
  return false
}
export async function retireScratch(input: { home: string; directory: string; instanceId: string; generation: string;
  owner?: string; reason?: string; accepted?: Acceptance; effects?: Runtime }): Promise<Record<string, unknown>> {
  requireManagedHost()
  const declared = await scratchHome(input.home)
  const captured = await readHome(declared.home)
  const lease = requireLease(captured, input.instanceId, input.generation)
  if (earlierLinuxLaunch(lease.launch)) return recoverRecorded(input, { owner: input.owner, reason: input.reason })
  const effects = runtime(input.effects, lease.launch)
  if (!input.effects && !lease.launch.linux) await checkPowerShellPolicy(lease.launch.powershell)
  const target = await connectScratch(declared.home, input.directory, input, input.effects, true)
  demand(target.address.class === "agent-task", "external-service lifecycle always refused")
  const accepted = input.accepted ?? { dependencies: [], active: [], incomplete: [] }
  return withLock(homeDirectory(declared.home), expectation(lease, captured!.revision), async (homeLock) => portLock(lease.controlRoot, lease, async (lock) => {
    const state = await readHome(declared.home)
    const current = requireLease(state, input.instanceId, input.generation)
    demand(state!.revision === captured!.revision && ["starting", "listening", "stopping"].includes(current.state), "generation/version/retirement state changed")
    const authority = retirementAuthority(current, state!, input.owner, input.reason)
    await assertReservation(declared.home, current)
    await guardedChild(current, declared.home, effects)
    await target.verify()
    const report = await useReport(target, state!) // HTTP OUTSIDE the target lock.
    if (!accepts(report, accepted)) return { ...lifecycleReceipt(declared.home, current), retired: false, report, refusal: "exact current acceptance required; stale/missing items refuse" }
    const registration = await readRegistration(nativeFile(declared.home))
    const operation = id("op")
    const facts = { authority, reasonDigest: input.reason ? digest(input.reason) : undefined, accepted }
    const progress = { report }
    // Viewer marks publish under the home lock held here; from here every client request whose guard runs refuses.
    await lifecycleAudit(homeLock, current, operation, "intent", "retire", facts)
    current.state = "stopping"; await saveHome(homeLock, state!)
    let killed: boolean | null = false
    const termination: { proof?: KillProof } = { proof: { rootKilled: false, descendantsTerminated: 0, skippedUnverified: 0, vanished: 0 } }
    const counts = () => termination.proof ?? { rootKilled: null, descendantsTerminated: null, skippedUnverified: null, vanished: null }
    try {
      const pty = await target.client.request("POST", "/api/experimental/persistent-pty/shutdown").then(() => true).catch(() => false)
      // A failed boot may not expose the PTY route. Persist that actual unknown for exact reacceptance;
      // never kill an unproved PTY host or let a retry silently forget the failed shutdown.
      current.ptyShutdownUnconfirmed = !pty; await saveHome(homeLock, state!)
      await target.verify() // Native registration/PID may change during either awaited API call.
      const finalReport = await useReport(target, state!)
      progress.report = finalReport
      demand(accepts(finalReport, accepted), "use report changed after PTY shutdown; stopping kept for exact reacceptance")
      await guardedChild(current, declared.home, effects)
      // Graceful shutdown preserves native SHUTDOWN claims even for accepted busy/unknown work. Never interrupt/cancel.
      const file = nativeFile(declared.home)
      await noRedirect(file)
      demand(exact(registration, await readRegistration(file)), "native registration changed before compare/remove")
      await unlink(file)
      const deadline = effects.now() + 30_000
      const exited = await waitDead(current.child!, effects, deadline) // Full 30-second GRACE precedes any force.
      if (!exited) {
        if (current.launch.linux) throw new ContractError("Linux graceful retirement unconfirmed; stopping retained without any signal or force. Recover only after positive exit and listener proof.")
        const found = await readFile(nativeFile(declared.home), "utf8").then(() => readRegistration(nativeFile(declared.home)))
          .catch((error: unknown) => { if (record(error)?.code === "ENOENT") return undefined; throw error })
        demand(found === undefined || exact(found, registration), "replacement/ambiguous native registration blocks fallback")
        if (!gone(await effects.death(current.child!.pid, current.child!.processStartedAtMs))) {
          await guardedChild(current, declared.home, effects, true)
          killed = null; termination.proof = undefined // An adapter loss after effects is UNKNOWN, never falsely "not killed".
          termination.proof = await effects.kill(current.child!, [process.pid, current.runner!.pid, current.allocator.pid])
          killed = termination.proof.rootKilled || termination.proof.descendantsTerminated > 0
          demand(!termination.proof.refusal && (termination.proof.rootKilled || termination.proof.vanished > 0), "root termination unverified; stopping retained")
        }
        demand(await waitDead(current.child!, effects, effects.now() + 5_000), "owned PID/start death not established within post-force reaping bound")
      }
      const listeners = await effects.probes.listeners(current.port)
      demand(listeners.known && listeners.pids.length === 0, "retired port is foreign/unknown; stopping retained")
      const after = await readFile(nativeFile(declared.home), "utf8").then(() => readRegistration(nativeFile(declared.home)))
        .catch((error: unknown) => { if (record(error)?.code === "ENOENT") return undefined; throw error })
      demand(after === undefined || exact(after, registration), "replacement native registration appeared after stop")
      current.state = "released"; await cleanProcessMarks(state!, effects); await saveHome(homeLock, state!)
      await proveDeaths(homeLock, state!, effects) // Only a wholly dead generation earns the monotonic fact; released alone does not.
      await releaseReservation(lock, declared.home, current)
      await lifecycleAudit(homeLock, current, operation, "outcome", "retire", { ...facts, retired: true, killed, ...counts() })
      return { ...lifecycleReceipt(declared.home, current), retired: true, killed, ...counts(), report: finalReport, results: "Interlink keeps no work records. " +
        "Results stay in this home's database: serve the home again to collect them by session and message. An input still pending after that needs send --message-id M with the same text to wake it." }
    } catch (error) {
      const audited = await lifecycleAudit(homeLock, current, operation, "outcome", "retire", { ...facts, retired: false, killed, ...counts(), stoppingKept: true }).then(() => true).catch(() => false)
      const latest = await readHome(declared.home).then((value) => value && currentServer(value)).catch(() => undefined)
      return { ...lifecycleReceipt(declared.home, latest ?? current), retired: false, killed, ...counts(),
        stoppingKept: latest?.state !== "released", auditOutcomeWritten: audited, report: progress.report,
        refusal: error instanceof PowerShellPolicyError || error instanceof ContractError ? error.message :
          "identity/use/death/audit proof incomplete; inspect exact generation; never force by port" }
    }
  }), "home")
}
export async function handoffScratch(input: { home: string; directory: string; instanceId: string; generation: string;
  owner: string; effects?: Runtime }): Promise<Record<string, unknown>> {
  requireManagedHost()
  const declared = await scratchHome(input.home)
  const selected = requireLease(await readHome(declared.home), input.instanceId, input.generation)
  const effects = runtime(input.effects, selected.launch)
  if (!input.effects && !selected.launch.linux) await checkPowerShellPolicy(selected.launch.powershell)
  const target = await connectScratch(declared.home, input.directory, input, input.effects)
  return withLock(homeDirectory(declared.home), EMPTY, async (lock) => {
    const state = await readHome(declared.home)
    const lease = requireLease(state, input.instanceId, input.generation)
    return portLock(lease.controlRoot, lease, async () => {
      demand(lease.state === "listening" && lease.creator === input.owner, "handoff requires creating receipt and open exact generation")
      await assertReservation(declared.home, lease)
      await guardedChild(lease, declared.home, effects); await target.verify()
      const operation = id("op")
      await lifecycleAudit(lock, lease, operation, "intent", "handoff")
      lease.handed = true; await saveHome(lock, state!)
      await lifecycleAudit(lock, lease, operation, "outcome", "handoff")
      return { ...lifecycleReceipt(declared.home, lease), handed: true }
    })
  }, "home")
}
