// CP-ocp-073 C3 AUTHORING ONLY: source-derived fixtures, NOT runtime/launch receipts.
// No listener, native service, model, watch or termination is used. All lifecycle effects are recorders.
// The shared lock helper can query THIS test process's creation time; ordinary units need no host admission.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { chmod, mkdir, readFile, readdir, rmdir, stat, symlink, unlink, writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { basename, delimiter, dirname, join, parse } from "node:path"
import { pathToFileURL } from "node:url"
import { type HomeState, type Identity, type ServerLease, DRIVER, SCRATCH_ROOT_ENV, STATE_ROOT_ENV, TEST_MODE_ENV, VIEWER_STATE_HOME_ENV,
  LockConflict, acquireLock, assertCreatingDriver, assertFreshHome, canonicalJson, currentServer, ensureStateRoot, homeDirectory, nativeFile, readHome, releaseLock, saveHome,
  scratchHome, scratchRoot, scratchSetupProblem, stateRoot, validateHomeState, withLock } from "./v2/state.ts"
import { type Runtime, type ProcessRow, LifecycleError, accepts, childMatches, commandMatches, connectScratch, handoffScratch, killOwnedTree, ownedTree,
  lifecycleReceipt, predecessorsDead, recoverScratch, retireScratch, retirementAuthority, runnerCommand, scratchEnvironment,
  serveScratch, serverRunner, serviceCommand, windowsTokens } from "./v2/lifecycle.ts"
import { Target, bootInfo } from "./v2/target.ts"
import { ContractError, record } from "./v2/wire.ts"
import { bunArgv, nativeArgv } from "./v2/source.ts"
import { LinuxScratchRefusal, assertLinuxFolderAbove, linuxProcess, requireLinuxFoldersAbove } from "./v2/linux.ts"
import { PowerShellPolicyError, WindowsPrivacyRefusal, systemPowerShell } from "./v2/windows.ts"
import { describeService } from "./v2/query.ts"
import { collectHome, main, parseArgs, sendHome } from "./oc-interlink-v2.ts"
import { ROOT, TEST_ROOT, assistant, fixtureBuild, fixtureLaunch, fixtureScope, idle, inboxItem, memoryTransport, sessionInfo, user } from "./v2/test/fixtures.ts"
import type { WatchEffects } from "./v2/watch.ts"

const scope = fixtureScope("lifecycle")
const build = fixtureBuild()
const BUN = join(TEST_ROOT, "fixture-tools", process.platform === "win32" ? "bun.exe" : "bun")
const CLI = DRIVER
const windowsTest = process.platform === "win32" ? test : test.skip
const linuxTest = process.platform === "linux" ? test : test.skip
const caseTest = process.platform === "linux" || process.env.OPENCODE_INTERLINK_V2_TEST_CASE_TWINS === "1" ? test : test.skip
const empty = { expectedInstanceId: null, expectedGeneration: null, expectedTransitionVersion: null }
const password = "FAKE_CONNECTION_PASSWORD_C3_NOT_A_CREDENTIAL"
const pendingForever = new Promise<number>(() => {})
const quote = (values: string[]) => process.platform === "win32" ? values.map((value) => `"${value}"`).join(" ") : JSON.stringify(values)
let serial = 41000
beforeAll(async () => { await scope.setup() })
afterAll(() => { scope.restore() })

async function fixture(ready = true, fresh = false) {
  const token = randomUUID()
  const home = join(scope.scratch, `c3-${token}`)
  const database = join(home, "share", "opencode", "fixture-v2.db")
  const project = fresh ? home : join(home, "project")
  const root = join(scope.root, `control-${token}`)
  // The public reader requires the selected namespace, not merely a plausible marker under the home.
  process.env[STATE_ROOT_ENV] = root
  await ensureStateRoot()
  await mkdir(project, { recursive: true })
  if (!fresh) {
    await mkdir(join(home, "state", "opencode"), { recursive: true })
    await mkdir(homeDirectory(home))
  }
  await writeFile(join(home, "test-root-owner.json"), JSON.stringify({ owner: "cp073-c3-fixture", purpose: "injected lifecycle only",
    retention: "parent retains after admitted test run; no native DB/service", credential_free: true, database }))
  const processes = new Map<number, Identity>()
  const allocator: Identity = { pid: process.pid, processStartedAtMs: 1000, executable: BUN, commandLine: "fixture allocator", parentPid: 100 }
  processes.set(process.pid, allocator)
  const launch = fixtureLaunch(scope.scratch)
  const lease: ServerLease = { instanceId: `inst_${randomUUID()}`, generation: `gen_${randomUUID()}`, creator: `owner_${randomUUID()}`,
    port: 28920, build, launch, controlRoot: root, spawnOperation: `op_${randomUUID()}`, state: "listening", nativeID: `native-${randomUUID()}`, allocator: { pid: allocator.pid, processStartedAtMs: allocator.processStartedAtMs },
    spawnIntent: true, childSpawnIntent: true, handed: false, ptyShutdownUnconfirmed: false, deathProven: false, childExitProven: false, createdAt: "fixture" }
  const runner: Identity = { pid: ++serial, processStartedAtMs: 2000, executable: BUN, parentPid: allocator.pid, commandLine: quote(runnerCommand(home, lease)) }
  const child: Identity = { pid: ++serial, processStartedAtMs: 3000, executable: BUN, parentPid: runner.pid, commandLine: quote(serviceCommand(lease)) }
  Object.assign(lease, { runnerPid: runner.pid, runner, childPid: child.pid, child })
  if (!fresh) { processes.set(runner.pid, runner); processes.set(child.pid, child) }
  const state: HomeState = { schemaVersion: 2, home, database, revision: 0, current: lease.generation, generations: [lease], clients: [] }
  const writeState = () => writeFile(join(homeDirectory(home), "servers.json"), JSON.stringify(validateHomeState(state)))
  const registration = () => ({ id: currentServer(state)!.nativeID, pid: currentServer(state)!.childPid, version: "local",
    url: `http://127.0.0.1:${currentServer(state)!.port}`, password })
  const writeRegistration = () => writeFile(nativeFile(home), JSON.stringify(registration()))
  const control = { ready, unknownPort: false, unknownDeath: false, gracefulExit: false, dropListener: false,
    foreign: false, activeError: false, active: false, publishOnSleep: false, failedBind: false,
    pty: 0, admissions: 0, creates: 0, killed: [] as number[], handleTerminated: [] as number[], spawns: [] as Array<{ command: string[]; env: NodeJS.ProcessEnv; kind: string }>,
    afterPty: undefined as (() => Promise<void>) | undefined, afterKill: undefined as (() => Promise<void>) | undefined }
  const pending: Array<{ id: string; sessionID: string; type: string; payload: { text: string }; delivery: string; time: { created: number } }> = []
  let created: string | undefined
  const effects: Runtime = {
    probes: {
      process: async (pid) => processes.get(pid),
      listeners: async () => ({ known: !control.unknownPort,
        pids: control.foreign ? [999991] : control.dropListener || !processes.has(currentServer(state)!.childPid ?? -1) ? [] : [currentServer(state)!.childPid!] }),
    },
    death: async (pid, start) => control.unknownDeath ? "unknown" : (() => {
      if (control.gracefulExit && !existsSync(nativeFile(home))) {
        processes.delete(currentServer(state)!.childPid!); processes.delete(currentServer(state)!.runnerPid!)
      }
      const actual = processes.get(pid)
      return !actual ? "dead" : actual.processStartedAtMs === start ? "alive-match" : "alive-mismatch"
    })(),
    absent: async (pid) => !processes.has(pid), build: async () => build, launch: (scratchParent) => fixtureLaunch(scratchParent),
    spawn: (command, env, _home, kind) => {
      control.spawns.push({ command, env, kind })
      const pid = ++serial
      processes.set(pid, { pid, processStartedAtMs: 4000, executable: BUN, commandLine: quote(command), parentPid: process.pid })
      if (control.failedBind) processes.delete(pid)
      return { pid, exited: pendingForever, unref: () => {} }
    },
    kill: (actual, excluded) => killOwnedTree(actual, excluded, launch, {
      snapshot: async () => [...processes.values()].map((item) => ({ pid: item.pid, parentPid: item.parentPid!, birth: String(BigInt(item.processStartedAtMs) * 10000n) })),
      terminate: async (_identity, root, descendants, skipped) => {
        for (const item of [root, ...descendants]) { control.killed.push(item.pid); processes.delete(item.pid) }
        processes.delete(currentServer(state)!.runnerPid!) // Injected actual owner-exit consequence, not a selected kill.
        await control.afterKill?.()
        return { rootKilled: true, descendantsTerminated: descendants.length, skippedUnverified: skipped, vanished: 0 }
      },
    }),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
      if (control.publishOnSleep) {
        const found = (await readHome(home))!
        const current = currentServer(found)!
        if (current.state !== "reserved") return
        const ownRunner = processes.get(current.runnerPid!)!
        ownRunner.commandLine = quote(runnerCommand(home, current))
        current.runner = ownRunner; current.childSpawnIntent = true
        const pid = ++serial
        const born: Identity = { pid, processStartedAtMs: 5000, executable: BUN, commandLine: quote(serviceCommand(current)), parentPid: ownRunner.pid }
        processes.set(pid, born); current.childPid = pid; current.child = born
        current.nativeID = `native-${randomUUID()}`; current.state = "listening"
        Object.assign(state, found)
        if (fresh) await mkdir(join(home, "state", "opencode"), { recursive: true })
        await writeState(); await writeRegistration()
      }
    },
    fetcher: async (url, request) => {
      expect(record(request.headers)?.Authorization).toBe(`Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`)
      const path = new URL(url).pathname
      if (path === "/api/info") return Response.json({ version: "local", pid: currentServer(state)!.childPid,
        urls: [], paths: { tmp: join(home, "tmp") } }, { status: control.ready ? 200 : 503 })
      if (path === "/api/config") return Response.json([]) // CP112: this service has no work-folder setting.
      if (path === "/api/session/active") {
        if (control.activeError) throw new Error("fake status transport loss")
        return Response.json({ data: control.active ? { [ROOT]: { type: "running" } } : {} })
      }
      if (path === "/api/experimental/persistent-pty/shutdown") {
        control.pty++; await control.afterPty?.(); return new Response(null, { status: 204 })
      }
      const sessionID = fresh ? created : ROOT
      if (sessionID && path === `/api/session/${sessionID}/inbox`) return Response.json({ data: pending })
      if (sessionID && path === `/api/session/${sessionID}/prompt`) {
        control.admissions++
        const body = record(JSON.parse(String(request.body)))!
        const row = { id: String(body.id), sessionID, type: "user", payload: { text: String(body.text) }, delivery: "steer", time: { created: 100 } }
        pending.push(row); return Response.json({ data: row })
      }
      if (path === "/api/session" && request.method === "POST") {
        control.creates++; created = String(record(JSON.parse(String(request.body)))!.id)
        return Response.json({ data: { id: created, location: { directory: project } } })
      }
      const found = /^\/api\/session\/(ses_[^/]+)$/.exec(path)
      if (found && (!fresh || found[1] === created)) return Response.json({ data: { id: found[1], location: { directory: project } } })
      throw new Error("unexpected fake native operation")
    },
  }
  let clock = 0
  if (!fresh) {
    await writeState(); await writeRegistration()
    await mkdir(join(root, "ports"))
    await writeFile(join(root, "ports", "port_28920.json"), JSON.stringify({ schemaVersion: 2, home, port: 28920,
      instanceId: lease.instanceId, generation: lease.generation }))
  }
  const target = () => connectScratch(home, project, { instanceId: currentServer(state)!.instanceId, generation: currentServer(state)!.generation }, effects)
  const retire = (overrides: Partial<Parameters<typeof retireScratch>[0]> = {}) => retireScratch({ home, directory: project,
    instanceId: currentServer(state)!.instanceId, generation: currentServer(state)!.generation, owner: currentServer(state)!.creator, effects, ...overrides })
  const recover = () => recoverScratch({ home, instanceId: currentServer(state)!.instanceId, generation: currentServer(state)!.generation, effects })
  const watch = { targetKey: "a".repeat(64), registrationFile: nativeFile(home), instanceId: lease.instanceId,
    url: `http://127.0.0.1:${lease.port}`, sessionId: ROOT, directory: project, build, launch, controlRoot: root,
    createdAtMs: 1, testRoot: TEST_ROOT }
  return { home, database, project, root, state, lease, launch, watch, child, runner, processes, control, pending, effects,
    target, retire, recover, writeState, writeRegistration, registration }
}

caseTest("case twins: recovery releases only the actual home reservation", async () => {
  for (const good of [false, true]) {
    const f = await fixture(), file = join(f.root, "ports", "port_28920.json")
    const twin = join(dirname(f.home), basename(f.home).replace(/^c3/, "C3"))
    await mkdir(twin)
    f.processes.delete(f.child.pid); f.processes.delete(f.runner.pid); f.control.dropListener = true
    const alias = process.platform === "win32" ? f.home[0]!.toLowerCase() + f.home.slice(1) : f.home
    const source = JSON.parse(await readFile(file, "utf8"))
    const borrowed = JSON.stringify({ ...source, home: good ? alias : twin })
    await writeFile(file, borrowed)
    if (good) {
      await expect(f.recover()).resolves.toMatchObject({ recovered: true, state: "released" })
      expect(existsSync(file)).toBe(false)
    } else {
      await expect(f.recover()).rejects.toThrow("port reservation changed; preserved")
      expect(await readFile(file, "utf8")).toBe(borrowed)
    }
    expect(f.control.killed).toEqual([])
    expect(f.control.pty).toBe(0)
  }
})

const otherBoot = (boot: string) => `${boot[0] === "0" ? "1" : "0"}${boot.slice(1)}`
const useEarlierBoot = (lease: ServerLease) => {
  const linux = lease.launch.linux!
  lease.launch = { ...lease.launch, linux: { ...linux, bootId: otherBoot(linux.bootId), pidNamespace: "pid:[1]" } }
}

linuxTest("a prior boot settles exact death, not a same-boot namespace, live listener, or HTTP target", async () => {
  const f = await fixture(), former = f.lease.launch.linux!
  f.lease.launch = { ...f.lease.launch, linux: { ...former, pidNamespace: "pid:[1]" } }
  await f.writeState()
  await expect(f.recover()).rejects.toThrow("pidNamespace differs on the same boot")
  expect(existsSync(join(f.root, "ports", "port_28920.json"))).toBe(true)
  f.lease.launch = { ...f.launch, linux: former }; useEarlierBoot(f.lease)
  // The earlier lease's PID/start now names this live test process. Its own /proc sample is a real, confusable contrast.
  const self = await linuxProcess(process.pid)
  if (!self.present || !self.identity) throw new Error("test process incarnation could not be sampled")
  f.lease.runnerPid = process.pid; f.lease.runner = self.identity
  await f.writeState()
  let pidSamples = 0, nativeCalls = 0
  f.effects.death = async () => { pidSamples++; return "alive-match" }
  f.effects.probes.process = async () => { pidSamples++; return self.identity }
  f.effects.fetcher = async () => { nativeCalls++; throw new Error("No historical route may issue native requests") }
  await expect(f.target()).rejects.toThrow("before the Linux kernel restarted")
  f.control.foreign = true
  await expect(f.recover()).rejects.toThrow("recovery listener census not positively empty")
  expect(existsSync(join(f.root, "ports", "port_28920.json"))).toBe(true)
  f.control.foreign = false; f.control.dropListener = true
  expect(await f.recover()).toMatchObject({ recovered: true, earlierBoot: true, state: "released", deathProven: true })
  expect(existsSync(join(f.root, "ports", "port_28920.json"))).toBe(false)
  expect(existsSync(nativeFile(f.home))).toBe(true) // Historical registration is not unlinked by recovery.
  expect([pidSamples, nativeCalls, f.control.spawns.length, f.control.killed.length]).toEqual([0, 0, 0, 0])
  expect(await linuxProcess(process.pid)).toEqual(self)
})

linuxTest("unbound earlier-boot registration cannot claim a current PID; exact retire preserves authority and uses no stop", async () => {
  const unbound = await fixture()
  useEarlierBoot(unbound.lease)
  unbound.lease.state = "starting" // The child wrote a registration, but the runner has not bound it to a listening lease.
  unbound.lease.nativeID = null // Keep the earlier registration's unique ID; this record never bound it.
  unbound.control.dropListener = true
  await unbound.writeState()
  await expect(unbound.recover()).rejects.toThrow("unbound earlier-boot registration names a PID still present")
  unbound.processes.delete(unbound.child.pid)
  expect(await unbound.recover()).toMatchObject({ recovered: true, earlierBoot: true, state: "released" })

  const bound = await fixture()
  useEarlierBoot(bound.lease); bound.control.dropListener = true
  bound.effects.fetcher = async () => { throw new Error("historical retirement must not contact a service") }
  await bound.writeState()
  await expect(bound.retire({ owner: "owner_fixture-wrong" })).rejects.toThrow("creator ineligible")
  const retired = await bound.retire()
  expect(retired).toMatchObject({ retired: true, state: "released", earlierBoot: true, killed: false })
  expect(retired).not.toHaveProperty("stoppingKept")
  expect(bound.control.pty).toBe(0); expect(bound.control.killed).toEqual([])
})

linuxTest("earlier-boot proof can settle an unrecorded PID intent without fabricating its exit stamp", async () => {
  for (const missing of ["runner", "child"] as const) {
    const f = await fixture()
    f.lease.state = "starting"
    delete f.lease[missing]; delete f.lease[`${missing}Pid`]
    f.control.dropListener = true
    // If the child is known, keep its bound registration: earlier-boot proof must not fall back to the recycled PID.
    if (missing === "child") { f.lease.nativeID = null; await unlink(nativeFile(f.home)) }
    await f.writeState()
    await expect(f.recover()).rejects.toThrow("recorded process/runner alive or unknown")
    useEarlierBoot(f.lease); await f.writeState()
    let pidSamples = 0
    f.effects.death = async () => { pidSamples++; return "alive-match" }
    f.effects.absent = async () => { pidSamples++; return false }
    const prior = await f.recover()
    expect(prior).toMatchObject({ recovered: true, earlierBoot: true, state: "released", deathProven: false })
    expect(pidSamples).toBe(0)
    const row = currentServer((await readHome(f.home))!)!
    expect(row[`${missing}Pid`]).toBeUndefined()
    expect(row.deathProven).toBe(false)
    expect(existsSync(nativeFile(f.home))).toBe(missing === "runner")
  }
})

