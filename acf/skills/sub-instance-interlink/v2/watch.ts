// CP-ocp-073 C4, CP-int-016 C2/C3. One visible client and its waiting runner; no server lifecycle or reconnect monitor.
// Client marks live in the existing home servers.json or external work.json, validated by state.validateClientMark.
// Source-checkout cut: every executable, argument vector, root and PATH a viewer uses is rebuilt ONLY from the launch description
// recorded in its own mark, never from a later caller, Windows Terminal or runner environment, and only by the checkout copy
// (creating driver) that wrote it.
import { mkdir, open, readFile, readdir, realpath, rm, stat } from "node:fs/promises"
import { randomInt } from "node:crypto"
import { dirname, basename, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { type Ledger, readLedger, validateLedger } from "../oc-interlink-v2.ts"
import { commandMatches, scratchEnvironment, validateBuild, windowsTokens } from "./lifecycle.ts"
import { assertCreatingDriver, bunArgv, captureLaunch, checkoutRoot, nativeArgv, noteMissingRipgrep, samePendingBuild } from "./source.ts"
import { type Platform, Target, platform, readRegistration, sameRegistrationSpelling } from "./target.ts"
import { type Fetcher, demand, record, sid, stable } from "./wire.ts"
import { checkPowerShellPolicy, WINDOWS_ONLY } from "./windows.ts"
import { ensureWorkOwner, requireWorkOwner, resolveWatchWorkDir, workBase } from "./work-dir.ts"
import { type WindowEffects, captureWatchWindow, focusRecordedWatches, focusWatchWindow, watchWindowName } from "../watch-window.ts"
import { type Build, type ClientMark, type HomeState, type Identity, type LaunchDescription, type Lock, type ProcessProbe, type WatchDescriptor,
  STATE_ROOT_ENV, VIEWER_ROOT_ENVS, TEST_MODE_ENV, TEST_ROOT_ENV, assertTestPaths, atomicJson, authorityPath, defaultProcessProbe, ensureStateRoot, exactPath, homeDirectory, id, nativeFile,
  noRedirect, pathWithin, readHome, requireStateRoot, sameAuthorityPath, sameNativePath, samePath, saveHome, scratchRoot, sourceReceipt, stateRoot, validateClientMark, viewerRootHints, withLock } from "./state.ts"

export const WATCH = fileURLToPath(import.meta.url)
export const ATTACH = fileURLToPath(new URL("./launch/attach-watch.ps1", import.meta.url))
export { VIEWER_STATE_HOME_ENV } from "./state.ts"
const RELEASED_REPAIR_LIMIT = 4
const TERMINAL_REPLY_MS = 15_000, WATCH_ACK_MS = 60_000, MAX_WATCH_ACK_MS = 120_000
const EMPTY = { expectedInstanceId: null, expectedGeneration: null, expectedTransitionVersion: null }
const gone = (value: string): boolean => value === "dead" || value === "alive-mismatch"
export type WatchMark = ClientMark & { watch: WatchDescriptor }
/** What the CLI's preflight established once, before any session, service, ledger, root or window effect. */
export type WatchPlan = { build: Build; terminal: string; launch: LaunchDescription }
export type WatchEffects = { probes: Platform; death: ProcessProbe; build: (directory: string | undefined, launch: LaunchDescription, options?: { quietBunNote?: boolean }) => Promise<Build>;
  launch: () => LaunchDescription | Promise<LaunchDescription>; policy: (powershell: string) => Promise<void>;
  repairStart?: (length: number) => number;
  window?: typeof captureWatchWindow;
  focus?: WindowEffects;
  terminal: () => string | undefined; open: (command: string[], env: NodeJS.ProcessEnv, cwd: string) => Promise<number>;
  spawn: (command: string[], env: NodeJS.ProcessEnv, cwd: string) => { pid: number; exited: Promise<number> };
  sleep: (ms: number) => Promise<void>; now: () => number; fetcher?: Fetcher }
function runtime(injected?: WatchEffects): WatchEffects {
  demand(injected ? process.env[TEST_MODE_ENV] === "1" : process.env[TEST_MODE_ENV] !== "1",
    "TEST SAFETY: complete injected watch effects required in test mode; production refuses injected effects")
  return injected ?? { probes: platform, death: defaultProcessProbe, build: validateBuild, launch: async () => captureLaunch(await scratchRoot()),
    policy: checkPowerShellPolicy, now: () => Date.now(), window: captureWatchWindow,
    sleep: (ms) => Bun.sleep(ms), terminal: () => process.platform === "win32" ? Bun.which("wt.exe") ?? undefined : undefined,
    open: async (command, env, cwd) => {
      const child = Bun.spawn(command, { env, cwd, stdin: "ignore", stdout: "ignore", stderr: "ignore" })
      child.unref() // A slow terminal host must not pin the invoking CLI; never terminate it.
      return new Promise<number>((done) => {
        const timer = setTimeout(() => done(-1), TERMINAL_REPLY_MS)
        void child.exited.then((code) => { clearTimeout(timer); done(code) }, () => { clearTimeout(timer); done(-1) })
      })
    },
    spawn: (command, env, cwd) => Bun.spawn(command, { env, cwd, stdin: "inherit", stdout: "inherit", stderr: "inherit" }) }
}
/**
 * Windows Terminal parses ';' as its command separator anywhere in its command line, even inside a quoted argument after `--`.
 * Refuse a value carrying one BEFORE any provisioning, record, spawn or request, naming it and the two ways forward.
 * No escaping, no alternate launcher and no automatic headless downgrade. The CLI facade shares this for composed commands.
 */
export function assertWatchArguments(values: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(values)) demand(value === undefined || !value.includes(";"),
    `Windows Terminal reads ';' as a command separator even inside a quoted argument, so ${name} cannot contain one (${value}). ` +
    "Choose a location without ';' (the control root, scratch root, home or work folder), or open no window: --headless, or --async for task. Nothing was started or recorded.")
}
/** A viewer needs the Windows PowerShell and fully qualified tools recorded at launch; an empty PowerShell (Linux) is never a watch record. */
function windowsLaunch(launch: LaunchDescription): LaunchDescription {
  const qualified = (value: unknown): boolean => typeof value === "string" && /^[A-Za-z]:\\/.test(value)
  demand(launch.linux === undefined && qualified(launch.powershell),
    "a managed viewer needs the Windows PowerShell recorded in its launch description; a Linux launch has no managed viewer window (use the printed attach recipe)")
  demand(qualified(launch.bun) && qualified(launch.scratchRoot) && typeof launch.path === "string" && !launch.path.includes("|") &&
    launch.path.split(";").every(qualified), "recorded Bun, scratch root and child PATH must be fully qualified Windows paths")
  return launch
}
const CONFIG_FLAG = "--config="
/**
 * [bun, --config=<tracked bunfig>, --no-env-file, --no-install]: the shipped attach script runs exactly this form, so refuse any other shape.
 * The config path MUST be one `--config=` token: Bun 1.4.x given `--config <path>` takes the path as the ENTRY FILE and exits 0 without
 * running the real entry, so a runner started that way would silently never run.
 */
