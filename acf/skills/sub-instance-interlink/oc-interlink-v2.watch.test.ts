// CP-ocp-073 C4, CP-int-016 C2/C3 and Q5 (viewer part). Source-derived fixtures, NOT native window/process/renderer acceptance.
// Every effect below is injected: no Windows Terminal, PowerShell, Bun, service or viewer is started.
// ClientMark/Ledger schema integration is exercised here through the shared validators.
import { afterAll, beforeAll, describe as suite, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { basename, dirname, isAbsolute, join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { type Build, type HomeState, type Identity, type LaunchDescription, type ServerLease, SCRATCH_ROOT_ENV, STATE_ROOT_ENV, TEST_MODE_ENV,
  TEST_ROOT_ENV, ensureStateRoot, homeDirectory, nativeFile, noRedirect, pathWithin, readHome, samePath, scratchRoot, validateHomeState } from "./v2/state.ts"
import { type Runtime, commandMatches, windowsTokens } from "./v2/lifecycle.ts"
import { bunArgv, nativeArgv } from "./v2/source.ts"
import { Target } from "./v2/target.ts"
import { record } from "./v2/wire.ts"
import { main, validateLedger } from "./oc-interlink-v2.ts"
import { watchWindowName } from "./watch-window.ts"
import { ensureWorkOwner, resolveWatchWorkDir, workBase, WORK_HOLD } from "./v2/work-dir.ts"
import { ATTACH, VIEWER_STATE_HOME_ENV, WATCH, type WatchEffects, type WatchMark, WatchError, assertWatchArguments, bunRecipe, clientAcknowledged,
  clientCommand, clientEnvironment, clientPaths, externalLedgerFile, ownedViewerHints, readWatch, repairWatch, runnerAcknowledged, shellCommand,
  watchManaged, watchPreflight, watchReceipt, watchRunner, watchRunnerCommand } from "./v2/watch.ts"

const ROOT = process.env[TEST_ROOT_ENV] || ""
const describe = suite.skipIf(process.platform !== "win32")
const PASSWORD = "FAKE_C4_CONNECTION_PASSWORD_NOT_A_CREDENTIAL"
const SID = "ses_c4_existing"
const CHILD_SID = "ses_c4_child"
const saved = new Map<string, string | undefined>()
const quote = (values: string[]) => values.map((value) => `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`).join(" ")
let serial = 61000
// The creating driver is this copy's CLI; fixture tools are deliberately spaced paths that exist nowhere.
const DRIVER = fileURLToPath(new URL("./oc-interlink-v2.ts", import.meta.url))
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
const TOOLS = "C:\\Fixture Tools"
let scratch = ""
const launchFor = (overrides: Partial<LaunchDescription> = {}): LaunchDescription => ({ version: 1, driver: DRIVER, bun: `${TOOLS}\\bun 1.4.4\\bun.exe`,
  bunVersion: "1.4.4", git: `${TOOLS}\\git\\cmd\\git.exe`, powershell: POWERSHELL,
  path: `${TOOLS}\\bun 1.4.4;${TOOLS}\\git\\cmd;C:\\Windows\\System32;C:\\Windows`, scratchRoot: scratch, ...overrides })
beforeAll(async () => {
  if (process.platform !== "win32") return
  expect(isAbsolute(ROOT)).toBe(true)
  await noRedirect(ROOT); await noRedirect(join(ROOT, "test-root-owner.json"))
  const marker = record(JSON.parse(await readFile(join(ROOT, "test-root-owner.json"), "utf8")))
  expect(process.env.OPENCODE_INTERLINK_V2_TEST_OWNER).toBeTruthy()
  expect(marker?.owner_session).toBe(process.env.OPENCODE_INTERLINK_V2_TEST_OWNER)
  // The parent fixture root can itself be under the invoker's TEMP. Model an independent OS temp location.
  const temp = join(ROOT, `watch-test-temp-${randomUUID()}`)
  await mkdir(temp)
  for (const [key, value] of Object.entries({ [TEST_MODE_ENV]: "1", [TEST_ROOT_ENV]: ROOT, [STATE_ROOT_ENV]: join(ROOT, "c4-control"),
    [SCRATCH_ROOT_ENV]: join(ROOT, "c4-scratch"), TEMP: temp, TMP: temp })) {
    saved.set(key, process.env[key]); process.env[key] = value
  }
  scratch = await scratchRoot()
  expect(pathWithin(ROOT, scratch) && !samePath(scratch, ROOT)).toBe(true)
  await mkdir(scratch, { recursive: true })
  // The work-folder and temp variables below are read directly by the code under test, and an agent's shell sets all three: no ambient
  // value may decide a fixture's outcome. A test that needs one sets it itself and restores this baseline.
  for (const key of ["OPENCODE_WORK_DIR", "OPENCODE_SYSTEM_TMPDIR", "OPENCODE_SESSION_ID"]) { saved.set(key, process.env[key]); delete process.env[key] }
})
afterAll(() => { for (const [key, value] of saved) {
  if (value === undefined) delete process.env[key]
  if (value !== undefined) process.env[key] = value
} })

// semicolon places a ';' where Windows Terminal would read it: the control root or the owned home (whose ledger path it is).
async function fixture(owned = false, homeLayout = false, semicolon?: "control" | "home") {
  const launch = launchFor()
  const token = randomUUID(), home = join(owned ? scratch : ROOT, `c4-${token}${semicolon === "home" ? ";home" : ""}`)
  const project = join(home, "project 'semi; %unicode-Ω")
  const root = join(ROOT, "c4-controls", token, `control '%unicode-Ω${semicolon === "control" ? ";root" : ""}`)
  process.env[STATE_ROOT_ENV] = root
  // homeLayout: an external (not Interlink-owned) service registered where a launcher-run home puts it, like the daily home.
  const registrationFile = owned || homeLayout ? nativeFile(home) : join(home, "harness-service.json")
  const database = join(home, "share", "fixture.db")
  const source = join(dirname(DRIVER), "..", "..", "..", "packages")
  const build: Build = { packageDir: join(source, "cli"), entry: join(source, "cli", "src", "index.ts"),
    preload: join(source, "tui", "node_modules", "@opentui", "solid", "scripts", "a preload with spaces;Ω.js"), commit: "0123456789abcdef0123456789abcdef01234567" }
  await mkdir(project, { recursive: true }); await mkdir(dirname(registrationFile), { recursive: true })
  await writeFile(join(home, "test-root-owner.json"), JSON.stringify({ owner: "cp073-c4-fixture", purpose: "injected native-client contract",
    retention: "Parent retains bounded fixture evidence; no native service or DB", credential_free: true, database }))
  const processes = new Map<number, Identity>()
  const server: Identity = { pid: ++serial, processStartedAtMs: 1_000, executable: launch.bun, commandLine: "fixture service, never executed", parentPid: 11 }
  processes.set(server.pid, server)
  const registration = { id: `fixture-native-${randomUUID()}`, version: "local", url: "http://127.0.0.1:28920", pid: server.pid, password: PASSWORD }
  const writeRegistration = () => writeFile(registrationFile, JSON.stringify(registration))
  await writeRegistration()
  if (owned) {
    await ensureStateRoot()
    await mkdir(homeDirectory(home))
    const runner: Identity = { pid: ++serial, processStartedAtMs: 900, executable: launch.bun, commandLine: "fixture owned server runner", parentPid: 11 }
    const lease: ServerLease = { instanceId: `inst_${randomUUID()}`, generation: `gen_${randomUUID()}`, creator: `owner_${randomUUID()}`,
      port: 28920, build, controlRoot: root, launch, spawnOperation: `op_${randomUUID()}`, state: "listening", nativeID: registration.id,
      allocator: { pid: 11, processStartedAtMs: 800 }, spawnIntent: true, childSpawnIntent: true, handed: false,
      ptyShutdownUnconfirmed: false, createdAt: "source-derived fixture", runnerPid: runner.pid, runner, childPid: server.pid, child: server }
    const state: HomeState = { schemaVersion: 2, home, database, revision: 0, current: lease.generation, generations: [lease], clients: [] }
    await writeFile(join(homeDirectory(home), "servers.json"), JSON.stringify(validateHomeState(state)))
  }
  let clock = 1_800_000_000_000
  const control = { missing: false, mismatch: false, terminal: "fixture-wt.exe" as string | undefined, badBuild: false,
    wrongChild: false, childUnverified: false, wrongParent: false, wrongTime: false, spawnThrows: false, openCode: 0, exitCode: 0,
    opens: [] as Array<{ command: string[]; env: NodeJS.ProcessEnv; cwd: string }>,
    spawns: [] as Array<{ command: string[]; env: NodeJS.ProcessEnv; cwd: string }>,
    requests: [] as Array<{ method: string; path: string }>,
    onOpen: undefined as (() => Promise<void>) | undefined, run: undefined as Promise<void> | undefined,
    finish: undefined as (() => void) | undefined, child: undefined as Identity | undefined,
    config: [] as unknown[], configError: false,
    // The launch description the injected capture returns NOW; a watch records the value it saw once, then never asks again.
    launch: undefined as LaunchDescription | undefined, launches: 0, policyCalls: [] as string[], policyBlocked: false,
    builds: [] as Array<LaunchDescription | undefined> }
  const effects: WatchEffects = {
    probes: { process: async (pid) => processes.get(pid), listeners: async () => ({ known: true, pids: [registration.pid] }) },
    death: async (pid, start) => {
      const found = processes.get(pid)
      return !found ? "dead" : found.processStartedAtMs === start ? "alive-match" : "alive-mismatch"
    },
    build: async (_directory, requested) => { control.builds.push(requested); return control.badBuild ? { ...build, packageDir: join(build.packageDir, "elsewhere") } : build },
    launch: () => { control.launches++; return structuredClone(control.launch ?? launch) },
    policy: async (shell) => { control.policyCalls.push(shell); if (control.policyBlocked) throw new Error("PowerShell script execution blocked by Group Policy") },
    terminal: () => control.terminal,
    open: async (command, env, cwd) => { control.opens.push({ command, env, cwd }); await control.onOpen?.(); return control.openCode },
    spawn: (command, env, cwd) => {
      if (control.spawnThrows) throw new Error("fixture spawn failure: no process created")
      control.spawns.push({ command, env, cwd })
      const pid = ++serial
      const runner = processes.get(process.pid)!
      const identity: Identity = { pid, processStartedAtMs: runner.processStartedAtMs + 100, executable: command[0]!,
        parentPid: control.wrongParent ? runner.pid + 1 : runner.pid,
        commandLine: quote(control.wrongChild ? [...command, "--standalone"] : command) }
      if (control.wrongTime) identity.processStartedAtMs = runner.processStartedAtMs - 1
      if (!control.childUnverified) processes.set(pid, identity)
      control.child = identity
      const exited = new Promise<number>((done) => { control.finish = () => { processes.delete(pid); done(control.exitCode) } })
      return { pid, exited }
    },
    now: () => clock, sleep: async (ms) => { clock += ms },
    fetcher: async (url, request) => {
      const path = new URL(url).pathname
      control.requests.push({ method: String(request.method), path })
      expect(record(request.headers)?.Authorization).toBe(`Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`)
      if (path === "/api/info") return Response.json({ version: "local", pid: registration.pid, urls: [], paths: { tmp: join(home, "tmp") } })
      if (path === "/api/config") return control.configError ? new Response(null, { status: 503 }) : Response.json(control.config)
      if (path === `/api/session/${SID}`) return control.missing ? new Response(null, { status: 404 }) :
        Response.json({ data: { id: SID, location: { directory: control.mismatch ? join(home, "other-project") : project } } })
      if (path === `/api/session/${CHILD_SID}`) return Response.json({ data: { id: CHILD_SID, parentID: SID, location: { directory: project } } })
      throw new Error("unexpected fixture operation: no server write/lifecycle route allowed")
    },
  }
  const target = () => Target.connect(registrationFile, project, { probes: effects.probes, fetcher: effects.fetcher })
  const watch = async (terminal = "wt", controlRoot = root) => watchManaged(await target(), { sessionID: SID, packageDir: build.packageDir, terminal,
    root: controlRoot, timeoutMs: 1, effects })
  const pending = async () => {
    const error = await watch().catch((value: unknown) => value)
    expect(error).toBeInstanceOf(WatchError)
    const receipt = (error as WatchError).receipt
    return { file: receipt.ledgerFile, item: await readWatch(receipt.ledgerFile, receipt.dependencyId) }
  }
  const startRunner = async (file: string, item: WatchMark) => {
    const shell: Identity = { pid: ++serial, processStartedAtMs: item.watch.createdAtMs + 10,
      executable: item.watch.launch.powershell, parentPid: ++serial,
      commandLine: quote(shellCommand(file, item)) }
    const runner: Identity = { pid: process.pid, processStartedAtMs: shell.processStartedAtMs + 10, executable: item.watch.launch.bun,
      commandLine: quote(watchRunnerCommand(file, item)), parentPid: shell.pid }
    processes.set(shell.pid, shell); processes.set(runner.pid, runner)
    control.run = watchRunner(file, item.dependencyId, effects)
    return { runner, shell }
  }
  const waitState = async (file: string, dependency: string, state: WatchMark["state"], attempts = 200) => {
    for (let attempt = 0; attempt < attempts; attempt++) {
      const item = await readWatch(file, dependency)
      if (item.state === state && (state !== "lifecycle-ambiguous" || item.childPid)) return item
      await new Promise((done) => setTimeout(done, 5))
    }
    throw new Error("fixture publication did not reach required state; no native fallback")
  }
  return { home, project, root, build, launch, server, registrationFile, registration, writeRegistration, processes, effects, control,
    target, watch, pending, startRunner, waitState }
}
type Fixture = Awaited<ReturnType<typeof fixture>>

describe("C4 native explicit-client path and external-service boundary", () => {
  test.skipIf(process.env.OPENCODE_INTERLINK_V2_TEST_CASE_TWINS !== "1")("case twins: a viewer cannot publish into a different physical control root", async () => {
    const f = await fixture(), twin = join(dirname(f.root), basename(f.root).replace(/^control/, "Control"))
    await mkdir(twin, { recursive: true })
    await expect(f.watch("wt", twin)).rejects.toThrow("public control root differs")
    expect(f.control.opens).toEqual([])
    expect(await readdir(twin)).toEqual([])
    const ordinary = f.root[0]!.toLowerCase() + f.root.slice(1)
    const attempted = await f.watch("wt", ordinary).catch((error: unknown) => error)
    expect(attempted).toBeInstanceOf(WatchError) // Recorder returned a terminal PID with no child ACK; published only to f.root.
    const receipt = (attempted as WatchError).receipt
    expect(receipt.ledgerFile.startsWith(f.root)).toBe(true)
    expect(await readWatch(receipt.ledgerFile, receipt.dependencyId)).toMatchObject({ watch: { controlRoot: f.root } })
    expect(f.control.opens).toHaveLength(1)
  })

  test("T008 window identity publishes atomically in both existing ledgers; child focus uses its root without opening", async () => {
    for (const owned of [false, true]) {
      const f = await fixture(owned), pending = await f.pending()
      const window = { windowName: watchWindowName(pending.item.dependencyId), windowHandle: 88, terminalPid: 7, terminalStartedAtMs: 70 }
      f.effects.window = async () => window
      await f.startRunner(pending.file, pending.item)
      const active = await f.waitState(pending.file, pending.item.dependencyId, "active")
      expect(active.window).toEqual(window)
      expect(f.control.opens[0]!.command.slice(1, 4)).toEqual(["-w", window.windowName, "new-tab"])
      let foreground = 0, clock = 0
      f.effects.focus = { birth: (pid) => f.processes.get(pid)?.processStartedAtMs,
        probe: () => ({ valid: true, terminalPid: 7, terminalStartedAtMs: 70, windowClass: "CASCADIA_HOSTING_WINDOW_CLASS", named: true, minimized: false, foreground }),
        raise: async () => { foreground = 88; return 0 }, now: () => clock, sleep: async (ms) => { clock += ms } }
      const log = console.log, outputs: string[] = []
      const priorRoot = process.env[STATE_ROOT_ENV]; process.env[STATE_ROOT_ENV] = f.root
      console.log = (...args: unknown[]) => { outputs.push(args.join(" ")) }
      try {
        await main(["focus", "--service-file", f.registrationFile, "--instance", active.watch.instanceId, "--generation", active.originGeneration,
          "--session", CHILD_SID, "--json"], { probes: f.effects.probes, fetcher: f.effects.fetcher } as unknown as Runtime, f.effects)
      } finally { console.log = log; process.env[STATE_ROOT_ENV] = priorRoot; f.control.finish!(); await f.control.run }
      expect(JSON.parse(outputs.at(-1)!)).toMatchObject({ state: "focused", sessionId: SID, requestedSessionId: CHILD_SID })
      expect(f.control.opens).toHaveLength(1)
      expect(f.control.requests.every((request) => request.method === "GET")).toBe(true)
    }
  })
  test("existing SID/location required; nonexistent SID or mismatched actual directory launches NOTHING", async () => {
    for (const failure of ["missing", "mismatch"] as const) {
      const f = await fixture(); f.control[failure] = true
      await expect(f.watch()).rejects.toThrow(failure === "mismatch" ? "location" : "404")
      expect(f.control.opens).toEqual([]); expect(f.control.spawns).toEqual([])
      expect(existsSync(f.root)).toBe(false)
      expect(f.control.requests.every((item) => item.method === "GET")).toBe(true)
    }
  })
  test("wrong build and unsupported/unavailable declared terminal fail without alternate/listener/root", async () => {
    const f = await fixture(); f.control.badBuild = true
    await expect(f.watch()).rejects.toThrow("differs from the validated checkout")
    f.control.badBuild = false
    await expect(f.watch("cmd")).rejects.toThrow("unsupported declared terminal")
    f.control.terminal = undefined
    await expect(f.watch()).rejects.toThrow("unavailable")
    expect(f.control.opens).toEqual([]); expect(f.control.spawns).toEqual([]); expect(existsSync(f.root)).toBe(false)
  })
  test("pending is durable BEFORE terminal launch; exit code zero is NOT client ACK", async () => {
    const f = await fixture()
    f.control.onOpen = async () => {
      const directory = await (await f.target()).ledgerDirectory(f.root)
      const ledger = JSON.parse(await readFile(join(directory, "work.json"), "utf8"))
      expect(ledger.clients).toHaveLength(1)
      expect(ledger.clients[0].state).toBe("pending")
      expect(ledger.clients[0].runner).toBeUndefined()
    }
    const result = await f.pending()
    expect(result.item.state).toBe("lifecycle-ambiguous")
    expect(f.control.opens).toHaveLength(1); expect(f.control.spawns).toHaveLength(0)
    expect((await repairWatch(result.file, result.item.dependencyId, f.effects)).repaired).toBe(false)
  })
  test("same watchManaged path returns active ONLY after the actual injected runner/native-child ACK", async () => {
    for (const throwsAfterAck of [false, true]) {
      const f = await fixture()
      f.control.onOpen = async () => {
        const file = join(await (await f.target()).ledgerDirectory(f.root), "work.json")
        const clients = JSON.parse(await readFile(file, "utf8")).clients as WatchMark[]
        const item = clients.at(-1)!
        expect(item.state).toBe("pending")
        await f.startRunner(file, item)
        await f.waitState(file, item.dependencyId, "active")
        if (throwsAfterAck) throw Object.assign(new Error("fixture launcher lost its result"), { code: "EIO", syscall: "spawn" })
      }
      try {
        const receipt = await f.watch()
        expect(receipt.dependencyState).toBe("active")
        expect(receipt.runner?.pid).toBe(process.pid)
        expect(receipt.child?.pid).toBe(f.control.child?.pid)
        expect(receipt).not.toHaveProperty("failure")
        expect(receipt).not.toHaveProperty("note")
        const mark = await readWatch(receipt.ledgerFile, receipt.dependencyId)
        const paths = clientPaths(f.root, mark.watch.targetKey, mark.dependencyId)
        expect(JSON.stringify(receipt)).toBe(JSON.stringify(watchReceipt(mark, receipt.ledgerFile, true, paths)))
      } finally { f.control.finish?.(); await f.control.run }
    }
  })
  test("reports a safe dispatch failure and the alias remedy only for denied package images", async () => {
    const packaged = "C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal_1.0.0.0_x64__fixture\\wt.exe"
    const alias = "C:\\Fixture Profile\\Microsoft\\WindowsApps\\wt.exe"
    const perPackageAlias = "C:\\Fixture Profile\\Microsoft\\WindowsApps\\Microsoft.WindowsTerminal_8wekyb3d8bbwe\\wt.exe"
    for (const [executable, code, needsAlias] of [[packaged, "EPERM", true], [packaged, "EACCES", true], [packaged, "ACCESS_DENIED", true],
      [alias, "EPERM", false], [perPackageAlias, "EPERM", false], [packaged, "ENOENT", false]] as const) {
      const f = await fixture()
      f.control.terminal = executable
      f.control.onOpen = async () => {
        throw Object.assign(new Error(`raw failure ${PASSWORD}`), { code, syscall: "uv_spawn", path: PASSWORD, spawnargs: [PASSWORD] })
      }
      const error = await f.watch().catch((value: unknown) => value)
      expect(error).toBeInstanceOf(WatchError)
      const receipt = (error as WatchError).receipt
      expect(receipt.failure).toEqual({ stage: "dispatch", code, syscall: "uv_spawn", executable, ...(needsAlias ? {
        remedy: "Windows refused this launch of the Windows Terminal executable in its package folder. " +
          "Try Windows Terminal's App Execution Alias: search Windows Settings for 'App execution aliases' and make sure it is on. " +
          "In the shell running Interlink, put the alias directory ahead of the package folder on PATH (the alias is normally %LOCALAPPDATA%\\Microsoft\\WindowsApps\\wt.exe).",
      } : {}) })
      expect(JSON.stringify(receipt)).not.toContain(PASSWORD)
      expect(receipt.publicationVerified).toBe(true)
      expect(receipt.dependencyState).toBe("lifecycle-ambiguous")
      expect(receipt.note).toContain("This exact window may still attach")
      expect((await readWatch(receipt.ledgerFile, receipt.dependencyId)).state).toBe("lifecycle-ambiguous")
      expect(f.control.opens.map(({ command }) => command[0])).toEqual([executable])
      expect(f.control.spawns).toEqual([])
      expect(f.control.requests.every(({ method }) => method === "GET")).toBe(true)
    }
  })
  test("distinguishes publication, recheck and ACK-read failures from terminal dispatch", async () => {
    const published = await fixture(), target = await published.target()
    await ensureStateRoot()
    await mkdir(join(published.root, "clients", target.address.targetKey, "config"), { recursive: true })
    const blocked = await published.watch().catch((value: unknown) => value) as WatchError
    expect(blocked).toBeInstanceOf(WatchError)
    expect(blocked.receipt.failure).toEqual({ stage: "publication", code: null, syscall: null, executable: published.control.terminal! })
    expect(blocked.receipt.publicationVerified).toBe(false)
    expect(blocked.receipt.note).toStartWith("No window was started by this request.")
    expect(blocked.receipt.note).toContain("If it left a mark without recorded runner and client identities")
    expect(blocked.receipt.note).not.toContain("may still attach")
    expect(published.control.opens).toEqual([])

    const rechecked = await fixture(), changing = await rechecked.target(), verify = changing.verify.bind(changing)
    let checks = 0
    changing.verify = async () => {
      if (++checks === 2) throw Object.assign(new Error(PASSWORD), { code: `EACCES ${PASSWORD}`, syscall: `open(${PASSWORD})` })
      await verify()
    }
    const stale = await watchManaged(changing, { sessionID: SID, terminal: "wt", root: rechecked.root, effects: rechecked.effects })
      .catch((value: unknown) => value) as WatchError
    expect(stale).toBeInstanceOf(WatchError)
    expect(stale.receipt.failure).toEqual({ stage: "recheck", code: null, syscall: null, executable: rechecked.control.terminal! })
    expect(stale.receipt.publicationVerified).toBe(true)
    expect(stale.receipt.note).toStartWith("No window was started by this request.")
    expect(stale.receipt.note).toContain("repair-dependency cannot clear it")
    expect(stale.receipt.note).toContain("blocks creator-only retirement")
    expect(stale.receipt.note).toContain("a user-approved: reason and the exact current acceptance")
    expect(stale.receipt.note).not.toContain("may still attach")
    expect(rechecked.control.opens).toEqual([])

    const unreadable = await fixture()
    const ledger = join(await (await unreadable.target()).ledgerDirectory(unreadable.root), "work.json")
    unreadable.control.onOpen = async () => { await writeFile(ledger, "{invalid fixture JSON") }
    const read = await unreadable.watch().catch((value: unknown) => value) as WatchError
    expect(read).toBeInstanceOf(WatchError)
    expect(read.receipt.failure).toEqual({ stage: "read", code: null, syscall: null, executable: unreadable.control.terminal! })
    expect(read.receipt.publicationVerified).toBe(false)
    expect(read.receipt.note).toContain("This exact window may still attach")
    expect(await readFile(ledger, "utf8")).toBe("{invalid fixture JSON") // Failure does not rewrite a record it cannot prove.
  })
  test("failed/unknown terminal launcher keeps its mark; no alternate window or service fallback", async () => {
    const f = await fixture(); f.control.openCode = -1
    const before = await readFile(f.registrationFile, "utf8")
    const pending = await f.pending()
    expect(pending.item.state).toBe("lifecycle-ambiguous")
    expect(f.control.opens).toHaveLength(1); expect(f.control.spawns).toEqual([])
    expect(await readFile(f.registrationFile, "utf8")).toBe(before)
  })
  test("a slow exact ACK after fifteen seconds is accepted; after the deadline the held mark can still become active", async () => {
    for (const timeoutMs of [undefined, 1_000]) {
      const f = await fixture()
      f.control.openCode = -1 // An ambiguous WT reply is not an exact native-client refusal.
      const start = f.effects.now(), advance = f.effects.sleep
      const file = join(await (await f.target()).ledgerDirectory(f.root), "work.json")
      f.effects.sleep = async () => {
        await advance(5_000)
        if (f.effects.now() - start === 20_000) {
          const item = (JSON.parse(await readFile(file, "utf8")).clients as WatchMark[]).at(-1)!
          await f.startRunner(file, item)
          await f.waitState(file, item.dependencyId, "active")
        }
      }
      const outcome = await watchManaged(await f.target(), { sessionID: SID, terminal: "wt", root: f.root, timeoutMs, effects: f.effects })
        .catch((error: unknown) => error)
      if (timeoutMs === undefined) {
        expect(outcome).toMatchObject({ dependencyState: "active", publicationVerified: true, source: { state: "clean" } })
        expect(f.effects.now() - start).toBe(20_000)
      } else {
        expect(outcome).toBeInstanceOf(WatchError)
        const receipt = (outcome as WatchError).receipt
        expect(receipt.dependencyState).toBe("lifecycle-ambiguous")
        expect(receipt.failure).toBeUndefined()
        expect(receipt.note).toContain("This exact window may still attach")
        expect(receipt.note).toContain("Do not close a working window")
        expect(f.control.spawns).toHaveLength(0)
        await f.startRunner(file, await readWatch(file, receipt.dependencyId))
        await f.waitState(file, receipt.dependencyId, "active")
      }
      expect(f.control.opens).toHaveLength(1); expect(f.control.spawns).toHaveLength(1)
      f.control.finish!(); await f.control.run
    }
  })

  test("no rg does not prevent a watch; a real source mismatch still refuses before effects", async () => {
    const f = await fixture(), notes: unknown[][] = [], warn = console.warn
    f.control.launch = { ...f.launch, ripgrepMissing: true }
    f.control.badBuild = true
    await expect(f.watch()).rejects.toThrow("explicit native client source differs")
    expect(f.control.opens).toHaveLength(0)
    f.control.badBuild = false
    try {
      console.warn = (...args: unknown[]) => { notes.push(args) }
      const outcome = await f.watch().catch((error: unknown) => error)
      expect(outcome).toBeInstanceOf(WatchError) // Fake WT never opens; prove the actual launch passed preflight and recorded one attempt.
      expect((outcome as WatchError).receipt.ripgrep).toBe("unavailable")
      expect(f.control.opens).toHaveLength(1)
      expect(notes.filter(([line]) => typeof line === "string" && line.includes("ripgrep (rg)")).length).toBeLessThanOrEqual(1)
    } finally { console.warn = warn }
  })
  test("CP-086: a viewer asked for a child session opens its root, where the TUI shows the child's permission asks", async () => {
    const f = await fixture(); f.control.openCode = -1
    const error = await main(["watch", "--service-file", f.registrationFile, "--session", CHILD_SID, "--package-dir", f.build.packageDir, "--terminal", "wt"],
      { probes: f.effects.probes, fetcher: f.effects.fetcher } as unknown as Runtime, f.effects).catch((value: unknown) => value)
    expect(error).toBeInstanceOf(WatchError)
    expect(record((error as WatchError).receipt)?.sessionId).toBe(SID)
    expect(f.control.opens).toHaveLength(1); expect(f.control.requests.every((item) => item.method === "GET")).toBe(true)
  })
  test("external watch is only GETs plus client spawn; registration/service bytes remain unchanged", async () => {
    const f = await fixture()
    const before = await readFile(f.registrationFile, "utf8")
    const pending = await f.pending()
    await f.startRunner(pending.file, pending.item)
    const active = await f.waitState(pending.file, pending.item.dependencyId, "active")
    expect(active.runner?.pid).toBe(process.pid)
    expect(active.child?.pid).toBe(f.control.child?.pid)
    expect(f.control.spawns[0]!.command).toEqual([...nativeArgv(f.build, f.launch), f.project, "--server", f.registration.url, "--session", SID])
    expect(f.control.spawns[0]!.command[0]).toBe(f.launch.bun)
    expect(f.control.spawns[0]!.env.OPENCODE_PASSWORD).toBe(PASSWORD)
    expect(JSON.stringify(f.control.spawns[0]!.command)).not.toContain(PASSWORD)
    expect(await readFile(pending.file, "utf8")).not.toContain(PASSWORD)
    expect(f.control.requests.every((item) => item.method === "GET")).toBe(true)
    expect(await readFile(f.registrationFile, "utf8")).toBe(before)
    f.control.finish!(); await f.control.run
    expect((await readWatch(pending.file, pending.item.dependencyId)).state).toBe("released")
    expect(f.processes.has(f.server.pid)).toBe(true) // Client exit NEVER disposes/interrupts/stops the service.
  })
  test("TEST mode cannot fall through to actual native/window effects", async () => {
    const f = await fixture()
    await expect(watchManaged(await f.target(), { sessionID: SID, packageDir: f.build.packageDir, terminal: "wt" })).rejects.toThrow("complete injected")
    expect(f.control.opens).toEqual([])
  })
})

describe("C4 constructed preferences/cache footprint and secret boundary", () => {
  test("v1 caller sentinels are not copied/migrated; retained and disposable roots are deliberate", async () => {
    const f = await fixture()
    const caller = join(f.home, "simulated-v1-caller")
    await mkdir(caller)
    const sentinels = ["tui.json", "kv.json", "model.json", "history.json"]
    for (const name of sentinels) await writeFile(join(caller, name), `V1_SENTINEL_${name}`)
    const result = await f.pending()
    const paths = clientPaths(f.root, result.item.watch.targetKey, result.item.dependencyId)
    const env = clientEnvironment(paths, f.build, { SystemRoot: "C:\\Windows", XDG_CONFIG_HOME: caller, XDG_STATE_HOME: caller,
      XDG_DATA_HOME: caller, XDG_CACHE_HOME: caller, HOME: caller, USERPROFILE: caller, OPENCODE_DB: join(caller, "v1.db"),
      OPENCODE_CONFIG_CONTENT: "DO_NOT_INHERIT", OPENCODE_CLI_CONFIG_CONTENT: "DO_NOT_INHERIT", OPENCODE_PASSWORD: "INHERITED_WRONG",
      OPENAI_API_KEY: "FAKE_PROVIDER_KEY", ANTHROPIC_API_KEY: "FAKE_PROVIDER_KEY", GOOGLE_API_KEY: "FAKE_PROVIDER_KEY",
      BUN_OPTIONS: "--preload=DO_NOT_IMPORT", NODE_OPTIONS: "--require=DO_NOT_IMPORT", OPENCODE_SYSTEM_TMPDIR: caller,
      PATH: "C:\\CALLER_PATH_SENTINEL", [STATE_ROOT_ENV]: caller, [SCRATCH_ROOT_ENV]: caller,
      ISC_JOB: "DO_NOT_INHERIT", ICM_CONFIG: caller, SAMS_CONFIG: caller }, f.launch)
    expect(env.XDG_CONFIG_HOME).toBe(join(paths.persistent, "config")); expect(env.XDG_STATE_HOME).toBe(join(paths.persistent, "state"))
    for (const key of ["HOME", "USERPROFILE", "XDG_DATA_HOME", "XDG_CACHE_HOME", "TEMP", "OPENCODE_DB", "BUN_INSTALL_CACHE_DIR", "BUN_RUNTIME_TRANSPILER_CACHE_PATH"])
      expect(pathWithin(paths.disposable, env[key]!)).toBe(true)
    for (const key of ["OPENCODE_PASSWORD", "OPENCODE_CONFIG_CONTENT", "OPENCODE_CLI_CONFIG_CONTENT", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GOOGLE_API_KEY",
      "NODE_OPTIONS", "OPENCODE_SYSTEM_TMPDIR", "ISC_JOB", "ICM_CONFIG", "SAMS_CONFIG"]) expect(env[key]).toBeUndefined()
    expect(env.BUN_OPTIONS ?? "").not.toContain("DO_NOT_IMPORT") // Bun's flags travel in argv; no caller option can reach the viewer.
    expect(env.PATH ?? "").not.toContain("CALLER_PATH_SENTINEL")
    expect(env[STATE_ROOT_ENV]).toBeUndefined(); expect(env[SCRATCH_ROOT_ENV]).toBeUndefined() // The native viewer gets neither Interlink root.
    expect(JSON.stringify(env)).not.toContain(caller)
    // No captured work folder: the disposable root sits under the control root's own viewer-disposable, never OS Temp.
    expect(pathWithin(join(f.root, "viewer-disposable"), paths.disposable)).toBe(true)
    expect(pathWithin(tmpdir(), paths.disposable)).toBe(false)
    for (const root of [paths.persistent, paths.disposable]) expect(existsSync(join(root, "test-root-owner.json"))).toBe(true)
    for (const name of sentinels) expect(await readFile(join(caller, name), "utf8")).toBe(`V1_SENTINEL_${name}`)
    expect(existsSync(join(caller, "cli.json"))).toBe(false)
    expect(await readdir(join(paths.persistent, "config", "opencode"))).toEqual([])
  })
  test("confusable test control path outside marked root refuses before root I/O", () => {
    expect(() => clientPaths("C:\\outside-never-accessed\\control", "a".repeat(64), `dep_${randomUUID()}`)).toThrow("TEST SAFETY")
    expect(() => clientPaths(join(ROOT, "control"), "..", `dep_${randomUUID()}`)).toThrow("root/key")
  })
  test("one target keeps preferences but gives different watches separate disposable subdirectories", async () => {
    const f = await fixture()
    const a = await f.pending(); const b = await f.pending()
    const left = clientPaths(f.root, a.item.watch.targetKey, a.item.dependencyId)
    const right = clientPaths(f.root, b.item.watch.targetKey, b.item.dependencyId)
    expect(left.persistent).toBe(right.persistent)
    expect(left.disposable).not.toBe(right.disposable)
    expect(pathWithin(dirname(left.disposable), right.disposable)).toBe(true)
  })
  test("post-WT sanitizer strips profile/inherited overrides BEFORE Bun; no duplicate validation authority", async () => {
    const script = await readFile(ATTACH, "utf8")
    const strip = script.indexOf("GetEnvironmentVariables()")
    const invoke = script.indexOf('& $Bun "--config=$BunConfig" --no-env-file --no-install $runner')
    expect(strip).toBeGreaterThan(0); expect(invoke).toBeGreaterThan(strip)
    expect(script.indexOf("$roots =")).toBeGreaterThan(strip)
    expect(script).toContain("BUN_RUNTIME_TRANSPILER_CACHE_PATH")
    expect(script).toContain("XDG_CONFIG_HOME = \"$PersistentRoot\\config\"")
    // Both Interlink roots and the recorded PATH are set afresh AFTER the strip, from literal parameters.
    expect(script).toContain("OPENCODE_INTERLINK_V2_STATE_ROOT = $ControlRoot")
    expect(script).toContain("OPENCODE_INTERLINK_V2_SCRATCH_ROOT = $ScratchRoot")
    expect(script).toContain("PATH = $path -join ';'")
    for (const duplicate of ["Get-Content", "Get-FileHash", "Test-Path", "ConvertFrom-Json", "New-Item"])
      expect(script).not.toContain(duplicate)
    expect(script).not.toContain("OPENCODE_PASSWORD"); expect(script).not.toMatch(/password/i)
    expect(script).not.toContain("--standalone"); expect(script).not.toContain(" serve "); expect(script).not.toContain(" install ")
  })
})

describe("A home's viewer loads that home's client settings", () => {
  const SENTINEL = '{ "keybinds": { "session_interrupt": "ctrl+x k" } } // HOME_CLI_SENTINEL'
  async function homeSettings(home: string) {
    const settings = join(home, "config", "opencode")
    await mkdir(settings, { recursive: true }); await writeFile(join(settings, "cli.json"), SENTINEL)
    return settings
  }
  // The launch receipt names the settings chosen; the runner, which spawns the client, chooses them again from the same mark.
  async function viewer(f: Fixture) {
    const error = await f.watch().catch((value: unknown) => value)
    expect(error).toBeInstanceOf(WatchError)
    const receipt = (error as WatchError).receipt
    const item = await readWatch(receipt.ledgerFile, receipt.dependencyId)
    await f.startRunner(receipt.ledgerFile, item)
    await f.waitState(receipt.ledgerFile, item.dependencyId, "active")
    const env = f.control.spawns.at(-1)!.env
    f.control.finish!(); await f.control.run
    return { env, receipt, paths: clientPaths(f.root, item.watch.targetKey, item.dependencyId) }
  }
  test("a launcher-layout home's viewer reads <home>\\config\\opencode; state stays private; nothing is written there", async () => {
    const f = await fixture(false, true)
    const settings = await homeSettings(f.home)
    const before = await readdir(settings)
    const { env, receipt, paths } = await viewer(f)
    expect(receipt.clientSettings).toBe(settings)
    expect(env.XDG_CONFIG_HOME).toBe(join(f.home, "config")); expect(env.OPENCODE_CONFIG_DIR).toBe(settings)
    expect(env.XDG_STATE_HOME).toBe(join(paths.persistent, "state"))
    for (const key of ["HOME", "USERPROFILE", "XDG_DATA_HOME", "XDG_CACHE_HOME", "TEMP", "OPENCODE_DB"]) expect(pathWithin(paths.disposable, env[key]!)).toBe(true)
    expect(env.OPENCODE_CLI_CONFIG_CONTENT).toBeUndefined(); expect(env.OPENCODE_CONFIG).toBeUndefined()
    expect(await readdir(settings)).toEqual(before)
    expect(await readFile(join(settings, "cli.json"), "utf8")).toBe(SENTINEL)
    expect(existsSync(join(paths.persistent, "config"))).toBe(false) // No private settings were made for it.
  })
  test("confusable: the same layout without that folder keeps private settings, and says so", async () => {
    const f = await fixture(false, true)
    const { env, receipt, paths } = await viewer(f)
    expect(receipt.clientSettings).toStartWith("private")
    expect(env.OPENCODE_CONFIG_DIR).toBe(join(paths.persistent, "config", "opencode"))
    expect(existsSync(join(f.home, "config"))).toBe(false) // Never created in the home.
  })
  test("the runner applies the rule again when it starts the client: a folder made after launch is used", async () => {
    const f = await fixture(false, true)
    const error = await f.watch().catch((value: unknown) => value)
    const receipt = (error as WatchError).receipt
    expect(receipt.clientSettings).toStartWith("private")
    const settings = await homeSettings(f.home)
    const item = await readWatch(receipt.ledgerFile, receipt.dependencyId)
    await f.startRunner(receipt.ledgerFile, item)
    await f.waitState(receipt.ledgerFile, item.dependencyId, "active")
    expect(f.control.spawns.at(-1)!.env.OPENCODE_CONFIG_DIR).toBe(settings)
    f.control.finish!(); await f.control.run
  })
  test("confusable: an owned scratch home with that folder, or another registration path beside one, keeps private settings", async () => {
    for (const owned of [true, false]) {
      const f = await fixture(owned, false)
      const settings = await homeSettings(f.home)
      const { env, receipt, paths } = await viewer(f)
      expect(receipt.clientSettings).toStartWith("private")
      expect(env.XDG_CONFIG_HOME).toBe(join(paths.persistent, "config"))
      expect(env.OPENCODE_CONFIG_DIR).toBe(join(paths.persistent, "config", "opencode"))
      expect(await readFile(join(settings, "cli.json"), "utf8")).toBe(SENTINEL)
    }
  })
  test("confusable: a redirected settings folder keeps private settings", async () => {
    const f = await fixture(false, true)
    const elsewhere = await homeSettings(join(f.home, "elsewhere"))
    await mkdir(join(f.home, "config"), { recursive: true })
    await symlink(elsewhere, join(f.home, "config", "opencode"), "junction")
    const { env, receipt } = await viewer(f)
    expect(receipt.clientSettings).toStartWith("private")
    expect(env.OPENCODE_CONFIG_DIR).not.toBe(join(f.home, "config", "opencode"))
    expect(await readFile(join(elsewhere, "cli.json"), "utf8")).toBe(SENTINEL)
  })
})

describe("C4 actual runner/native-child ACK and exact-exit lifetime", () => {
  test("runner command/source, shell lineage and creation time distinguish confusable positives", async () => {
    const f = await fixture(); const pending = await f.pending()
    const { launch } = pending.item.watch
    const shell: Identity = { pid: 71001, processStartedAtMs: pending.item.watch.createdAtMs + 10, parentPid: 71000,
      executable: launch.powershell, commandLine: quote(shellCommand(pending.file, pending.item)) }
    const runner: Identity = { pid: 71002, processStartedAtMs: shell.processStartedAtMs + 10, parentPid: shell.pid,
      executable: launch.bun, commandLine: quote(watchRunnerCommand(pending.file, pending.item)) }
    expect(runnerAcknowledged(pending.item, pending.file, runner, shell)).toBe(true)
    expect(runnerAcknowledged(pending.item, pending.file, { ...runner, parentPid: 9 }, shell)).toBe(false)
    expect(runnerAcknowledged(pending.item, pending.file, runner, { ...shell, processStartedAtMs: pending.item.watch.createdAtMs - 1 })).toBe(false)
    expect(runnerAcknowledged(pending.item, pending.file, { ...runner, commandLine: quote([launch.bun, "-e", WATCH]) }, shell)).toBe(false)
    expect(runnerAcknowledged(pending.item, pending.file, runner, { ...shell, commandLine: quote([...shellCommand(pending.file, pending.item), "extra"]) })).toBe(false)
    expect(runnerAcknowledged(pending.item, pending.file, { ...runner, executable: `${TOOLS}\\other\\bun.exe` }, shell)).toBe(false)
    expect(runnerAcknowledged(pending.item, pending.file, runner, { ...shell, executable: `${TOOLS}\\other\\powershell.exe` })).toBe(false)
    const command = shellCommand(pending.file, pending.item)
    expect(command.join(" ")).not.toContain("semi;") // The project path (which carries ';') is never a Windows Terminal argument.
    expect(command.join(" ")).not.toContain(PASSWORD)
    expect(commandMatches(runner, watchRunnerCommand(pending.file, pending.item))).toBe(true)
  })
  test("wrong child argv, missing ACK, wrong parent or birth time NEVER become active; own spawn-handle exit releases without ACK", async () => {
    for (const field of ["wrongChild", "childUnverified", "wrongParent", "wrongTime"] as const) {
      const f = await fixture(); f.control[field] = true
      const pending = await f.pending()
      await f.startRunner(pending.file, pending.item)
      const kept = await f.waitState(pending.file, pending.item.dependencyId, "lifecycle-ambiguous")
      expect(kept.child).toBeUndefined()
      expect(kept.runner).toBeDefined()
      f.control.finish!(); await f.control.run
      f.processes.delete(process.pid)
      const released = await readWatch(pending.file, pending.item.dependencyId)
      expect(released.state).toBe("released") // Positive exit of exactly the spawned client; no permanent retirement blocker.
      expect(released.child).toBeUndefined() // ACK is still NOT claimed.
      expect((await repairWatch(pending.file, pending.item.dependencyId, f.effects)).repaired).toBe(false)
    }
  })
  test("a thrown client spawn releases its mark (no process exists) and the runner still fails visibly", async () => {
    const f = await fixture(); f.control.spawnThrows = true
    const pending = await f.pending()
    await f.startRunner(pending.file, pending.item)
    await expect(f.control.run!).rejects.toThrow("fixture spawn failure")
    const item = await readWatch(pending.file, pending.item.dependencyId)
    expect(item.state).toBe("released"); expect(item.childPid).toBeUndefined(); expect(item.runner).toBeDefined()
  })
  test("server death/replacement/reconnect NEVER release a still-live client or attest its new generation", async () => {
    const f = await fixture(); const pending = await f.pending()
    await f.startRunner(pending.file, pending.item)
    const active = await f.waitState(pending.file, pending.item.dependencyId, "active")
    expect(clientAcknowledged(active, f.control.child!)).toBe(true)
    f.processes.delete(f.server.pid)
    f.registration.id = "successor-incarnation"; f.registration.pid = ++serial; await f.writeRegistration()
    const repaired = await repairWatch(pending.file, pending.item.dependencyId, f.effects)
    expect(repaired.repaired).toBe(false); expect(repaired.dependencyState).toBe("active")
    expect(repaired.originAttachGeneration).toBe(pending.item.originGeneration)
    expect(repaired.currentAttachedGeneration).toBe("UNVERIFIED")
    f.control.finish!(); await f.control.run
    expect((await readWatch(pending.file, pending.item.dependencyId)).state).toBe("released")
  })
  test("replacement before runner attach: an owned scratch home refuses; a home's viewer attaches to its current service", async () => {
    const owned = await fixture(true); const kept = await owned.pending()
    owned.registration.id = "replaced-before-attach"; await owned.writeRegistration()
    await owned.startRunner(kept.file, kept.item)
    await expect(owned.control.run!).rejects.toThrow("conflicts with owned home generation") // Scratch keeps its generation rule.
    expect(owned.control.spawns).toEqual([])
    expect((await readWatch(kept.file, kept.item.dependencyId)).state).toBe("lifecycle-ambiguous")
    const f = await fixture(); const pending = await f.pending() // CP-ocp-086 §3 #5: a viewer is a client of the home, not a dependency.
    f.registration.id = "replaced-before-attach"; await f.writeRegistration()
    await f.startRunner(pending.file, pending.item)
    await f.waitState(pending.file, pending.item.dependencyId, "active")
    expect(f.control.spawns).toHaveLength(1)
    expect(f.control.spawns[0]!.command).toContain(pending.item.watch.url) // Same recorded address; a moved URL still refuses.
    f.control.finish!(); await f.control.run
    expect((await readWatch(pending.file, pending.item.dependencyId)).state).toBe("released")
  })
  test("exact child exit releases only itself; cleanup waits BOTH deaths and retains other clients/preferences", async () => {
    const f = await fixture(); const pending = await f.pending(); const other = await f.pending()
    const paths = clientPaths(f.root, pending.item.watch.targetKey, pending.item.dependencyId)
    const otherPaths = clientPaths(f.root, other.item.watch.targetKey, other.item.dependencyId)
    await writeFile(join(paths.persistent, "state", "preference-sentinel"), "PRIVATE_V2_PREF")
    await f.startRunner(pending.file, pending.item)
    await f.waitState(pending.file, pending.item.dependencyId, "active")
    f.control.finish!(); await f.control.run
    expect((await readWatch(pending.file, pending.item.dependencyId)).state).toBe("released")
    expect((await readWatch(other.file, other.item.dependencyId)).state).toBe("lifecycle-ambiguous")
    const held = await repairWatch(pending.file, pending.item.dependencyId, f.effects)
    expect(held.disposableRemoved).toBe(false)
    expect(held.held).toContain("may still be alive") // The runner process is still the live test process: held, with the reason named.
    f.processes.delete(process.pid)
    expect((await repairWatch(pending.file, pending.item.dependencyId, f.effects)).disposableRemoved).toBe(true)
    expect(existsSync(paths.disposable)).toBe(false); expect(existsSync(otherPaths.disposable)).toBe(true)
    expect(await readFile(join(paths.persistent, "state", "preference-sentinel"), "utf8")).toBe("PRIVATE_V2_PREF")
    expect(f.processes.has(f.server.pid)).toBe(true)
  })
  test("unknown process evidence (blocked or unreadable) is held and says so; it is neither death nor release", async () => {
    const f = await fixture(); const pending = await f.pending()
    await f.startRunner(pending.file, pending.item)
    await f.waitState(pending.file, pending.item.dependencyId, "active")
    f.control.finish!(); await f.control.run
    f.effects.death = async () => "unknown"
    const held = await repairWatch(pending.file, pending.item.dependencyId, f.effects)
    expect(held.repaired).toBe(false); expect(held.disposableRemoved).toBe(false)
    expect(held.held).toContain("unknown")
    expect(existsSync(clientPaths(f.root, pending.item.watch.targetKey, pending.item.dependencyId).disposable)).toBe(true)
    expect((await readWatch(pending.file, pending.item.dependencyId)).state).toBe("released")
  })
  test("a confusable wrong owner marker blocks cleanup after exact death; no broad removal", async () => {
    const f = await fixture(); const pending = await f.pending()
    const paths = clientPaths(f.root, pending.item.watch.targetKey, pending.item.dependencyId)
    await f.startRunner(pending.file, pending.item)
    await f.waitState(pending.file, pending.item.dependencyId, "active")
    f.control.finish!(); await f.control.run; f.processes.delete(process.pid)
    await writeFile(join(paths.disposable, "test-root-owner.json"), JSON.stringify({ owner: "OTHER_OWNER" }))
    await expect(repairWatch(pending.file, pending.item.dependencyId, f.effects)).rejects.toThrow("owner differs")
    expect(existsSync(paths.disposable)).toBe(true)
    expect(existsSync(paths.persistent)).toBe(true)
  })
  test("service-file attach to owned home uses C3 clients across generations, never caller-local hiding", async () => {
    const f = await fixture(true); const pending = await f.pending()
    expect(pending.file).toBe(join(homeDirectory(f.home), "servers.json"))
    expect((await f.target()).address.class).toBe("external-service")
    const state = (await readHome(f.home))!
    expect(state.clients.filter((item) => item.state !== "released").map((item) => item.dependencyId)).toEqual([pending.item.dependencyId])
    const prior = state.generations[0]!
    state.generations.push({ ...prior, instanceId: `inst_${randomUUID()}`, generation: `gen_${randomUUID()}`, creator: `owner_${randomUUID()}` })
    state.current = state.generations[1]!.generation
    await writeFile(pending.file, JSON.stringify(validateHomeState(state)))
    expect((await readHome(f.home))!.clients[0]!.originGeneration).toBe(prior.generation)
    expect((await repairWatch(pending.file, pending.item.dependencyId, f.effects)).repaired).toBe(false)
    expect(f.control.spawns).toEqual([])
  })
})

describe("C4 shared client-mark schema in the existing home and external ledgers", () => {
  test("external work.json clients must be bound to that exact target, unique, and descriptor-bearing", async () => {
    const f = await fixture(); const pending = await f.pending()
    const ledger = JSON.parse(await readFile(pending.file, "utf8"))
    expect(validateLedger(ledger).clients).toHaveLength(1)
    // A message pins a refusal this file's own code produces; a D-form or malformed launch is the shared validator's refusal, whatever its wording.
    const variants: Array<[string | undefined, (value: Record<string, any>) => void]> = [
      ["not bound", (value) => { value.clients[0].watch.targetKey = "b".repeat(64) }],
      ["not bound", (value) => { value.clients[0].watch.registrationFile = join(f.home, "other-service.json") }],
      ["duplicate", (value) => { value.clients.push(structuredClone(value.clients[0])) }],
      ["source-bound watch descriptor", (value) => { delete value.clients[0].watch }],
      ["unexpected client field", (value) => { value.clients[0].environment = { OPENCODE_PASSWORD: PASSWORD } }],
      ["conflicting native client PID", (value) => { value.clients[0].childPid = 7; value.clients[0].child = { ...f.server } }],
      ["watch descriptor", (value) => { value.clients[0].watch.password = PASSWORD }],
      [undefined, (value) => { delete value.clients[0].watch.launch }], // A pre-launch-description (daily) mark is not adopted by this copy.
      [undefined, (value) => { value.clients[0].watch.launch.powershell = 7 }],
      [undefined, (value) => { value.clients[0].watch.launch.secret = PASSWORD }],
    ]
    for (const [message, change] of variants) {
      const copy = structuredClone(ledger); change(copy)
      if (message) expect(() => validateLedger(copy)).toThrow(message); else expect(() => validateLedger(copy)).toThrow()
    }
  })
  test("home servers.json binds the native file and origin; a D-form descriptorless mark cannot enter P", async () => {
    const f = await fixture(true); const pending = await f.pending()
    const state = JSON.parse(await readFile(pending.file, "utf8")) as HomeState
    expect(validateHomeState(state).clients).toHaveLength(1)
    const unbound = structuredClone(state)
    unbound.clients.push({ dependencyId: `dep_${randomUUID()}`, originGeneration: state.generations[0]!.generation, state: "pending" })
    expect(() => validateHomeState(unbound)).toThrow("source-bound watch descriptor")
    for (const change of [(value: HomeState) => { value.clients[0]!.watch!.registrationFile = join(f.home, "harness-service.json") },
      (value: HomeState) => { value.clients[0]!.watch!.instanceId = `inst_${randomUUID()}` }]) {
      const copy = structuredClone(state); change(copy)
      expect(() => validateHomeState(copy)).toThrow("watch home/origin tuple conflicts")
    }
  })
})

describe("CP-ocp-112 reader-first captured work-folder records", () => {
  // The unchanged pre-change reader lives only in the private comparison harness; here the two mark forms coexist in this copy's validators.
  test("new and legacy marks coexist in BOTH ledgers; a legacy mark keeps its recorded roots", async () => {
    for (const owned of [false, true]) {
      const f = await fixture(owned), legacy = await f.pending(), next = await f.pending()
      const ledger = JSON.parse(await readFile(next.file, "utf8"))
      const selected = ledger.clients.find((m: WatchMark) => m.dependencyId === next.item.dependencyId) as WatchMark
      selected.watch.workDir = join(f.home, "captured-work")
      await ensureWorkOwner(selected.watch.workDir, "ses_cp112fixture")
      const validate = owned ? validateHomeState : validateLedger
      expect(validate(structuredClone(ledger)).clients).toHaveLength(2)
      const released = structuredClone(ledger)
      released.clients.find((m: WatchMark) => m.dependencyId === next.item.dependencyId).state = "released"
      expect(validate(released).clients).toHaveLength(2)
      expect(ledger.clients[0].watch.workDir).toBeUndefined()
      await writeFile(next.file, JSON.stringify(validate(ledger)))
      const newMark = await readWatch(next.file, next.item.dependencyId)
      const oldMark = await readWatch(legacy.file, legacy.item.dependencyId)
      const paths = clientPaths(f.root, newMark.watch.targetKey, newMark.dependencyId, {}, newMark.watch.workDir)
      expect(pathWithin(workBase(selected.watch.workDir), paths.disposable)).toBe(true)
      const owner = JSON.parse(await readFile(join(workBase(selected.watch.workDir), "owner.json"), "utf8"))
      expect(owner).toMatchObject({ session: "ses_cp112fixture", project: "acf-instance-interlink", hold: WORK_HOLD })
      const before = process.env.OPENCODE_WORK_DIR
      process.env.OPENCODE_WORK_DIR = join(f.home, "later-unrelated-work")
      try {
        expect(clientPaths(f.root, oldMark.watch.targetKey, oldMark.dependencyId).disposable).not.toContain(selected.watch.workDir)
        const shell = shellCommand(next.file, newMark).join("\n")
        expect(shell).toContain(paths.disposable)
        expect(shell).not.toContain(process.env.OPENCODE_WORK_DIR!)
        await f.startRunner(next.file, newMark)
        await f.waitState(next.file, newMark.dependencyId, "active")
        expect(f.control.spawns.at(-1)!.cwd).toBe(paths.disposable)
        expect(f.control.spawns.at(-1)!.env.OPENCODE_WORK_DIR).toBeUndefined()
        expect(f.control.spawns.at(-1)!.env.TEMP).toBe(join(paths.disposable, "tmp"))
        f.control.finish!(); await f.control.run; f.processes.delete(process.pid)
        expect((await repairWatch(next.file, newMark.dependencyId, f.effects)).disposableRemoved).toBe(true)
        expect(existsSync(paths.disposable)).toBe(false)
        expect(existsSync(clientPaths(f.root, oldMark.watch.targetKey, oldMark.dependencyId).disposable)).toBe(true)
        expect((await readWatch(legacy.file, oldMark.dependencyId)).watch.workDir).toBeUndefined()
      } finally {
        if (before === undefined) delete process.env.OPENCODE_WORK_DIR; else process.env.OPENCODE_WORK_DIR = before
      }
    }
  })
  test("retained legacy mark repairs after the caller's variable changes; no ambient relocation", async () => {
    const f = await fixture(), pending = await f.pending(), before = process.env.OPENCODE_WORK_DIR
    const paths = clientPaths(f.root, pending.item.watch.targetKey, pending.item.dependencyId)
    process.env.OPENCODE_WORK_DIR = join(f.home, "new-configured-folder")
    try {
      await f.startRunner(pending.file, pending.item)
      await f.waitState(pending.file, pending.item.dependencyId, "active")
      expect(f.control.spawns[0]!.cwd).toBe(paths.disposable)
      f.control.finish!(); await f.control.run; f.processes.delete(process.pid)
      expect((await repairWatch(pending.file, pending.item.dependencyId, f.effects)).disposableRemoved).toBe(true)
      expect(existsSync(join(f.home, "new-configured-folder"))).toBe(false)
    } finally {
      if (before === undefined) delete process.env.OPENCODE_WORK_DIR; else process.env.OPENCODE_WORK_DIR = before
    }
  })
})

describe("CP-ocp-112 writer captures caller or service-loaded config once", () => {
  const restore = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  test("no variable and no key is the control-root viewer-disposable path and the recorded mark shape", async () => {
    const before = process.env.OPENCODE_WORK_DIR; delete process.env.OPENCODE_WORK_DIR
    try {
      const f = await fixture(false, true), pending = await f.pending()
      expect(pending.item.watch.workDir).toBeUndefined()
      expect(Object.keys(pending.item.watch).sort()).toEqual(["targetKey", "registrationFile", "instanceId", "url", "sessionId", "directory", "build", "controlRoot", "createdAtMs", "launch", "testRoot"].sort())
      const paths = clientPaths(f.root, pending.item.watch.targetKey, pending.item.dependencyId)
      expect(f.control.opens[0]!.cwd).toBe(paths.disposable)
      expect(paths.disposable).toBe(join(f.root, "viewer-disposable", pending.item.watch.targetKey, pending.item.dependencyId))
      expect(f.control.requests.filter((r) => r.path === "/api/config")).toHaveLength(1)
      expect(existsSync(join(f.home, "work"))).toBe(false)
    } finally { restore("OPENCODE_WORK_DIR", before) }
  })
  test("console-style environment / no variable uses the selected service document, not the differing live-tree file", async () => {
    const before = process.env.OPENCODE_WORK_DIR, priorConfig = process.env.OPENCODE_CONFIG_DIR; delete process.env.OPENCODE_WORK_DIR
    try {
      const f = await fixture(false, true), selected = join(f.home, "service-config", "b", "service.jsonc")
      const live = join(f.home, "config", "opencode", "service.jsonc")
      const expected = join(f.home, "slot-work"), decoy = join(f.home, "wrong-live-work")
      for (const p of [selected, live]) await mkdir(dirname(p), { recursive: true })
      await writeFile(selected, JSON.stringify({ work_dir: expected }))
      await writeFile(live, JSON.stringify({ work_dir: decoy }))
      process.env.OPENCODE_CONFIG_DIR = dirname(live)
      // This is the authenticated config.get reply from the service using OPENCODE_CONFIG=selected.
      // The live file is present and disagrees; it is deliberately not a service-loaded document.
      f.control.config = [{ type: "directory", path: join(f.home, "config", "opencode") },
        { type: "document", path: selected, info: JSON.parse(await readFile(selected, "utf8")) }]
      const pending = await f.pending(), paths = clientPaths(f.root, pending.item.watch.targetKey, pending.item.dependencyId, {}, pending.item.watch.workDir)
      expect(pending.item.watch.workDir).toBe(expected)
      expect(f.control.opens[0]!.cwd).toBe(paths.disposable)
      expect(paths.disposable.startsWith(workBase(expected))).toBe(true)
      expect(existsSync(decoy)).toBe(false)
      expect(f.control.requests.filter((r) => r.path === "/api/config")).toHaveLength(1)
      await f.startRunner(pending.file, pending.item); await f.waitState(pending.file, pending.item.dependencyId, "active")
      expect(f.control.spawns[0]!.cwd).toBe(paths.disposable)
      f.control.finish!(); await f.control.run; f.processes.delete(process.pid)
      expect((await repairWatch(pending.file, pending.item.dependencyId, f.effects)).disposableRemoved).toBe(true)
    } finally { restore("OPENCODE_WORK_DIR", before); restore("OPENCODE_CONFIG_DIR", priorConfig) }
  })
  test("caller variable wins without a config RPC; runner and repair ignore later variable and temp changes", async () => {
    const keys = ["OPENCODE_WORK_DIR", "OPENCODE_SESSION_ID", "TEMP", "TMP", "TMPDIR", "OPENCODE_SYSTEM_TMPDIR"]
    const saved = new Map(keys.map((k) => [k, process.env[k]]))
    try {
      const f = await fixture(), chosen = join(f.home, "caller-work")
      process.env.OPENCODE_WORK_DIR = chosen; process.env.OPENCODE_SESSION_ID = "ses_cp112caller"
      f.control.config = [{ type: "document", info: { work_dir: join(f.home, "wrong-config-work") } }]
      const pending = await f.pending(), paths = clientPaths(f.root, pending.item.watch.targetKey, pending.item.dependencyId, {}, pending.item.watch.workDir)
      expect(pending.item.watch.workDir).toBe(chosen)
      expect(f.control.requests.filter((r) => r.path === "/api/config")).toHaveLength(0)
      expect(JSON.parse(await readFile(join(workBase(chosen), "owner.json"), "utf8"))).toMatchObject({ session: "ses_cp112caller", hold: WORK_HOLD })
      const later = join(f.home, "later-never-used")
      process.env.OPENCODE_WORK_DIR = later
      for (const key of ["TEMP", "TMP", "TMPDIR"]) process.env[key] = join(paths.disposable, "tmp")
      delete process.env.OPENCODE_SYSTEM_TMPDIR
      await f.startRunner(pending.file, pending.item); await f.waitState(pending.file, pending.item.dependencyId, "active")
      expect(f.control.spawns[0]!.cwd).toBe(paths.disposable)
      expect(f.control.spawns[0]!.env.OPENCODE_WORK_DIR).toBeUndefined()
      expect(f.control.spawns[0]!.env.TEMP).toBe(join(paths.disposable, "tmp"))
      f.control.finish!(); await f.control.run; f.processes.delete(process.pid)
      expect((await repairWatch(pending.file, pending.item.dependencyId, f.effects)).disposableRemoved).toBe(true)
      expect(existsSync(paths.disposable)).toBe(false); expect(existsSync(later)).toBe(false)
    } finally { for (const [key, value] of saved) restore(key, value) }
  })
  test("Core validation: relative/equal/inside/contains temp are ignored before creation; a sibling lookalike is accepted", async () => {
    const f = await fixture(), before = process.env.OPENCODE_WORK_DIR
    // A fixture-local OS temp folder (tmpdir() follows TEMP/TMP): every candidate stays inside the explicit test root, never the real temp.
    const tempKeys = ["TEMP", "TMP", "TMPDIR"], priorTemp = new Map(tempKeys.map((key) => [key, process.env[key]]))
    await mkdir(join(f.home, "os-temp"))
    for (const key of tempKeys) process.env[key] = join(f.home, "os-temp")
    const system = tmpdir()
    expect(samePath(system, join(f.home, "os-temp"))).toBe(true)
    const warn = console.warn, warnings: unknown[][] = []; console.warn = (...args: unknown[]) => { warnings.push(args) }
    try {
      const relative = `relative-cp112-${randomUUID()}`
      const values = [relative, system, join(system, `not-work-${randomUUID()}`), dirname(system)]
      for (const value of values) {
        process.env.OPENCODE_WORK_DIR = value
        expect(await resolveWatchWorkDir((await f.target()).client)).toBeUndefined()
        expect(await resolveWatchWorkDir((await f.target()).client)).toBeUndefined()
      }
      expect(warnings).toHaveLength(values.length)
      expect(existsSync(values[2]!)).toBe(false)
      expect(f.control.requests.filter((r) => r.path === "/api/config")).toHaveLength(0)
      const sibling = `${system}-cp112-${randomUUID()}`
      process.env.OPENCODE_WORK_DIR = sibling
      expect(await resolveWatchWorkDir((await f.target()).client)).toBe(sibling)
      expect(existsSync(sibling)).toBe(true)
      const alias = join(f.home, "temp-alias")
      await symlink(system, alias, "junction"); process.env.OPENCODE_WORK_DIR = alias
      expect(await resolveWatchWorkDir((await f.target()).client)).toBeUndefined()
      expect(warnings.at(-1)).toEqual(["Interlink agent work folder ignored", { value: alias, reason: "overlaps the OS temp folder" }])
      const pending = await f.pending(); expect(pending.item.watch.workDir).toBeUndefined()
    } finally { console.warn = warn; restore("OPENCODE_WORK_DIR", before); for (const [key, value] of priorTemp) restore(key, value) }
  })
  test("an escaping work-folder junction is refused before mkdir, including a physical case twin", async () => {
    const f = await fixture(), root = join(f.home, "confined"), caseTwin = process.env.OPENCODE_INTERLINK_V2_TEST_CASE_TWINS === "1"
    // The outside sentinel is still inside the parent-owned run; only the nested fixture's test root excludes it.
    const outside = join(f.home, caseTwin ? "Confined" : "outside"), link = join(root, "escape"), sentinel = join(outside, "sentinel.txt")
    await mkdir(root); await mkdir(outside)
    await writeFile(sentinel, "not touched", { flag: "wx" })
    await writeFile(join(root, "test-root-owner.json"), JSON.stringify({ owner_session: process.env.OPENCODE_INTERLINK_V2_TEST_OWNER,
      purpose: "Nested work-folder confinement test", retention: "as long as the parent proof" }), { flag: "wx" })
    await symlink(outside, link, "junction")
    expect(await realpath(link)).toBe(outside)
    expect(await realpath(root)).not.toBe(outside)
    const envs = { [TEST_ROOT_ENV]: root, [STATE_ROOT_ENV]: join(root, "control"), [SCRATCH_ROOT_ENV]: join(root, "scratch") }
    const prior = Object.keys(envs).map((key) => [key, process.env[key]] as const)
    try {
      expect(process.env[TEST_MODE_ENV]).toBe("1")
      Object.assign(process.env, envs)
      const config = { request: async () => { throw new Error("fixture must not query config") } }
      await expect(resolveWatchWorkDir(config, { OPENCODE_WORK_DIR: join(link, "must-not-create") })).rejects.toThrow("TEST SAFETY:")
      expect(await readdir(outside)).toEqual(["sentinel.txt"])
      expect(await readFile(sentinel, "utf8")).toBe("not touched")
    } finally { for (const [key, value] of prior) restore(key, value) }
  })
  test("transient directory creation failures retry later while structural rejections stay cached", async () => {
    const f = await fixture(), before = process.env.OPENCODE_WORK_DIR
    const warn = console.warn, warnings: unknown[][] = []; console.warn = (...args: unknown[]) => { warnings.push(args) }
    try {
      const chosen = join(f.home, "temporarily-blocked")
      await writeFile(chosen, "owned transient obstruction")
      process.env.OPENCODE_WORK_DIR = chosen
      const client = (await f.target()).client
      expect(await resolveWatchWorkDir(client)).toBeUndefined()
      expect(await resolveWatchWorkDir(client)).toBeUndefined()
      expect(warnings).toHaveLength(1)
      await rm(chosen)
      expect(await resolveWatchWorkDir(client)).toBe(chosen)
      expect(existsSync(chosen)).toBe(true)
      await rm(chosen, { recursive: true })
      expect(await resolveWatchWorkDir(client)).toBe(chosen)
      expect(existsSync(chosen)).toBe(false) // A resolved value stays captured; no recreation.
      process.env.OPENCODE_WORK_DIR = `relative-cached-${randomUUID()}`
      expect(await resolveWatchWorkDir(client)).toBeUndefined()
      expect(await resolveWatchWorkDir(client)).toBeUndefined()
      expect(warnings).toHaveLength(2) // Structural rejection is cached and warned only once.
      expect(f.control.requests.filter((r) => r.path === "/api/config")).toHaveLength(0)
    } finally { console.warn = warn; restore("OPENCODE_WORK_DIR", before) }
  })
  test("Core config precedence is last defining document; invalid explicit variable does not retry config", async () => {
    const f = await fixture(), before = process.env.OPENCODE_WORK_DIR; delete process.env.OPENCODE_WORK_DIR
    try {
      const low = join(f.home, "low"), high = join(f.home, "high")
      f.control.config = [{ type: "document", info: { work_dir: low } },
        { type: "document", info: { work_dir: high } }, { type: "document", info: {} }]
      expect(await resolveWatchWorkDir((await f.target()).client)).toBe(high)
      expect(existsSync(low)).toBe(false)
      const count = f.control.requests.filter((r) => r.path === "/api/config").length
      process.env.OPENCODE_WORK_DIR = `relative-${randomUUID()}`
      expect(await resolveWatchWorkDir((await f.target()).client)).toBeUndefined()
      expect(f.control.requests.filter((r) => r.path === "/api/config")).toHaveLength(count)
    } finally { restore("OPENCODE_WORK_DIR", before) }
  })
  test("config-read uncertainty and malformed value refuse before any mark or window", async () => {
    const before = process.env.OPENCODE_WORK_DIR; delete process.env.OPENCODE_WORK_DIR
    try {
      for (const failure of ["transport", "shape"] as const) {
        const f = await fixture(); if (failure === "transport") f.control.configError = true
        else f.control.config = [{ type: "document", info: { work_dir: 7 } }]
        await expect(f.watch()).rejects.toThrow(failure === "transport" ? "503" : "not a string")
        expect(f.control.opens).toHaveLength(0); expect(f.control.spawns).toHaveLength(0)
        expect(existsSync(f.root)).toBe(false)
      }
    } finally { restore("OPENCODE_WORK_DIR", before) }
  })
  test("CP117 normalized top-level work_dir selects the no-variable work folder", async () => {
    const before = process.env.OPENCODE_WORK_DIR; delete process.env.OPENCODE_WORK_DIR
    try {
      const f = await fixture(), chosen = join(f.home, "normalized-top-level")
      f.control.config = [{ type: "document", info: { work_dir: chosen } }]
      expect(await resolveWatchWorkDir((await f.target()).client)).toBe(chosen)
      expect(existsSync(chosen)).toBe(true)
      expect(f.control.requests.filter((r) => r.path === "/api/config")).toHaveLength(1)
    } finally { restore("OPENCODE_WORK_DIR", before) }
  })
  test("CP117 old nested work_dir shape is ignored as it is by Core's reader", async () => {
    const before = process.env.OPENCODE_WORK_DIR; delete process.env.OPENCODE_WORK_DIR
    try {
      const f = await fixture(), decoy = join(f.home, "nested-alias-not-normalized")
      // A deprecated file key is normalized to the top level before GET config. This raw shape is not that reply.
      f.control.config = [{ type: "document", info: { experimental: { work_dir: decoy } } }]
      expect(await resolveWatchWorkDir((await f.target()).client)).toBeUndefined()
      expect(existsSync(decoy)).toBe(false)
      expect(f.control.requests.filter((r) => r.path === "/api/config")).toHaveLength(1)
    } finally { restore("OPENCODE_WORK_DIR", before) }
  })
})

describe("released viewer roots receive bounded exact-proof repair before the next watch", () => {
  async function released(f: Fixture) {
    const pending = await f.pending()
    await f.startRunner(pending.file, pending.item)
    await f.waitState(pending.file, pending.item.dependencyId, "active", 1_000)
    f.control.finish!(); await f.control.run; f.processes.delete(process.pid)
    const item = await readWatch(pending.file, pending.item.dependencyId)
    return { file: pending.file, item, paths: clientPaths(f.root, item.watch.targetKey, item.dependencyId, {}, item.watch.workDir) }
  }
  test("proved released roots are removed before publication in BOTH ledgers, legacy and captured; preferences and owner stay", async () => {
    for (const owned of [false, true]) for (const captured of [false, true]) {
      const f = await fixture(owned)
      if (captured) f.control.config = [{ type: "document", info: { work_dir: join(f.home, "work") } }]
      const old = await released(f)
      const sentinel = join(old.paths.persistent, "state", "keep-preferences")
      await writeFile(sentinel, "KEEP")
      expect(existsSync(old.paths.disposable)).toBe(true)
      let probes = 0
      f.effects.death = async () => {
        expect(JSON.parse(await readFile(old.file, "utf8")).clients).toHaveLength(1) // This watch has not published yet.
        probes++; return "dead"
      }
      const next = await f.pending()
      expect(probes).toBe(2)
      expect(existsSync(old.paths.disposable)).toBe(false)
      expect(existsSync(clientPaths(f.root, next.item.watch.targetKey, next.item.dependencyId, {}, next.item.watch.workDir).disposable)).toBe(true)
      expect(await readFile(sentinel, "utf8")).toBe("KEEP")
      expect((await readWatch(old.file, old.item.dependencyId)).watch).toEqual(old.item.watch)
      if (captured) expect(JSON.parse(await readFile(join(workBase(old.item.watch.workDir!), "owner.json"), "utf8")).hold).toBe(WORK_HOLD)
      expect(f.processes.has(f.server.pid)).toBe(true)
    }
  })
  test("a released runner PID reused by an uninspectable process is retained, not guessed dead", async () => {
    const f = await fixture(), old = await released(f)
    const runner = old.item.runner!, child = old.item.child!
    f.processes.set(runner.pid, { ...runner, processStartedAtMs: runner.processStartedAtMs + 1 })
    const seen: number[] = []
    f.effects.death = async (pid) => { seen.push(pid); return pid === runner.pid ? "unknown" : "dead" }
    await f.pending()
    expect(seen).toEqual([runner.pid])
    expect(seen).not.toContain(child.pid)
    expect(existsSync(old.paths.disposable)).toBe(true)
    expect((await readWatch(old.file, old.item.dependencyId)).state).toBe("released")
  })
  test("a released child with unknown death is retained even when its runner is proved gone", async () => {
    const f = await fixture(), old = await released(f), seen: number[] = []
    f.effects.death = async (pid) => { seen.push(pid); return pid === old.item.child!.pid ? "unknown" : "dead" }
    await f.pending()
    expect(seen).toEqual([old.item.runner!.pid, old.item.child!.pid])
    expect(existsSync(old.paths.disposable)).toBe(true)
  })
  test("active marks are never automatic repair candidates, even if the probe would say dead", async () => {
    const f = await fixture(), pending = await f.pending()
    await f.startRunner(pending.file, pending.item)
    const active = await f.waitState(pending.file, pending.item.dependencyId, "active", 1_000)
    let probes = 0; f.effects.death = async () => { probes++; return "dead" }
    try {
      await f.pending()
      expect(probes).toBe(0)
      expect((await readWatch(pending.file, active.dependencyId)).state).toBe("active")
      expect(existsSync(clientPaths(f.root, active.watch.targetKey, active.dependencyId).disposable)).toBe(true)
    } finally { f.control.finish!(); await f.control.run }
  })
  test("at most four extant roots are attempted; absent historical roots consume no budget and leftovers repair next call", async () => {
    const f = await fixture(), roots: Awaited<ReturnType<typeof released>>[] = []
    f.effects.death = async () => "unknown" // Building the backlog must not clean an earlier fixture.
    for (let n = 0; n < 6; n++) roots.push(await released(f))
    let probes = 0
    f.effects.death = async () => { probes++; return "dead" }
    await f.pending()
    expect(probes).toBe(8)
    expect(roots.filter((old) => !existsSync(old.paths.disposable))).toHaveLength(4)
    await f.pending()
    expect(probes).toBe(12)
    expect(roots.every((old) => !existsSync(old.paths.disposable))).toBe(true)
    const ledger = JSON.parse(await readFile(roots[0]!.file, "utf8"))
    expect(ledger.clients).toHaveLength(8) // Repair never prunes records or the R-reader floor.
    expect(ledger.clients.slice(0, 6).every((item: WatchMark) => item.state === "released")).toBe(true)
  })
  test("a repair error is logged, other roots still repair, and the new watch starts and ACKs", async () => {
    const f = await fixture()
    f.effects.death = async () => "unknown"
    const failed = await released(f), good = await released(f)
    const warn = console.warn, warnings: unknown[][] = []
    console.warn = (...args: unknown[]) => { warnings.push(args) }
    f.effects.death = async (pid, start) => {
      if (pid === failed.item.runner!.pid && start === failed.item.runner!.processStartedAtMs) throw new Error("injected repair failure")
      return "dead"
    }
    f.control.onOpen = async () => {
      const file = join(await (await f.target()).ledgerDirectory(f.root), "work.json")
      const ledger = JSON.parse(await readFile(file, "utf8"))
      const item = await readWatch(file, ledger.clients.at(-1).dependencyId)
      await f.startRunner(file, item); await f.waitState(file, item.dependencyId, "active", 1_000)
    }
    try {
      const next = await f.watch()
      expect(next.dependencyState).toBe("active")
      expect(warnings).toHaveLength(1)
      expect(String(warnings[0])).toContain("repair deferred; watch continues")
      expect(String(warnings[0])).toContain(failed.file)
      expect(String(warnings[0])).toContain(failed.item.dependencyId)
      expect(existsSync(failed.paths.disposable)).toBe(true)
      expect(existsSync(good.paths.disposable)).toBe(false)
    } finally { console.warn = warn; f.control.finish?.(); await f.control.run }
  })
  test("a rejected watch preflight performs no opportunistic repair", async () => {
    const f = await fixture(), old = await released(f)
    let probes = 0; f.effects.death = async () => { probes++; return "dead" }; f.control.badBuild = true
    await expect(f.watch()).rejects.toThrow("differs from the validated checkout")
    expect(probes).toBe(0)
    expect(existsSync(old.paths.disposable)).toBe(true)
  })
  test("released roots without an ACK stay held without spending the repair budget", async () => {
    const f = await fixture(), roots: Awaited<ReturnType<typeof released>>[] = []
    f.effects.repairStart = () => 0
    f.effects.death = async () => "unknown"
    for (let n = 0; n < 6; n++) roots.push(await released(f))
    const ledger = JSON.parse(await readFile(roots[0]!.file, "utf8"))
    for (const old of roots.slice(0, 5)) {
      const item = ledger.clients.find((value: WatchMark) => value.dependencyId === old.item.dependencyId)
      delete item.child; delete item.childPid
    }
    await writeFile(roots[0]!.file, JSON.stringify(validateLedger(ledger)))
    const seen: number[] = []; f.effects.death = async (pid) => { seen.push(pid); return "dead" }
    await f.pending()
    expect(seen).toEqual([roots[5]!.item.runner!.pid, roots[5]!.item.child!.pid])
    expect(roots.slice(0, 5).every((old) => existsSync(old.paths.disposable))).toBe(true)
    expect(existsSync(roots[5]!.paths.disposable)).toBe(false)
  })
  test("rotating the batch can reach a provable root beyond four permanently unknown roots", async () => {
    const f = await fixture(), roots: Awaited<ReturnType<typeof released>>[] = []
    f.effects.death = async () => "unknown"
    for (let n = 0; n < 5; n++) roots.push(await released(f))
    const good = roots[4]!
    f.effects.death = async (pid, birth) => pid === good.item.child!.pid ||
      (pid === good.item.runner!.pid && birth === good.item.runner!.processStartedAtMs) ? "dead" : "unknown"
    f.effects.repairStart = (length) => { expect(length).toBe(5); return 4 }
    await f.pending()
    expect(existsSync(good.paths.disposable)).toBe(false)
    expect(roots.slice(0, 4).every((old) => existsSync(old.paths.disposable))).toBe(true)
  })
})

describe("CP-int-016 C2: one launch description, recorded once, rebuilt only from the record", () => {
  test("the launch is captured ONCE before any effect, recorded immutably in the mark, and named in the receipt", async () => {
    const f = await fixture()
    const plan = await watchPreflight({ packageDir: f.build.packageDir, terminal: "wt", root: f.root, effects: f.effects })
    expect(plan.launch).toEqual(f.launch); expect(plan.terminal).toBe("fixture-wt.exe"); expect(plan.build).toEqual(f.build)
    expect(f.control.launches).toBe(1); expect(f.control.policyCalls).toEqual([f.launch.powershell])
    const error = await watchManaged(await f.target(), { sessionID: SID, packageDir: f.build.packageDir, terminal: "wt", root: f.root, timeoutMs: 1,
      plan, effects: f.effects }).catch((value: unknown) => value)
    expect(error).toBeInstanceOf(WatchError)
    expect(f.control.launches).toBe(1) // Preflight plus watch is still one capture; the mark never recomputes it.
    const receipt = (error as WatchError).receipt
    const item = await readWatch(receipt.ledgerFile, receipt.dependencyId)
    expect(item.watch.launch).toEqual(f.launch)
    expect(receipt.driver).toBe(DRIVER)
    expect(samePath(receipt.checkoutRoot, dirname(dirname(f.build.packageDir)))).toBe(true)
    expect(JSON.stringify(item)).not.toContain(PASSWORD)
  })
  test("a changed Bun, PowerShell or PATH afterwards never changes how an EXISTING viewer is recognised", async () => {
    const f = await fixture(); const old = await f.pending()
    const next = launchFor({ bun: `${TOOLS}\\bun 1.4.5\\bun.exe`, bunVersion: "1.4.5", powershell: `${TOOLS}\\ps\\powershell.exe`, path: `${TOOLS}\\other;C:\\Windows` })
    f.control.launch = next
    const fresh = await f.pending() // A watch opened after the change records the new description; the old mark keeps its own.
    expect(old.item.watch.launch).toEqual(f.launch); expect(fresh.item.watch.launch).toEqual(next)
    expect(shellCommand(old.file, old.item)[0]).toBe(f.launch.powershell); expect(shellCommand(fresh.file, fresh.item)[0]).toBe(next.powershell)
    expect(watchRunnerCommand(old.file, old.item)[0]).toBe(f.launch.bun); expect(watchRunnerCommand(fresh.file, fresh.item)[0]).toBe(next.bun)
    const identities = (item: WatchMark, file: string) => {
      const shell: Identity = { pid: 72001, processStartedAtMs: item.watch.createdAtMs + 10, parentPid: 72000, executable: item.watch.launch.powershell,
        commandLine: quote(shellCommand(file, item)) }
      const runner: Identity = { pid: 72002, processStartedAtMs: shell.processStartedAtMs + 10, parentPid: shell.pid, executable: item.watch.launch.bun,
        commandLine: quote(watchRunnerCommand(file, item)) }
      return { shell, runner }
    }
    const original = identities(old.item, old.file), replaced = identities(fresh.item, fresh.file)
    expect(runnerAcknowledged(old.item, old.file, original.runner, original.shell)).toBe(true)
    expect(runnerAcknowledged(old.item, old.file, replaced.runner, replaced.shell)).toBe(false) // A new executable path is not proof of the old process.
    expect(runnerAcknowledged(fresh.item, fresh.file, replaced.runner, replaced.shell)).toBe(true)
    // The recorded recipe's PATH is passed as '|'-joined entries: the old and new descriptions differ only there and in the executables.
    const pathList = (command: string[]) => command[command.indexOf("-PathList") + 1]
    expect(pathList(shellCommand(old.file, old.item))).toBe(f.launch.path.split(";").join("|"))
    expect(pathList(shellCommand(fresh.file, fresh.item))).toBe(next.path.split(";").join("|"))
  })
  test("the recorded recipe is [bun, --config=<file>, --no-env-file, --no-install] then this copy's runner; flags are argv, never BUN_OPTIONS", async () => {
    const f = await fixture(); const pending = await f.pending()
    const argv = bunArgv(pending.item.watch.launch)
    expect(argv).toHaveLength(4); expect(argv[0]).toBe(f.launch.bun)
    expect(argv[1]).toStartWith("--config=") // One token: '--config <file>' would run the file as the entry on Bun 1.4.x.
    expect(isAbsolute(argv[1]!.slice("--config=".length))).toBe(true)
    expect(argv.slice(2)).toEqual(["--no-env-file", "--no-install"])
    expect(watchRunnerCommand(pending.file, pending.item)).toEqual([...argv, WATCH, "--ledger", pending.file, "--dependency", pending.item.dependencyId])
    expect(clientCommand(pending.item)).toEqual([...nativeArgv(pending.item.watch.build, pending.item.watch.launch), pending.item.watch.directory,
      "--server", pending.item.watch.url, "--session", SID])
    // The shipped script runs exactly that vector: same flag tokens, in the same order, before the runner.
    const script = await readFile(ATTACH, "utf8")
    expect(script).toContain('& $Bun "--config=$BunConfig" --no-env-file --no-install $runner --ledger $Ledger --dependency $Dependency')
    expect(shellCommand(pending.file, pending.item)[shellCommand(pending.file, pending.item).indexOf("-BunConfig") + 1]).toBe(argv[1]!.slice("--config=".length))
    // A recipe with the two-token (silently entry-replacing) config form, or any other shape, is refused rather than launched.
    expect(bunRecipe(pending.item.watch.launch, argv)).toEqual(argv)
    for (const bad of [[argv[0]!, "--config", argv[1]!.slice("--config=".length), "--no-env-file", "--no-install"], [argv[0]!, argv[1]!, "--no-install"],
      [argv[0]!, "--config=relative.toml", "--no-env-file", "--no-install"], [`${TOOLS}\\elsewhere\\bun.exe`, argv[1]!, "--no-env-file", "--no-install"],
      [argv[0]!, argv[1]!, "--no-install", "--no-env-file"], [...argv, "--smol"], []]) {
      expect(() => bunRecipe(pending.item.watch.launch, bad)).toThrow("recorded Bun recipe")
    }
  })
  test("a Group Policy block is named by the shared policy check BEFORE any session, service, ledger, root or window effect", async () => {
    const f = await fixture(); f.control.policyBlocked = true
    await expect(f.watch()).rejects.toThrow("PowerShell script execution blocked by Group Policy")
    expect(f.control.policyCalls).toEqual([f.launch.powershell])
    // Only the target connection's own GET /api/info precedes preflight; no session, config, root, record or window.
    expect(f.control.requests.filter((request) => request.path !== "/api/info")).toEqual([])
    expect(f.control.opens).toEqual([]); expect(f.control.spawns).toEqual([]); expect(existsSync(f.root)).toBe(false)
    expect(f.control.builds).toEqual([]) // The slower source checks are not even started.
  })
  test("an empty PowerShell (Linux) or a Linux host description is never a managed-viewer launch", async () => {
    for (const launch of [launchFor({ powershell: "" }), launchFor({ linux: { fixture: true } as never }), launchFor({ powershell: "powershell.exe" })]) {
      const f = await fixture(); f.control.launch = launch
      await expect(f.watch()).rejects.toThrow("Windows PowerShell recorded in its launch description")
      expect(f.control.opens).toEqual([]); expect(existsSync(f.root)).toBe(false)
    }
  })
  test("the runner revalidates the source with the RECORDED launch before any real spawn; a changed checkout never spawns", async () => {
    const f = await fixture(); const pending = await f.pending()
    f.control.builds.length = 0; f.control.badBuild = true
    await f.startRunner(pending.file, pending.item)
    await expect(f.control.run!).rejects.toThrow("client build changed before attach")
    expect(f.control.builds).toEqual([pending.item.watch.launch])
    expect(f.control.spawns).toEqual([])
    expect((await readWatch(pending.file, pending.item.dependencyId)).state).toBe("lifecycle-ambiguous")
  })
})

describe("CP-int-016 Q5: Windows Terminal receives literal arguments, and no ';'", () => {
  function attachParameterBlock(script: string): string {
    const block = /^param\(\n([\s\S]*?)\n\)\n\$ErrorActionPreference[ \t]*=/m.exec(script.replaceAll("\r\n", "\n"))?.[1]
    if (block === undefined) throw new Error("Expected the attach-watch parameter block boundary")
    return block
  }
  test("slices the same attach parameters with LF or CRLF and refuses a wrong boundary", async () => {
    const lf = (await readFile(ATTACH, "utf8")).replaceAll("\r\n", "\n")
    const block = attachParameterBlock(lf)
    expect(attachParameterBlock(lf.replaceAll("\n", "\r\n"))).toBe(block)
    expect(block).toContain("$Ledger"); expect(block).toContain("$TestRoot"); expect(block).not.toContain("$ErrorActionPreference")
    const wrong = lf.replace("\n)\n$ErrorActionPreference", "\n)\n$WrongBoundary")
    expect(wrong).not.toBe(lf)
    expect(() => attachParameterBlock(wrong)).toThrow("Expected the attach-watch parameter block boundary")
  })
  test("assertWatchArguments refuses a ';' anywhere in a named value, naming it, and accepts every other path character", () => {
    expect(() => assertWatchArguments({})).not.toThrow()
    expect(() => assertWatchArguments({ a: undefined, "control root": "C:\\Fixture Root\\a b\\control 'x' %y% Ω\\" })).not.toThrow()
    for (const value of [";start", "C:\\mid;dle\\x", "C:\\end;"]) {
      let message = ""
      try { assertWatchArguments({ ok: "C:\\fine", "scratch root": value }) } catch (error) { message = (error as Error).message }
      expect(message).toContain("scratch root"); expect(message).toContain(value); expect(message).toContain("--headless"); expect(message).toContain("Nothing was started")
    }
  })
  test("a ';' in the control root, owned home, work folder or recorded launch refuses BEFORE any provisioning, mark or window", async () => {
    const before = process.env.OPENCODE_WORK_DIR; delete process.env.OPENCODE_WORK_DIR
    try {
      for (const [owned, semicolon] of [[false, "control"], [true, "home"], [true, "control"]] as const) {
        const f = await fixture(owned, false, semicolon)
        const goodWork = join(f.home, "work-that-must-not-be-created")
        f.control.config = [{ type: "document", info: { work_dir: goodWork } }]
        await expect(f.watch()).rejects.toThrow("Windows Terminal reads ';'")
        expect(f.control.opens).toEqual([]); expect(f.control.spawns).toEqual([])
        expect(existsSync(f.root)).toBe(owned) // An owned fixture's generation already created its control root.
        expect(existsSync(join(f.root, "clients"))).toBe(false); expect(existsSync(goodWork)).toBe(false)
        expect(f.control.requests.every((request) => request.method === "GET")).toBe(true)
        if (owned) expect((await readHome(f.home))!.clients).toEqual([]) // Not even the home's record gained a mark.
      }
      // The captured work folder is only known after the service answers; it still refuses before its owner marker or any record exists.
      const f = await fixture(); const work = join(f.home, "work;folder")
      f.control.config = [{ type: "document", info: { work_dir: work } }]
      await expect(f.watch()).rejects.toThrow("Windows Terminal would split the viewer work folder")
      expect(existsSync(work)).toBe(false); expect(existsSync(f.root)).toBe(false); expect(f.control.opens).toEqual([])
      // Preflight knows the launch's own values: a ';' there refuses before any session request.
      for (const bad of [{ scratchRoot: `${scratch};x` }, { powershell: "C:\\Windows\\power;shell.exe" }, { bun: `${TOOLS}\\bu;n\\bun.exe` }]) {
        const g = await fixture(); g.control.launch = launchFor(bad)
        await expect(g.watch()).rejects.toThrow("Windows Terminal reads ';'")
        expect(g.control.requests.filter((request) => request.path !== "/api/info")).toEqual([]); expect(g.control.policyCalls).toEqual([])
      }
    } finally { if (before === undefined) delete process.env.OPENCODE_WORK_DIR; else process.env.OPENCODE_WORK_DIR = before }
  })
  test("no argument handed to Windows Terminal holds a ';', even though the project and native preload do", async () => {
    const f = await fixture(); const pending = await f.pending()
    expect(pending.item.watch.directory).toContain(";"); expect(pending.item.watch.build.preload).toContain(";") // Neither is a WT argument.
    const command = f.control.opens[0]!.command
    expect(command.some((value) => value.includes(";"))).toBe(false)
    expect(command).not.toContain("-EncodedCommand"); expect(command).not.toContain("-Command")
    expect(command.slice(0, 5)).toEqual(["fixture-wt.exe", "-w", watchWindowName(pending.item.dependencyId), "new-tab", "--"])
    expect(command.slice(5, 13)).toEqual([f.launch.powershell, "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ATTACH])
    expect(isAbsolute(ATTACH)).toBe(true)
    const named = Object.fromEntries(Array.from({ length: (command.length - 13) / 2 }, (_, index) => [command[13 + index * 2]!, command[14 + index * 2]!]))
    const paths = clientPaths(f.root, pending.item.watch.targetKey, pending.item.dependencyId)
    expect(named).toEqual({ "-Ledger": pending.file, "-Dependency": pending.item.dependencyId, "-PersistentRoot": paths.persistent,
      "-DisposableRoot": paths.disposable, "-ControlRoot": f.root, "-ScratchRoot": f.launch.scratchRoot, "-Bun": f.launch.bun,
      "-BunConfig": bunArgv(f.launch)[1]!.slice("--config=".length), "-PathList": f.launch.path.split(";").join("|"), "-TestRoot": ROOT })
    expect(JSON.stringify(command)).not.toContain(PASSWORD)
    // Every parameter the CLI passes is a parameter the shipped script declares, and every mandatory one is passed.
    const declared = [...attachParameterBlock(await readFile(ATTACH, "utf8")).matchAll(/\$(\w+)/g)].map((match) => `-${match[1]}`)
    expect(Object.keys(named).sort()).toEqual([...declared].sort())
  })
  test("a control root spelled with a trailing backslash and spaces reaches the same literal arguments as its canonical spelling", async () => {
    const f = await fixture()
    const canonical = await f.pending() // Control root spelled canonically.
    const spelled = await f.watch("wt", `${f.root}\\`).catch((value: unknown) => value)
    expect(spelled).toBeInstanceOf(WatchError)
    const item = await readWatch((spelled as WatchError).receipt.ledgerFile, (spelled as WatchError).receipt.dependencyId)
    expect(item.watch.controlRoot).toBe(f.root); expect(item.watch.controlRoot).toBe(canonical.item.watch.controlRoot)
    const command = f.control.opens.at(-1)!.command
    expect(command.some((value) => value.length > 3 && /[\\/]$/.test(value))).toBe(false) // No non-root argument ends in a separator.
    expect(command[command.indexOf("-ControlRoot") + 1]).toBe(f.root)
    expect(f.root).toContain("control '%unicode") // The fixture control root carries a space, quote, percent and Unicode.
    // Round trip through the Windows tokenizer: a quoted trailing backslash and spaces stay one argument, so the ACK compares equal.
    for (const value of ["C:\\dir with space\\", "D:\\", "C:\\a b\\c d"]) expect(windowsTokens(quote([value]))).toEqual([value])
    const shell: Identity = { pid: 73001, processStartedAtMs: item.watch.createdAtMs + 10, parentPid: 73000, executable: f.launch.powershell,
      commandLine: quote(shellCommand((spelled as WatchError).receipt.ledgerFile, item)) }
    const runner: Identity = { pid: 73002, processStartedAtMs: shell.processStartedAtMs + 10, parentPid: shell.pid, executable: f.launch.bun,
      commandLine: quote(watchRunnerCommand((spelled as WatchError).receipt.ledgerFile, item)) }
    expect(runnerAcknowledged(item, (spelled as WatchError).receipt.ledgerFile, runner, shell)).toBe(true)
  })
  test("the roots reach only the sanitized runner (as literal parameters); the Windows Terminal process and an external home's native viewer receive neither", async () => {
    const f = await fixture(); const pending = await f.pending()
    const open = f.control.opens[0]!
    // The Windows Terminal process gets the allowlisted constructed environment; a WT profile may still rewrite what its shell inherits,
    // which is why the roots and the recorded PATH reach the runner as literal script parameters, not through this environment.
    expect(open.env[STATE_ROOT_ENV]).toBeUndefined(); expect(open.env[SCRATCH_ROOT_ENV]).toBeUndefined()
    expect(open.cwd).toBe(clientPaths(f.root, pending.item.watch.targetKey, pending.item.dependencyId).disposable)
    const command = f.control.opens[0]!.command
    expect(command[command.indexOf("-ControlRoot") + 1]).toBe(f.root); expect(command[command.indexOf("-ScratchRoot") + 1]).toBe(f.launch.scratchRoot)
    // Run the runner with both roots present in ITS environment, as the script sets them: the native client still gets neither.
    const prior = { control: process.env[STATE_ROOT_ENV], scratch: process.env[SCRATCH_ROOT_ENV], path: process.env.PATH }
    process.env[SCRATCH_ROOT_ENV] = f.launch.scratchRoot; process.env.PATH = "C:\\RUNNER_PATH_SENTINEL"
    try {
      await f.startRunner(pending.file, pending.item); await f.waitState(pending.file, pending.item.dependencyId, "active")
      const env = f.control.spawns[0]!.env
      expect(env[STATE_ROOT_ENV]).toBeUndefined(); expect(env[SCRATCH_ROOT_ENV]).toBeUndefined()
      expect(env.PATH ?? "").not.toContain("RUNNER_PATH_SENTINEL")
      f.control.finish!(); await f.control.run
    } finally {
      if (prior.control === undefined) delete process.env[STATE_ROOT_ENV]; else process.env[STATE_ROOT_ENV] = prior.control
      if (prior.scratch === undefined) delete process.env[SCRATCH_ROOT_ENV]; else process.env[SCRATCH_ROOT_ENV] = prior.scratch
      if (prior.path === undefined) delete process.env.PATH; else process.env.PATH = prior.path
    }
  })
})

describe("CP-int-016 C3: records bind to their own root, ledger path and creating copy", () => {
  async function tamper(file: string, change: (ledger: any) => void) {
    const ledger = JSON.parse(await readFile(file, "utf8")); change(ledger); await writeFile(file, JSON.stringify(ledger))
    return readFile(file, "utf8")
  }
  test("a record another checkout created is refused by read, repair, runner and focus; its files and roots are left exactly as found", async () => {
    for (const owned of [false, true]) {
      const f = await fixture(owned), pending = await f.pending()
      const paths = clientPaths(f.root, pending.item.watch.targetKey, pending.item.dependencyId)
      const other = `${TOOLS}\\other copy\\oc-interlink-v2.ts`
      const bytes = await tamper(pending.file, (ledger) => { ledger.clients.find((m: WatchMark) => m.dependencyId === pending.item.dependencyId).watch.launch.driver = other })
      await expect(readWatch(pending.file, pending.item.dependencyId)).rejects.toThrow()
      await expect(repairWatch(pending.file, pending.item.dependencyId, f.effects)).rejects.toThrow()
      await expect(f.startRunner(pending.file, pending.item).then(() => f.control.run)).rejects.toThrow()
      expect(f.control.spawns).toEqual([])
      const log = console.log; console.log = () => {}
      const priorRoot = process.env[STATE_ROOT_ENV]; process.env[STATE_ROOT_ENV] = f.root
      let focused: unknown
      try {
        focused = await main(["focus", "--service-file", f.registrationFile, "--instance", pending.item.watch.instanceId, "--generation", pending.item.originGeneration,
          "--session", SID, "--json"], { probes: f.effects.probes, fetcher: f.effects.fetcher } as unknown as Runtime, f.effects).catch((error: unknown) => error)
      } finally { console.log = log; process.env[STATE_ROOT_ENV] = priorRoot }
      expect(focused).toBeInstanceOf(Error) // Refused, never reported as 'not open'.
      expect(await readFile(pending.file, "utf8")).toBe(bytes)
      expect(existsSync(paths.disposable)).toBe(true)
    }
  })
  test("a released record another checkout created is skipped silently by opportunistic repair: no probe, no budget, no warning, no removal", async () => {
    const f = await fixture(), old = await f.pending()
    await f.startRunner(old.file, old.item); await f.waitState(old.file, old.item.dependencyId, "active")
    f.control.finish!(); await f.control.run; f.processes.delete(process.pid)
    const paths = clientPaths(f.root, old.item.watch.targetKey, old.item.dependencyId)
    // Re-stamp the released record as another copy's. Both its marks are then foreign to this copy; a new watch must not touch them.
    await tamper(old.file, (ledger) => { ledger.clients[0].watch.launch.driver = `${TOOLS}\\other copy\\oc-interlink-v2.ts` })
    let probes = 0; f.effects.death = async () => { probes++; return "dead" }
    const warn = console.warn, warnings: unknown[][] = []; console.warn = (...args: unknown[]) => { warnings.push(args) }
    try { await f.watch().catch(() => undefined) } finally { console.warn = warn }
    expect(probes).toBe(0); expect(existsSync(paths.disposable)).toBe(true)
    expect(warnings.map(String).join("\n")).not.toContain(old.item.dependencyId)
  })
  test("an external ledger copied out of <control root>/targets/<target>/work.json, or under a different root marker, is not read or changed", async () => {
    const f = await fixture(), pending = await f.pending()
    const bytes = await readFile(pending.file, "utf8")
    expect(pending.file).toBe(externalLedgerFile(f.root, pending.item.watch.targetKey))
    // The exact layout is the only accepted one: a copy elsewhere under the same root, or one level off, refuses.
    for (const where of [join(f.root, "targets", "b".repeat(64), "work.json"), join(f.root, "work.json"), join(f.root, "targets", pending.item.watch.targetKey, "nested", "work.json")]) {
      await mkdir(dirname(where), { recursive: true }); await writeFile(where, bytes)
      await expect(repairWatch(where, pending.item.dependencyId, f.effects)).rejects.toThrow()
      await expect(readWatch(where, pending.item.dependencyId)).rejects.toThrow()
      expect(await readFile(where, "utf8")).toBe(bytes)
    }
    // A self-consistent copy cannot switch namespaces, even with a P marker. Selecting a namespace explicitly is
    // separate from validating its marker, the record's recorded root, or the exact ledger path.
    const dep = pending.item.dependencyId, key = pending.item.watch.targetKey
    const consistent = (root: string) => { const own = JSON.parse(bytes); for (const item of own.clients) item.watch.controlRoot = root; return JSON.stringify(own) }
    const place = async (root: string) => { const file = externalLedgerFile(root, key); await mkdir(dirname(file), { recursive: true }); await writeFile(file, consistent(root)); return file }
    const bareRoot = join(ROOT, `foreign-bare-${randomUUID()}`), otherRoot = join(ROOT, `foreign-other-${randomUUID()}`), markedRoot = join(ROOT, `foreign-marked-${randomUUID()}`)
    await expect(ensureStateRoot({ ...process.env, [STATE_ROOT_ENV]: markedRoot })).rejects.toThrow("control root differs")
    expect(existsSync(markedRoot)).toBe(false)
    const bareFile = await place(bareRoot)
    await expect(readWatch(bareFile, dep)).rejects.toThrow(); await expect(repairWatch(bareFile, dep, f.effects)).rejects.toThrow()
    const otherFile = await place(otherRoot)
    await writeFile(join(otherRoot, "test-root-owner.json"), JSON.stringify({ owner: "someone-else", purpose: "other", retention: "other" }))
    await expect(readWatch(otherFile, dep)).rejects.toThrow(); await expect(repairWatch(otherFile, dep, f.effects)).rejects.toThrow()
    expect(await readFile(bareFile, "utf8")).toBe(consistent(bareRoot)); expect(await readFile(otherFile, "utf8")).toBe(consistent(otherRoot)) // Untouched.
    const markedFile = await place(markedRoot)
    await writeFile(join(markedRoot, "test-root-owner.json"), await readFile(join(f.root, "test-root-owner.json")))
    await expect(readWatch(markedFile, dep)).rejects.toThrow("control root differs")
    expect(await readFile(markedFile, "utf8")).toBe(consistent(markedRoot))
    // A record whose own root or target differs from the path it sits at is not honoured either (the root marker is genuine here).
    const wrong = join(f.root, "targets", "c".repeat(64), "work.json")
    await mkdir(dirname(wrong), { recursive: true })
    await writeFile(wrong, JSON.stringify({ ...JSON.parse(bytes), targetKey: "c".repeat(64) }))
    await expect(readWatch(wrong, pending.item.dependencyId)).rejects.toThrow()
    // The untouched original still repairs/reads normally.
    expect((await readWatch(pending.file, pending.item.dependencyId)).dependencyId).toBe(pending.item.dependencyId)
    expect(await readFile(pending.file, "utf8")).toBe(bytes)
  })
  test("a re-keyed copy of a viewer ledger is self-consistent but can never start a runner for the target it names", async () => {
    const f = await fixture(), pending = await f.pending()
    const rekeyed = "d".repeat(64), copy = externalLedgerFile(f.root, rekeyed); await mkdir(dirname(copy), { recursive: true })
    const ledger = JSON.parse(await readFile(pending.file, "utf8"))
    ledger.targetKey = rekeyed; for (const mark of ledger.clients) mark.watch.targetKey = rekeyed
    await writeFile(copy, JSON.stringify(ledger))
    const item = await readWatch(copy, pending.item.dependencyId) // Path, root marker and record all agree with each other...
    expect(item.watch.targetKey).toBe(rekeyed)
    await f.startRunner(copy, item)
    await expect(f.control.run!).rejects.toThrow("watch target tuple changed") // ...yet the registration it names hashes to a different target.
    expect(f.control.spawns).toEqual([])
    await f.startRunner(pending.file, pending.item) // The genuine ledger attaches normally, so the binding checks do not refuse the real path.
    await f.waitState(pending.file, pending.item.dependencyId, "active")
    f.control.finish!(); await f.control.run
  })
  test("an owned home's viewer records its own control namespace; a different control root refuses before anything is provisioned", async () => {
    const f = await fixture(true)
    const elsewhere = join(ROOT, "different-controls", randomUUID())
    await expect(f.watch("wt", elsewhere)).rejects.toThrow("control root differs")
    expect(f.control.opens).toEqual([]); expect(existsSync(elsewhere)).toBe(false); expect(existsSync(join(f.root, "clients"))).toBe(false)
    expect((await readHome(f.home))!.clients).toEqual([])
    const pending = await f.pending() // The home's own root works.
    await tamper(pending.file, (state) => { state.generations[0].controlRoot = elsewhere })
    await expect(readWatch(pending.file, pending.item.dependencyId)).rejects.toThrow()
  })
  test("a no-launch (daily-form) mark in a ledger is refused whole; this copy never adopts it and never rewrites the file", async () => {
    const f = await fixture(), pending = await f.pending()
    const bytes = await tamper(pending.file, (ledger) => { delete ledger.clients[0].watch.launch })
    await expect(readWatch(pending.file, pending.item.dependencyId)).rejects.toThrow()
    await expect(repairWatch(pending.file, pending.item.dependencyId, f.effects)).rejects.toThrow()
    const warn = console.warn; console.warn = () => {}
    try { await expect(f.watch()).rejects.toThrow() } finally { console.warn = warn } // A new watch cannot publish into a ledger it cannot validate.
    expect(await readFile(pending.file, "utf8")).toBe(bytes)
    expect(f.control.opens).toHaveLength(1) // Only the original pending watch ever opened a window.
  })
})

describe("CP-017 explicit owned-viewer pass-through: three path hints, for a positively proved owned home's native viewer only", () => {
  const HINTS = [STATE_ROOT_ENV, SCRATCH_ROOT_ENV, VIEWER_STATE_HOME_ENV]
  // Runs one viewer to ACK with the given ambient values in the RUNNER's process environment (as the attach script leaves it).
  async function run(f: Fixture, ambient: Record<string, string> = {}) {
    const pending = await f.pending() // The CLI's own creation is unaffected: the ambient values below exist only in the runner's environment.
    const prior = new Map(HINTS.map((key) => [key, process.env[key]]))
    for (const [key, value] of Object.entries(ambient)) process.env[key] = value
    try {
      await f.startRunner(pending.file, pending.item)
      const active = await f.waitState(pending.file, pending.item.dependencyId, "active")
      const runnerSaw = Object.fromEntries(HINTS.map((key) => [key, process.env[key]]))
      const spawn = f.control.spawns.at(-1)!
      f.control.finish!(); await f.control.run
      return { pending, active, spawn, runnerSaw }
    } finally { for (const [key, value] of prior) { if (value === undefined) delete process.env[key]; else process.env[key] = value } }
  }
  test("an owned home's viewer child receives exactly the recorded control root, scratch parent and original <home>/state; ambient values never pass", async () => {
    const f = await fixture(true)
    // The runner is already bound to the actual roots. A bogus incidental viewer hint is not forwarded or consulted.
    const ambient = { [STATE_ROOT_ENV]: f.root, [SCRATCH_ROOT_ENV]: f.launch.scratchRoot, [VIEWER_STATE_HOME_ENV]: join(f.home, "ambient-state") }
    const owned = await run(f, ambient)
    const env = owned.spawn.env
    expect(env[STATE_ROOT_ENV]).toBe(f.root); expect(env[SCRATCH_ROOT_ENV]).toBe(f.launch.scratchRoot)
    expect(env[VIEWER_STATE_HOME_ENV]).toBe(join(f.home, "state"))
    expect(env[VIEWER_STATE_HOME_ENV]).toBe(dirname(dirname(owned.pending.item.watch.registrationFile)))
    expect(owned.runnerSaw).toEqual(ambient) // The runner's own process environment is untouched: the hints belong to the child alone.
    // Nothing else differs from an external viewer's child: the same keys, private client roots, no copied XDG destination or home settings.
    const external = await run(await fixture())
    expect(Object.keys(env).filter((key) => !HINTS.includes(key)).sort()).toEqual(Object.keys(external.spawn.env).sort())
    const paths = clientPaths(f.root, owned.pending.item.watch.targetKey, owned.pending.item.dependencyId)
    expect(env.XDG_STATE_HOME).toBe(join(paths.persistent, "state")); expect(env.XDG_CONFIG_HOME).toBe(join(paths.persistent, "config"))
    expect(env.OPENCODE_CONFIG_DIR).toBe(join(paths.persistent, "config", "opencode"))
    for (const key of Object.keys(env)) if (!HINTS.includes(key)) expect(env[key] ?? "").not.toContain(join(f.home, "state"))
    // Paths only: no credential or authority rides in a hint, and the existing password behaviour is unchanged (environment, never argv).
    for (const key of HINTS) expect(env[key]).not.toContain(PASSWORD)
    expect(env.OPENCODE_PASSWORD).toBe(PASSWORD); expect(JSON.stringify(owned.spawn.command)).not.toContain(PASSWORD)
  })
  test("the Windows Terminal process and the runner's script parameters are unchanged: the two existing roots, no state-home hint, no new parameter", async () => {
    const f = await fixture(true); await run(f)
    const open = f.control.opens[0]!, command = open.command
    for (const key of HINTS) expect(open.env[key]).toBeUndefined()
    expect(command.some((value) => value.includes(join(f.home, "state")))).toBe(false)
    expect(command[command.indexOf("-ControlRoot") + 1]).toBe(f.root); expect(command[command.indexOf("-ScratchRoot") + 1]).toBe(f.launch.scratchRoot)
    expect(command.slice(13).filter((_, index) => index % 2 === 0)).toEqual(["-Ledger", "-Dependency", "-PersistentRoot", "-DisposableRoot", "-ControlRoot",
      "-ScratchRoot", "-Bun", "-BunConfig", "-PathList", "-TestRoot"])
    expect(await readFile(ATTACH, "utf8")).not.toContain("VIEWER_STATE_HOME") // The script never sets the hint: only the exact owned native child gets it.
  })
  test("an external home's viewer child gets none of the three, whatever is ambient, even beside a launcher-layout registration; its client roots stay private", async () => {
    for (const homeLayout of [false, true]) {
      const f = await fixture(false, homeLayout)
      const ambient = { [STATE_ROOT_ENV]: f.root, [SCRATCH_ROOT_ENV]: f.launch.scratchRoot, [VIEWER_STATE_HOME_ENV]: join(f.home, "ambient-state") }
      const external = await run(f, ambient)
      for (const key of HINTS) expect(external.spawn.env[key]).toBeUndefined()
      expect(await ownedViewerHints(external.pending.item, await f.target())).toEqual({})
      const paths = clientPaths(f.root, external.pending.item.watch.targetKey, external.pending.item.dependencyId)
      expect(external.spawn.env.XDG_STATE_HOME).toBe(join(paths.persistent, "state"))
    }
  })
  test("no hint without positive proof: a record that disagrees with its home generation's recorded roots, registration or generation gets none", async () => {
    const f = await fixture(true), { item } = await f.pending(), target = await f.target()
    expect(Object.keys(await ownedViewerHints(item, target)).sort()).toEqual([...HINTS].sort()) // The proved case, for contrast.
    const confusable = (change: (copy: WatchMark) => void) => { const copy = structuredClone(item); change(copy); return copy }
    for (const copy of [confusable((mark) => { mark.watch.controlRoot = join(f.home, "elsewhere") }),
      confusable((mark) => { mark.watch.launch.scratchRoot = join(scratch, "other") }),
      confusable((mark) => { mark.watch.launch.scratchRoot = f.home }),
      confusable((mark) => { mark.watch.registrationFile = join(f.home, "harness-service.json") }),
      confusable((mark) => { mark.originGeneration = `gen_${randomUUID()}` })]) expect(await ownedViewerHints(copy, target)).toEqual({})
    // The home's own recorded scratch root disagreeing with the viewer's: refused or empty, never a hint, and no authority inferred.
    const file = join(homeDirectory(f.home), "servers.json"), state = JSON.parse(await readFile(file, "utf8"))
    state.generations[0].launch.scratchRoot = join(scratch, "other-lease-scratch")
    await writeFile(file, JSON.stringify(state))
    expect(await ownedViewerHints(item, target).catch(() => ({}))).toEqual({})
  })
  test("the owned viewer stays an ordinary exact attached viewer: same record shape, GET-only service traffic, no stop or interrupt, service untouched", async () => {
    const f = await fixture(true), owned = await run(f)
    expect(Object.keys(owned.active).sort()).toEqual(["child", "childPid", "dependencyId", "originGeneration", "runner", "state", "watch"])
    expect(Object.keys(owned.active.watch).sort()).toEqual(["build", "controlRoot", "createdAtMs", "directory", "instanceId", "launch", "registrationFile", "sessionId", "targetKey", "testRoot", "url"])
    expect(await readFile(join(homeDirectory(f.home), "servers.json"), "utf8")).not.toContain("VIEWER_STATE_HOME")
    expect(f.control.requests.every((request) => request.method === "GET")).toBe(true)
    expect((await readWatch(owned.pending.file, owned.pending.item.dependencyId)).state).toBe("released") // Its exit released only itself.
    expect(f.processes.has(f.server.pid)).toBe(true) // The owned service is neither stopped nor interrupted by its viewer.
  })
})

describe("public text carries no machine-private name, encoded command or credential parameter", () => {
  // Built from fragments so this file never spells a machine-private name itself.
  const privateNames = [["ai", "work"].join("-"), ["Se", "an"].join(""), ["D", "TD"].join(""), ["bun", "1.4.2"].join("-"), ["CLIENT", "TEMP"].join("_"),
    ["_test", "runs"].join("-"), ["interlink", "runtime"].join("-")]
  const scan = (text: string) => privateNames.filter((name) => text.includes(name))
  test("the scan itself discriminates a planted private name from clean text", () => {
    expect(scan(`path = C:\\${["ai", "work"].join("-")}\\x`)).toEqual([["ai", "work"].join("-")]); expect(scan("C:\\Windows\\System32")).toEqual([])
  })
  test("watch.ts and attach-watch.ps1 hold no private name, hardcoded tool path, -EncodedCommand or credential", async () => {
    for (const file of [WATCH, ATTACH]) {
      const text = await readFile(file, "utf8")
      expect(scan(text)).toEqual([])
      expect(text).not.toMatch(/-EncodedCommand|Program Files|C:\\Windows|\bC:\\/)
    }
    // The runner (watch.ts) sets the client's password in ITS in-memory environment from the registration, never argv or a record: the argv
    // and receipt controls above and in the ACK tests cover that. The attach script accepts and sets no credential at all.
    const ps = await readFile(ATTACH, "utf8")
    expect(ps).not.toMatch(/password|OPENCODE_PASSWORD/i)
    expect(ps).not.toMatch(/[^\x00-\x7F]/) // ASCII only: Windows PowerShell 5.1 reads a BOM-less script as ANSI.
  })
})