linuxTest("serve after an earlier boot checks the old port, does not reuse its live-looking PID or lose history", async () => {
  const f = await fixture(), prior = f.lease.generation
  const listeners = f.effects.probes.listeners, death = f.effects.death, avoided: number[] = []
  useEarlierBoot(f.lease)
  f.effects.death = async (pid, stamp) => {
    if ([f.child.pid, f.runner.pid].includes(pid)) { avoided.push(pid); return "alive-match" }
    return death(pid, stamp)
  }
  let oldPort: "registered" | "unknown" | "unrelated" = "registered"
  f.effects.probes.listeners = (...args) => currentServer(f.state)?.generation === prior ? Promise.resolve({
    known: args[0] !== 28920 || oldPort !== "unknown",
    pids: args[0] !== 28920 || oldPort === "unknown" ? [] : [oldPort === "registered" ? f.child.pid : 999991],
  }) : listeners(...args)
  f.control.publishOnSleep = true
  await f.writeState()
  const serve = () => serveScratch({ home: f.home, database: f.database, port: 28921, effects: f.effects })
  for (const [condition, message] of [["registered", `still has PID ${f.child.pid}`], ["unknown", "has unknown listeners"]] as const) {
    oldPort = condition
    await expect(serve()).rejects.toThrow(message)
    expect(f.control.spawns).toEqual([])
    expect(existsSync(join(f.root, "ports", "port_28920.json"))).toBe(true)
    expect((await readHome(f.home))!.generations).toHaveLength(1)
  }
  oldPort = "unrelated" // Old socket has an inspectable different PID; the NEW port still has to be empty.
  const receipt = await serve()
  expect(receipt).toMatchObject({ reused: false, state: "listening", source: { state: "clean" } })
  const records = (await readHome(f.home))!.generations
  expect(records).toHaveLength(2)
  expect(records[0]).toMatchObject({ generation: prior, deathProven: true, state: "released", launch: { linux: f.lease.launch.linux } })
  expect(avoided).toEqual([]); expect(f.control.killed).toEqual([])
  expect(f.control.spawns.map(({ kind }) => kind)).toEqual(["runner"])
})

linuxTest("only a local exact prior-boot lock intent can replace a lock without sampling its old PID", async () => {
  for (const change of ["none", "namespace", "boot"] as const) {
    const path = join(scope.root, `epoch-lock-${randomUUID()}`)
    const first = await acquireLock(path, "home", empty)
    const epoch = first.record.writerEpoch!
    const boot = epoch.split(":")[1]!
    const stamped = { ...first.record, writerEpoch: change === "boot" ? epoch.replace(boot, otherBoot(boot)) :
      change === "namespace" ? epoch.replace(/pid:\[\d+\]/, "pid:[1]") : epoch }
    if (change !== "none") for (const file of [first.canonicalPath, first.intentPath]) await writeFile(file, canonicalJson(stamped))
    let sampled = 0
    const compete = () => acquireLock(path, "home", empty, { attempts: 3, retryMs: 1,
      processProbe: async () => { sampled++; return "alive-match" } })
    if (change === "boot") {
      const next = await compete()
      expect(next.record.lockId).not.toBe(first.record.lockId)
      expect(sampled).toBe(0)
      await releaseLock(next)
    } else {
      if (change === "none") { await expect(compete()).rejects.toThrow(LockConflict); expect(sampled).toBeGreaterThan(0) }
      else { await expect(compete()).rejects.toThrow("ambiguous lock"); expect(sampled).toBe(0) }
      expect(await readFile(first.canonicalPath, "utf8")).toBe(canonicalJson(stamped))
      expect(await readFile(first.intentPath, "utf8")).toBe(canonicalJson(stamped))
      await releaseLock({ ...first, record: stamped }) // Exact fixture writer only.
    }
  }
})

describe("scratch parent selection and setup", () => {
  const COMMAND = ["scratch-parent"]
  const workFolder = (work: string) => ({ OPENCODE_WORK_DIR: work })
  const setup = "Run scratch-parent to prepare the work-folder default or verify an override. It does not change permissions on an existing folder. If that folder is not private, choose a different work folder or set OPENCODE_INTERLINK_V2_SCRATCH_ROOT to a prepared private scratch parent. See \"Owned scratch homes\" in references/instance-lifecycle-v2.md. An existing home keeps its recorded scratch parent."
  const choices = "Set OPENCODE_INTERLINK_V2_SCRATCH_ROOT to a private scratch parent, or configure work_dir so the agent shell gets OPENCODE_WORK_DIR, then run scratch-parent."
  const unset = `No scratch parent is configured. ${choices} OpenCode looks in every folder above a test home for settings and skills, including Claude skills. A test home below those sources would read outside configuration.`
  const invalid = (work: string) => `OPENCODE_WORK_DIR ${JSON.stringify(work)} must be an absolute local folder, not a drive/filesystem root. ${choices}`
  async function venue() {
    const root = join(scope.root, `setup-${randomUUID()}`), level = join(root, "space-é"), work = join(level, "work")
    const temp = join(root, "tmp"), profile = join(root, "profile")
    await mkdir(root, { mode: 0o700 }); await mkdir(level, { mode: 0o755 }); await mkdir(work, { mode: 0o755 })
    await mkdir(temp, { mode: 0o700 }); await mkdir(profile, { mode: 0o700 })
    if (process.platform === "linux") { await chmod(level, 0o755); await chmod(work, 0o755) }
    const base = join(work, "interlink"), parent = join(base, "scratch")
    // Production filesystem checks in a separate process, with only this fixture's paths, no harness or home credentials.
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(SystemRoot|SystemDrive|WINDIR|COMSPEC|PATHEXT)$/i.test(key))), PATH: process.env.PATH,
      HOME: profile, USERPROFILE: profile, LOCALAPPDATA: profile, XDG_CONFIG_HOME: profile, XDG_STATE_HOME: profile,
      XDG_DATA_HOME: profile, XDG_CACHE_HOME: profile, TEMP: temp, TMP: temp, TMPDIR: temp, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      [STATE_ROOT_ENV]: scope.control }
    async function invoke(settings: NodeJS.ProcessEnv, args = COMMAND, mask?: number) {
      const argv = args[0] === "-e" ? args : [DRIVER, ...args]
      const original = mask === undefined ? undefined : process.umask(mask)
      let child
      try { child = Bun.spawn([process.execPath, `--config=${join(dirname(DRIVER), "bunfig.toml")}`, "--no-env-file", "--no-install", ...argv],
        { cwd: root, env: { ...env, ...settings }, stdout: "pipe", stderr: "pipe", windowsHide: true, timeout: 25_000 }) }
      finally { if (original !== undefined) process.umask(original) }
      const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      return { code, out: out.trim(), err: err.trim() }
    }
    return { root, level, work, base, parent, env, invoke }
  }
  const selected = (r: Awaited<ReturnType<Awaited<ReturnType<typeof venue>>["invoke"]>>, path: string, source: string) => {
    expect(r.code, r.err).toBe(0)
    expect(r.err).toBe("")
    expect(JSON.parse(r.out)).toEqual({ scratchParent: path, source })
  }
  async function controlRead(v: Awaited<ReturnType<typeof venue>>, settings: NodeJS.ProcessEnv) {
    const targetKey = "a".repeat(64), registrationFile = join(v.root, "not-a-registration.json")
    const directory = join(scope.control, "targets", targetKey)
    const script = `const { readLedger } = await import(${JSON.stringify(pathToFileURL(DRIVER).href)});\n` +
      `console.log(JSON.stringify(await readLedger(${JSON.stringify(directory)}, ${JSON.stringify({ targetKey, registrationFile })})));`
    const accessed = await v.invoke(settings, ["-e", script])
    expect(accessed.code, accessed.err).toBe(0)
    expect(JSON.parse(accessed.out)).toEqual({ schemaVersion: 2, targetKey, registrationFile, revision: 0, work: [] })
  }
  async function localService(v: Awaited<ReturnType<typeof venue>>) {
    const reg = join(v.root, "fixture-registration.json"), posts: ReturnType<typeof inboxItem>[] = []
    const info = { version: "2.2.5", pid: process.pid, urls: [], paths: { tmp: v.root } }
    const path = `/api/session/${ROOT}`
    const service = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      const name = new URL(request.url).pathname
      if (name === "/api/info") return Response.json(info)
      if (name === "/api/session/active") return Response.json({ data: {} })
      if (name === path) return Response.json({ data: sessionInfo(ROOT, { directory: v.work }) })
      if (name === `${path}/inbox`) return Response.json({ data: posts })
      if (name === `${path}/prompt` && request.method === "POST") {
        const body = record(await request.json())
        if (typeof body?.id !== "string" || typeof body.text !== "string" || !["steer", "queue"].includes(String(body.delivery)))
          return new Response(null, { status: 400 })
        const posted = { ...inboxItem(body.id, { text: body.text }), delivery: body.delivery as "steer" | "queue" }
        posts.push(posted)
        return Response.json({ data: posted })
      }
      return new Response(null, { status: 404 })
    } })
    try {
      await writeFile(reg, JSON.stringify({ id: "fixture-link", pid: info.pid, version: info.version, url: `http://127.0.0.1:${service.port}` }), { flag: "wx" })
    } catch (error) { await service.stop(true); throw error }
    return { posts, service, info, args: ["--session", ROOT, "--service-file", reg] }
  }
  test("only work or override selects a parent, while the independent control default remains available", async () => {
    const { work, parent } = await venue(), override = join(scope.root, "elsewhere", "scratch")
    await expect(scratchRoot({ ...workFolder(work), SystemDrive: "C:" })).resolves.toBe(parent)
    await expect(scratchRoot({ ...workFolder("relative"), [SCRATCH_ROOT_ENV]: override })).resolves.toBe(override)
    await expect(scratchRoot({ SystemDrive: "C:" })).rejects.toThrow(unset)
    await expect(scratchRoot({})).rejects.toThrow(unset)
    const local = join(scope.root, "private-profile")
    expect(stateRoot({ LOCALAPPDATA: local })).toBe(process.platform === "win32" ?
      join(local, "ACF", "Interlink", "v2", "control") : join(homedir(), ".local", "state", "acf", "interlink", "v2", "control"))
    expect(() => stateRoot({ [STATE_ROOT_ENV]: join(parent, "control"), ...workFolder(work) })).toThrow("control and scratch roots must not overlap")
  })
  test("with no scratch settings a control-ledger read and HTTP still work, but scratch launch refuses", async () => {
    const v = await venue(), before = await readdir(scope.control)
    for (const settings of [{}, workFolder(parse(v.work).root), workFolder("")]) await controlRead(v, settings)
    const info = { version: "2.2.5", pid: process.pid, urls: [], paths: { tmp: v.root } }
    const service = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      const path = new URL(request.url).pathname
      if (path === "/api/info") return Response.json(info)
      if (path === "/api/session/active") return Response.json({ data: {} })
      return new Response(null, { status: 404 })
    } })
    try {
      const status = await v.invoke({}, ["status", "--port", String(service.port)])
      expect(status.code, status.err).toBe(0)
      expect(JSON.parse(status.out)).toEqual({ info, active: {}, generationVerified: false })
    } finally { await service.stop(true) }
    const refused = await v.invoke({}, ["serve", "--home", join(v.root, "unprepared"), "--db", join(v.root, "unprepared", "db")])
    expect(refused).toEqual({ code: 1, out: "", err: `Error: ${unset}` })
    expect(await v.invoke({})).toEqual({ code: 1, out: "", err: `Error: ${unset}` })
    expect(await v.invoke(workFolder(v.work), ["scratch-parent", "--home", v.work])).toEqual({ code: 1, out: "", err: "Error: scratch-parent takes no arguments" })
    expect(await readdir(scope.control)).toEqual(before)
    expect(await readdir(v.work)).toEqual([])
  })
  test("an invalid work setting does not stop a plain send to an external service", async () => {
    const v = await venue(), { service, args, posts } = await localService(v)
    try {
      const sent = await v.invoke(workFolder(parse(v.work).root), ["send", ...args, "fixture message"])
      expect(sent.code, sent.err).toBe(0)
      expect(JSON.parse(sent.out)).toMatchObject({ admission: "accepted", delivery: "steer", posts: 1 })
      expect(posts).toHaveLength(1)
      expect(sent.err).not.toContain("scratch parent")
    } finally { await service.stop(true) }
  })
  windowsTest("a default sync task warns and sends headless, while an explicitly requested viewer refuses", async () => {
    const v = await venue(), bin = join(v.root, "terminal-fixture"), stub = join(bin, "wt.exe")
    await mkdir(bin); await writeFile(stub, "Path selection only; must never execute.", { flag: "wx" })
    const settings = { PATH: `${bin}${delimiter}${v.env.PATH ?? ""}` }
    const terminal = await v.invoke(settings, ["-e", 'console.log(Bun.which("wt.exe"))'])
    expect(terminal).toEqual({ code: 0, out: stub, err: "" }) // Not the separate no-terminal fallback.
    const { service, args, posts } = await localService(v)
    try {
      for (const command of [["task", "--watch", ...args, "fixture task"], ["watch", ...args]])
        expect(await v.invoke(settings, command)).toEqual({ code: 1, out: "", err: `Error: ${unset}` })
      const home = join(v.work, "unprepared")
      expect(await v.invoke(settings, ["task", "--home", home, "--db", join(home, "db"), "--directory", v.work, "fixture task"]))
        .toEqual({ code: 1, out: "", err: `Error: ${unset}` })
      expect(posts).toHaveLength(0)
      const bad = parse(v.work).root
      for (const [input, cause] of [[settings, unset], [{ ...settings, ...workFolder(bad) }, invalid(bad)]] as const) {
        const sent = await v.invoke(input, ["task", ...args, "--wait", "0", "fixture task"])
        expect(sent.code, sent.err).toBe(0)
        expect(sent.err.split(/\r?\n/).filter((line) => line.startsWith("Interlink:"))).toEqual([`Interlink: this task will continue headless. ${cause}`])
        const receipt = JSON.parse(sent.out)
        expect(receipt).toMatchObject({ admission: "accepted", delivery: "queue", posts: 1 })
        expect(receipt.watch).toBeUndefined()
      }
      expect(posts).toHaveLength(2)
    } finally { await service.stop(true) }
  })
  windowsTest("a different preflight refusal neither falls back headless nor posts a task", async () => {
    const v = await venue(), { service, args, posts } = await localService(v)
    try {
      const answer = await v.invoke({ OPENCODE_INTERLINK_TERMINAL: "unsupported" }, ["task", ...args, "--wait", "0", "fixture task"])
      expect(answer).toEqual({ code: 1, out: "", err: "Error: unsupported declared terminal; continue headless or request another terminal; no alternate opened" })
      expect(posts).toHaveLength(0)
    } finally { await service.stop(true) }
  })
  test("relative, root and missing work folders refuse naming the input without creating anything", async () => {
    const v = await venue(), missing = join(v.work, "not-created")
    for (const work of ["relative", parse(v.work).root, ""]) {
      const reason = invalid(work)
      await expect(scratchRoot(workFolder(work))).rejects.toThrow(reason)
      expect(await v.invoke(workFolder(work))).toEqual({ code: 1, out: "", err: `Error: ${reason}` })
    }
    expect(await v.invoke(workFolder(missing))).toEqual({ code: 1, out: "", err: `Error: OPENCODE_WORK_DIR ${JSON.stringify(missing)} must name an existing local folder. ${choices}` })
    const file = join(v.level, "not-a-folder")
    await writeFile(file, "fixture")
    expect(await v.invoke(workFolder(file))).toEqual({ code: 1, out: "", err: `Error: OPENCODE_WORK_DIR ${JSON.stringify(file)} must name an existing local folder. ${choices}` })
    expect(await readdir(v.work)).toEqual([])
  })
  test("default creates just two private leaves and concurrent callers accept the same parent", async () => {
    const v = await venue()
    const settings = workFolder(v.work), mask = process.platform === "linux" ? 0o022 : undefined
    for (const r of await Promise.all([v.invoke(settings, COMMAND, mask), v.invoke(settings, COMMAND, mask)])) selected(r, v.parent, "work-folder")
    expect(await readdir(v.work)).toEqual(["interlink"])
    expect(await readdir(v.base)).toEqual(["scratch"])
    expect(await readdir(v.parent)).toEqual([])
    if (process.platform === "win32") {
      const script = `$ErrorActionPreference='Stop'; [Console]::InputEncoding=[Text.Encoding]::UTF8; $f=[Console]::In.ReadToEnd()|ConvertFrom-Json; ` +
        `$caller=[Security.Principal.WindowsIdentity]::GetCurrent().User; foreach($path in $f) { $acl=Get-Acl -LiteralPath $path; ` +
        `$rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]); ` +
        `if(!$acl.AreAccessRulesProtected -or !$acl.GetOwner([Security.Principal.SecurityIdentifier]).Equals($caller) -or $rules.Count -ne 2) { exit 4 }; ` +
        `$ids=@($rules|ForEach-Object { if($_.IsInherited -or $_.AccessControlType -ne 'Allow' -or $_.FileSystemRights -ne 'FullControl' -or [int]$_.InheritanceFlags -ne 3 -or $_.PropagationFlags -ne 'None') { exit 5 }; $_.IdentityReference.Value }); ` +
        `if($ids -notcontains $caller.Value -or $ids -notcontains 'S-1-5-18') { exit 6 } }; [Console]::Write('private')`
      const probe = Bun.spawnSync([systemPowerShell(), "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
        { cwd: v.root, env: v.env, stdin: Buffer.from(JSON.stringify([v.base, v.parent])), stdout: "pipe", stderr: "pipe", windowsHide: true, timeout: 20_000 })
      expect(probe.exitCode, probe.stderr.toString()).toBe(0)
      expect(probe.stdout.toString()).toBe("private")
    } else for (const path of [v.base, v.parent]) {
      const info = await stat(path)
      expect(info.mode & 0o7777).toBe(0o700)
      expect(info.uid).toBe(process.getuid!())
    }
  })
  linuxTest("both leaves are 0700 even under umask 0777", async () => {
    const v = await venue()
    for (const r of await Promise.all([v.invoke(workFolder(v.work), COMMAND, 0o777), v.invoke(workFolder(v.work), COMMAND, 0o777)]))
      selected(r, v.parent, "work-folder")
    for (const path of [v.base, v.parent]) expect((await stat(path)).mode & 0o7777).toBe(0o700)
  })
  linuxTest("a setgid work folder does not pass its special mode bit to the private leaves", async () => {
    const v = await venue()
    await chmod(v.work, 0o2755)
    expect((await stat(v.work)).mode & 0o7777).toBe(0o2755)
    selected(await v.invoke(workFolder(v.work)), v.parent, "work-folder")
    for (const path of [v.base, v.parent]) expect((await stat(path)).mode & 0o7777).toBe(0o700)
  })
  test("override beats even an invalid work setting and verifies without creating missing folders", async () => {
    const v = await venue()
    const settings = { ...workFolder("invalid"), [SCRATCH_ROOT_ENV]: v.parent }
    const missing = await v.invoke(settings)
    expect(missing.code).toBe(1)
    expect(missing.err).toContain(setup)
    expect(existsSync(v.base)).toBe(false)
    selected(await v.invoke(workFolder(v.work)), v.parent, "work-folder")
    const before = await stat(v.parent)
    selected(await v.invoke(settings), v.parent, "override")
    expect((await stat(v.parent)).ctimeMs).toBe(before.ctimeMs)
    expect(await readdir(v.parent)).toEqual([])
  })
  test("an existing non-private base refuses with setup, remains unchanged, and gets no child", async () => {
    const v = await venue()
    await mkdir(v.base, { mode: 0o755 })
    if (process.platform === "linux") await chmod(v.base, 0o755)
    const before = await stat(v.base), answer = await v.invoke(workFolder(v.work))
    const reason = process.platform === "win32" ? `cannot prove a private Windows directory: ${v.base}; require a local fixed NTFS/ReFS folder owned by you, with only your SID, SYSTEM and optionally built-in Administrators allowed and inheritance disabled` :
      "scratch root must be mode 0700: your own directory, closed to group and others"
    expect(answer).toEqual({ code: 1, out: "", err: `Error: ${reason} ${setup}` })
    const after = await stat(v.base)
    expect([after.mode, after.ctimeMs]).toEqual([before.mode, before.ctimeMs])
    expect(await readdir(v.base)).toEqual([])
  })
  test("a private base does not make an existing non-private scratch parent acceptable", async () => {
    const v = await venue()
    selected(await v.invoke(workFolder(v.work)), v.parent, "work-folder")
    await rmdir(v.parent)
    await mkdir(v.parent, { mode: 0o755 })
    if (process.platform === "linux") await chmod(v.parent, 0o755)
    const before = await stat(v.parent), refusal = await v.invoke(workFolder(v.work))
    expect(refusal.code).toBe(1)
    expect(refusal.err).toContain(setup)
    expect((await stat(v.parent)).ctimeMs).toBe(before.ctimeMs)
  })
  test("a link to the work folder selects its real parent and accepts an ordinary private base below it", async () => {
    const v = await venue(), alias = join(v.root, "work-link")
    await symlink(v.work, alias, process.platform === "win32" ? "junction" : "dir")
    const settings = workFolder(alias)
    await expect(scratchRoot(settings)).resolves.toBe(v.parent)
    selected(await v.invoke(settings), v.parent, "work-folder")
    await controlRead(v, settings)
    // Use the exact printed parent; neither the workspace alias nor a mutable spelling becomes a home authority.
    const home = join(v.parent, "fresh"), database = join(home, "share", "fixture.db")
    await mkdir(home, { mode: 0o700 })
    await writeFile(join(home, "test-root-owner.json"), JSON.stringify({ owner: "fixture", purpose: "path check", retention: "test", credential_free: true, database }))
    const source = pathToFileURL(join(dirname(DRIVER), "v2", "state.ts")).href
    const script = `const { scratchHome } = await import(${JSON.stringify(source)});\n` +
      `console.log(JSON.stringify(await scratchHome(${JSON.stringify(home)}, ${JSON.stringify(database)})));`
    const accepted = await v.invoke(settings, ["-e", script])
    expect(accepted.code, accepted.err).toBe(0)
    expect(JSON.parse(accepted.out)).toEqual({ home, database })
    expect(await readdir(home)).toEqual(["test-root-owner.json"])
  })
  test("a linked base refuses scratch setup but does not block an unrelated control read", async () => {
    const v = await venue()
    const decoy = join(v.root, "decoy"); await mkdir(decoy)
    await symlink(decoy, v.base, process.platform === "win32" ? "junction" : "dir")
    const refusal = await v.invoke(workFolder(v.work))
    expect(refusal.code).toBe(1)
    expect(refusal.err).toContain("redirect")
    await controlRead(v, workFolder(v.work))
    expect(await readdir(decoy)).toEqual([])
  })
  linuxTest("an ordinary 0755 chain accepts, but writable non-sticky ancestors refuse before creation", async () => {
    const v = await venue()
    try {
      await chmod(v.work, 0o775)
      const group = await v.invoke(workFolder(v.work))
      expect(group.code).toBe(1)
      expect(group.err).toContain(`chmod g-w '${v.work}'`)
      expect(group.err).toContain(setup)
      await chmod(v.work, 0o777)
      const other = await v.invoke(workFolder(v.work))
      expect(other.code).toBe(1)
      expect(other.err).toContain("writable by group or others and not sticky")
      expect(other.err).not.toContain("chmod g-w")
      expect(await readdir(v.work)).toEqual([])
      await chmod(v.work, 0o1777)
      selected(await v.invoke(workFolder(v.work)), v.parent, "work-folder")
    } finally { await chmod(v.work, 0o755) }
  })
  test("an outside .opencode prevents both parent setup and a subsequent launch", async () => {
    const v = await venue()
    const fixture = join(v.level, ".opencode")
    await mkdir(fixture)
    const reason = `Cannot isolate the test home: OpenCode would read outside configuration or skills at ${fixture}. Choose a work folder whose parent folders do not contain those settings or skills, or set OPENCODE_INTERLINK_V2_SCRATCH_ROOT to a prepared private scratch parent with that property. Then run scratch-parent.`
    expect(await v.invoke(workFolder(v.work))).toEqual({ code: 1, out: "", err: `Error: ${reason}` })
    expect(await readdir(v.work)).toEqual([])
    await rmdir(fixture)
    selected(await v.invoke(workFolder(v.work)), v.parent, "work-folder")
    const home = join(v.parent, "isolation-case"), db = join(home, "data", "opencode.db")
    await mkdir(home, { mode: 0o700 })
    await writeFile(join(home, "test-root-owner.json"), JSON.stringify({ owner: "fixture", purpose: "isolation test", retention: "until test review", credential_free: true, database: db }), { flag: "wx", mode: 0o600 })
    await mkdir(fixture)
    expect(await v.invoke(workFolder(v.work), ["serve", "--home", home, "--db", db])).toEqual({ code: 1, out: "", err: `Error: ${reason}` })
    expect(await readdir(home)).toEqual(["test-root-owner.json"])
  })
  test("a recorded older parent is not rebound; its explicit override still matches", async () => {
    const v = await venue(), old = scope.scratch, launch = fixtureLaunch(old)
    const before = [SCRATCH_ROOT_ENV, "OPENCODE_WORK_DIR"].map((key) => [key, process.env[key]] as const)
    try {
      delete process.env[SCRATCH_ROOT_ENV]
      process.env.OPENCODE_WORK_DIR = v.work
      await expect(assertCreatingDriver(launch)).rejects.toThrow(`record's scratch parent differs: set ${SCRATCH_ROOT_ENV} to ${old}`)
      process.env[SCRATCH_ROOT_ENV] = old
      await expect(assertCreatingDriver(launch)).resolves.toBeUndefined()
    } finally { for (const [key, value] of before) value === undefined ? delete process.env[key] : process.env[key] = value }
    const home = join(old, "recorded")
    const mismatch = await v.invoke(workFolder(v.work), ["serve", "--home", home, "--db", join(home, "db")])
    expect(mismatch.code).toBe(1)
    expect(mismatch.err).toContain(`If this home was recorded under ${old}, set ${SCRATCH_ROOT_ENV} to ${old}.`)
    expect(existsSync(home)).toBe(false)
  })
})