export function bunRecipe(launch: LaunchDescription, argv: string[] = bunArgv(windowsLaunch(launch))): string[] {
  demand(argv.length === 4 && sameNativePath(argv[0] ?? "", launch.bun) && argv[1]!.startsWith(CONFIG_FLAG) && isAbsolute(argv[1]!.slice(CONFIG_FLAG.length)) &&
    argv[2] === "--no-env-file" && argv[3] === "--no-install",
    "recorded Bun recipe is not the shipped [bun, --config=<file>, --no-env-file, --no-install] form (a separate '--config <file>' token runs the file as the entry)")
  return argv
}
const bunConfig = (launch: LaunchDescription): string => bunRecipe(launch)[1]!.slice(CONFIG_FLAG.length)
export function clientPaths(root: string, key: string, dependency: string, env: NodeJS.ProcessEnv = process.env, workDir?: string) {
  demand(isAbsolute(root) && /^[a-f0-9]{64}$/.test(key) && /^dep_[a-f0-9-]+$/.test(dependency), "invalid private client root/key")
  const test = process.env[TEST_MODE_ENV] === "1" ? process.env : env
  demand(workDir === undefined || isAbsolute(workDir), "recorded work folder must be absolute")
  // No captured work folder: the disposable root sits beside this control namespace's own record. Never OS Temp, and never anything a
  // runner's already rebound TEMP or a caller's later environment could select.
  const base = workDir ? workBase(workDir) : join(root, "viewer-disposable")
  if (test[TEST_MODE_ENV] === "1") {
    stateRoot(test)
    demand(test[TEST_ROOT_ENV] && pathWithin(test[TEST_ROOT_ENV]!, root) && !samePath(test[TEST_ROOT_ENV]!, root),
      "TEST SAFETY: private persistent root must be below the explicit test root")
    demand(!workDir || (pathWithin(test[TEST_ROOT_ENV]!, workDir) && !samePath(test[TEST_ROOT_ENV]!, workDir)),
      "TEST SAFETY: recorded work folder must be below the explicit test root")
  }
  return { persistent: join(root, "clients", key), disposable: join(base, key, dependency) }
}
export type ClientPaths = ReturnType<typeof clientPaths> & { config?: string }
/**
 * A viewer of a home's service reads that home's client settings (cli.json, keybinds, plugins, themes), as the home's own windows do:
 * its launcher binds XDG_CONFIG_HOME to <home>\config and OPENCODE_CONFIG_DIR to <home>\config\opencode, beside the registration at
 * <home>\state\opencode\service-local.json. Interlink writes nothing there; a setting changed inside the viewer saves there, as in any of
 * the home's windows. Interlink-owned scratch homes, any other registration path, and a missing or redirected folder keep private settings.
 */
export async function homeClientConfig(registrationFile: string, owned: boolean): Promise<string | undefined> {
  if (owned) return undefined
  const home = dirname(dirname(dirname(registrationFile)))
  if (!sameRegistrationSpelling(registrationFile, nativeFile(home))) return undefined
  const unaliased = (file: string) => realpath(file).then((actual) => sameRegistrationSpelling(file, actual), () => false)
  // A linked external state folder proves the native registration, not that the adjacent client settings belong to it.
  if (!await unaliased(registrationFile)) return undefined
  const config = join(home, "config")
  if (process.env[TEST_MODE_ENV] === "1") demand(process.env[TEST_ROOT_ENV] && pathWithin(process.env[TEST_ROOT_ENV]!, config),
    "TEST SAFETY: home client settings outside explicit test root")
  const settings = join(config, "opencode")
  if (!await unaliased(settings)) return undefined
  await assertTestPaths([settings])
  return await stat(settings).then((item) => item.isDirectory(), () => false) ? config : undefined
}
export function clientEnvironment(paths: ClientPaths, build: Build, inherited: NodeJS.ProcessEnv, launch: LaunchDescription): NodeJS.ProcessEnv {
  const env = scratchEnvironment(paths.disposable, join(paths.disposable, "share", "unused-client.db"), build, inherited, launch)
  const config = paths.config ?? join(paths.persistent, "config")
  const result: NodeJS.ProcessEnv = { ...env, XDG_CONFIG_HOME: config, XDG_STATE_HOME: join(paths.persistent, "state"), OPENCODE_CONFIG_DIR: join(config, "opencode") }
  // A native viewer only attaches: it never receives the control root, scratch root or state-home hint, whatever its builder inherited.
  // The one exception is a positively proved owned home's viewer, which gets recorded values explicitly at spawn (ownedViewerHints).
  for (const key of VIEWER_ROOT_ENVS) delete result[key]
  return result
}
/**
 * CP-017 explicit pass-through, for the native viewer of a POSITIVELY proved public owned scratch home only: the recorded control root,
 * the recorded scratch parent and the path of the home's original <home>/state, as plain paths (no credential, authority, copied XDG
 * destination or discovery). An external home's viewer gets none of the three and keeps its private client roots. If the viewer's record
 * and its home generation's recorded public roots do not match, there is no hint (an ordinary attached viewer), never a guess.
 */