describe("C3 confinement, source command grammar and secret boundary", () => {
  test("owned native attach hints require the same positively verified current generation", async () => {
    const f = await fixture(), target = await f.target()
    expect(await target.viewerHints()).toEqual({ [STATE_ROOT_ENV]: f.root, [SCRATCH_ROOT_ENV]: scope.scratch, [VIEWER_STATE_HOME_ENV]: join(f.home, "state") })
    f.control.foreign = true
    await expect(target.viewerHints()).rejects.toThrow("sole-listener proof")
    f.control.foreign = false
    f.lease.state = "stopping"; await f.writeState()
    await expect(target.viewerHints()).rejects.toThrow("retiring")
  })
  linuxTest("Q6c owned Linux status adds path-only console hints, no auth or watch artifact", async () => {
    const f = await fixture()
    const report = await describeService(await f.target(), { sessionID: ROOT })
    const recipe = (report as { attachCommand?: string }).attachCommand ?? ""
    for (const [key, value] of [[STATE_ROOT_ENV, f.root], [SCRATCH_ROOT_ENV, scope.scratch], [VIEWER_STATE_HOME_ENV, join(f.home, "state")]]) {
      expect(recipe).toContain(`'${key}=${value}'`)
    }
    expect(report).toMatchObject({ attachSessionId: ROOT })
    expect(recipe).toContain(`'--session' '${ROOT}'`)
    expect(recipe).not.toContain(password)
    expect(recipe).not.toContain("XDG_STATE_HOME=")
    expect(f.control.spawns).toEqual([])
    expect((await readHome(f.home))?.clients).toEqual([])
  })
  test("a production privacy refusal keeps its class and says how to set up a new home; nothing is created", async () => {
    // A scratch parent directly under the filesystem root is refused before any folder is read for privacy.
    const parent = join(parse(scope.root).root, `interlink-scratch-${randomUUID()}`), home = join(parent, "home")
    const prior = [TEST_MODE_ENV, SCRATCH_ROOT_ENV].map((key) => [key, process.env[key]] as const)
    try {
      delete process.env[TEST_MODE_ENV]
      process.env[SCRATCH_ROOT_ENV] = parent
      const refusal = await scratchHome(home).catch((error: unknown) => error)
      expect(refusal).toBeInstanceOf(ContractError)
      expect((refusal as Error).message).toContain("not directly under the drive/filesystem root")
      expect((refusal as Error).message).toContain("Run scratch-parent to prepare the work-folder default or verify an override.")
      expect((refusal as Error).message).toContain(SCRATCH_ROOT_ENV)
    } finally { for (const [key, value] of prior) value === undefined ? delete process.env[key] : process.env[key] = value }
    expect(existsSync(parent)).toBe(false)
  })
  test("only a refusal or a missing folder gets the setup pointer; a failed inspection or probe does not", () => {
    const verdict = (() => { try { assertLinuxFolderAbove("/srv/x", { directory: true, uid: 1, gid: 1, mode: 0o40777 }, 1000) } catch (error) { return error } })()
    for (const error of [verdict, new LinuxScratchRefusal("scratch root must be mode 0700"), new WindowsPrivacyRefusal("not a private Windows directory: C:\\x")])
      expect(scratchSetupProblem(error)).toBe(true)
    // The shapes a failed probe or inspection takes: unusable Windows evidence is a ContractError, a one-folder Windows probe
    // that never ran has a refusal's text, and an ENOENT from the mount table is not a missing scratch folder.
    for (const error of [new ContractError("private directory ownership, ACL or local drive could not be proved"),
      new Error("cannot prove a private Windows directory: C:\\x; require a local fixed NTFS/ReFS folder"),
      new Error("Windows private-directory probe did not complete the batch; no folder-specific evidence is available"), new PowerShellPolicyError(),
      Object.assign(new Error("ENOENT: no such file or directory, open '/proc/self/mountinfo'"), { code: "ENOENT" }),
      Object.assign(new Error("cannot inspect /var/tmp/x, above the scratch base: EACCES"), { code: "EACCES" }), "not an Error"])
      expect(scratchSetupProblem(error)).toBe(false)
  })
  test("a fresh home admits only its seed and contained config, before any launch", async () => {
    const home = join(scope.scratch, `fresh-${randomUUID()}`)
    const database = join(home, "share", "fixture.db")
    await mkdir(join(home, "config", "opencode"), { recursive: true })
    await writeFile(join(home, "test-root-owner.json"), JSON.stringify({ owner: "fixture", purpose: "fresh home check",
      retention: "parent-owned fixture", credential_free: true, database }))
    await assertFreshHome(home)
    await writeFile(join(home, "unexpected-data"), "fixture")
    await expect(assertFreshHome(home)).rejects.toThrow("fresh scratch home")
  })
  test("first serve accepts a pre-made empty project but not a populated or redirected project or existing data", async () => {
    const f = await fixture(true, true), project = join(f.home, "project"), share = join(f.home, "share")
    const serve = () => serveScratch({ home: f.home, database: f.database, directory: project, effects: f.effects })
    const other = join(scope.scratch, `other-project-${randomUUID()}`)
    await mkdir(other, { mode: 0o700 })
    await symlink(other, project, process.platform === "win32" ? "junction" : "dir")
    await expect(serve()).rejects.toThrow("fresh scratch home")
    if (process.platform === "win32") await rmdir(project); else await unlink(project)
    await mkdir(project, { mode: 0o700 })
    const data = join(project, "not-fresh.txt")
    await writeFile(data, "retain me")
    await expect(serve()).rejects.toThrow("empty project directory")
    expect(await readFile(data, "utf8")).toBe("retain me")
    await unlink(data)
    await mkdir(share, { mode: 0o700 })
    await expect(serve()).rejects.toThrow("do not adopt another home's data")
    expect(await readdir(share)).toEqual([])
    expect(await readHome(f.home)).toBeUndefined()
    expect(f.control.spawns).toEqual([])
    await rmdir(share)
    f.control.publishOnSleep = true
    expect(await serve()).toMatchObject({ state: "listening", reused: false })
    expect(f.control.spawns.map(({ kind }) => kind)).toEqual(["runner"])
    expect(await readdir(project)).toEqual([])
  })
  test("marked absolute DB succeeds; unmarked credential/DB escape and v1 ports refuse before spawn", async () => {
    const f = await fixture()
    expect((await scratchHome(f.home, f.database)).database).toBe(f.database)
    await expect(scratchHome(f.home, join(TEST_ROOT, "not-in-this-home.db"))).rejects.toThrow("differs")
    const marker = JSON.parse(await readFile(join(f.home, "test-root-owner.json"), "utf8"))
    await writeFile(join(f.home, "test-root-owner.json"), JSON.stringify({ ...marker, credential_free: false }))
    await expect(scratchHome(f.home, f.database)).rejects.toThrow("credential_free")
    await writeFile(join(f.home, "test-root-owner.json"), JSON.stringify(marker))
    for (const port of [28895, 5099, 5119, 40053, 28960]) await expect(serveScratch({ home: f.home, database: f.database,
      packageDir: build.packageDir, port, root: f.root, effects: f.effects })).rejects.toThrow("28920")
    expect(f.control.spawns).toEqual([])
  })
  test("environment is constructed; native source is executable position, never a data argument", async () => {
    const f = await fixture()
    const env = scratchEnvironment(f.home, f.database, build, { SystemRoot: join(TEST_ROOT, "fake-system"), OPENAI_API_KEY: "DO_NOT_INHERIT",
      XDG_DATA_HOME: join(TEST_ROOT, "outside"), OPENCODE_CONFIG_CONTENT: "secret config", NODE_OPTIONS: "--require=bad", BUN_OPTIONS: "--preload=bad",
      OPENCODE_PTY_HANDOFF: "bad", OPENCODE_SYSTEM_TEMP: "bad", ISC_JOB: "bad", SAMS_CONFIG: "bad", ICM_CONFIG: "bad" }, f.launch)
    for (const key of ["OPENAI_API_KEY", "OPENCODE_CONFIG_CONTENT", "NODE_OPTIONS", "BUN_OPTIONS", "OPENCODE_PTY_HANDOFF", "OPENCODE_SYSTEM_TEMP", "ISC_JOB", "SAMS_CONFIG", "ICM_CONFIG"]) expect(env[key]).toBeUndefined()
    expect(env.OPENCODE_DB).toBe(f.database)
    expect(env.XDG_DATA_HOME).toBe(join(f.home, "share"))
    expect(env.PATH).toBe(f.launch.path)
    expect(scratchEnvironment(f.home, f.database, build, { PATH: join(TEST_ROOT, "other") }, f.launch).PATH).toBe(env.PATH)
    expect(bunArgv(f.launch)).toEqual([f.launch.bun, `--config=${join(import.meta.dir, "bunfig.toml")}`, "--no-env-file", "--no-install"])
    const spaced = { ...build, preload: join(TEST_ROOT, "with space", "preload.js") }
    expect(nativeArgv(spaced, f.launch)).toEqual([...bunArgv(f.launch), "--conditions=browser", "--preload", spaced.preload, spaced.entry])
    expect(scratchEnvironment(f.home, f.database, spaced, {}, f.launch).BUN_OPTIONS).toBeUndefined()
    expect(commandMatches(f.child, serviceCommand(f.lease))).toBe(true)
    expect(childMatches(f.lease, f.child)).toBe(true)
    expect(commandMatches({ ...f.child, executable: join(TEST_ROOT, "different-bun.exe") }, serviceCommand(f.lease))).toBe(false)
    for (const command of [[BUN, "-e", build.entry, ...serviceCommand(f.lease).slice(2)],
      [...serviceCommand(f.lease), "--stdio"], [BUN, "echo.ts", ...serviceCommand(f.lease).slice(1)],
      serviceCommand(f.lease).filter((item) => item !== "--service")])
      expect(commandMatches({ ...f.child, commandLine: quote(command) }, serviceCommand(f.lease))).toBe(false)
    expect(childMatches(f.lease, { ...f.child, parentPid: 9999 })).toBe(false)
    expect(childMatches(f.lease, { ...f.child, processStartedAtMs: f.runner.processStartedAtMs - 1 })).toBe(false)
    expect(windowsTokens('"unterminated')).toBeUndefined()
  })
  test("native config.env cannot redirect DB after environment construction; remote exposure is forbidden", async () => {
    for (const unsafe of [{ env: { OPENCODE_DB: join(TEST_ROOT, "outside-never-accessed", "must-not-open.db") } },
      { remote: { route: "fake-remote-route" } }]) {
      const f = await fixture()
      f.processes.delete(f.runner.pid); f.processes.delete(f.child.pid)
      await mkdir(join(f.home, "config", "opencode"), { recursive: true })
      await writeFile(join(f.home, "config", "opencode", "service-local.json"), JSON.stringify(unsafe))
      await expect(serveScratch({ home: f.home, database: f.database, packageDir: build.packageDir,
        port: 28921, root: f.root, effects: f.effects })).rejects.toThrow("env/remote/unsupported")
      expect(f.control.spawns).toEqual([]) // No outside path is probed, read, created, or handed to a child.
      expect((await readHome(f.home))!.generations).toHaveLength(1)
      expect(existsSync(join(f.root, "ports", "port_28921.json"))).toBe(false)
    }
  })
  test("503 native info binds identity, NOT readiness; v1-shaped 503 is not native proof", async () => {
    const f = await fixture(false)
    const info = await bootInfo(f.registration() as Parameters<typeof bootInfo>[0], f.project, f.effects.fetcher)
    expect(info.ready).toBe(false)
    await expect(bootInfo(f.registration() as Parameters<typeof bootInfo>[0], f.project,
      async () => Response.json({ healthy: true, version: "local" }, { status: 503 }))).rejects.toThrow("not native")
    await expect(f.target()).rejects.toThrow()
  })
  test("fixture mode cannot accidentally invoke the production lifecycle adapters", async () => {
    const f = await fixture()
    await expect(serveScratch({ home: f.home, database: f.database, packageDir: build.packageDir })).rejects.toThrow("complete injected")
    await expect(retireScratch({ home: f.home, directory: f.project, instanceId: f.lease.instanceId, generation: f.lease.generation,
      owner: f.lease.creator })).rejects.toThrow("complete injected")
  })
})

describe("birth-checked exact kill selection, entirely injected", () => {
  const rows: ProcessRow[] = [
    { pid: 10, parentPid: 90, birth: "30000" }, // Owned native root, not a root-specific Windows test process.
    { pid: 11, parentPid: 10, birth: "40000" },
    { pid: 12, parentPid: 11, birth: "50000" },
    { pid: 20, parentPid: 10, birth: "20000" }, // Reused PPID: older than its alleged parent.
    { pid: 21, parentPid: 20, birth: "60000" }, // A younger subtree does not repair its stale entry edge.
    { pid: 30, parentPid: 10, birth: "30000" },
    { pid: 31, parentPid: 10, birth: null },
    { pid: 90, parentPid: 12, birth: "20000" }, // Numeric cycle through the older runner.
    { pid: 91, parentPid: 90, birth: "10000" }, // Older allocator; never a descendant.
    { pid: 99, parentPid: 1, birth: "70000" }, // Unrelated positive-live peer witness in the injected table.
  ]
  test("same selector includes child/grandchild but rejects stale/equal/unknown edges and the whole stale subtree", () => {
    const selected = ownedTree(rows, 10)
    expect(selected.nodes.map((item) => item.pid)).toEqual([10, 11, 12])
    expect(selected.skippedUnverified).toBe(4)
    for (const pid of [20, 21, 30, 31, 90, 91, 99]) expect(selected.nodes.some((item) => item.pid === pid)).toBe(false)
    expect(ownedTree(rows, 10, [11]).nodes.map((item) => item.pid)).toEqual([10]) // Explicit runner/allocator exclusion wins even with plausible birth.
    expect(() => ownedTree(rows.map((item) => item.pid === 10 ? { ...item, birth: null } : item), 10)).toThrow("root birth")
    expect(() => ownedTree([...rows, rows[0]!], 10)).toThrow("duplicate")
  })
  windowsTest("production selector path hands only root-first selected identities to the injected OS boundary; snapshot failure kills nothing", async () => {
    const f = await fixture()
    const calls: number[][] = []
    const effects = { snapshot: async () => rows, terminate: async (_child: Identity, root: ProcessRow, descendants: ProcessRow[], skipped: number) => {
      calls.push([root.pid, ...descendants.map((item) => item.pid)])
      return { rootKilled: true, descendantsTerminated: descendants.length, skippedUnverified: skipped, vanished: 0 }
    } }
    const proof = await killOwnedTree({ ...f.child, pid: 10 }, [90, 91, 99], f.launch, effects)
    expect(calls).toEqual([[10, 11, 12]])
    expect(proof).toEqual({ rootKilled: true, descendantsTerminated: 2, skippedUnverified: 4, vanished: 0 })
    const missing = await killOwnedTree({ ...f.child, pid: 10 }, [], f.launch, { ...effects, snapshot: async () => { throw new Error("snapshot unavailable") } })
    expect(missing.rootKilled).toBe(false); expect(missing.refusal).toContain("no termination attempted")
    expect(calls).toHaveLength(1)
    expect((await killOwnedTree({ ...f.child, pid: 10 }, [], f.launch, { ...effects, snapshot: async () => [] })).refusal).toContain("snapshot/owned root")
    expect(calls).toHaveLength(1)
  })
})