export async function ownedViewerHints(item: WatchMark, target: Target): Promise<NodeJS.ProcessEnv> {
  const home = target.address.home
  if (!home) return {}
  const state = await readHome(home)
  const origin = state?.generations.find((lease) => lease.generation === state.current)
  const scratch = item.watch.launch.scratchRoot
  const proved = !!origin && origin.state === "listening" && origin.generation === item.originGeneration && origin.generation === target.address.generation &&
    origin.instanceId === item.watch.instanceId && origin.instanceId === target.address.instanceId && origin.nativeID === target.address.nativeID &&
    await sameAuthorityPath(origin.controlRoot, item.watch.controlRoot) && await sameAuthorityPath(origin.launch.scratchRoot, scratch) &&
    await sameAuthorityPath(dirname(home), scratch) && await sameAuthorityPath(item.watch.registrationFile, nativeFile(home))
  if (!proved) return {}
  await requireStateRoot(item.watch.controlRoot) // The recorded control root is the public one, by its own marker.
  return viewerRootHints(item.watch.controlRoot, scratch, item.watch.registrationFile)
}
async function mark(value: ClientMark | undefined): Promise<WatchMark> {
  const item = validateClientMark(value)
  demand(item.watch, "client has no source-bound watch descriptor")
  windowsLaunch(item.watch.launch)
  await assertCreatingDriver(item.watch.launch) // Another checkout's viewer record is never used, repaired or focused by this copy.
  demand(item.watch.testRoot === undefined ? process.env[TEST_MODE_ENV] !== "1" : process.env[TEST_MODE_ENV] === "1" &&
    process.env[TEST_ROOT_ENV] && await sameAuthorityPath(item.watch.testRoot, process.env[TEST_ROOT_ENV]!), "fixture client requires the SAME explicit test-mode root")
  return item as WatchMark
}
/** Whether THIS copy created the record's launch. A record another checkout wrote is none of this copy's business. */
const created = async (value: ClientMark): Promise<boolean> => {
  try { await assertCreatingDriver(value.watch!.launch); return true } catch { return false }
}
type Where = { home?: string; root?: string; key?: string }
/** The one external layout Target.ledgerDirectory produces: <control root>/targets/<target key>/work.json. */
export const externalLedgerFile = (root: string, targetKey: string): string => join(resolve(root), "targets", targetKey, "work.json")
async function checkedFile(file: string): Promise<Where> {
  demand(isAbsolute(file) && ["servers.json", "work.json"].includes(basename(file)), "watch requires the existing exact ledger")
  if (process.env[TEST_MODE_ENV] === "1") demand(process.env[TEST_ROOT_ENV] && pathWithin(process.env[TEST_ROOT_ENV]!, file),
    "TEST SAFETY: watch ledger outside explicit test root")
  await assertTestPaths([file])
  file = await authorityPath(file)
  if (basename(file) === "servers.json") {
    const home = dirname(dirname(file))
    demand(exactPath(dirname(file), await authorityPath(homeDirectory(home))), "home ledger path differs")
    return { home }
  }
  const key = basename(dirname(file)), root = dirname(dirname(dirname(file)))
  demand(/^[a-f0-9]{64}$/.test(key) && exactPath(file, await authorityPath(externalLedgerFile(root, key))), "external ledger is not <control root>/targets/<target>/work.json")
  await requireStateRoot(root) // The known public control root's marker, before anything under it is read or changed.
  return { root, key }
}
/** After the record is read: it must belong to exactly the control root and target (or home generation) its ledger path names. */
async function bindMark(where: Where, state: HomeState | Ledger | undefined, item: WatchMark): Promise<void> {
  if (where.home) {
    const origin = (state as HomeState | undefined)?.generations.find((lease) => lease.generation === item.originGeneration)
    demand(origin && await sameAuthorityPath(origin.controlRoot, item.watch.controlRoot), "viewer control root differs from its home generation's recorded control root")
    await requireStateRoot(item.watch.controlRoot)
    return
  }
  demand(item.watch.targetKey === where.key && await sameAuthorityPath(item.watch.controlRoot, where.root!), "viewer record belongs to a different control root or target than this ledger path")
}
async function edit<T>(file: string, run: (clients: ClientMark[], lock: Lock) => Promise<T>, seed?: Target): Promise<T> {
  const where = await checkedFile(file) // Exact layout and known root BEFORE the lock directory can be created.
  return withLock(dirname(file), EMPTY, async (lock) => {
    const state = where.home ? await readHome(where.home) : seed ? await readLedger(dirname(file), seed.address) :
      validateLedger(JSON.parse(await readFile(file, "utf8")))
    demand(state, "watch authority missing; no fallback ledger")
    const clients = ((state as HomeState | Ledger).clients ??= [])
    const result = await run(clients, lock)
    if (where.home) await saveHome(lock, state as HomeState)
    if (!where.home) {
      state.revision++
      await atomicJson(lock, file, state, validateLedger)
    }
    return result
  }, where.home ? "home" : "target") // No port/session lock is acquired; never reverse C3's home -> port order.
}
export async function readWatch(file: string, dependency: string): Promise<WatchMark> {
  const where = await checkedFile(file)
  // Both validators bind the descriptor to this exact home origin or external target before it is returned.
  const state = where.home ? await readHome(where.home) : validateLedger(JSON.parse(await readFile(file, "utf8")))
  const found = (state as HomeState | Ledger | undefined)?.clients?.find((item) => item.dependencyId === dependency)
  demand(found, "exact client dependency missing")
  const item = await mark(found)
  await bindMark(where, state, item)
  return item
}
async function update(file: string, expected: WatchMark, change: (current: WatchMark) => void): Promise<WatchMark> {
  return edit(file, async (clients) => {
    const current = clients.find((item) => item.dependencyId === expected.dependencyId)
    demand(current, "client disappeared; no replacement publication")
    const selected = await mark(current)
    demand(stable(selected.watch) === stable(expected.watch) && selected.originGeneration === expected.originGeneration,
      "client source tuple changed")
    const before = structuredClone(selected)
    change(selected)
    for (const key of ["runner", "child", "childPid", "window"] as const) demand(before[key] === undefined || stable(before[key]) === stable(selected[key]),
      "acknowledged client PID/start/argv cannot be replaced")
    demand(before.state !== "released" || selected.state === "released", "released watch cannot reopen")
    return selected
  })
}
function rootMarker(item: WatchMark, disposable: boolean) {
  return { schemaVersion: 2, owner: "oc-interlink-v2", targetKey: item.watch.targetKey,
    ...(disposable ? { dependencyId: item.dependencyId } : {}), purpose: disposable ? "native-client-disposable" : "native-client-preferences",
    retention: disposable ? "Keep until this exact runner and client are proved exited; no age sweep." : "Retain private v2 config/state/preferences; never copy server or v1 state." }
}
async function prepare(item: WatchMark, owned: boolean): Promise<ClientPaths> {
  const config = await homeClientConfig(item.watch.registrationFile, owned)
  const paths: ClientPaths = { ...clientPaths(item.watch.controlRoot, item.watch.targetKey, item.dependencyId, process.env, item.watch.workDir), ...(config ? { config } : {}) }
  await assertTestPaths([paths.persistent, paths.disposable])
  if (item.watch.workDir) await requireWorkOwner(item.watch.workDir)
  for (const disposable of [false, true]) {
    const root = disposable ? paths.disposable : paths.persistent
    await noRedirect(root); await mkdir(root, { recursive: true }); await noRedirect(root)
    const file = join(root, "test-root-owner.json")
    await noRedirect(file)
    const bytes = await readFile(file, "utf8").catch((error: unknown) => {
      if (record(error)?.code === "ENOENT") return undefined
      throw new Error("private client marker unavailable")
    })
    if (bytes === undefined) {
      demand((await readdir(root)).length === 0, "unmarked nonempty private client root; owner resolution required")
      const handle = await open(file, "wx")
      try { await handle.writeFile(JSON.stringify(rootMarker(item, disposable))); await handle.sync() } finally { await handle.close() }
    }
    demand(stable(JSON.parse(await readFile(file, "utf8"))) === stable(rootMarker(item, disposable)), "private client root owner differs")
  }
  const env = clientEnvironment(paths, item.watch.build, {}, item.watch.launch)
  for (const key of [...(config ? [] : ["XDG_CONFIG_HOME", "OPENCODE_CONFIG_DIR"]), "XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "LOCALAPPDATA",
    "TEMP", "BUN_INSTALL", "BUN_INSTALL_CACHE_DIR", "BUN_RUNTIME_TRANSPILER_CACHE_PATH"]) { // Never create anything in the home's own settings.
    await noRedirect(env[key]!); await mkdir(env[key]!, { recursive: true }); await noRedirect(env[key]!)
  }
  return paths
}
/** The native client's argument vector: the recorded recipe's Bun flags and entry, then the session. Its flags travel in argv, not BUN_OPTIONS. */
export function clientCommand(item: WatchMark): string[] {
  const argv = nativeArgv(item.watch.build, windowsLaunch(item.watch.launch))
  demand(exactPath(argv.at(-1) ?? "", item.watch.build.entry), "recorded native recipe must end with the native entry")
  return [...argv, item.watch.directory, "--server", item.watch.url, "--session", item.watch.sessionId]
}
/** This copy's runner, under the recorded Bun recipe, exactly as attach-watch.ps1 starts it. */
export const watchRunnerCommand = (file: string, item: WatchMark): string[] =>
  [...bunRecipe(item.watch.launch), WATCH, "--ledger", file, "--dependency", item.dependencyId]