describe("one home across callers, exact binding and crash-safe spawn admission", () => {
  test("reuse returns owner:null; a service-file selector reaches the same owned generation, which records no work", async () => {
    const f = await fixture()
    const first = await serveScratch({ home: f.home, database: f.database, packageDir: build.packageDir, port: "auto", root: f.root, effects: f.effects })
    expect(first.owner).toBeNull()
    await expect(serveScratch({ home: f.home, database: f.database, packageDir: build.packageDir, port: "auto",
      root: join(scope.root, "other-control"), effects: f.effects })).rejects.toThrow("control namespace")
    const client = await Target.connect(nativeFile(f.home), f.project, { probes: f.effects.probes, fetcher: f.effects.fetcher })
    expect(client.address.class).toBe("external-service")
    expect(client.address.owner).toBeNull()
    expect(await client.ledgerDirectory(f.root)).toBe(homeDirectory(f.home))
    process.env[STATE_ROOT_ENV] = join(scope.root, "different-control")
    try { await expect(client.ledgerDirectory(f.root)).rejects.toThrow("control root differs") }
    finally { process.env[STATE_ROOT_ENV] = f.root }
    const sent = await sendHome(client, ROOT, "PRIVATE_PROMPT_SENTINEL", { messageID: "msg_c3_home", delivery: "steer" })
    expect(sent.generation).toBe(f.lease.generation) // Plane by binding: the service-file spelling reaches the owned generation.
    const bytes = await readFile(join(homeDirectory(f.home), "servers.json"), "utf8")
    expect(bytes).not.toContain(password); expect(bytes).not.toContain("PRIVATE_PROMPT_SENTINEL")
    for (const file of ["work.json", "audit.jsonl"]) expect(existsSync(join(homeDirectory(f.home), file))).toBe(false)
    expect(f.control.spawns).toEqual([])
  })
  windowsTest("CP-088 dispatch: a fresh self-start keeps its service envelope; a composed start creates and opens a viewer, posting no prompt", async () => {
    const f = await fixture()
    const printed: string[] = [], log = console.log, error = console.error
    console.log = (value: unknown) => { printed.push(String(value)) }; console.error = () => {}
    const start = ["--home", f.home, "--db", f.database, "--package-dir", build.packageDir]
    const clock = { now: 1_800_000_000_000 }
    const viewer: WatchEffects = { probes: f.effects.probes, death: async () => "unknown", build: async () => build, terminal: () => "fixture-wt.exe",
      launch: () => fixtureLaunch(scope.scratch), policy: async () => {},
      open: async () => 0, spawn: () => { throw new Error("no runner in this fixture") }, sleep: async (ms) => { clock.now += ms }, now: () => clock.now, fetcher: f.effects.fetcher }
    try {
      await main(["task", ...start, "--session", ROOT, "--headless", "--async", "--json", "self-started"], f.effects)
      const composed = await main(["launch-instance", ...start, "--directory", f.project, "--json"], f.effects, viewer).catch((thrown: unknown) => thrown)
      expect(composed).toBeInstanceOf(LifecycleError) // The unacknowledged viewer fails AFTER creation; the service receipt is kept.
      const held = (composed as LifecycleError).receipt as Record<string, Record<string, unknown>>
      expect(held.service!.generation).toBe(f.lease.generation)
      expect(String(held.watch!.sessionId)).toMatch(/^ses_/)
    } finally { console.log = log; console.error = error }
    expect(JSON.parse(printed[0]!)).toMatchObject({ service: { generation: f.lease.generation }, admission: "accepted", generation: f.lease.generation })
    expect([f.control.creates, f.control.admissions]).toEqual([1, 1]) // The task's one prompt; launch-instance posted none.
  })
  test("Q6 fresh headless async task creates one generation, session and prompt only with the marked DB", async () => {
    const f = await fixture(true, true)
    const task = (db: string) => ["task", "--home", f.home, "--db", db, "--directory", f.project, "--headless", "--async", "--json", "fresh fixture task"]
    f.control.publishOnSleep = true
    await expect(main(task(join(f.home, "different.db")), f.effects)).rejects.toThrow("explicit DB differs")
    expect(await readdir(f.home)).toEqual(["test-root-owner.json"])
    expect([f.control.spawns.length, f.control.creates, f.control.admissions]).toEqual([0, 0, 0])
    const printed: string[] = [], log = console.log
    console.log = (value: unknown) => { printed.push(String(value)) }
    try { await main(task(f.database), f.effects) } finally { console.log = log }
    const state = (await readHome(f.home))!, lease = currentServer(state)!
    expect(state.generations).toHaveLength(1)
    expect(f.control.spawns.map(({ kind }) => kind)).toEqual(["runner"])
    expect([f.control.creates, f.control.admissions]).toEqual([1, 1])
    expect(printed).toHaveLength(1)
    const receipt = JSON.parse(printed[0]!)
    expect(receipt).toMatchObject({ service: { generation: lease.generation, owner: lease.creator, reused: false },
      generation: lease.generation, admission: "accepted", messageId: f.pending[0]!.id, sessionId: f.pending[0]!.sessionID })
    expect(receipt).not.toHaveProperty("watch")
  })
  test("an implicit unavailable viewer sends a plain task headless; explicit watch or terminal refuses before effects", async () => {
    const f = await fixture(), file = join(homeDirectory(f.home), "servers.json"), bytes = await readFile(file, "utf8")
    const handles = ["--home", f.home, "--instance", f.lease.instanceId, "--generation", f.lease.generation, "--session", ROOT, "--wait", "0", "--json"]
    const viewer = { terminal: () => undefined } as WatchEffects // An unavailable terminal must not read any other effect.
    const original = { log: console.log, warn: console.warn }
    const notes: string[] = [], logs: string[] = [], native: string[] = []
    const apply = f.effects.fetcher!
    f.effects.fetcher = (url, input) => { native.push(`${input?.method ?? "GET"} ${new URL(url).pathname}`); return apply(url, input) }
    const env = process.env.OPENCODE_INTERLINK_HEADLESS, terminalEnv = process.env.OPENCODE_INTERLINK_TERMINAL
    console.log = (value: unknown) => { logs.push(String(value)) }; console.warn = (value: unknown) => { notes.push(String(value)) }
    delete process.env.OPENCODE_INTERLINK_HEADLESS; delete process.env.OPENCODE_INTERLINK_TERMINAL
    try {
      const refusal = process.platform === "win32" ? "Windows Terminal is unavailable for the requested viewer" : "Tracked viewers require Windows"
      for (const flags of [["--watch"], ["--terminal", "wt"]])
        await expect(main(["task", ...handles, ...flags, "not admitted"], f.effects, viewer)).rejects.toThrow(refusal)
      expect(native).toEqual([]); expect(notes).toEqual([]); expect(logs).toEqual([])
      await main(["task", ...handles, "admitted once"], f.effects, viewer)
      expect(native.filter((call) => call.startsWith("POST"))).toEqual([`POST /api/session/${ROOT}/prompt`])
      expect(notes).toEqual(["Interlink: no managed viewer is available; this task will continue headless."])
      expect(logs).toHaveLength(1)
      expect(JSON.parse(logs[0]!)).toMatchObject({ sessionId: ROOT, admission: "accepted" })
      expect(JSON.parse(logs[0]!)).not.toHaveProperty("watch")
      expect(await readFile(file, "utf8")).toBe(bytes)
      expect(f.control.spawns).toEqual([])
    } finally {
      console.log = original.log; console.warn = original.warn
      if (env === undefined) delete process.env.OPENCODE_INTERLINK_HEADLESS; else process.env.OPENCODE_INTERLINK_HEADLESS = env
      if (terminalEnv === undefined) delete process.env.OPENCODE_INTERLINK_TERMINAL; else process.env.OPENCODE_INTERLINK_TERMINAL = terminalEnv
    }
  })
  test("fresh serve records incomplete source provenance without claiming a clean or reusable build", async () => {
    const samples = [build, { ...build, commit: null, source: { state: "dirty", digest: "unavailable", reason: "git-deadline" } },
      { ...build, source: { state: "dirty", digest: "a".repeat(64), partial: true, reason: "candidate-byte-limit" } }] as const
    for (const [index, sampled] of samples.entries()) {
      const f = await fixture(true, true)
      f.control.publishOnSleep = true
      let calls = 0
      // A second sample can be known when the first timed out; it must not turn that launch record into a clean one.
      f.effects.build = async () => ++calls === 2 && index === 1 ? build : sampled
      const serve = () => serveScratch({ home: f.home, database: f.database, port: 28920, effects: f.effects })
      const receipt = await serve()
      const source = "source" in sampled ? sampled.source : { state: "clean" }
      expect(receipt).toMatchObject({ state: "listening", reused: false, commit: sampled.commit, source })
      expect(currentServer((await readHome(f.home))!)?.build).toEqual(sampled)
      if (index) await expect(serve()).rejects.toThrow("source sample incomplete; cannot prove this is the running build")
      else expect(await serve()).toMatchObject({ reused: true, source: { state: "clean" } })
      expect(f.control.spawns.map(({ kind }) => kind)).toEqual(["runner"])
    }
    const changed = await fixture(true, true)
    let calls = 0
    changed.effects.build = async () => ++calls === 1 ? samples[1] : { ...build, entry: join(build.packageDir, "elsewhere.ts") }
    await expect(serveScratch({ home: changed.home, database: changed.database, port: 28920, effects: changed.effects }))
      .rejects.toThrow("source changed before runner launch")
    expect(changed.control.spawns).toEqual([])
  })
  linuxTest("Q6 Linux production scratch privacy rejects each 0750 boundary, and a folder above the base group can write without the sticky bit, before parsing marker or ledger", async () => {
    // The production walk below also covers TEST_ROOT and every folder above it, which the runner chose: check that first.
    await requireLinuxFoldersAbove(dirname(scope.root)).catch((error: unknown) => {
      throw new Error(`test precondition could not be established (see "Shipped tests" in references/instance-lifecycle-v2.md): ${error instanceof Error ? error.message : String(error)}`)
    })
    const f = await fixture()
    const folders = [scope.root, scope.scratch, f.home]
    const marker = join(f.home, "test-root-owner.json"), ledger = join(homeDirectory(f.home), "servers.json")
    const markerBytes = await readFile(marker), ledgerBytes = await readFile(ledger)
    const testMode = process.env[TEST_MODE_ENV]
    for (const dir of folders) await chmod(dir, 0o700)
    delete process.env[TEST_MODE_ENV] // Paths from this suite's freshly marked fixture, not the caller's home.
    try {
      expect(await scratchHome(f.home)).toEqual({ home: f.home, database: f.database })
      expect(currentServer((await readHome(f.home))!)!.generation).toBe(f.lease.generation)
      await writeFile(marker, "{"); await writeFile(ledger, "{")
      for (const dir of folders) {
        await chmod(dir, 0o750)
        try {
          await expect(scratchHome(f.home)).rejects.toThrow("mode 0700")
          await expect(readHome(f.home)).rejects.toThrow("mode 0700")
        } finally { await chmod(dir, 0o700) }
      }
      // The folders above the base are checked for who could replace the base, never made private. Group-writable, not
      // world-writable: the same refusal without opening the folder to other accounts.
      const above = dirname(scope.root), aboveMode = (await stat(above)).mode & 0o7777
      try {
        await chmod(above, 0o770)
        await expect(scratchHome(f.home)).rejects.toThrow(`${above}, above the scratch base, is yours, but its group (gid ${(await stat(above)).gid}) can write it`)
        await expect(scratchHome(f.home)).rejects.toThrow(`run chmod g-w '${above.replaceAll("'", "'\\''")}'`) // shell-quoted
        await expect(scratchHome(f.home)).rejects.toThrow(SCRATCH_ROOT_ENV) // the refusal says how to set up instead
        await chmod(scope.root, 0o750) // the base's own verdict is reported before the folders above it
        try { await expect(scratchHome(f.home)).rejects.toThrow("mode 0700") } finally { await chmod(scope.root, 0o700) }
        await chmod(above, 0o1770)
        await expect(scratchHome(f.home)).rejects.toBeInstanceOf(SyntaxError) // passed every boundary, then parsed the marker
      } finally { await chmod(above, aboveMode) }
      await expect(scratchHome(f.home)).rejects.toBeInstanceOf(SyntaxError)
      await writeFile(marker, markerBytes)
      await expect(readHome(f.home)).rejects.toBeInstanceOf(SyntaxError)
    } finally {
      if (testMode !== undefined) process.env[TEST_MODE_ENV] = testMode
      await writeFile(marker, markerBytes); await writeFile(ledger, ledgerBytes)
    }
  })
  test("partial and alternate owned registrations refuse; a separate unowned service stays external", async () => {
    const f = await fixture()
    f.lease.nativeID = null; f.lease.state = "starting"; await f.writeState()
    await expect(Target.connect(nativeFile(f.home), f.project, { probes: f.effects.probes, fetcher: f.effects.fetcher })).rejects.toThrow("partial")
    const alternate = join(f.home, "state", "opencode", "service-acf.json")
    await writeFile(alternate, JSON.stringify({ ...f.registration(), id: "alternate-native" }))
    await expect(Target.connect(alternate, f.project, { probes: f.effects.probes, fetcher: f.effects.fetcher })).rejects.toThrow()
    // Same registration layout, but positive absence of any Interlink authority, is external.
    const file = join(scope.root, `external-${randomUUID()}`, "state", "opencode", "service-local.json")
    await mkdir(join(file, ".."), { recursive: true })
    await writeFile(file, JSON.stringify({ ...f.registration(), id: "harness-native" }))
    const external = await Target.connect(file, f.project, { probes: f.effects.probes, fetcher: f.effects.fetcher })
    expect(external.address.home).toBeUndefined()
    expect(external.address.class).toBe("external-service")
  })
  test("an authority directory outside the configured scratch parent cannot be reclassified as external", async () => {
    const f = await fixture()
    const home = join(scope.root, `outside-owned-${randomUUID()}`)
    const file = nativeFile(home)
    await mkdir(join(home, "state", "opencode"), { recursive: true })
    await mkdir(homeDirectory(home), { recursive: true })
    await writeFile(file, JSON.stringify({ ...f.registration(), id: "outside-native" }))
    for (const selected of [file, join(home, "state", "opencode", "service-acf.json")]) {
      if (selected !== file) await writeFile(selected, JSON.stringify({ ...f.registration(), id: "alternate-native" }))
      await expect(Target.connect(selected, f.project, { probes: f.effects.probes, fetcher: f.effects.fetcher })).rejects.toThrow()
    }
    expect(f.control.spawns).toEqual([])
    expect(f.control.admissions).toBe(0)
  })
  test("alive predecessor with registration and listener already gone STILL blocks successor", async () => {
    const f = await fixture()
    f.lease.state = "stopping"; f.control.dropListener = true; await f.writeState()
    // Simulate the native watcher removing the file, without deleting the still-running recorded process.
    await unlink(nativeFile(f.home))
    await expect(serveScratch({ home: f.home, database: f.database, packageDir: build.packageDir, port: 28921, root: f.root, effects: f.effects })).rejects.toBeInstanceOf(LifecycleError)
    expect(f.control.spawns).toEqual([])
    f.control.unknownDeath = true
    expect(await predecessorsDead(f.state, f.effects)).toBe(false)
    f.control.unknownDeath = false
    f.processes.set(f.child.pid, { ...f.child, processStartedAtMs: f.child.processStartedAtMs + 1 })
    f.processes.delete(f.runner.pid)
    expect(await predecessorsDead(f.state, f.effects)).toBe(true) // Positive replaced incarnation, not killing it.
    expect(f.control.killed).toEqual([])
  })
  test("runner and native-child spawn-intent crash windows are kept, never inferred dead from silence", async () => {
    const f = await fixture()
    f.processes.delete(f.child.pid); f.processes.delete(f.runner.pid)
    const missingRunner = structuredClone(f.state)
    Object.assign(currentServer(missingRunner)!, { runner: undefined, runnerPid: undefined })
    expect(await predecessorsDead(missingRunner, f.effects)).toBe(false)
    const missingChild = structuredClone(f.state)
    Object.assign(currentServer(missingChild)!, { child: undefined, childPid: undefined })
    expect(await predecessorsDead(missingChild, f.effects)).toBe(false)
    expect(await predecessorsDead(f.state, f.effects)).toBe(true)
  })
  test("unknown native registration refuses without spawn or registration rewrite", async () => {
    const f = await fixture()
    f.processes.delete(f.runner.pid); f.processes.delete(f.child.pid)
    await writeFile(nativeFile(f.home), JSON.stringify({ ...f.registration(), id: "unrecorded-incarnation" }))
    const before = await readFile(nativeFile(f.home), "utf8")
    await expect(serveScratch({ home: f.home, database: f.database, packageDir: build.packageDir, port: "auto", root: f.root, effects: f.effects })).rejects.toThrow("unrecorded")
    expect(await readFile(nativeFile(f.home), "utf8")).toBe(before)
    expect(f.control.spawns).toEqual([])
  })
  test("startup timeout has preallocated handles/creator and a still-empty native ID", async () => {
    const f = await fixture()
    f.processes.delete(f.runner.pid); f.processes.delete(f.child.pid)
    const error = await serveScratch({ home: f.home, database: f.database, packageDir: build.packageDir, port: 28921,
      timeoutMs: 1, root: f.root, effects: f.effects }).catch((value: unknown) => value)
    expect(error).toBeInstanceOf(LifecycleError)
    const receipt = (error as LifecycleError).receipt
    expect(String(receipt.instanceId)).toStartWith("inst_")
    expect(String(receipt.generation)).toStartWith("gen_")
    expect(String(receipt.owner)).toStartWith("owner_")
    expect(receipt.nativeID).toBeNull()
    expect(f.control.spawns).toHaveLength(1)
    expect(f.control.spawns[0]!.command).toContain("server-runner")
    const state = (await readHome(f.home))!
    expect(currentServer(state)!.spawnIntent).toBe(true)
    expect(currentServer(state)!.nativeID).toBeNull()
  })
  test("G1 crash on port A releases exactly A before G2 on B; foreign or changed A reservation survives", async () => {
    for (const mode of ["matching", "foreign", "changed"]) {
      const f = await fixture()
      f.processes.delete(f.runner.pid); f.processes.delete(f.child.pid)
      const file = join(f.root, "ports", "port_28920.json")
      const held = JSON.parse(await readFile(file, "utf8"))
      if (mode === "foreign") held.home = join(TEST_ROOT, "other-owner-home-not-accessed")
      if (mode === "changed") { held.instanceId = "inst_other"; held.generation = "gen_other" }
      await writeFile(file, JSON.stringify(held))
      const before = await readFile(file, "utf8")
      f.control.publishOnSleep = true
      const result = await serveScratch({ home: f.home, database: f.database, packageDir: build.packageDir,
        port: 28921, root: f.root, effects: f.effects })
      expect(result.port).toBe(28921)
      if (mode === "matching") expect(existsSync(file)).toBe(false)
      if (mode !== "matching") expect(await readFile(file, "utf8")).toBe(before)
      expect(JSON.parse(await readFile(join(f.root, "ports", "port_28921.json"), "utf8")).generation).toBe(result.generation)
      expect((await readHome(f.home))!.generations.find((lease) => lease.generation === f.lease.generation)!.deathProven).toBe(true)
      expect(f.control.killed).toEqual([])
    }
  })
  test("old-port contention matters only for an exactly matching reservation; missing/foreign/changed histories skip its lock", async () => {
    for (const mode of ["matching", "missing", "foreign", "changed"]) {
      const f = await fixture()
      f.processes.delete(f.runner.pid); f.processes.delete(f.child.pid)
      const file = join(f.root, "ports", "port_28920.json")
      const held = JSON.parse(await readFile(file, "utf8"))
      if (mode === "foreign") held.home = join(TEST_ROOT, "other-owner-home-not-accessed")
      if (mode === "changed") held.generation = "gen_other"
      if (mode === "missing") await unlink(file)
      if (mode !== "missing") await writeFile(file, JSON.stringify(held))
      const before = await readFile(file, "utf8").catch(() => undefined)
      f.control.publishOnSleep = true
      const start = () => serveScratch({ home: f.home, database: f.database, packageDir: build.packageDir,
        port: 28921, root: f.root, effects: f.effects })
      await withLock(join(f.root, "ports"), empty, async () => {
        const result = await start().catch((error: unknown) => error)
        if (mode === "matching") {
          expect(result).toBeInstanceOf(LockConflict)
          expect(f.control.spawns).toEqual([])
        }
        if (mode !== "matching") expect(record(result)?.port).toBe(28921)
        expect(await readFile(file, "utf8").catch(() => undefined)).toBe(before)
      }, "port_28920")
      if (mode === "matching") {
        expect((await start()).port).toBe(28921) // Same fixture's positive case really releases its old reservation once lockable.
        expect(existsSync(file)).toBe(false)
      }
      expect(f.control.killed).toEqual([])
    }
  })
  test("a recorded foreign control namespace refuses without creating or adopting it", async () => {
    const f = await fixture()
    f.processes.delete(f.runner.pid); f.processes.delete(f.child.pid)
    await unlink(join(f.root, "ports", "port_28920.json"))
    f.lease.controlRoot = join(f.home, "removed-prior-control")
    await f.writeState(); f.control.publishOnSleep = true
    const before = await readFile(join(homeDirectory(f.home), "servers.json"), "utf8")
    await expect(serveScratch({ home: f.home, database: f.database, packageDir: build.packageDir,
      port: 28921, root: f.root, effects: f.effects })).rejects.toThrow("control root differs")
    expect(await readFile(join(homeDirectory(f.home), "servers.json"), "utf8")).toBe(before)
    expect(f.control.spawns).toEqual([])
    expect(existsSync(f.lease.controlRoot)).toBe(false)
    expect(f.control.killed).toEqual([])
  })
  test("runner-only failure refuses after ONE spawn; it is not a bind failure or forty-port exhaustion", async () => {
    const f = await fixture()
    f.processes.delete(f.runner.pid); f.processes.delete(f.child.pid)
    await unlink(nativeFile(f.home)); f.control.failedBind = true
    const error = await serveScratch({ home: f.home, database: f.database, packageDir: build.packageDir,
      port: "auto", root: f.root, effects: f.effects }).catch((value: unknown) => value)
    expect(error).toBeInstanceOf(LifecycleError)
    expect((error as LifecycleError).receipt.refusal).toContain("runner ended before a verified native child was recorded")
    expect((error as LifecycleError).receipt.owner).toStartWith("owner_")
    expect(f.control.spawns).toHaveLength(1)
    expect(currentServer((await readHome(f.home))!)!.childPid).toBeUndefined()
  })
  test("serve reports a proved prelaunch port collision, never a missing or contradictory fact", async () => {
    for (const mode of ["proved", "no-witness", "registration-appeared", "runner-not-proved-dead"]) {
      const f = await fixture()
      f.processes.delete(f.runner.pid); f.processes.delete(f.child.pid)
      await unlink(nativeFile(f.home))
      const sleep = f.effects.sleep
      f.effects.sleep = async (ms) => {
        const state = (await readHome(f.home))!, lease = currentServer(state)!
        if (lease.state === "reserved") {
          lease.state = "starting"; lease.runner = f.processes.get(lease.runnerPid!)!
          if (mode !== "no-witness") lease.startFailure = "port-taken-before-launch"
          if (mode !== "runner-not-proved-dead") f.processes.delete(lease.runnerPid!)
          if (mode === "registration-appeared") await writeFile(nativeFile(f.home), "{}")
          await writeFile(join(homeDirectory(f.home), "servers.json"), JSON.stringify(validateHomeState(state)))
          f.control.foreign = true // No post-release permission to touch this process.
        }
        await sleep(ms)
      }
      const result = await serveScratch({ home: f.home, database: f.database, port: "auto", timeoutMs: 400, effects: f.effects }).catch((error: unknown) => error)
      expect(result).toBeInstanceOf(LifecycleError)
      const error = result as LifecycleError, lease = currentServer((await readHome(f.home))!)!
      if (mode === "proved") {
        expect(error.receipt.outcome).toBe("port-taken-before-launch")
        expect(error.message).toBe("Port 28920 was taken by another process before launch. No test service or session started, and no prompt was sent. The reservation is held.")
        expect(error.receipt.next).toContain("recover-instance --home")
        expect(error.receipt.next).toContain(lease.generation)
      } else {
        expect(error.receipt.outcome).toBeUndefined()
        expect(error.message).not.toContain("was taken by another process")
      }
      expect(error.receipt).toMatchObject({ state: "starting", generation: lease.generation, instanceId: lease.instanceId, owner: lease.creator })
      expect(f.control.spawns.map((entry) => entry.kind)).toEqual(["runner"])
      expect(f.control.killed).toEqual([])
      const reservation = join(f.root, "ports", "port_28920.json")
      expect(JSON.parse(await readFile(reservation, "utf8")).generation).toBe(lease.generation)
      if (mode === "proved") {
        f.control.foreign = false
        expect(await recoverScratch({ home: f.home, instanceId: lease.instanceId, generation: lease.generation, effects: f.effects }))
          .toMatchObject({ state: "released", recovered: true, deathProven: true })
        expect(existsSync(reservation)).toBe(false)
        expect(currentServer((await readHome(f.home))!)!.startFailure).toBe("port-taken-before-launch")
      }
    }
  })
  test("auto skips refused bind ONLY after exact failed runner/child death and empty native/listener state", async () => {
    const f = await fixture()
    f.processes.delete(f.runner.pid); f.processes.delete(f.child.pid)
    await unlink(nativeFile(f.home))
    const publish = f.effects.sleep
    let failed = false
    f.effects.sleep = async (ms) => {
      if (!failed) {
        failed = true
        const state = (await readHome(f.home))!
        const lease = currentServer(state)!
        const runner = f.processes.get(lease.runnerPid!)!
        const child: Identity = { pid: ++serial, processStartedAtMs: 5000, executable: BUN,
          commandLine: quote(serviceCommand(lease)), parentPid: runner.pid }
        Object.assign(lease, { runner, childSpawnIntent: true, childPid: child.pid, child, state: "starting" })
        f.processes.delete(runner.pid) // Child had already exited after the refused native bind; no registration published.
        Object.assign(f.state, state); await f.writeState()
        return publish(ms)
      }
      f.control.publishOnSleep = true
      await publish(ms)
    }
    const result = await serveScratch({ home: f.home, database: f.database, packageDir: build.packageDir,
      port: "auto", root: f.root, effects: f.effects })
    expect(result.port).toBe(28921)
    expect(f.control.spawns).toHaveLength(2)
    const state = (await readHome(f.home))!
    const attempted = state.generations.find((lease) => lease.generation !== f.lease.generation && lease.port === 28920)!
    expect(attempted.state).toBe("released")
    expect(attempted.nativeID).toBeNull()
    expect(attempted.child?.parentPid).toBe(attempted.runnerPid)
    expect(f.control.killed).toEqual([])
  })
  test("work sent before a crash is collected through the successor by session and message; stale handles refuse; no resend", async () => {
    const f = await fixture()
    const old = await f.target()
    const sent = await sendHome(old, ROOT, "one exact old input", { messageID: "msg_c3_origin", delivery: "steer" })
    f.processes.delete(f.runner.pid); f.processes.delete(f.child.pid)
    expect(await f.recover()).toMatchObject({ recovered: true })
    f.control.publishOnSleep = true
    const fresh = await serveScratch({ home: f.home, database: f.database, packageDir: build.packageDir,
      port: 28920, root: f.root, effects: f.effects })
    expect(fresh.generation).not.toBe(sent.generation)
    await expect(connectScratch(f.home, f.project, { instanceId: old.address.instanceId, generation: old.address.generation }, f.effects)).rejects.toThrow("generation changed")
    const target = await f.target()
    Object.assign(target.client, memoryTransport([user("msg_c3_origin"), assistant("msg_c3_answer"), idle("msg_c3_idle")]).transport)
    const result = await collectHome(target, ROOT, "msg_c3_origin")
    // The receipt names the generation that OBSERVED the work, not the one that admitted it (CP-ocp-088 §3 #13); the sender keeps both.
    expect(result).toMatchObject({ turnState: "terminal", messageId: "msg_c3_origin", generation: fresh.generation })
    expect(f.control.admissions).toBe(1)
  })
})