/** The shipped attach script's literal parameters, in order. The two roots and the PATH list are the recorded launch's own values. */
function shellParts(file: string, item: WatchMark): Array<[string, string]> {
  const { launch } = item.watch
  const paths = clientPaths(item.watch.controlRoot, item.watch.targetKey, item.dependencyId, process.env, item.watch.workDir)
  return [["-Ledger", file], ["-Dependency", item.dependencyId], ["-PersistentRoot", paths.persistent], ["-DisposableRoot", paths.disposable],
    ["-ControlRoot", item.watch.controlRoot], ["-ScratchRoot", launch.scratchRoot], ["-Bun", launch.bun], ["-BunConfig", bunConfig(launch)],
    // ';' is Windows Terminal's separator: the PATH list crosses as '|', which no Windows path can contain.
    ["-PathList", launch.path.split(";").join("|")], ...(item.watch.testRoot ? [["-TestRoot", item.watch.testRoot] as [string, string]] : [])]
}
export function shellCommand(file: string, item: WatchMark): string[] {
  const { launch } = item.watch
  return [windowsLaunch(launch).powershell, "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ATTACH,
    ...shellParts(file, item).flat()]
}
/** Everything Windows Terminal will parse for this viewer, by name. */
function terminalArguments(file: string, item: WatchMark): Record<string, string> {
  return { PowerShell: item.watch.launch.powershell, "attach script": ATTACH, ...Object.fromEntries(shellParts(file, item)) }
}
export function runnerAcknowledged(item: WatchMark, file: string, runner: Identity, shell: Identity): boolean {
  const args = windowsTokens(shell.commandLine)
  const expected = shellCommand(file, item)
  return commandMatches(runner, watchRunnerCommand(file, item)) && sameNativePath(shell.executable, item.watch.launch.powershell) &&
    args?.length === expected.length && args.every((value, index) => isAbsolute(expected[index]!) ? sameNativePath(value, expected[index]!) : value === expected[index]) &&
    runner.parentPid === shell.pid && shell.processStartedAtMs >= item.watch.createdAtMs && runner.processStartedAtMs >= shell.processStartedAtMs || false
}
export function clientAcknowledged(item: WatchMark, child: Identity): boolean {
  return !!item.runner && item.childPid === child.pid && child.parentPid === item.runner.pid &&
    child.processStartedAtMs >= item.runner.processStartedAtMs && commandMatches(child, clientCommand(item))
}
export function watchReceipt(item: WatchMark, file: string, publicationVerified = true, settings?: ClientPaths, note?: string) {
  // Chosen at launch; the runner applies homeClientConfig again when it starts the client.
  return { ...(settings ? { clientSettings: settings.config ? join(settings.config, "opencode") : "private (this target's Interlink preferences root)" } : {}),
    dependencyId: item.dependencyId, dependencyState: item.state, sessionId: item.watch.sessionId, directory: item.watch.directory,
    instanceId: item.watch.instanceId, originAttachGeneration: item.originGeneration, currentAttachedGeneration: "UNVERIFIED",
    targetKey: item.watch.targetKey, registrationFile: item.watch.registrationFile, publicationVerified,
    ...(item.watch.workDir ? { workDir: item.watch.workDir } : {}),
    clientBuild: item.watch.build, source: sourceReceipt(item.watch.build), driver: item.watch.launch.driver, checkoutRoot: checkoutRoot(item.watch.build),
    ...(item.watch.launch.ripgrepMissing ? { ripgrep: "unavailable" as const } : {}),
    ledgerFile: file, runner: item.runner, child: item.child, childPid: item.childPid,
    activeMeans: "Exact runner/native-child process acknowledgment, not renderer/first-attach or server loaded-commit acceptance.",
    owner: null, warning: basename(file) === "servers.json" ? "Closing this client leaves the service and jobs running. Server death/reconnect does not release this target-keyed client blocker." :
      "A viewer is only a client of the home's service: it blocks nothing. Its local record exists only to clean its disposable root after it exits; after a service restart, reopen it.",
    cleanup: "Private state retained; disposable root retained until repairWatch proves BOTH runner and child exited.", ...(note ? { note } : {}) }
}
type WatchStage = "publication" | "recheck" | "dispatch" | "read"
type WatchFailure = { stage: WatchStage; code: string | null; syscall: string | null; executable: string; remedy?: string }
function watchFailure(stage: WatchStage, error: unknown, executable: string): WatchFailure {
  let code: string | null = null, syscall: string | null = null
  try { // Only OS-shaped fields. Error messages, stacks, paths and arguments may carry authentication material.
    const fields = record(error), c = fields?.code, s = fields?.syscall
    if (typeof c === "string" && /^[A-Z][A-Z0-9_]{0,39}$/.test(c)) code = c
    if (typeof s === "string" && /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(s)) syscall = s
  } catch { /* No safely readable OS details. */ }
  const packaged = /(?:^|[\\/])WindowsApps[\\/]Microsoft\.WindowsTerminal(?:Preview|Canary)?_\d+(?:\.\d+){3}_[a-z0-9]+__[a-z0-9]+[\\/]wt\.exe$/i.test(executable)
  return { stage, code, syscall, executable, ...(stage === "dispatch" && packaged &&
    (code === "EPERM" || code === "EACCES" || code === "ACCESS_DENIED" || code === "ERROR_ACCESS_DENIED") ? {
      remedy: "Windows refused this launch of the Windows Terminal executable in its package folder. " +
        "Try Windows Terminal's App Execution Alias: search Windows Settings for 'App execution aliases' and make sure it is on. " +
        "In the shell running Interlink, put the alias directory ahead of the package folder on PATH (the alias is normally %LOCALAPPDATA%\\Microsoft\\WindowsApps\\wt.exe).",
    } : {}) } // This is the selected executable, not a claim dispatch was reached or created no window.
}
export class WatchError extends Error {
  constructor(readonly receipt: ReturnType<typeof watchReceipt> & { failure?: WatchFailure }) { super("Viewer acknowledgment not observed; inspect the exact receipt before acting.") }
}
// An unavailable adapter or scratch selection can make an implicit task headless. Other preflight refusals stay exact.
export class ViewerUnavailable extends Error {}
// Terminal, launch and build checks the CLI runs BEFORE any session, service, ledger, root or window effect.
export async function watchPreflight(input: { packageDir?: string; terminal: string; root?: string; effects?: WatchEffects }): Promise<WatchPlan> {
  demand(input.terminal === "wt", "unsupported declared terminal; continue headless or request another terminal; no alternate opened")
  if (process.platform !== "win32") throw new ViewerUnavailable(WINDOWS_ONLY)
  const effects = runtime(input.effects)
  const terminal = effects.terminal()
  if (!terminal) throw new ViewerUnavailable("Windows Terminal is unavailable for the requested viewer; run headless or install Windows Terminal. Nothing was started.")
  const launch = windowsLaunch(await effects.launch()) // Capture once here; the mark records this exact value.
  const control = stateRoot(input.root ? { ...process.env, [STATE_ROOT_ENV]: input.root } : process.env)
  assertWatchArguments({ PowerShell: launch.powershell, "attach script": ATTACH, Bun: launch.bun, "Bun config": bunConfig(launch), "control root": control,
    "scratch root": launch.scratchRoot, ...(process.env[TEST_MODE_ENV] === "1" ? { "test root": process.env[TEST_ROOT_ENV] } : {}) })
  await effects.policy(launch.powershell) // Shared read-only execution-policy check: a Group Policy block is named here, before any record exists.
  const build = await effects.build(input.packageDir, launch)
  demand(input.packageDir === undefined || await sameAuthorityPath(build.packageDir, input.packageDir), "explicit native client source differs from the validated checkout; nothing started")
  noteMissingRipgrep(launch)
  return { build, terminal, launch }
}
export async function watchManaged(target: Target, input: { sessionID: string; packageDir?: string; terminal: string;
  root?: string; timeoutMs?: number; effects?: WatchEffects; plan?: WatchPlan }): Promise<ReturnType<typeof watchReceipt>> {
  const effects = runtime(input.effects)
  const { build, terminal, launch } = input.plan ?? await watchPreflight(input)
  demand(sid(input.sessionID) && isAbsolute(target.directory), "existing SID and absolute actual directory required")
  await target.verify()
  demand(sameNativePath((await target.client.getSession(input.sessionID)).location.directory, target.directory), "session actual location differs; no window spawned")
  await target.assertAdmission()
  const env = input.root ? { ...process.env, [STATE_ROOT_ENV]: input.root } : process.env
  const control = await authorityPath(stateRoot(env)) // Read-only: nothing is created until the checks below pass.
  demand(await sameAuthorityPath(control, stateRoot()), "public control root differs; use the recorded OPENCODE_INTERLINK_V2_STATE_ROOT")
  const directory = await target.ledgerDirectory(control)
  const file = join(directory, target.address.home ? "servers.json" : "work.json")
  assertWatchArguments({ ledger: file }) // An owned home name may enter WT here. Check before even resolving/creating a work folder.
  demand(target.address.home || await sameAuthorityPath(file, externalLedgerFile(control, target.address.targetKey)), "external ledger path is not the target-keyed control-root ledger")
  if (target.address.home) { // A viewer of an owned scratch home lives in that home's own control namespace.
    const origin = (await readHome(target.address.home))?.generations.find((lease) => lease.generation === target.address.generation)
    demand(origin && await sameAuthorityPath(origin.controlRoot, control), `this scratch home belongs to control root ${origin?.controlRoot ?? "(unrecorded)"}; run with that OPENCODE_INTERLINK_V2_STATE_ROOT`)
  }
  const workDir = await resolveWatchWorkDir(target.client)
  const item: WatchMark = { dependencyId: id("dep"), originGeneration: target.address.generation, state: "pending", watch: {
    targetKey: target.address.targetKey, registrationFile: target.address.registrationFile, instanceId: target.address.instanceId,
    url: target.address.url, sessionId: input.sessionID, directory: target.directory, build, controlRoot: control,
    createdAtMs: effects.now(), launch, ...(workDir ? { workDir } : {}),
    ...(process.env[TEST_MODE_ENV] === "1" ? { testRoot: process.env[TEST_ROOT_ENV]! } : {}) } }
  assertWatchArguments(terminalArguments(file, item)) // Every Windows Terminal argument is known now: refuse before the work folder, root, record or window is touched.
  if (workDir) await ensureWorkOwner(workDir, process.env.OPENCODE_SESSION_ID)
  const root = await ensureStateRoot(env)
  demand(await sameAuthorityPath(root, control), "control root changed during watch setup")
  await repairReleased(file, effects) // Before this watch publishes a mark; no lock is held across exact-exit repair.
  let paths: ClientPaths | undefined
  let stage: WatchStage = "publication", caught: { stage: WatchStage; error: unknown } | undefined
  try {
    paths = await edit(file, async (clients) => {
      await target.assertAdmission(); clients.push(item)
      return prepare(item, !!target.address.home) // Serialize first-use shared preference markers with the existing ledger lock.
    }, target) // Pending publication completes BEFORE any window/process launch.
    stage = "recheck"
    await target.verify() // A replaced/dead server cannot cause native missing-SID reservation at launch.
    demand(sameNativePath((await target.client.getSession(input.sessionID)).location.directory, target.directory), "session changed before window launch")
    stage = "dispatch"
    const command = [terminal, "-w", watchWindowName(item.dependencyId), "new-tab", "--", ...shellCommand(file, item)]
    // wt.exe's exit is not the native client's ACK. A slow or uncertain launcher can still open the exact window.
    await effects.open(command, clientEnvironment(paths, build, process.env, launch), paths.disposable)
    stage = "read"
    const deadline = effects.now() + Math.min(MAX_WATCH_ACK_MS, Math.max(1, input.timeoutMs ?? WATCH_ACK_MS))
    do {
      const current = await readWatch(file, item.dependencyId)
      if (current.child) return watchReceipt(current, file, true, paths) // Acknowledged (active, or since exited).
      if (current.state === "released") break // Exited before any ACK: not a working window.
      await effects.sleep(100)
    } while (effects.now() < deadline)
  } catch (error) {
    // The pending record may already have a live runner. Never compensate with stop/restart/release.
    caught = { stage, error }
  }
  const kept = await update(file, item, (current) => { if (current.state === "pending") current.state = "lifecycle-ambiguous" }).catch(() => undefined)
  if (kept?.child) return watchReceipt(kept, file, true, paths) // The runner may acknowledge as the deadline is handled.
  const note = caught?.stage === "publication" || caught?.stage === "recheck" ?
    "No window was started by this request. If it left a mark without recorded runner and client identities, repair-dependency cannot clear it. " +
    "A nonreleased mark on an owned scratch home blocks creator-only retirement; ask the user before stopping it, " +
    "and use a user-approved: reason and the exact current acceptance." :
    kept?.state === "released" ? "The viewer exited without an acknowledgment. No working viewer was proved." :
    "No viewer acknowledgment was observed. This exact window may still attach; check it before taking any action. " +
    "The mark stays held while its processes are unresolved. Do not close a working window or start another watch as a retry; use repair-dependency only after both processes are gone."
  const receipt = watchReceipt(kept ?? item, file, !!kept, paths, note)
  throw new WatchError(caught ? { ...receipt, failure: watchFailure(caught.stage, caught.error, terminal) } : receipt)
}
export async function watchRunner(file: string, dependency: string, injected?: WatchEffects): Promise<void> {
  const effects = runtime(injected)
  const initial = await readWatch(file, dependency)
  const paths = await prepare(initial, basename(file) === "servers.json")
  // Revalidate before the real spawn. The CLI's preflight already owns the advisory.
  const build = await effects.build(initial.watch.build.packageDir, initial.watch.launch, { quietBunNote: true })
  demand(samePendingBuild(initial.watch.build, build), "client build changed before attach or its earlier clean sample could not be confirmed")
  const runner = await effects.probes.process(process.pid) as Identity | undefined
  const shell = runner?.parentPid ? await effects.probes.process(runner.parentPid) as Identity | undefined : undefined
  demand(runner && shell && runnerAcknowledged(initial, file, runner, shell), "actual watch runner/source/time/shell lineage unverified")
  const target = await Target.connect(initial.watch.registrationFile, initial.watch.directory, { instanceId: initial.watch.instanceId,
    generation: initial.originGeneration, probes: injected?.probes, fetcher: effects.fetcher })
  demand(target.address.targetKey === initial.watch.targetKey && target.address.url === initial.watch.url, "watch target tuple changed")
  // The explicit --ledger must be exactly where THIS target keeps its viewer records, as the target itself computes it.
  demand(await sameAuthorityPath(file, join(await target.ledgerDirectory(initial.watch.controlRoot), target.address.home ? "servers.json" : "work.json")),
    "watch ledger is not this target's own viewer ledger")
  demand(sameNativePath((await target.client.getSession(initial.watch.sessionId)).location.directory, initial.watch.directory), "existing watch session/location missing")
  const registration = await readRegistration(target.registrationLocation)
  await target.verify() // Password is read only after native registration/identity verification; never persisted.
  const window = await effects.window?.(dependency).catch(() => undefined)
  const child = await edit(file, async (clients) => {
    const item = await mark(clients.find((value) => value.dependencyId === dependency)!)
    demand(stable(item.watch) === stable(initial.watch) && item.originGeneration === initial.originGeneration &&
      !item.runner && !item.childPid && item.state !== "released", "watch runner already admitted or tuple changed")
    item.runner = runner; item.state = "lifecycle-ambiguous"
    if (window) item.window = window
    return undefined
  }).then(async () => {
    await target.verify()
    const env = clientEnvironment(paths, build, process.env, initial.watch.launch)
    Object.assign(env, await ownedViewerHints(initial, target)) // After the exact target/registration recheck above; none for an external home.
    if (registration.password !== undefined) env.OPENCODE_PASSWORD = registration.password
    const child = (() => { try { return effects.spawn(clientCommand(initial), env, paths.disposable) } catch (error) { return error as Error } })()
    if (child instanceof Error) { // A thrown spawn created no client: release, so no permanent unrepairable blocker remains.
      await update(file, initial, (item) => { item.state = "released" }); throw child
    }
    // A failed PID publication must not abandon the wait below: exit still releases, and ACK then stays unproved.
    await update(file, initial, (item) => { item.childPid = child.pid }).catch(() => undefined)
    return child
  })
  await (async () => { // ACK bookkeeping failure leaves ACK unproved; it never abandons the exit wait below.
    const current = await readWatch(file, dependency)
    const identity = await effects.probes.process(child.pid) as Identity | undefined
    if (identity && clientAcknowledged(current, identity) && stable(await effects.probes.process(runner.pid)) === stable(runner) &&
      (!registration.password || (!runner.commandLine.includes(registration.password) && !identity.commandLine.includes(registration.password))))
      await update(file, current, (item) => { item.child = identity; item.state = "active" })
  })().catch(() => undefined)
  await child.exited // This owner waits for exactly its own child; no server-state watcher or respawn loop.
  // The retained spawn handle's exit is positive death of exactly this client, ACK or not; an unproved ACK leaves child unset.
  await update(file, initial, (item) => { item.state = "released" })
  // The runner still uses its disposable roots. repairWatch cleans only after BOTH recorded processes are gone.
}
export async function focusManaged(target: Target, sessionID: string, options?: Parameters<typeof focusWatchWindow>[1]) {
  await target.verify()
  const control = stateRoot()
  const directory = await target.ledgerDirectory(control)
  const file = join(directory, target.address.home ? "servers.json" : "work.json")
  // Exact layout and known control root BEFORE any record is read. No ledger yet means no viewer: say so, do not refuse.
  const where: Where = await stat(file).then(() => true, (error: unknown) => {
    if (record(error)?.code === "ENOENT") return false
    throw error
  }) ? await checkedFile(file) : {}
  const state = target.address.home ? await readHome(target.address.home) : await readLedger(directory, target.address)
  const items = (state?.clients?.filter((item) => item.originGeneration === target.address.generation && item.state !== "released" &&
    item.watch?.targetKey === target.address.targetKey && item.watch.instanceId === target.address.instanceId &&
    item.watch.sessionId === sessionID && sameNativePath(item.watch.directory, target.directory)) ?? []) as WatchMark[]
  // No cross-copy focus: a record another checkout wrote is refused, never acted on or reported as absent.
  for (const item of items) await bindMark(where, state, await mark(item))
  const result = await focusRecordedWatches(items, defaultProcessProbe, { terminal: process.platform === "win32" ? Bun.which("wt.exe") ?? undefined : undefined, ...options })
  return { ...result, instanceId: target.address.instanceId, generation: target.address.generation, sessionId: sessionID,
    repair: result.closedDependencies.map((dependencyId) => ({ command: "repair-dependency", driver: items[0]?.watch.launch.driver, ledger: file, dependencyId })) }
}
/** The watch receipt plus the repair outcome; `held` says why an unproved record and its roots were kept. */
export type RepairReceipt = ReturnType<typeof watchReceipt> & { repaired: boolean; disposableRemoved: boolean; held?: string }
export async function repairWatch(file: string, dependency: string, injected?: WatchEffects): Promise<RepairReceipt> {
  return repairExact(file, dependency, runtime(injected), false)
}
async function repairReleased(file: string, effects: WatchEffects): Promise<void> {
  const warn = (dependency?: string) => console.warn(`Interlink: released viewer-root repair deferred; watch continues. Ledger: ${file}${dependency ? `; dependency: ${dependency}` : ""}. Use repair-dependency for this ledger/mark.`)
  try {
    const where = await checkedFile(file)
    const state = where.home ? await readHome(where.home) : validateLedger(JSON.parse(await readFile(file, "utf8")))
    const candidates = state?.clients?.filter((item) => item.state === "released" && item.watch) ?? []
    const start = candidates.length ? (effects.repairStart ?? randomInt)(candidates.length) : 0 // Unknown early marks must not permanently crowd out later roots.
    let attempted = 0
    // History is retained. Skip roots already removed; at most four extant/uncertain roots incur repair or an error per call.
    for (let index = 0; index < candidates.length; index++) {
      if (attempted >= RELEASED_REPAIR_LIMIT) break
      const candidate = candidates[(start + index) % candidates.length]!
      let selected = false
      try {
        // Another checkout's records are none of this copy's business: skipped without a probe, a budget slot or a warning.
        if (!await created(candidate)) continue
        const item = await mark(candidate)
        await bindMark(where, state, item)
        // No ACK/lineage means neither automatic nor manual repair can ever prove this mark; do not spend a probe slot on it.
        if (!item.runner || !item.child || !commandMatches(item.runner, watchRunnerCommand(file, item)) ||
          !clientAcknowledged(item, item.child)) continue
        const paths = clientPaths(item.watch.controlRoot, item.watch.targetKey, item.dependencyId, process.env, item.watch.workDir)
        if (!await stat(paths.disposable).then(() => true, (error: unknown) => {
          if (record(error)?.code === "ENOENT") return false
          throw error
        })) continue
        attempted++; selected = true
        await repairExact(file, item.dependencyId, effects, true)
      } catch { if (!selected) attempted++; warn(candidate.dependencyId) }
    }
  } catch (error) { if (record(error)?.code !== "ENOENT") warn() }
}
async function repairExact(file: string, dependency: string, effects: WatchEffects, releasedOnly: boolean): Promise<RepairReceipt> {
  const item = await readWatch(file, dependency)
  if (releasedOnly && item.state !== "released") return { ...watchReceipt(item, file), repaired: false, disposableRemoved: false }
  const states: string[] = [] // What each exact-incarnation probe said, so a held record can say why.
  const exited = async (stamp: { pid: number; processStartedAtMs: number }): Promise<boolean> => {
    const state = await effects.death(stamp.pid, stamp.processStartedAtMs)
    states.push(state)
    return gone(state)
  }
  // The runner is probed first; the client only if the runner is proved gone. Unknown is never death.
  const proved = !!(item.runner && item.child && commandMatches(item.runner, watchRunnerCommand(file, item)) && clientAcknowledged(item, item.child)) &&
    await exited(item.runner!) && await exited(item.child!)
  if (!proved) return { ...watchReceipt(item, file), repaired: false, disposableRemoved: false,
    held: states.includes("unknown") ? "exact runner/client exit not proved: process evidence is unknown (for example blocked or unreadable); record and roots held, neither dead nor released" :
      states.length ? "runner or client may still be alive; record and roots held until both are proved gone" : "no acknowledged runner/client identity to prove; record and roots held" }
  const released = await update(file, item, (current) => {
    demand(!releasedOnly || current.state === "released", "automatic repair requires a still-released watch")
    current.state = "released"
  })
  const paths = clientPaths(item.watch.controlRoot, item.watch.targetKey, dependency, process.env, item.watch.workDir)
  await noRedirect(paths.disposable)
  const fileMarker = join(paths.disposable, "test-root-owner.json")
  await noRedirect(fileMarker)
  const marker = await readFile(fileMarker, "utf8").catch((error: unknown) => {
    if (record(error)?.code === "ENOENT") return undefined
    throw new Error("disposable marker unavailable; cleanup not proved")
  })
  if (marker === undefined) {
    const absent = await readdir(paths.disposable).then(() => false).catch((error: unknown) => record(error)?.code === "ENOENT")
    return { ...watchReceipt(released, file), repaired: true, disposableRemoved: absent }
  }
  demand(stable(JSON.parse(marker)) === stable(rootMarker(item, true)), "disposable cleanup owner differs; retained")
  if (item.watch.workDir) await requireWorkOwner(item.watch.workDir)
  const removed = await rm(paths.disposable, { recursive: true }).then(() => true).catch(() => false)
  return { ...watchReceipt(released, file), repaired: true, disposableRemoved: removed } // Exact subdirectory only; never target/Temp parent.
}
if (import.meta.main) {
  const args = process.argv.slice(2)
  void (async () => {
    demand(args.length === 4 && args[0] === "--ledger" && args[2] === "--dependency", "internal watch runner requires exact ledger/dependency")
    await watchRunner(args[1]!, args[3]!)
  })().catch(() => { console.error("Watch runner refused or tracking failed; retain exact dependency; no server action or terminal kill performed."); process.exitCode = 1 })
}