describe("actual C3 TS runner publication with source-shaped process/native evidence", () => {
  async function prepared(ready = true) {
    const f = await fixture(ready)
    const allocator: Identity = { pid: ++serial, processStartedAtMs: 1000, executable: BUN, commandLine: "fixture allocator", parentPid: 100 }
    f.processes.delete(f.runner.pid); f.processes.delete(f.child.pid); f.processes.set(allocator.pid, allocator)
    Object.assign(f.lease, { allocator: { pid: allocator.pid, processStartedAtMs: allocator.processStartedAtMs }, state: "reserved",
      nativeID: null, runnerPid: process.pid, runner: undefined, childSpawnIntent: false, childPid: undefined, child: undefined })
    const self: Identity = { pid: process.pid, processStartedAtMs: 2000, executable: BUN, parentPid: allocator.pid,
      commandLine: quote(runnerCommand(f.home, f.lease)) }
    f.processes.set(process.pid, self)
    await f.writeState(); await unlink(nativeFile(f.home))
    let finish!: (code: number) => void
    const exited = new Promise<number>((done) => { finish = done })
    const birth: { child?: Identity; registration?: Promise<void>; waiting: boolean } = { waiting: false }
    f.effects.probes.listeners = async () => ({ known: true, pids: birth.child && f.processes.has(birth.child.pid) ? [birth.child.pid] : [] })
    f.effects.probes.process = async (pid) => { if (pid === birth.child?.pid) await birth.registration; return f.processes.get(pid) }
    f.effects.spawn = (command, env, _home, kind) => {
      f.control.spawns.push({ command, env, kind })
      const child: Identity = { pid: ++serial, processStartedAtMs: 3000, executable: BUN, commandLine: quote(command), parentPid: self.pid }
      birth.child = child; f.processes.set(child.pid, child)
      birth.registration = writeFile(nativeFile(f.home), JSON.stringify({ id: "native-owned-child", version: "local", url: "http://127.0.0.1:28920", pid: child.pid, password }))
      return { pid: child.pid, get exited() { birth.waiting = true; return exited },
        ...(process.platform === "win32" ? { terminate: () => {
          f.control.handleTerminated.push(child.pid); f.processes.delete(child.pid); finish(1); return true
        } } : {}) }
    }
    const fetcher = f.effects.fetcher!
    f.effects.fetcher = async (url, request) => {
      if (new URL(url).pathname !== "/api/info") return fetcher(url, request)
      expect(record(request.headers)?.Authorization).toBe(`Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`)
      return Response.json({ version: "local", pid: birth.child!.pid, urls: [], paths: { tmp: join(f.home, "tmp") } }, { status: f.control.ready ? 200 : 503 })
    }
    const sleep = f.effects.sleep
    f.effects.sleep = async (ms) => { await birth.registration; await sleep(ms) }
    return { f, self, birth, finish }
  }
  test("only a proved foreign prelaunch listener without registration records the start failure", async () => {
    for (const mode of ["foreign", "unknown", "own-pid", "registration-present"]) {
      const p = await prepared()
      p.f.effects.probes.listeners = async () => ({ known: mode !== "unknown", pids: [mode === "own-pid" ? p.self.pid : 999994] })
      if (mode === "registration-present") await writeFile(nativeFile(p.f.home), "{}")
      await expect(serverRunner(p.f.home, p.f.lease.instanceId, p.f.lease.generation, p.f.effects)).rejects.toThrow("listener appeared before owned child spawn")
      const lease = currentServer((await readHome(p.f.home))!)!
      expect(lease.startFailure).toBe(mode === "foreign" ? "port-taken-before-launch" : undefined)
      if (mode === "foreign") {
        const conflicting = (await readHome(p.f.home))!
        currentServer(conflicting)!.childSpawnIntent = true
        expect(() => validateHomeState(conflicting)).toThrow("start failure conflicts")
      }
      expect(lease.childSpawnIntent).toBe(false)
      expect(p.f.control.spawns).toHaveLength(0)
      expect(p.f.control.killed).toEqual([])
    }
  })
  test("exact spawned child + runner lineage + authenticated PID + sole listener binds native ID once", async () => {
    const p = await prepared()
    const running = serverRunner(p.f.home, p.f.lease.instanceId, p.f.lease.generation, p.f.effects)
    for (let count = 0; count < 100; count++) {
      if (currentServer((await readHome(p.f.home))!)!.state === "listening") break
      await Bun.sleep(5) // Fixture file publication only; no service/listener is running.
    }
    const lease = currentServer((await readHome(p.f.home))!)!
    expect(lease.state).toBe("listening")
    expect(lease.nativeID).toBe("native-owned-child")
    expect(lease.childPid).toBe(p.birth.child!.pid)
    expect(lease.runnerPid).toBe(process.pid)
    expect(p.f.control.spawns).toHaveLength(1)
    expect(p.f.control.spawns[0]!.command).toEqual(serviceCommand(lease))
    expect(p.f.control.spawns[0]!.env.OPENCODE_DB).toBe(p.f.database)
    p.f.processes.delete(p.birth.child!.pid); p.finish(0); await running
    expect(currentServer((await readHome(p.f.home))!)!.state).toBe("listening") // Exit alone still does not certify work.
  })
  linuxTest("a child reusing an earlier boot's PID waits for a new registration ID before it binds", async () => {
    const p = await prepared(), got = serial + 1
    const stale: ServerLease = { ...p.f.lease, instanceId: `inst_${randomUUID()}`, generation: `gen_${randomUUID()}`,
      state: "released", nativeID: "native-prior-boot", childSpawnIntent: true, childPid: got, deathProven: true }
    useEarlierBoot(stale)
    p.f.state.generations.unshift(stale); await p.f.writeState()
    const old = JSON.stringify({ id: stale.nativeID, pid: got, version: "local", url: `http://127.0.0.1:${stale.port}`, password })
    await writeFile(nativeFile(p.f.home), old)
    const spawn = p.f.effects.spawn, fetcher = p.f.effects.fetcher!, sleep = p.f.effects.sleep
    let contactedOld = 0, publishedNew = false
    p.f.effects.spawn = (...args) => {
      const child = spawn(...args)
      p.birth.registration = p.birth.registration!.then(() => writeFile(nativeFile(p.f.home), old))
      return child
    }
    p.f.effects.fetcher = async (url, input) => {
      if (new URL(url).pathname === "/api/info" && !publishedNew) contactedOld++
      return fetcher(url, input) // Deliberately valid PID/auth/port replies even while the old file is still present.
    }
    p.f.effects.sleep = async (ms) => {
      await sleep(ms)
      if (!publishedNew && p.birth.child) {
        publishedNew = true
        await writeFile(nativeFile(p.f.home), JSON.stringify({ ...JSON.parse(old), id: "native-owned-child" }))
      }
    }
    const running = serverRunner(p.f.home, p.f.lease.instanceId, p.f.lease.generation, p.f.effects)
    try {
      for (let count = 0; count < 100 && !p.birth.waiting; count++) await Bun.sleep(5)
      expect(p.birth.child?.pid).toBe(got)
      expect(p.birth.waiting).toBe(true)
      expect(currentServer((await readHome(p.f.home))!)?.nativeID).toBe("native-owned-child")
      expect(contactedOld).toBe(0)
    } finally {
      if (p.birth.child) p.f.processes.delete(p.birth.child.pid)
      p.finish(0); await running
    }
  })
  test("entry path only as -e data and wrong allocator birth do not spawn a native child", async () => {
    for (const bad of ["source-as-data", "parent-reused"]) {
      const p = await prepared()
      if (bad === "source-as-data") p.self.commandLine = quote([BUN, "-e", CLI, "server-runner"])
      if (bad === "parent-reused") p.f.processes.get(p.f.lease.allocator.pid)!.processStartedAtMs++
      await expect(serverRunner(p.f.home, p.f.lease.instanceId, p.f.lease.generation, p.f.effects)).rejects.toThrow("lineage")
      expect(p.f.control.spawns).toEqual([])
      expect(currentServer((await readHome(p.f.home))!)!.nativeID).toBeNull()
    }
  })
  windowsTest("a different registered process is untouched; failed verification cancels only the retained actual child handle and persists its exit", async () => {
    const p = await prepared()
    const foreign: Identity = { ...p.self, pid: 999992, processStartedAtMs: 1500, commandLine: "foreign fixture process" }
    p.f.processes.set(foreign.pid, foreign)
    const spawn = p.f.effects.spawn
    p.f.effects.spawn = (...args) => {
      const child = spawn(...args)
      p.birth.registration = p.birth.registration!.then(() => writeFile(nativeFile(p.f.home), JSON.stringify({
        id: "foreign-native", version: "local", url: "http://127.0.0.1:28920", pid: 999992, password })))
      return child
    }
    await expect(serverRunner(p.f.home, p.f.lease.instanceId, p.f.lease.generation, p.f.effects)).rejects.toThrow("not the actual spawned child")
    expect(currentServer((await readHome(p.f.home))!)!.nativeID).toBeNull()
    expect(p.f.control.killed).toEqual([])
    expect(p.f.control.handleTerminated).toEqual([p.birth.child!.pid])
    expect(p.f.processes.has(p.birth.child!.pid)).toBe(false)
    expect(p.f.processes.get(foreign.pid)).toEqual(foreign)
    const retained = currentServer((await readHome(p.f.home))!)!
    expect(retained.state).toBe("stopping"); expect(retained.childExitProven).toBe(true)
    expect(retained.deathProven).toBe(false) // The runner is still alive during its own cleanup.
    expect(JSON.parse(await readFile(nativeFile(p.f.home), "utf8")).id).toBe("foreign-native")
  })
  windowsTest("first post-spawn source verification failure still cancels the actual handle without claiming PID identity", async () => {
    const p = await prepared()
    const spawn = p.f.effects.spawn
    p.f.effects.spawn = (...args) => { const child = spawn(...args); p.birth.child!.commandLine = "unverified fixture spelling"; return child }
    await expect(serverRunner(p.f.home, p.f.lease.instanceId, p.f.lease.generation, p.f.effects)).rejects.toThrow("identity drift")
    const retained = currentServer((await readHome(p.f.home))!)!
    expect(retained.child).toBeUndefined()
    expect(retained.childExitProven).toBe(true); expect(retained.deathProven).toBe(false)
    expect(p.f.control.handleTerminated).toEqual([p.birth.child!.pid]); expect(p.f.control.killed).toEqual([])
  })
  test("Q6 a non-cancelling runner binds exact evidence, but waits on foreign, identity or authenticated version drift", async () => {
    const foreignPid = 999992
    for (const [fault, reason] of [["exact", ""], ["foreign", "not the actual spawned child"],
      ["identity", "identity drift"], ["verification", "binding drift"]] as const) {
      const p = await prepared()
      const spawn = p.f.effects.spawn, fetcher = p.f.effects.fetcher!
      let forceCalls = 0, settled = false
      p.f.effects.kill = async () => { forceCalls++; throw new Error("Linux runner must not force") }
      p.f.effects.spawn = (...args) => {
        const child = spawn(...args)
        if (fault === "identity") p.birth.child!.commandLine = "different fixture argv"
        if (fault === "foreign") p.birth.registration = p.birth.registration!.then(() => writeFile(nativeFile(p.f.home), JSON.stringify({
          id: "foreign-fixture", version: "local", url: "http://127.0.0.1:28920", pid: foreignPid, password })))
        return { pid: child.pid, get exited() { return child.exited } } // Linux-shaped handle; preserve the observable exit wait.
      }
      if (fault === "verification") p.f.effects.fetcher = (url, input) => new URL(url).pathname === "/api/info"
        ? Promise.resolve(Response.json({ version: "drifted-fixture", pid: p.birth.child!.pid, urls: [], paths: { tmp: join(p.f.home, "tmp") } }))
        : fetcher(url, input)
      const running = serverRunner(p.f.home, p.f.lease.instanceId, p.f.lease.generation, p.f.effects)
        .then(() => { settled = true; return undefined }, (error: unknown) => { settled = true; return error })
      try {
        for (let count = 0; count < 400 && !p.birth.waiting && !settled; count++) await Bun.sleep(5)
        expect(p.birth.waiting).toBe(true); expect(settled).toBe(false)
        const held = currentServer((await readHome(p.f.home))!)!
        expect(held.state).toBe(fault === "exact" ? "listening" : "stopping")
        expect(held.nativeID).toBe(fault === "exact" ? "native-owned-child" : null)
        expect(held.childExitProven).toBe(false)
        expect(p.f.processes.has(p.birth.child!.pid)).toBe(true)
        if (fault === "foreign") expect(JSON.parse(await readFile(nativeFile(p.f.home), "utf8")).pid).toBe(foreignPid)
      } finally { if (p.birth.child) p.f.processes.delete(p.birth.child.pid); p.finish(0); await running }
      if (fault === "exact") expect(await running).toBeUndefined()
      else expect(String(await running)).toContain(reason)
      expect(currentServer((await readHome(p.f.home))!)!.childExitProven).toBe(true)
      expect(p.f.control.spawns).toHaveLength(1)
      expect([forceCalls, p.f.control.handleTerminated.length, p.f.control.killed.length]).toEqual([0, 0, 0])
    }
  })
  windowsTest("a failed handle cancellation is not positive death and does not release the runner before actual child exit", async () => {
    const p = await prepared()
    const spawn = p.f.effects.spawn
    p.f.effects.spawn = (...args) => {
      const child = spawn(...args); p.birth.child!.commandLine = "unverified fixture spelling"
      return { ...child, terminate: () => false }
    }
    let settled = false
    const running = serverRunner(p.f.home, p.f.lease.instanceId, p.f.lease.generation, p.f.effects).catch((error: unknown) => { settled = true; return error })
    for (let count = 0; count < 100; count++) {
      if (currentServer((await readHome(p.f.home))!)!.state === "stopping") break
      await Bun.sleep(5)
    }
    expect(settled).toBe(false)
    expect(currentServer((await readHome(p.f.home))!)!.childExitProven).toBe(false)
    expect(p.f.processes.has(p.birth.child!.pid)).toBe(true)
    p.f.processes.delete(p.birth.child!.pid); p.finish(1)
    expect(await running).toBeInstanceOf(Error)
    expect(currentServer((await readHome(p.f.home))!)!.childExitProven).toBe(true)
    expect(p.f.control.killed).toEqual([])
  })
  test("same runner fixture retries lock and probe I/O uncertainty, but cancels positive identity drift on Windows", async () => {
    for (const fault of process.platform === "win32" ? ["lock", "io", "identity", "unpublished-io"] : ["lock", "io", "unpublished-io"]) {
      const p = await prepared()
      const probe = p.f.effects.probes.process
      let samples = 0, injected = false, settled = false
      p.f.effects.probes.process = async (pid) => {
        const actual = await probe(pid)
        if (pid !== p.birth.child?.pid || ++samples !== (fault === "unpublished-io" ? 1 : 2)) return actual
        const durable = currentServer((await readHome(p.f.home))!)!
        expect(durable.child !== undefined).toBe(fault !== "unpublished-io")
        injected = true
        if (fault === "lock") throw new LockConflict("fixture publication lock contention")
        if (fault === "identity") {
          const drift = { ...actual!, commandLine: "unverified fixture source spelling" }
          p.f.processes.set(pid, drift); return drift
        }
        throw new Error("fixture publication I/O failure")
      }
      const running = serverRunner(p.f.home, p.f.lease.instanceId, p.f.lease.generation, p.f.effects)
        .then(() => { settled = true; return undefined }, (error: unknown) => { settled = true; return error })
      try {
        for (let count = 0; count < 400 && !p.birth.waiting; count++) await Bun.sleep(5)
        expect(injected).toBe(true); expect(p.birth.waiting).toBe(true)
        const cancelled = fault === "identity"
        expect(p.f.control.handleTerminated).toEqual(cancelled ? [p.birth.child!.pid] : [])
        if (!cancelled) {
          expect(settled).toBe(false)
          expect(p.f.processes.has(p.birth.child!.pid)).toBe(true)
          expect(currentServer((await readHome(p.f.home))!)!.state).toBe("listening")
        }
        p.f.processes.delete(p.birth.child!.pid); p.finish(0)
        const result = await running
        if (!cancelled) expect(result).toBeUndefined() // Publication actually retried to listening, not just abandoned.
        if (cancelled) expect(String(result)).toContain("drift") // Positive drift of the confirmed vs sampled identity.
        expect(currentServer((await readHome(p.f.home))!)!.childExitProven).toBe(true)
        expect(p.f.control.killed).toEqual([]) // No PID/tree fallback, including the confusable cancellation positives.
      } finally {
        if (p.birth.child) p.f.processes.delete(p.birth.child.pid)
        p.finish(0); await running
      }
    }
  })
  test("unknown census/confirmation retries before deadline; Windows cancels a positive foreign listener by exact handle", async () => {
    const faults: Array<"census" | "confirmation" | "foreign"> = process.platform === "win32" ? ["census", "confirmation", "foreign"] : ["census", "confirmation"]
    for (const fault of faults) {
      const p = await prepared()
      const listeners = p.f.effects.probes.listeners
      const probe = p.f.effects.probes.process
      let census = 0, samples = 0, injected = false
      p.f.effects.probes.listeners = async (port) => {
        const actual = await listeners(port)
        if (!p.birth.child || ++census !== 1 || fault === "confirmation") return actual
        injected = true
        return fault === "census" ? { known: false, pids: [] } : { known: true, pids: [p.birth.child.pid, 999993] }
      }
      p.f.effects.probes.process = async (pid) => {
        const actual = await probe(pid)
        if (pid === p.birth.child?.pid && ++samples === 2 && fault === "confirmation") { injected = true; return undefined } // The in-lock confirmation probe.
        return actual
      }
      const running = serverRunner(p.f.home, p.f.lease.instanceId, p.f.lease.generation, p.f.effects)
        .then(() => undefined, (error: unknown) => error)
      try {
        for (let count = 0; count < 400 && !p.birth.waiting; count++) await Bun.sleep(5)
        expect(injected).toBe(true); expect(p.birth.waiting).toBe(true)
        expect(p.f.control.handleTerminated).toEqual(fault === "foreign" ? [p.birth.child!.pid] : [])
        expect(p.f.effects.now()).toBeLessThan(60_000)
        if (fault !== "foreign") expect(currentServer((await readHome(p.f.home))!)!.state).toBe("listening")
        p.f.processes.delete(p.birth.child!.pid); p.finish(0)
        const result = await running
        if (fault === "foreign") expect(String(result)).toContain("binding drift")
        if (fault !== "foreign") expect(result).toBeUndefined()
        expect(p.f.control.killed).toEqual([])
      } finally { if (p.birth.child) p.f.processes.delete(p.birth.child.pid); p.finish(0); await running }
    }
  })
  windowsTest("startup deadline cancels an unbound child by retained handle even when birth was never observable", async () => {
    for (const fault of ["registration", "census", "process"] as const) {
      const p = await prepared()
      if (fault === "registration") {
        const spawn = p.f.effects.spawn
        p.f.effects.spawn = (...args) => {
          const child = spawn(...args)
          p.birth.registration = p.birth.registration!.then(() => unlink(nativeFile(p.f.home)))
          return child
        }
      }
      if (fault === "census") p.f.effects.probes.listeners = async () => p.birth.child ? { known: false, pids: [] } : { known: true, pids: [] }
      if (fault === "process") {
        const probe = p.f.effects.probes.process
        p.f.effects.probes.process = async (pid) => pid === p.birth.child?.pid ? undefined : probe(pid)
      }
      const sleep = p.f.effects.sleep
      p.f.effects.sleep = async () => { expect(p.f.control.handleTerminated).toEqual([]); await sleep(60_000) }
      const result = await serverRunner(p.f.home, p.f.lease.instanceId, p.f.lease.generation, p.f.effects).catch((error: unknown) => error)
      expect(String(result)).toContain("startup timed out; child cancelled through exact spawn handle")
      expect(p.f.effects.now()).toBe(60_000)
      expect(p.f.control.handleTerminated).toEqual([p.birth.child!.pid]); expect(p.f.control.killed).toEqual([])
      const retained = currentServer((await readHome(p.f.home))!)!
      expect(retained.nativeID).toBeNull(); expect(retained.state).toBe("stopping"); expect(retained.childExitProven).toBe(true)
      if (fault === "process") expect(retained.child).toBeUndefined()
    }
  })
  linuxTest("an unbound startup timeout waits for exact child exit without a cancellation signal", async () => {
    const p = await prepared()
    p.f.effects.probes.listeners = async () => p.birth.child ? { known: false, pids: [] } : { known: true, pids: [] }
    const sleep = p.f.effects.sleep
    p.f.effects.sleep = async () => { await sleep(60_000) }
    let settled = false
    const running = serverRunner(p.f.home, p.f.lease.instanceId, p.f.lease.generation, p.f.effects)
      .then(() => { settled = true; return undefined }, (error: unknown) => { settled = true; return error })
    try {
      for (let count = 0; count < 400 && !p.birth.waiting; count++) await Bun.sleep(5)
      expect(p.birth.waiting).toBe(true); expect(settled).toBe(false)
      expect(p.f.control.handleTerminated).toEqual([]); expect(p.f.control.killed).toEqual([])
      expect(currentServer((await readHome(p.f.home))!)!.state).toBe("stopping")
      expect(currentServer((await readHome(p.f.home))!)!.childExitProven).toBe(false)
      p.f.processes.delete(p.birth.child!.pid); p.finish(1)
      expect(String(await running)).toContain("cancellation unconfirmed")
      expect(currentServer((await readHome(p.f.home))!)!.childExitProven).toBe(true)
    } finally { if (p.birth.child) p.f.processes.delete(p.birth.child.pid); p.finish(1); await running }
  })
  test("a bound booting generation survives deadline and later unknown evidence for explicit retirement", async () => {
    const p = await prepared(false)
    const sleep = p.f.effects.sleep
    let settled = false
    p.f.effects.sleep = async () => {
      expect(currentServer((await readHome(p.f.home))!)!.nativeID).toBe("native-owned-child")
      p.f.effects.probes.listeners = async () => ({ known: false, pids: [] })
      await sleep(60_000)
    }
    const running = serverRunner(p.f.home, p.f.lease.instanceId, p.f.lease.generation, p.f.effects)
      .then(() => { settled = true }, () => { settled = true })
    try {
      for (let count = 0; count < 400 && !p.birth.waiting; count++) await Bun.sleep(5)
      expect(p.birth.waiting).toBe(true); expect(settled).toBe(false)
      expect(p.f.effects.now()).toBe(60_000)
      expect(p.f.control.handleTerminated).toEqual([]); expect(p.f.control.killed).toEqual([])
      expect(currentServer((await readHome(p.f.home))!)!.state).toBe("starting")
    } finally { if (p.birth.child) p.f.processes.delete(p.birth.child.pid); p.finish(0); await running }
  })
  test("a recorded predecessor's stale registration waits on unknown evidence; on Windows positive life cancels", async () => {
    const variants: Array<"death-proven" | "probe-unknown" | "unbound-exit-proven" | "alive-match"> = process.platform === "win32" ?
      ["death-proven", "probe-unknown", "unbound-exit-proven", "alive-match"] : ["death-proven", "probe-unknown", "unbound-exit-proven"]
    for (const variant of variants) {
      const p = await prepared()
      const old: Identity = { pid: 777001, processStartedAtMs: 500, executable: BUN, parentPid: 100, commandLine: "dead predecessor child" }
      p.f.state.generations.unshift({ ...p.f.lease, instanceId: `inst_${randomUUID()}`, generation: `gen_${randomUUID()}`, creator: `owner_${randomUUID()}`,
        spawnOperation: `op_${randomUUID()}`, state: "released", nativeID: variant === "unbound-exit-proven" ? null : "old-native", runnerPid: 777000,
        runner: { ...old, pid: 777000, commandLine: "dead runner" }, childSpawnIntent: true, childPid: old.pid, child: old,
        deathProven: variant === "death-proven", childExitProven: variant === "unbound-exit-proven" })
      await p.f.writeState()
      const stale = JSON.stringify({ id: "old-native", version: "local", url: "http://127.0.0.1:28920", pid: old.pid, password })
      const death = p.f.effects.death
      const probes = { old: 0 } // First sample (pre-spawn predecessor check) is positive death; later loop samples differ.
      p.f.effects.death = async (pid, start) => pid !== old.pid ? death(pid, start) : ++probes.old === 1 ? "dead" : variant === "alive-match" ? "alive-match" : "unknown"
      const spawn = p.f.effects.spawn
      const own: { bytes?: string } = {}
      p.f.effects.spawn = (...args) => {
        const child = spawn(...args)
        p.birth.registration = p.birth.registration!.then(async () => { own.bytes = await readFile(nativeFile(p.f.home), "utf8"); await writeFile(nativeFile(p.f.home), stale) })
        return child
      }
      const sleep = p.f.effects.sleep
      p.f.effects.sleep = async (ms) => { if (own.bytes) { await writeFile(nativeFile(p.f.home), own.bytes); own.bytes = undefined } await sleep(ms) }
      const running = serverRunner(p.f.home, p.f.lease.instanceId, p.f.lease.generation, p.f.effects).then(() => undefined, (error: unknown) => error)
      try {
        if (variant === "alive-match") {
          for (let count = 0; count < 400 && !p.f.control.handleTerminated.length; count++) await Bun.sleep(5)
          expect(p.f.control.handleTerminated).toEqual([p.birth.child!.pid]) // Positive predecessor life is a binding refusal.
          continue
        }
        for (let count = 0; count < 400 && currentServer((await readHome(p.f.home))!)!.state !== "listening"; count++) await Bun.sleep(5)
        expect(currentServer((await readHome(p.f.home))!)!.state).toBe("listening")
        expect(currentServer((await readHome(p.f.home))!)!.nativeID).toBe("native-owned-child")
        expect(p.f.control.handleTerminated).toEqual([]); expect(p.f.control.killed).toEqual([])
      } finally {
        if (p.birth.child) p.f.processes.delete(p.birth.child.pid)
        p.finish(0)
        const result = await running
        if (variant === "alive-match") expect(String(result)).toContain("not the actual spawned child")
        if (variant !== "alive-match") expect(result).toBeUndefined()
      }
    }
  })
  windowsTest("R3: an unreadable home record at the deadline is re-read, then the unbound child is still cancelled by its handle", async () => {
    const p = await prepared()
    p.f.effects.probes.listeners = async () => p.birth.child ? { known: false, pids: [] } : { known: true, pids: [] }
    const file = join(homeDirectory(p.f.home), "servers.json")
    const sleep = p.f.effects.sleep
    const torn: { bytes?: string; calls: number } = { calls: 0 }
    p.f.effects.sleep = async (ms) => {
      if (++torn.calls === 1) { await sleep(60_000); torn.bytes = await readFile(file, "utf8"); await writeFile(file, "{torn"); return }
      if (torn.bytes !== undefined) { expect(p.f.control.handleTerminated).toEqual([]); await writeFile(file, torn.bytes); torn.bytes = undefined }
      await sleep(ms)
    }
    const result = await serverRunner(p.f.home, p.f.lease.instanceId, p.f.lease.generation, p.f.effects).catch((error: unknown) => error)
    expect(torn.calls).toBeGreaterThanOrEqual(2)
    expect(String(result)).toContain("child cancelled through exact spawn handle")
    expect(p.f.control.handleTerminated).toEqual([p.birth.child!.pid]); expect(p.f.control.killed).toEqual([])
  })
  windowsTest("W: a child cancelled after writing its unbound registration does not wedge the home; an unrecorded file still refuses", async () => {
    const p = await prepared()
    p.f.effects.probes.listeners = async () => p.birth.child ? { known: false, pids: [] } : { known: true, pids: [] }
    const sleep = p.f.effects.sleep
    p.f.effects.sleep = async () => { await sleep(60_000) }
    expect(String(await serverRunner(p.f.home, p.f.lease.instanceId, p.f.lease.generation, p.f.effects).catch((error: unknown) => error)))
      .toContain("cancelled through exact spawn handle")
    const own = await readFile(nativeFile(p.f.home), "utf8")
    expect(JSON.parse(own).pid).toBe(p.birth.child!.pid) // The cancelled child's own, never-bound registration remains.
    p.f.processes.delete(process.pid); p.f.processes.delete(p.f.lease.allocator.pid)
    p.f.effects.probes.listeners = async () => ({ known: true, pids: [] })
    const handles = { home: p.f.home, instanceId: p.f.lease.instanceId, generation: p.f.lease.generation, effects: p.f.effects }
    await writeFile(nativeFile(p.f.home), JSON.stringify({ ...JSON.parse(own), pid: 424299 }))
    await expect(recoverScratch(handles)).rejects.toThrow("unrecorded/live/unknown native registration")
    await writeFile(nativeFile(p.f.home), own)
    expect((await recoverScratch(handles)).recovered).toBe(true)
    expect(p.f.control.killed).toEqual([])
  })
  test("live booting runner observes retirement's closed admission without forcing its child or falsifying graceful receipt", async () => {
    const p = await prepared(false)
    p.f.control.activeError = true
    let resume!: () => void
    const pause = new Promise<void>((done) => { resume = done })
    const running = serverRunner(p.f.home, p.f.lease.instanceId, p.f.lease.generation,
      { ...p.f.effects, sleep: async () => pause }).then(() => undefined, (error: unknown) => error)
    try {
      for (let count = 0; count < 400; count++) {
        if (currentServer((await readHome(p.f.home))!)!.nativeID === "native-owned-child") break
        await Bun.sleep(5)
      }
      expect(currentServer((await readHome(p.f.home))!)!.state).toBe("starting")
      expect(currentServer((await readHome(p.f.home))!)!.nativeID).toBe("native-owned-child")
      p.f.control.afterPty = async () => {
        resume() // Retirement holds home+port locks and has durably closed admission. The runner is genuinely live.
        for (let count = 0; count < 400 && !p.birth.waiting; count++) await Bun.sleep(5)
        expect(p.birth.waiting).toBe(true)
        expect(p.f.control.handleTerminated).toEqual([])
        expect(p.f.processes.has(p.birth.child!.pid)).toBe(true)
        expect(p.f.effects.now()).toBe(0) // Still before even the first graceful-death poll, let alone its 30-second deadline.
      }
      const death = p.f.effects.death
      p.f.effects.death = async (pid, start) => {
        if (pid === p.birth.child?.pid && !existsSync(nativeFile(p.f.home)) && p.f.effects.now() >= 600) {
          p.f.processes.delete(pid); p.finish(0) // Inject the real child-exit event, not merely registration disappearance.
        }
        return death(pid, start)
      }
      const result = await p.f.retire({ accepted: { dependencies: [], active: [], incomplete: [p.f.project] } })
      expect(result.retired).toBe(true); expect(result.killed).toBe(false); expect(result.rootKilled).toBe(false)
      expect(p.f.effects.now()).toBe(600)
      expect(p.f.control.handleTerminated).toEqual([]); expect(p.f.control.killed).toEqual([])
      expect(await running).toBeUndefined()
      const retained = currentServer((await readHome(p.f.home))!)!
      expect(retained.state).toBe("released"); expect(retained.childExitProven).toBe(true)
      const audit = (await readFile(join(homeDirectory(p.f.home), "lifecycle-audit.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
      const outcome = audit.find((row) => row.action === "retire" && row.event === "outcome")
      expect(outcome.retired).toBe(true); expect(outcome.killed).toBe(false); expect(outcome.rootKilled).toBe(false)
    } finally {
      resume()
      if (p.birth.child) p.f.processes.delete(p.birth.child.pid)
      p.finish(0); await running
    }
  })
})

describe("immutable home authority and process-only recovery", () => {
  test("a present home record with no generations is not accepted as a public binding", async () => {
    const f = await fixture()
    const file = join(homeDirectory(f.home), "servers.json")
    const bytes = await readFile(file, "utf8")
    await writeFile(file, JSON.stringify({ ...f.state, current: undefined, generations: [] }))
    await expect(readHome(f.home)).rejects.toThrow("generations missing")
    await expect(Target.connect(nativeFile(f.home), f.project, { probes: f.effects.probes, fetcher: f.effects.fetcher })).rejects.toThrow()
    expect(f.control.spawns).toEqual([])
    await writeFile(file, bytes)
    expect((await readHome(f.home))!.generations).toHaveLength(1)
  })
  test("native ID/build/creator/lineage cannot change once published", async () => {
    const f = await fixture()
    for (const change of [(lease: ServerLease) => { lease.nativeID = "replacement" },
      (lease: ServerLease) => { lease.build.commit = "a".repeat(40) },
      (lease: ServerLease) => { lease.creator = "owner_not_the_creator" },
      (lease: ServerLease) => { lease.child!.processStartedAtMs++ }]) {
      await withLock(homeDirectory(f.home), empty, async (lock) => {
        const state = (await readHome(f.home))!
        change(currentServer(state)!)
        await expect(saveHome(lock, state)).rejects.toThrow()
      }, "home")
    }
  })
  windowsTest("death clears positive process/client marks ONLY", async () => {
    const f = await fixture()
    f.state.clients.push({ dependencyId: "dep_proven_dead_client", originGeneration: f.lease.generation, state: "active", runner: f.runner, child: f.child, watch: f.watch },
      { dependencyId: "dep_ambiguous_client", originGeneration: f.lease.generation, state: "pending", watch: f.watch })
    await f.writeState()
    f.processes.delete(f.runner.pid); f.processes.delete(f.child.pid)
    await f.recover()
    const state = (await readHome(f.home))!
    expect(state.clients[0]!.state).toBe("released")
    expect(state.clients[1]!.state).toBe("pending")
    expect(f.control.killed).toEqual([])
    expect(existsSync(nativeFile(f.home))).toBe(true) // Even dead cleanup does not rewrite the native registration.
  })
  test("CP-088: holds are retired; an old empty list stays readable as written; a non-empty one is reported, never dropped", async () => {
    const path = (home: string) => join(homeDirectory(home), "servers.json")
    const handoff = (f: Awaited<ReturnType<typeof fixture>>) => handoffScratch({ home: f.home, directory: f.project, instanceId: f.lease.instanceId,
      generation: f.lease.generation, owner: f.lease.creator, effects: f.effects })
    const fresh = await fixture()
    await handoff(fresh) // A record the product saves carries no holds.
    expect(JSON.parse(await readFile(path(fresh.home), "utf8"))).not.toHaveProperty("holds")
    for (const holds of [[], [{ dependencyId: "dep_legacy", state: "pending" }]]) {
      const f = await fixture()
      await writeFile(path(f.home), JSON.stringify({ ...JSON.parse(await readFile(path(f.home), "utf8")), holds }))
      const before = await readFile(path(f.home), "utf8")
      if (holds.length === 0) { await handoff(f); expect(JSON.parse(await readFile(path(f.home), "utf8")).holds).toEqual([]); continue }
      await expect(readHome(f.home)).rejects.toThrow("non-empty legacy holds")
      await expect(handoff(f)).rejects.toThrow("non-empty legacy holds")
      expect(await readFile(path(f.home), "utf8")).toBe(before)
    }
  })
  test("positive whole-generation death is monotonic: historical pending runner PID reuse cannot resurrect it", async () => {
    const f = await fixture()
    f.lease.state = "starting" // Pending identity is not a fully acknowledged listening binding.
    f.lease.runner = undefined // A historical pending PID, not a sampled incarnation.
    f.processes.delete(f.runner.pid); f.processes.delete(f.child.pid); await f.writeState()
    await f.recover()
    const state = (await readHome(f.home))!
    expect(currentServer(state)!.deathProven).toBe(true)
    f.processes.set(f.runner.pid, { ...f.runner, processStartedAtMs: 9000 })
    expect(await predecessorsDead(state, f.effects)).toBe(true)
    await withLock(homeDirectory(f.home), empty, async (lock) => {
      const changed = (await readHome(f.home))!
      currentServer(changed)!.deathProven = false
      await expect(saveHome(lock, changed)).rejects.toThrow("cannot be revoked")
    }, "home")
    f.control.publishOnSleep = true
    expect((await serveScratch({ home: f.home, database: f.database, packageDir: build.packageDir,
      port: 28921, root: f.root, effects: f.effects })).port).toBe(28921)
  })
  test("released alone never proves death; any live/unknown/missing-intent PID still blocks and earns no marker", async () => {
    const f = await fixture()
    f.lease.state = "released"; f.lease.runner = undefined; await f.writeState()
    expect(await predecessorsDead(f.state, f.effects)).toBe(false)
    await expect(f.recover()).rejects.toThrow("alive or unknown")
    expect(currentServer((await readHome(f.home))!)!.deathProven).toBe(false)
    f.processes.delete(f.runner.pid); f.processes.delete(f.child.pid); f.control.unknownDeath = true
    await expect(f.recover()).rejects.toThrow("alive or unknown")
    expect(currentServer((await readHome(f.home))!)!.deathProven).toBe(false)
    f.control.unknownDeath = false; f.lease.childPid = undefined; f.lease.child = undefined; await f.writeState()
    await expect(f.recover()).rejects.toThrow("alive or unknown")
    expect(currentServer((await readHome(f.home))!)!.deathProven).toBe(false)
  })
})

describe("C3 retirement authority, exact acceptance, shutdown and fallback", () => {
  windowsTest("owner OR reason alone; clients and permanent handoff disqualify creator-only retirement", async () => {
    const f = await fixture()
    expect(retirementAuthority(f.lease, f.state, f.lease.creator)).toBe("creator")
    expect(() => retirementAuthority(f.lease, f.state, f.lease.creator, "user-approved: fixture")).toThrow("mutually exclusive")
    f.state.clients.push({ dependencyId: "dep_viewer", originGeneration: f.lease.generation, state: "pending", watch: f.watch })
    await f.writeState()
    await expect(f.retire({ accepted: { dependencies: ["dep_viewer"], active: [], incomplete: [] } })).rejects.toThrow("reason alone")
    expect(f.control.pty).toBe(0); expect(f.control.killed).toEqual([])
    f.control.gracefulExit = true
    const result = await f.retire({ owner: undefined, reason: "user-approved: fixture viewer closure", accepted: { dependencies: ["dep_viewer"], active: [], incomplete: [] } })
    expect(result.retired).toBe(true)
    expect(result.killed).toBe(false)
    expect(f.control.killed).toEqual([])
    const other = await fixture()
    await handoffScratch({ home: other.home, directory: other.project, instanceId: other.lease.instanceId,
      generation: other.lease.generation, owner: other.lease.creator, effects: other.effects })
    await expect(other.retire()).rejects.toThrow("ineligible")
    expect(other.control.killed).toEqual([])
  })
  linuxTest("permanent handoff also disqualifies creator-only retirement on Linux", async () => {
    const f = await fixture()
    await handoffScratch({ home: f.home, directory: f.project, instanceId: f.lease.instanceId,
      generation: f.lease.generation, owner: f.lease.creator, effects: f.effects })
    await expect(f.retire()).rejects.toThrow("ineligible")
    expect(f.control.pty).toBe(0)
    expect(f.control.killed).toEqual([])
  })
  test("Q6 retire requires one exact authority, proves graceful exit and holds foreign listeners; Linux never forces after a failed PTY", async () => {
    const effects = ["graceful", "foreign after exit", ...(process.platform === "linux" ? ["PTY refused"] : [])]
    for (const effect of effects) {
      const f = await fixture()
      const path = join(homeDirectory(f.home), "servers.json")
      const before = await readFile(path, "utf8")
      let forceCalls = 0
      f.effects.kill = async () => { forceCalls++; throw new Error("Linux retire must not force") }
      const reason = "user-approved: isolated fixture"
      await expect(f.retire({ owner: "owner_wrong" })).rejects.toThrow("creator ineligible")
      await expect(f.retire({ reason })).rejects.toThrow("mutually exclusive")
      await expect(f.retire({ owner: undefined })).rejects.toThrow("eligible creator or user-approved")
      expect(f.control.pty).toBe(0); expect(await readFile(path, "utf8")).toBe(before)
      expect(existsSync(nativeFile(f.home))).toBe(true)
      f.control.gracefulExit = effect !== "PTY refused"
      const listeners = f.effects.probes.listeners, fetcher = f.effects.fetcher!
      f.effects.probes.listeners = (port, ...rest) => effect === "foreign after exit" && !f.processes.has(f.child.pid)
        ? Promise.resolve({ known: true, pids: [999991] }) : listeners(port, ...rest)
      if (effect === "PTY refused") {
        f.control.activeError = true // The exact pre-effect acceptance includes this already observed unknown project.
        f.effects.fetcher = (url, request) => new URL(url).pathname === "/api/experimental/persistent-pty/shutdown"
          ? Promise.resolve(new Response(null, { status: 503 })) : fetcher(url, request)
      }
      const result = await f.retire(effect === "foreign after exit" ? { owner: undefined, reason } : effect === "PTY refused"
        ? { accepted: { dependencies: [], active: [], incomplete: [f.project] } } : {})
      expect(result).toMatchObject({ retired: effect === "graceful", killed: false, ptyShutdownUnconfirmed: effect === "PTY refused",
        state: effect === "graceful" ? "released" : "stopping" })
      if (effect !== "graceful") expect(result.stoppingKept).toBe(true)
      if (effect === "foreign after exit") expect(result.refusal).toContain("retired port is foreign")
      if (effect === "PTY refused") {
        expect(result.refusal).toContain("without any signal or force")
        expect(f.effects.now()).toBe(30_000)
      }
      expect(f.processes.has(f.child.pid)).toBe(effect === "PTY refused")
      expect([forceCalls, f.control.handleTerminated.length, f.control.killed.length]).toEqual([0, 0, 0])
      expect(existsSync(join(f.root, "ports", "port_28920.json"))).toBe(effect !== "graceful")
    }
  })
  test("exact dependency/active/incomplete sets, including stale extra acceptances; sent work is not a dependency", async () => {
    const f = await fixture()
    await sendHome(await f.target(), ROOT, "busy work", { messageID: "msg_c3_busy", delivery: "steer" })
    f.control.active = true
    const refused = await f.retire()
    const report = refused.report as { dependencies: string[]; active: string[]; incomplete: string[]; revision: number }
    expect(refused.retired).toBe(false)
    expect(report.dependencies).toEqual([]); expect(report.active).toHaveLength(1) // CP-088: the running session, not a work record.
    expect(report).not.toHaveProperty("workRevision")
    expect(accepts(report, { ...report, dependencies: [...report.dependencies, "dep_stale"] })).toBe(false)
    expect(f.control.pty).toBe(0)
    f.control.gracefulExit = true
    const result = await f.retire({ accepted: report })
    expect(result.retired).toBe(true)
    expect(result.killed).toBe(false)
    expect(f.control.killed).toEqual([])
    expect(existsSync(nativeFile(f.home))).toBe(false) // Accepted busy work gets native SHUTDOWN, never interrupt/cancel.
    expect(result).not.toHaveProperty("workReleased")
    expect(String(result.results)).toContain("serve the home again")
    expect(String(result.warning)).toContain("may resume")
  })
  test("clear report uses compare/remove and proves actual death, not registration disappearance", async () => {
    const f = await fixture()
    f.control.gracefulExit = true
    const result = await f.retire()
    expect(result.retired).toBe(true)
    expect(result.killed).toBe(false)
    expect(result.rootKilled).toBe(false); expect(result.descendantsTerminated).toBe(0)
    expect(f.control.pty).toBe(1)
    expect(existsSync(nativeFile(f.home))).toBe(false)
    expect(f.processes.has(f.child.pid)).toBe(false)
  })
  windowsTest("draining own child with empty port can be exact fallback; a foreign listener cannot", async () => {
    const own = await fixture()
    own.control.afterPty = async () => { own.control.dropListener = true }
    // PTY revalidation requires the listener. Drop it only during graceful waiting, AFTER that proof.
    own.control.afterPty = undefined
    const sleep = own.effects.sleep
    own.effects.sleep = async (ms) => { own.control.dropListener = true; await sleep(ms) }
    const result = await own.retire()
    expect(result.retired).toBe(true); expect(result.killed).toBe(true)
    expect(result.rootKilled).toBe(true); expect(result.descendantsTerminated).toBe(0)
    expect(result.skippedUnverified).toBe(0); expect(result.vanished).toBe(0)
    const audit = await readFile(join(homeDirectory(own.home), "lifecycle-audit.jsonl"), "utf8")
    expect(audit).toContain('"rootKilled":true'); expect(audit).toContain('"descendantsTerminated":0')
    const foreign = await fixture()
    const pause = foreign.effects.sleep
    foreign.effects.sleep = async (ms) => { foreign.control.foreign = true; await pause(ms) }
    const refusal = await foreign.retire()
    expect(refusal.retired).toBe(false); expect(refusal.stoppingKept).toBe(true)
    expect(foreign.control.killed).toEqual([])
    expect(currentServer((await readHome(foreign.home))!)!.state).toBe("stopping")
  })
  linuxTest("a stuck graceful stop stays held with no signal; positive death and empty listener permit recovery", async () => {
    const f = await fixture()
    let forceCalls = 0
    f.effects.kill = async () => { forceCalls++; throw new Error("Linux force must never be invoked") }
    const result = await f.retire()
    expect(result).toMatchObject({ retired: false, killed: false, stoppingKept: true })
    expect(String(result.refusal)).toContain("without any signal or force")
    expect(f.effects.now()).toBe(30_000)
    expect(forceCalls).toBe(0)
    expect(currentServer((await readHome(f.home))!)!.state).toBe("stopping")
    await expect(serveScratch({ home: f.home, database: f.database, packageDir: build.packageDir,
      port: 28921, root: f.root, effects: f.effects })).rejects.toBeInstanceOf(LifecycleError)
    expect(f.control.spawns).toEqual([])
    f.processes.delete(f.child.pid); f.processes.delete(f.runner.pid); f.control.dropListener = true
    expect((await f.recover()).recovered).toBe(true)
    expect(forceCalls).toBe(0)
  })
  test("accepted boot/status unknown still gets graceful shutdown and actual death, never interrupt", async () => {
    const f = await fixture(false)
    f.lease.state = "starting"; await f.writeState()
    f.control.activeError = true
    const refused = await f.retire()
    expect((refused.report as { incomplete: string[] }).incomplete).toContain(f.project)
    expect(f.control.pty).toBe(0)
    f.control.gracefulExit = true
    const result = await f.retire({ accepted: { dependencies: [], active: [], incomplete: [f.project] } })
    expect(result.retired).toBe(true); expect(result.killed).toBe(false)
    expect(f.control.killed).toEqual([])
    expect(existsSync(nativeFile(f.home))).toBe(false)
  })
  windowsTest("accepted busy graceful drain that exceeds its budget reaches exact fallback", async () => {
    const f = await fixture()
    await sendHome(await f.target(), ROOT, "still owed", { messageID: "msg_c3_drain", delivery: "steer" })
    f.control.active = true
    const refused = await f.retire()
    const result = await f.retire({ accepted: refused.report as Parameters<typeof accepts>[1] })
    expect(result.retired).toBe(true); expect(result.killed).toBe(true)
    expect(f.effects.now()).toBe(30_000)
    expect(f.control.killed).toEqual([f.child.pid])
    expect(existsSync(nativeFile(f.home))).toBe(false)
  })
  windowsTest("failed PTY shutdown persists a named unknown; exact incomplete acceptance permits owned termination", async () => {
    const f = await fixture(false)
    f.control.activeError = true
    const fetcher = f.effects.fetcher!
    f.effects.fetcher = async (url, request) => new URL(url).pathname === "/api/experimental/persistent-pty/shutdown"
      ? new Response(null, { status: 503 }) : fetcher(url, request)
    const result = await f.retire({ accepted: { dependencies: [], active: [], incomplete: [f.project] } })
    expect(result.retired).toBe(true)
    expect(result.ptyShutdownUnconfirmed).toBe(true)
    expect(f.control.killed).toEqual([f.child.pid])
  })
  test("port reservation drift is a hard guard, not a post-kill cleanup failure", async () => {
    const f = await fixture()
    await writeFile(join(f.root, "ports", "port_28920.json"), JSON.stringify({ schemaVersion: 2, home: f.home,
      port: 28920, instanceId: "inst_replacement", generation: "gen_replacement" }))
    await expect(f.retire()).rejects.toThrow("port reservation changed")
    expect(f.control.pty).toBe(0); expect(f.control.killed).toEqual([])
  })
  test("replacement registration after PTY call and PID/start substitution refuse with no termination", async () => {
    const f = await fixture()
    f.control.afterPty = async () => { await writeFile(nativeFile(f.home), JSON.stringify({ ...f.registration(), id: "replacement" })) }
    const result = await f.retire()
    expect(result.retired).toBe(false); expect(f.control.killed).toEqual([])
    expect(result.stoppingKept).toBe(true)
    expect(JSON.parse(await readFile(nativeFile(f.home), "utf8")).id).toBe("replacement")
    const reused = await fixture()
    reused.processes.set(reused.child.pid, { ...reused.child, processStartedAtMs: reused.child.processStartedAtMs + 1 })
    await expect(reused.retire()).rejects.toThrow("PID/start/command changed")
    expect(reused.control.pty).toBe(0)
  })
  windowsTest("unrelated live PID never enters the selected set; ordinary peer churn cannot veto positive own death", async () => {
    const f = await fixture()
    const peer: Identity = { ...f.child, pid: 999993, parentPid: 100, processStartedAtMs: 1000, commandLine: "unrelated fixture" }
    f.processes.set(peer.pid, peer)
    f.control.afterKill = async () => { peer.processStartedAtMs++ } // Legitimate peer replacement is NOT certification failure.
    const result = await f.retire()
    expect(result.retired).toBe(true)
    expect(f.control.killed).toEqual([f.child.pid])
    expect(f.processes.has(peer.pid)).toBe(true)
    expect(f.processes.get(peer.pid)!.processStartedAtMs).toBe(1001)
  })
  windowsTest("snapshot loss reports no kill and keeps stopping; uncertain adapter outcome is not reported as no kill", async () => {
    const f = await fixture()
    const kill = f.effects.kill
    f.effects.kill = (child, excluded) => killOwnedTree(child, excluded, f.launch, {
      snapshot: async () => { throw new Error("snapshot unavailable") },
      terminate: async () => { throw new Error("MUST NOT REACH TERMINATION") },
    })
    const result = await f.retire()
    expect(result.retired).toBe(false); expect(result.stoppingKept).toBe(true)
    expect(f.control.killed).toEqual([])
    expect(result.killed).toBe(false); expect(result.rootKilled).toBe(false)
    expect(currentServer((await readHome(f.home))!)!.state).toBe("stopping")
    // Disclosed L1 residual: the self-removed registration means a plain retry cannot reconnect; nothing is killed by it.
    expect(existsSync(nativeFile(f.home))).toBe(false)
    f.effects.kill = kill
    await expect(f.retire()).rejects.toThrow("service is not running")
    expect(f.control.killed).toEqual([])
    const other = await fixture()
    other.effects.kill = async () => { throw new Error("termination adapter result lost") }
    const unknown = await other.retire()
    expect(unknown.retired).toBe(false); expect(unknown.stoppingKept).toBe(true)
    expect(unknown.killed).toBeNull(); expect(unknown.rootKilled).toBeNull()
  })
  test("failed audit intent prevents stop; no raw reason/password/prompt in lifecycle receipts/audit", async () => {
    const f = await fixture()
    await mkdir(join(homeDirectory(f.home), "lifecycle-audit.jsonl"))
    await expect(f.retire()).rejects.toThrow()
    expect(f.control.pty).toBe(0); expect(f.control.killed).toEqual([])
    const other = await fixture()
    other.control.gracefulExit = true
    await other.retire({ owner: undefined, reason: "user-approved: PRIVATE_REASON_SENTINEL" })
    const audit = await readFile(join(homeDirectory(other.home), "lifecycle-audit.jsonl"), "utf8")
    expect(audit).toContain('"event":"intent"'); expect(audit).toContain('"event":"outcome"')
    expect(audit).not.toContain(password); expect(audit).not.toContain("PRIVATE_REASON_SENTINEL")
    expect(JSON.stringify(lifecycleReceipt(other.home, other.lease))).not.toContain(other.lease.creator)
  })
  test("actual CLI external lifecycle denial preserves files and records ZERO effects, with an opposite allowed-path control", async () => {
    const f = await fixture()
    const calls: string[] = []
    const effects: Runtime = { ...f.effects,
      build: async (directory) => { calls.push("build"); return f.effects.build(directory) },
      probes: {
        process: async (pid) => { calls.push("process-probe"); return f.effects.probes.process(pid) },
        listeners: async (port) => { calls.push("listeners"); return f.effects.probes.listeners(port) },
      },
      fetcher: async (url, request) => { calls.push("HTTP"); return f.effects.fetcher!(url, request) },
      spawn: (...args) => { calls.push("spawn"); return f.effects.spawn(...args) },
      kill: async (child, excluded) => { calls.push("kill"); return f.effects.kill(child, excluded) },
    }
    const snapshot = async () => ({
      native: await readFile(nativeFile(f.home), "utf8"),
      authority: await readFile(join(homeDirectory(f.home), "servers.json"), "utf8"),
      reservation: await readFile(join(f.root, "ports", "port_28920.json"), "utf8"),
      home: (await readdir(f.home)).sort(), records: (await readdir(homeDirectory(f.home))).sort(),
      ports: (await readdir(join(f.root, "ports"))).sort(),
    })
    const before = await snapshot()
    for (const command of ["serve", "stop", "retire-instance", "recover-instance", "handoff", "server-runner"]) {
      for (const authority of [[], ["--owner", "owner_fake"], ["--reason", "user-approved: fixture"], ["--force"],
        ["--owner", "owner_fake", "--reason", "user-approved: fixture", "--force", "--accept", "dep_fake"]]) {
        // A VALID native file is supplied. A missing file cannot accidentally make the safety assertion pass.
        await expect(main([command, "--service-file", nativeFile(f.home), ...authority], effects)).rejects.toThrow("external-service lifecycle")
      }
      await expect(main([command, "--port", "28920", "--owner", "owner_fake"], effects)).rejects.toThrow("requires explicit marked")
    }
    expect(await snapshot()).toEqual(before)
    expect(calls).toEqual([]); expect(f.control.spawns).toEqual([]); expect(f.control.killed).toEqual([])
    expect(f.control.pty).toBe(0); expect(f.control.admissions).toBe(0)
    // SAME CLI and SAME recorder boundary: prove it observes a permitted owned spawn rather than suppressing effects.
    f.processes.delete(f.runner.pid); f.processes.delete(f.child.pid); f.control.publishOnSleep = true
    const log = console.log
    console.log = () => {}
    try {
      await main(["serve", "--home", f.home, "--db", f.database, "--package-dir", build.packageDir, "--port", "28959"], effects)
    } finally { console.log = log }
    expect(calls).toContain("spawn"); expect(f.control.spawns).toHaveLength(1)
    expect(f.control.spawns[0]!.command).toContain("server-runner")
    expect(f.control.killed).toEqual([])
    const parsed = parseArgs(["retire-instance", "--accept", "dep_A", "--accept", "dep_B", "--accept-active", "exact%00running"])
    expect(parsed.lists.accept).toEqual(["dep_A", "dep_B"])
  })
})
