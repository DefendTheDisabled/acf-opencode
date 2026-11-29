// Author: Partner-GPT 2026-10-27 (one-home substrate checkpoint)
// Edited by: Partner-GPT 2026-11-15T14:57-06:00 — CP-ocp-104 route/claim headers, frozen existing sender and headerless controls
// Edited by: Partner-GPT 2026-11-21T23:12-06:00 — verify sender-project WAL lifetime with matched unclosed-reader controls
// Fake HTTP only: no OpenCode service or model launch. The fake follows native admission at c990 (session.ts:156-191).
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { Database, SQLiteError } from "bun:sqlite"
import { lstat, mkdir, mkdtemp, readdir, readlink, realpath, rmdir, stat, symlink, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { RecordedWorkError, main, sendHome } from "./oc-interlink-v2.ts"
import { DRIVER, SCRATCH_ROOT_ENV, STATE_ROOT_ENV, TEST_MODE_ENV, TEST_ROOT_ENV, VIEWER_ROOT_ENVS, type HomeState, homeDirectory, stateRoot, validateHomeState } from "./v2/state.ts"
import type { Runtime } from "./v2/lifecycle.ts"
import { Target, bootInfo, ownTarget, sameRegistrationSpelling, type Platform } from "./v2/target.ts"
import { NativeClient, type Fetcher, type Inbox, type Message, type Session, session } from "./v2/wire.ts"
import { describeService, querySession, senderIdentity, senderMessage, sessionRoot } from "./v2/query.ts"
import { homeClientConfig } from "./v2/watch.ts"
import { MODEL, PROJECT, assistant, cursor, fixtureBuild, fixtureLaunch, fixtureScope, idle, inboxItem, sessionInfo, user } from "./v2/test/fixtures.ts"

const scope = fixtureScope("query")
const root = join(scope.root, "query-fixture")
const file = join(root, "state", "opencode", "service-local.json")
const calls: string[] = []
const state = { pid: 12345, active: {} as Record<string, { type: "running" }>, rows: [] as Message[], pending: [] as Inbox[],
  sessions: new Map<string, Session>(), listFailure: false, activeFailure: false, headers: {} as Record<string, string>, signal: undefined as AbortSignal | undefined }
type Fault = "ok" | "drop-before" | "drop-after" | 401 | 409 | "malformed"
const home = { script: [] as Fault[], reads: true, down: false, dropMetadata: false, onPost: undefined as (() => void) | undefined,
  posts: [] as Array<{ path: string; body: Record<string, any>; headers: Record<string, string> }>, events: [] as string[], interruptFault: "ok" as "ok" | "malformed" | "timeout" | 404,
  interrupted: true, onInterrupt: undefined as (() => void) | undefined, onWait: undefined as (() => void) | undefined }
const json = (data: unknown, status = 200) => Response.json(data, { status })
const lost = (): never => { throw new TypeError("fixture connection lost") }

describe("authenticated loopback requests bypass environment proxies", () => {
  for (const route of ["bootInfo", "NativeClient"] as const) test(`${route} contacts the service, not HTTP_PROXY`, async () => {
    const synthetic = "fixture-only-local-auth", authorization = `Basic ${Buffer.from(`opencode:${synthetic}`).toString("base64")}`
    const proxyHits: boolean[] = [], serviceHits: Array<{ path: string; expectedAuth: boolean }> = []
    const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      proxyHits.push(request.headers.has("authorization")); return new Response(null, { status: 502 })
    } })
    const keys = /^(?:http|https|all|no)_proxy$/i
    const saved = Object.entries(process.env).filter(([key]) => keys.test(key))
    try {
      const info = { version: "2.2.5", pid: process.pid, urls: [], paths: { tmp: scope.root } }
      const origin = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
        serviceHits.push({ path: new URL(request.url).pathname, expectedAuth: request.headers.get("authorization") === authorization })
        return json(info)
      } })
      try {
        for (const key of Object.keys(process.env)) if (keys.test(key)) delete process.env[key]
        process.env.HTTP_PROXY = `http://127.0.0.1:${proxy.port}`
        const url = `http://127.0.0.1:${origin.port}`
        const request = route === "bootInfo" ? bootInfo({ id: "fixture", url, pid: info.pid, password: synthetic }, scope.root) :
          new NativeClient(url, synthetic, scope.root).info()
        const result = await request.then((response) => ({ response }), () => ({ failed: true }))
        expect(proxyHits, "the fake proxy received requests (entries record whether Authorization was present)").toEqual([])
        expect(serviceHits).toEqual([{ path: "/api/info", expectedAuth: true }])
        expect(result).toEqual({ response: route === "bootInfo" ? { pid: info.pid, version: info.version, ready: true } : info })
      } finally { await origin.stop(true) }
    } finally {
      for (const key of Object.keys(process.env)) if (keys.test(key)) delete process.env[key]
      for (const [key, value] of saved) if (value !== undefined) process.env[key] = value
      await proxy.stop(true)
    }
  })
})

// Native admission: the same ID returns its pending row, or a row rebuilt from the delivered message that echoes the RETRY's delivery.
function write(path: string, body: Record<string, any>): unknown {
  const id = path.split("/")[3]!
  if (path === "/api/session") {
    const made = state.sessions.get(body.id) ?? session({ ...sessionInfo(body.id, { directory: body.location.directory, agent: body.agent }),
      ...(body.metadata && !home.dropMetadata ? { metadata: body.metadata } : {}) })
    state.sessions.set(made.id, made); return made
  }
  if (path.endsWith("/agent")) { state.sessions.set(id, session({ ...state.sessions.get(id)!, agent: body.agent })); return state.sessions.get(id) }
  const pending = state.pending.find((row) => row.id === body.id)
  const delivered = state.rows.find((row) => row.id === body.id)
  const item = pending ?? { ...inboxItem(body.id, { sessionID: id, text: delivered?.type === "user" ? delivered.text : body.text }), delivery: body.delivery }
  if (!pending && !delivered) state.pending.push(item)
  return item
}
const fetcher: Fetcher = async (url, init) => {
  const route = new URL(url), path = route.pathname
  calls.push(path); state.headers = init.headers as Record<string, string>; state.signal = init.signal ?? undefined
  if (home.down) lost()
  if (init.method === "POST") {
    if (path.endsWith("/interrupt")) {
      expect(route.searchParams.get("resume")).toBe("true")
      home.events.push(`POST ${path}`); home.onInterrupt?.()
      if (home.interruptFault === "timeout") lost()
      if (home.interruptFault === 404) return json({}, 404)
      return json(home.interruptFault === "malformed" ? { data: { interrupted: true } } : { interrupted: home.interrupted })
    }
    if (path.includes("/experimental/")) { home.onWait?.(); return new Response(null, { status: 204 }) }
    const body = JSON.parse(String(init.body)); home.posts.push({ path, body, headers: Object.fromEntries(new Headers(init.headers)) }); home.events.push(`POST ${path}`)
    const fault = path === "/api/session" || path.endsWith("/prompt") ? home.script.shift() ?? "ok" : "ok"
    home.onPost?.()
    if (fault === "drop-before") lost()
    if (typeof fault === "number") return json({}, fault)
    if (fault === "malformed") return json({ data: { id: 7 } })
    const result = write(path, body)
    return fault === "drop-after" ? lost() : json({ data: result })
  }
  if (!home.reads && path !== "/api/info" && path !== "/api/session/active") lost()
  if (path === "/api/info") return json({ version: "local", pid: state.pid, urls: [], paths: { tmp: root } })
  if (path === "/api/agent") return json({ location: { directory: PROJECT }, data: [{ id: "fixture-agent", name: "Fixture" }] })
  if (path === "/api/session/active") return json({ data: state.activeFailure ? null : state.active })
  if (path === "/api/session") {
    const rows = [...state.sessions.values()].filter((row) => !route.searchParams.has("parentID") || row.parentID === route.searchParams.get("parentID"))
    return state.listFailure ? json({}, 503) : json({ data: rows, cursor: rows.length ? {
      previous: cursor(rows[0]!.id, "previous"), next: cursor(rows.at(-1)!.id, "next") } : { previous: null, next: null } })
  }
  const parts = path.split("/")
  const info = state.sessions.get(parts[3]!)
  if (!info) return json({}, 404)
  if (parts.length === 4) return json({ data: info })
  if (parts[4] === "inbox") return json({ data: state.pending.filter((row) => row.sessionID === info.id) })
  if (parts[5]) {
    const row = state.rows.find((row) => row.id === parts[5])
    return row ? json({ data: row }) : json({}, 404)
  }
  const query = route.searchParams, anchor = query.get("cursor") ? JSON.parse(Buffer.from(query.get("cursor")!, "base64url").toString()) as { id: string; order: string } : undefined
  const order = anchor?.order ?? query.get("order") ?? "desc" // Native cursors carry their order.
  const typed = query.get("type") ? state.rows.filter((row) => row.type === query.get("type")) : state.rows
  const ordered = order === "desc" ? [...typed].reverse() : [...typed]
  const values = ordered.slice((anchor ? ordered.findIndex((row) => row.id === anchor.id) : -1) + 1).slice(0, Number(query.get("limit") ?? 50))
  return json({ data: values, cursor: values.length ? { previous: cursor(values[0]!.id, "previous", order), next: cursor(values.at(-1)!.id, "next", order) } : { previous: null, next: null } })
}
const probes: Platform = { process: async () => { throw new Error("real-home client must not use process forensics") },
  listeners: async () => { throw new Error("real-home client must not use listener forensics") } }
const env = { XDG_STATE_HOME: join(root, "state"), OPENCODE_SESSION_ID: "ses_caller", ISC_SESSION: "", ICM_SESSION_ID: "" }
const connect = () => Target.connect(file, "", { probes, fetcher })
const register = (id = "native-first", pid = 12345) => writeFile(file, JSON.stringify({ id, version: "local", pid, url: "http://127.0.0.1:28940/" }))
const linkFolder = (target: string, alias: string) => symlink(target, alias, process.platform === "win32" ? "junction" : "dir")
const unlinkFolder = (alias: string) => process.platform === "win32" ? rmdir(alias) : unlink(alias)
async function registrationFixture(home: string, id = "native-folder-link") {
  const stateBase = join(home, "state"), directory = join(stateBase, "opencode"), registration = join(directory, "service-local.json")
  await mkdir(directory, { recursive: true })
  await writeFile(registration, JSON.stringify({ id, version: "local", pid: state.pid, url: "http://127.0.0.1:28940/" }))
  return { stateBase, registration }
}
const reset = () => {
  calls.length = 0; state.pid = 12345; state.active = { ses_caller: { type: "running" } }
  state.rows = []; state.pending = []; state.listFailure = false; state.activeFailure = false
  state.sessions = new Map([sessionInfo("ses_caller"), sessionInfo("ses_target")].map((row) => [row.id, row]))
  Object.assign(home, { script: [], reads: true, down: false, dropMetadata: false, onPost: undefined, posts: [], events: [],
    interruptFault: "ok", interrupted: true, onInterrupt: undefined, onWait: undefined })
}
const prompts = () => home.posts.filter((post) => post.path.endsWith("/prompt"))
// The real CLI entry, the caller's own home from its environment, the fake as its only transport. stdout and stderr are captured.
async function cli(args: string[], extra: Record<string, string> = {}) {
  const out: string[] = [], saved = { log: console.log, error: console.error }, vars = { ...env, ...extra }
  const prior = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]))
  console.log = (value: unknown) => { out.push(String(value)) }
  console.error = (value: unknown) => { home.events.push(`stderr ${String(value)}`) }
  Object.assign(process.env, vars)
  try {
    const result = await main(args, { probes, fetcher } as unknown as Runtime).catch((error: unknown) => error as Error)
    const json = (out.length === 1 ? JSON.parse(out[0]!) : undefined) as Record<string, any>
    if (args[0] === "interrupt") {
      expect(Object.keys(json).sort()).toEqual(["address", "after", "before", "native", "outcome", "reason", "route", "session"])
      expect(json.route).toBeNull()
    }
    return { result, out, json }
  } finally {
    console.log = saved.log; console.error = saved.error
    for (const [key, value] of Object.entries(prior)) value === undefined ? delete process.env[key] : process.env[key] = value
  }
}
beforeAll(async () => {
  await scope.setup()
  try {
    await mkdir(join(root, "state", "opencode"), { recursive: true })
    await register()
  } catch (error) { scope.restore(); throw error }
})
afterAll(() => { scope.restore() })
describe("CP-086 one-home resolution and observation substrate", () => {
  test.skipIf(process.platform !== "win32")("a deleted session project accepts only the proved ancestor spelling", async () => {
    reset()
    const base = await mkdtemp(join(root, "saved-project-")), gone = join(base, "Removed Project")
    await mkdir(gone); await rmdir(gone)
    const alias = gone.replace(/^[A-Z]:/, (drive) => drive.toLowerCase()), differentLeaf = join(base, "removed project")
    expect(alias).not.toBe(gone)
    state.sessions.set("ses_target", sessionInfo("ses_target", { directory: gone }))
    const args = ["--service-file", file, "--session", "ses_target", "--json", "--directory"]
    expect((await cli(["info", ...args, alias])).json?.location.directory).toBe(gone)
    const readRefusal = await cli(["info", ...args, differentLeaf])
    expect(readRefusal.result).toBeInstanceOf(Error)
    expect(String(readRefusal.result)).toContain("differs from the session's stored project")
    const selected = await connect()
    await expect(sendHome(selected.at(differentLeaf), "ses_target", "No effect", { delivery: "steer" })).rejects.toThrow("session actual location differs")
    expect(home.posts).toEqual([])
    await expect(sendHome(selected.at(alias), "ses_target", "One matched fixture", { delivery: "steer" })).resolves.toMatchObject({ admission: "accepted" })
    expect(prompts()).toHaveLength(1)
    const newSession = await cli(["create", "--service-file", file, "--directory", alias, "--json"])
    expect(newSession.result).toHaveProperty("code", "ENOENT")
    expect(home.posts).toHaveLength(1)
    await expect(lstat(gone)).rejects.toHaveProperty("code", "ENOENT")
  })

  test("a real linked external state folder binds without changing the selected receipt path", async () => {
    reset()
    const base = await mkdtemp(join(root, "linked-state-")), logical = join(base, "logical home"), linked = join(logical, "state")
    const actual = await registrationFixture(join(base, "actual home"))
    await mkdir(join(logical, "config", "opencode"), { recursive: true })
    await linkFolder(actual.stateBase, linked)
    const alias = join(linked, "opencode", "service-local.json")
    expect(await realpath(alias)).toBe(actual.registration)
    const selected = await Target.connect(alias, "", { probes, fetcher })
    expect(selected.address).toMatchObject({ registrationFile: alias, class: "external-service", owner: null, nativeID: "native-folder-link" })
    expect(selected.address.home).toBeUndefined()
    expect(await homeClientConfig(alias, false)).toBeUndefined() // A registration alias is not evidence for reusing its sibling settings.
    const implicit = await ownTarget({ ...env, XDG_STATE_HOME: linked }, { probes, fetcher })
    expect(implicit.address).toEqual(selected.address)
    const found = await cli(["instance-address", "--service-file", alias, "--json"])
    expect(found.json?.registrationFile).toBe(alias)
    state.active = { ses_target: { type: "running" } }
    home.onInterrupt = () => { state.active = {} }
    const interrupt = await cli(["interrupt", "--service-file", alias, "--session", "ses_target", "--json"])
    expect(interrupt.json).toMatchObject({ outcome: "stopped", address: { serviceFile: alias, nativeID: "native-folder-link" } })
    expect(home.events.filter((line) => line === "POST /api/session/ses_target/interrupt")).toHaveLength(1) // Fake native transport only.
    await unlinkFolder(linked)
    const other = await registrationFixture(join(base, "later home"), "native-elsewhere")
    await linkFolder(other.stateBase, linked)
    calls.length = 0
    await expect(Target.connect(alias, "", { probes, fetcher, expectedLocation: actual.registration })).rejects.toThrow("registration folder changed during selection")
    expect(calls).toEqual([])
    expect((await Target.connect(alias, "", { probes, fetcher })).address.targetKey).not.toBe(selected.address.targetKey)
  })

  test("a linked registration cannot hide or acquire marked scratch authority", async () => {
    reset()
    const base = await mkdtemp(join(root, "owned-link-")), external = await registrationFixture(join(base, "ordinary"))
    const marked = join(base, "marked"), externalAlias = join(base, "external alias")
    await mkdir(join(marked, "interlink-v2"), { recursive: true })
    await linkFolder(external.stateBase, join(marked, "state"))
    await expect(Target.connect(join(marked, "state", "opencode", "service-local.json"), "", { probes, fetcher })).rejects.toThrow("only supported for external homes")
    const actualOwned = join(base, "owned actual"), owned = await registrationFixture(actualOwned)
    await mkdir(join(actualOwned, "interlink-v2"))
    await mkdir(externalAlias)
    await linkFolder(owned.stateBase, join(externalAlias, "state"))
    await expect(Target.connect(join(externalAlias, "state", "opencode", "service-local.json"), "", { probes, fetcher })).rejects.toThrow("only supported for external homes")
    expect(calls).toEqual([])
  })

  test("case-only state spellings cannot share authority, settings or a retargeted viewer key", async () => {
    reset()
    const base = await mkdtemp(join(root, "case-only-state-")), physical = join(base, "a"), named = join(base, "A")
    const actual = await registrationFixture(physical)
    const alias = join(named, "state", "opencode", "service-local.json")
    const caseSensitive = await lstat(named).then(() => false, (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
      return true
    })
    expect(sameRegistrationSpelling(alias, actual.registration)).toBe(false)
    if (!caseSensitive) return // The release check also runs this test on a real case-sensitive folder.
    const directTwin = await registrationFixture(join(base, "Direct")), directOther = await registrationFixture(join(base, "direct"))
    const direct = (file: string) => Target.connect(file, "", { probes, fetcher })
    const firstKey = (await direct(directTwin.registration)).address.targetKey
    expect((await direct(directOther.registration)).address.targetKey).not.toBe(firstKey)
    if (process.platform === "win32") expect((await direct(directTwin.registration[0]!.toLowerCase() + directTwin.registration.slice(1))).address.targetKey).toBe(firstKey)
    const namedConfig = join(named, "config", "opencode"), actualConfig = join(physical, "config", "opencode")
    await mkdir(namedConfig, { recursive: true }); await mkdir(actualConfig, { recursive: true })
    const link = join(named, "state")
    await linkFolder(actual.stateBase, link)
    expect((await lstat(link)).isSymbolicLink()).toBe(true)
    expect(await realpath(alias)).toBe(actual.registration)
    expect(await homeClientConfig(actual.registration, false)).toBe(join(physical, "config"))
    expect(await homeClientConfig(alias, false)).toBeUndefined()
    const target = () => Target.connect(alias, "", { probes, fetcher })
    const selected = await target()
    expect(selected.address).toMatchObject({ registrationFile: alias, class: "external-service", owner: null })
    expect(selected.address.home).toBeUndefined()
    calls.length = 0
    for (const home of [named, physical]) {
      const authority = join(home, "interlink-v2")
      await mkdir(authority)
      try { await expect(target()).rejects.toThrow("only supported for external homes") }
      finally { await rmdir(authority) }
      expect(calls).toEqual([])
    }
    // Same logical alias and exact same endpoint; only the independently resolved physical case now differs.
    const other = join(physical, "STATE"), different = join(other, "opencode", "service-local.json")
    await mkdir(join(other, "opencode"), { recursive: true })
    await writeFile(different, JSON.stringify({ id: "native-case-twin", version: "local", pid: state.pid, url: "http://127.0.0.1:28940/" }))
    await unlinkFolder(link); await linkFolder(other, link)
    expect(await realpath(alias)).toBe(different)
    await expect(Target.connect(alias, "", { probes, fetcher, expectedLocation: actual.registration })).rejects.toThrow("registration folder changed during selection")
    expect(calls).toEqual([])
    expect((await target()).address.targetKey).not.toBe(selected.address.targetKey)
  })

  test.skipIf(process.platform !== "win32")("an ordinary lowercase-drive spelling still binds the exact marked scratch generation", async () => {
    reset()
    const home = await mkdtemp(join(scope.scratch, "lower-drive-")), { registration } = await registrationFixture(home)
    const launch = fixtureLaunch(scope.scratch), database = join(home, "data", "unused.db"), root = stateRoot()
    const runner = { pid: 47201, processStartedAtMs: 2, executable: launch.bun, parentPid: 47200, commandLine: "owned fixture runner" }
    const child = { pid: state.pid, processStartedAtMs: 3, executable: launch.bun, parentPid: runner.pid, commandLine: "owned fixture child" }
    await mkdir(homeDirectory(home))
    await writeFile(join(home, "test-root-owner.json"), JSON.stringify({ owner: "query fixture", purpose: "path binding", retention: "report", credential_free: true, database }))
    const lease: HomeState["generations"][number] = { instanceId: "inst_drive", generation: "gen_drive", creator: "owner_drive", state: "listening", port: 28940,
      nativeID: "native-folder-link", build: fixtureBuild(), launch, controlRoot: root, spawnOperation: "op_drive", allocator: { pid: 47200, processStartedAtMs: 1 },
      spawnIntent: true, childSpawnIntent: true, handed: false, ptyShutdownUnconfirmed: false, deathProven: false, childExitProven: false, createdAt: "fixture",
      runner, runnerPid: runner.pid, child, childPid: child.pid }
    await writeFile(join(homeDirectory(home), "servers.json"), JSON.stringify(validateHomeState({ schemaVersion: 2, home, database, revision: 0, current: lease.generation, generations: [lease], clients: [] })))
    const canonical = await realpath(registration), supplied = canonical[0]!.toLowerCase() + canonical.slice(1)
    expect(supplied).not.toBe(canonical)
    expect(await realpath(supplied)).toBe(canonical)
    const target = await Target.connect(supplied, home, { ownedHome: true, fetcher, probes: { process: async () => child, listeners: async () => ({ known: true, pids: [child.pid] }) } })
    expect(target.address).toMatchObject({ class: "agent-task", home, generation: lease.generation, registrationFile: supplied })
    expect(target.registrationLocation).toBe(canonical)
    expect(await target.ledgerDirectory(root)).toBe(homeDirectory(home))
    expect((await target.viewerHints()).OPENCODE_INTERLINK_V2_VIEWER_STATE_HOME).toBe(join(home, "state"))
  })

  test("an actual link at the selected registration leaf refuses without HTTP", async () => {
    reset()
    const base = await mkdtemp(join(root, "registration-leaf-")), real = await registrationFixture(join(base, "real"))
    const stateBase = join(base, "claimed", "state"), directory = join(stateBase, "opencode"), leaf = join(directory, "service-local.json")
    await mkdir(directory, { recursive: true })
    // Windows can create a directory junction without file-symlink privilege. ELF tests a leaf link to an otherwise valid file.
    if (process.platform === "win32") await linkFolder(join(real.stateBase, "opencode"), leaf)
    else await symlink(real.registration, leaf, "file")
    expect((await lstat(leaf)).isSymbolicLink()).toBe(true)
    await expect(Target.connect(leaf, "", { probes, fetcher })).rejects.toThrow("registration file is a link to another file")
    await expect(ownTarget({ ...env, XDG_STATE_HOME: stateBase }, { probes, fetcher })).rejects.toThrow("registration file is a link to another file")
    expect(calls).toEqual([])
  })

  test("an exact registration accepts the full IPv4 loopback range but never contacts non-loopback", async () => {
    reset()
    const selected = join(root, "explicit-loopback.json")
    const inspected: string[] = []
    const inspect: Fetcher = async (url, init) => {
      inspected.push(url)
      expect(init.redirect).toBe("error")
      return fetcher(url, init)
    }
    const write = (url: string, pid = state.pid) => writeFile(selected, JSON.stringify({ id: "native-loopback", url, pid, version: "local" }))
    const connect = () => Target.connect(selected, "", { probes, fetcher: inspect })
    for (const host of ["127.0.0.2", "127.255.255.254", "localhost", "[::1]"]) {
      const origin = `http://${host}:28940`
      await write(origin)
      expect((await connect()).address).toMatchObject({ registrationFile: selected, url: origin, nativeID: "native-loopback", owner: null })
      expect(inspected.at(-1)).toBe(`${origin}/api/info`)
    }
    const before = inspected.length
    for (const url of ["http://128.0.0.2:28940/", "http://127.0.0.2.example.invalid:28940/", "http://name@127.0.0.2:28940/"]) {
      await write(url)
      await expect(connect()).rejects.toThrow("service endpoint must be credential-free loopback HTTP")
    }
    expect(inspected).toHaveLength(before)
    await write("http://127.0.0.2:28940/", state.pid + 1)
    await expect(connect()).rejects.toThrow("authenticated info differs from the native home registration")
  })
  test("external targets get no viewer roots, even from a process with an owned fixture namespace", async () => {
    reset()
    expect(await (await connect()).viewerHints()).toEqual({})
  })
  test.skipIf(process.platform !== "linux")("Q6c external Linux status unsets ambient hints and resolves a child to its existing root", async () => {
    reset()
    state.sessions.set("ses_child", sessionInfo("ses_child", { parentID: "ses_target" }))
    const result = await describeService(await connect(), { sessionID: "ses_child" })
    expect(result).toMatchObject({ attachSessionId: "ses_target" })
    const recipe = (result as { attachCommand?: string }).attachCommand ?? ""
    for (const key of VIEWER_ROOT_ENVS) {
      expect(recipe).toContain(`'-u' '${key}'`)
      expect(recipe).not.toContain(`${key}=`)
    }
    expect(recipe).toContain("'--session' 'ses_target'")
    expect(home.posts).toEqual([])
  })
  test("CP013: resume can start work after idle, while record-only true with idle/idle is not-running", async () => {
    reset(); state.active = {}
    const args = ["interrupt", "--service-file", file, "--session", "ses_target", "--json"]
    expect((await cli(args)).json).toMatchObject({ outcome: "not-running", route: null, native: { interrupted: true }, before: { active: false }, after: { active: false } })
    home.interrupted = false; home.onInterrupt = () => { state.active = { ses_target: { type: "running" } } }
    expect((await cli(args)).json).toMatchObject({ outcome: "active", native: { interrupted: false }, before: { active: false }, after: { active: true } })
  })
  test("CP013: one native wait allows cleanup to settle; an own-idle parent with active child also counts", async () => {
    reset(); state.active = { ses_target: { type: "running" } }
    let waited = false
    home.onWait = () => { waited = true; expect(state.active.ses_target).toBeTruthy(); state.active = {} }
    const args = ["interrupt", "--service-file", file, "--session", "ses_target", "--json"]
    expect((await cli(args)).json.outcome).toBe("stopped"); expect(waited).toBe(true)
    expect(calls.filter((path) => path.endsWith("/wait"))).toHaveLength(1)
    state.sessions.set("ses_child", sessionInfo("ses_child", { parentID: "ses_target" }))
    state.active = { ses_child: { type: "running" } }; home.onWait = () => { state.active = {} }
    expect((await cli(args)).json).toMatchObject({ outcome: "stopped", before: { status: "idle", subtreeBusy: 1, active: true } })
  })
  test("CP013: each unsuccessful observation path retains effect knowledge and never repeats POST", async () => {
    const args = ["interrupt", "--service-file", file, "--session", "ses_target", "--json"]
    for (const fault of [404, "timeout", "malformed"] as const) {
      reset(); home.interruptFault = fault
      const result = await cli(args)
      expect(result.result).toBe(1); expect(result.json.outcome).toBe("unknown")
      expect(home.events.filter((event) => event === "POST /api/session/ses_target/interrupt")).toHaveLength(1)
    }
    reset(); state.activeFailure = true
    expect((await cli(args)).json.outcome).toBe("refused")
    expect(home.events.filter((event) => event.startsWith("POST"))).toEqual([])
    reset(); home.onWait = () => { state.activeFailure = true }
    expect((await cli(args)).json).toMatchObject({ outcome: "unknown", native: { interrupted: true }, after: null })
    reset(); home.down = true
    expect((await cli(args)).json).toMatchObject({ outcome: "refused", address: null, native: null })
  })
  test("CP013: --port is refused as diagnostics-only before any HTTP; missing session/lifecycle flags also return receipts", async () => {
    reset()
    // The opposite (mutated) path is still fake-only: never probe an arbitrary local diagnostic port.
    const network = spyOn(globalThis, "fetch").mockImplementation(fetcher as typeof fetch)
    try {
      const port = await cli(["interrupt", "--port", "28940", "--session", "ses_target", "--json"])
      expect(port.json).toMatchObject({ outcome: "refused", address: null })
      expect(port.json.reason).toContain("diagnostics-only"); expect(calls).toEqual([])
    } finally { network.mockRestore() }
    for (const args of [["interrupt", "--json"], ["interrupt", "--session", "ses_target", "--owner", "no", "--json"]]) {
      const result = await cli(args)
      expect(result.json).toMatchObject({ outcome: "refused", route: null })
      expect(Object.keys(result.json).sort()).toEqual(["address", "after", "before", "native", "outcome", "reason", "route", "session"])
    }
    expect(calls).toEqual([])
  })
  test("CP-int-007: native session selection supplies read identity without any transcript request", async () => {
    reset()
    const { agent: _agent, model: _model, ...unknown } = sessionInfo("ses_unknown")
    state.sessions.set("ses_unknown", session(unknown))
    const listed = await cli(["sessions", "--directory", PROJECT, "--json"])
    expect(listed.json?.data.find((row: Session) => row.id === "ses_target")).toMatchObject({ agent: "fixture-agent", model: MODEL, agentReason: null, modelReason: null })
    expect(listed.json?.data.find((row: Session) => row.id === "ses_unknown")).toMatchObject({ agent: null, model: null,
      agentReason: "no-agent-in-session", modelReason: "no-model-in-session" })
    expect(listed.json?.cursor.next).toBeTruthy()
    expect(calls.filter((path) => path.includes("/message"))).toEqual([])
    for (const command of ["where", "busy"]) {
      const known = await cli([command, "--session", "ses_target", "--json"])
      expect(known.json).toMatchObject({ agent: "fixture-agent", model: MODEL, agentReason: null, modelReason: null })
      const missing = await cli([command, "--session", "ses_unknown", "--json"])
      expect(missing.json).toMatchObject({ agent: null, model: null, agentReason: "no-agent-in-session", modelReason: "no-model-in-session" })
    }
    expect(home.posts).toEqual([])
  })
  test("CP-int-007: omitted native session fields remain absent; malformed/null session selections still reject", () => {
    const { agent: _agent, model: _model, ...raw } = sessionInfo()
    const empty = session(raw)
    for (const key of ["agent", "model", "parentID", "revert", "metadata"]) expect(Object.hasOwn(empty, key)).toBe(false)
    for (const key of ["agent", "model", "parentID", "revert", "metadata"]) expect(() => session({ ...raw, [key]: null })).toThrow()
    expect(() => session({ ...sessionInfo(), agent: 7 })).toThrow("agent")
    expect(() => session({ ...sessionInfo(), model: { providerID: "fixture", id: null } })).toThrow("model")
    expect(() => session({ ...sessionInfo(), model: { providerID: "fixture", id: "model", variant: null } })).toThrow("variant")
  })
  test("CP-int-007 activity: one authoritative home-wide map, unknown on malformed status, native cursors and no fan-out", async () => {
    reset(); state.active = { ses_target: { type: "running" } }
    state.sessions.set("ses_target", sessionInfo("ses_target", { parentID: "ses_caller" }))
    const args = ["sessions", "--service-file", file, "--directory", PROJECT, "--json"]
    const listed = await cli(args)
    expect(listed.json.data.map((row: Record<string, any>) => row.activity.state)).toEqual(["idle", "running"])
    expect(listed.json.data[1].activity.scope).toEqual({ endpoint: "http://127.0.0.1:28940" })
    expect(calls).toEqual(["/api/info", "/api/session", "/api/session/active"]); expect(home.posts).toEqual([])
    calls.length = 0; state.activeFailure = true
    expect((await cli(args)).json.data.every((row: Record<string, any>) => row.activity.state === "unknown" && row.activity.reason === "status-unavailable")).toBe(true)
    expect(calls).toEqual(["/api/info", "/api/session", "/api/session/active"])
    calls.length = 0; state.sessions.clear()
    const empty = await cli(args)
    expect(empty.json).toEqual({ data: [], cursor: {} }); expect(calls).toEqual(["/api/info", "/api/session"])
  })
  test("own home requires running, not merely imported/present, caller", async () => {
    reset()
    expect((await ownTarget(env, { probes, fetcher })).address.registrationFile).toBe(file)
    state.active = {}
    await expect(ownTarget(env, { probes, fetcher })).rejects.toThrow("--service-file")
    await expect(ownTarget({}, { probes, fetcher })).rejects.toThrow("--service-file")
    await expect(ownTarget({ ...env, XDG_STATE_HOME: join(root, "other") }, { probes, fetcher })).rejects.toThrow("--service-file")
  })
  test("home clients authenticate without process forensics; stale legacy handles do not fence them", async () => {
    reset()
    const target = await Target.connect(file, "", { probes, fetcher, instanceId: "old", generation: "old" })
    expect(target.address.process).toBeUndefined()
    expect(target.address.home).toBeUndefined()
    expect(calls).toEqual(["/api/info"])
    await target.client.getSession("ses_target")
    expect(state.headers["x-opencode-directory"]).toBeUndefined()
  })
  test("single-target query reports busy, root and a checked optional directory", async () => {
    reset(); state.sessions.set("ses_target", sessionInfo("ses_target", { parentID: "ses_caller" }))
    state.active.ses_target = { type: "running" }
    const target = await connect(), result = await querySession(target, "ses_target")
    expect(result.status).toBe("busy"); expect(result.rootSessionId).toBe("ses_caller")
    await expect(querySession(target, "ses_target", { directory: join(root, "wrong") })).rejects.toThrow("--directory")
    await expect(querySession(target, "ses_absent")).rejects.toThrow("404")
  })
  test("acknowledgment distinguishes pending, delivered and later assistant/idle in stored order", async () => {
    reset(); state.pending = [{ ...inboxItem("msg_input", { sessionID: "ses_target" }), delivery: "queue" }]
    const target = await connect()
    expect((await querySession(target, "ses_target", { busy: true, message: "msg_input" })).messageState).toBe("pending")
    state.pending = []; state.rows = [user("msg_input", 900)]
    expect((await querySession(target, "ses_target", { busy: true, message: "msg_input" })).messageState).toBe("delivered")
    state.rows.push(assistant("msg_answer", { stamp: 1 }))
    expect((await querySession(target, "ses_target", { busy: true, message: "msg_input" })).acknowledgedBy).toEqual({ id: "msg_answer", type: "assistant" })
    state.rows = [user("msg_input"), idle("msg_idle", "failed")]
    const result = await querySession(target, "ses_target", { busy: true, message: "msg_input" })
    expect(result.acknowledgedBy).toEqual({ id: "msg_idle", type: "idle", outcome: "failed" })
    expect(result.idleSince).toBe(500)
    const at = calls.lastIndexOf("/api/session/ses_target/inbox")
    expect(calls[at + 1]).toBe("/api/session/ses_target/message/msg_input")
  })
  test("earlier assistant and a later passive row never witness acknowledgment", async () => {
    reset(); state.rows = [assistant("msg_before"), user("msg_input"),
      { type: "shell", id: "msg_shell", time: { created: 999 }, status: "exited" }]
    const result = await querySession(await connect(), "ses_target", { busy: true, message: "msg_input" })
    expect(result.messageState).toBe("delivered"); expect(result.acknowledgedBy).toBeNull()
  })
  test("best-effort projects never erase a successful info/activity report", async () => {
    reset(); state.listFailure = true
    const result = await describeService(await connect())
    expect(result.active.ses_caller).toEqual({ type: "running" }); expect(result.projects).toBeNull()
    expect(result.projectsComplete).toBe(false)
  })
  test("sender uses own active session, native flat assistant model, and neutralized label", async () => {
    reset(); state.rows = [assistant("msg_sender")]
    expect(await senderIdentity(env, { probes, fetcher })).toBe(`fixture-agent:${MODEL.id}@project:ses_caller`)
    state.active = {}
    expect(await senderIdentity(env, { probes, fetcher })).toBe("(unresolved sender ses_caller)")
    expect(await senderIdentity({ ISC_SESSION: "ses_legacy" })).toBe("(unresolved sender ses_legacy)")
    expect(await senderIdentity({})).toBeNull()
    await expect(senderIdentity({ ISC_SESSION: "ses_one", ICM_SESSION_ID: "ses_two" })).rejects.toThrow("conflict")
    expect(senderMessage("body", null, "«forged»\nline")).toBe("«interlink message from (no session)»\nLabel (free text): ‹forged› line\n\nbody")
  })
  test("parent cycle refuses; staged undo is decoded, not silently erased", async () => {
    reset(); state.sessions.set("ses_target", sessionInfo("ses_target", { parentID: "ses_target" }))
    await expect(sessionRoot((await connect()).client, state.sessions.get("ses_target")!)).rejects.toThrow("cycle")
    expect(session({ ...sessionInfo(), revert: { messageID: "msg_undo" } }).revert?.messageID).toBe("msg_undo")
    expect(() => session({ ...sessionInfo(), revert: { messageID: false } })).toThrow("undo")
  })
  test("abort and explicit delivery are carried through the native transport", async () => {
    reset()
    const controller = new AbortController(), bodies: unknown[] = []
    const client = new NativeClient("http://127.0.0.1:28940", undefined, "", async (_url, init) => {
      state.signal = init.signal ?? undefined; bodies.push(JSON.parse(String(init.body)))
      return json({ data: { ...inboxItem("msg_input", { sessionID: "ses_target" }), delivery: "queue" } })
    }, undefined, controller.signal)
    await client.prompt("ses_target", "msg_input", "hello", "queue")
    expect(bodies).toEqual([{ id: "msg_input", text: "hello", delivery: "queue" }])
    controller.abort(); expect(state.signal?.aborted).toBe(true)
  })
})
describe("sender project metadata WAL lifetime", () => {
  type ExitMode = "normal" | "exit" | "throw"
  const projectName = "fixture-from-wal"
  const fault = "uncaught fixture error"
  const budget = 100
  const readSQL = "SELECT value FROM project_meta WHERE key = 'project_name'"
  const linux = process.platform === "linux"

  async function fixtureDescriptors(pid: number, dbPath: string) {
    const db = await realpath(dbPath), table = `/proc/${pid}/fd`
    const targets = new Set([db, `${db}-wal`, `${db}-shm`]), open: string[] = []
    for (const fd of await readdir(table)) {
      try {
        const target = await readlink(join(table, fd))
        if (targets.has(target)) open.push(target)
      } catch (error) {
        // An unrelated descriptor may close during the walk. A failed table read is not an empty table.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      }
    }
    return open
  }

  async function observeExit(mode: ExitMode, leak = false) {
    const project = await mkdtemp(join(root, "sender-project-"))
    const stateDir = join(project, ".state"), dbPath = join(stateDir, "sams.db")
    await mkdir(stateDir)
    const writer = new Database(dbPath, { create: true })
    try {
      expect(writer.query("PRAGMA journal_mode = WAL").get()).toEqual({ journal_mode: "wal" })
      writer.run(`PRAGMA synchronous = NORMAL; PRAGMA wal_autocheckpoint = 0; PRAGMA busy_timeout = ${budget}`)
      expect(writer.query("PRAGMA busy_timeout").get()).toEqual({ timeout: budget })
      writer.run("CREATE TABLE project_meta (key TEXT PRIMARY KEY, value TEXT)")
      writer.run("INSERT INTO project_meta VALUES ('project_name', ?)", [projectName])
      expect((await stat(`${dbPath}-wal`)).size).toBeGreaterThan(32)

      const read = leak
        ? `import { Database } from "bun:sqlite";
           const db = globalThis.leakControl = new Database(".state/sams.db", { readonly: true, create: false });
           console.log(db.query(${JSON.stringify(readSQL)}).get()?.value);`
        : `import { senderProject } from ${JSON.stringify(new URL("./v2/query.ts", import.meta.url).href)};
           console.log(await senderProject(process.cwd()));`
      const leave = mode === "exit" ? "process.exit(17)"
        : mode === "throw" ? `queueMicrotask(() => { throw new Error(${JSON.stringify(fault)}) })` : ""
      // Gate exit until the holder sees the actual query result. Sample Linux descriptors before opening the gate.
      const child = Bun.spawn([process.execPath, `--config=${join(import.meta.dir, "bunfig.toml")}`, "--no-env-file", "--no-install", "-e", `${read}\nawait Bun.stdin.text();\n${leave}`], {
        cwd: project, env: { TEMP: project, TMP: project, TMPDIR: project,
          ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}) },
        stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true,
      })
      const watchdog = setTimeout(() => child.kill(), 7_000)
      try {
        const stderr = new Response(child.stderr).text(), stdout = child.stdout.getReader()
        const decoder = new TextDecoder()
        let ready = ""
        while (!ready.includes("\n")) {
          const chunk = await stdout.read()
          if (chunk.done) throw new Error(`reader did not return the fixture row: ${await stderr}`)
          ready += decoder.decode(chunk.value, { stream: true })
        }
        expect(ready.trim()).toBe(projectName)
        // Small WAL checkpoints can finish before the Linux writer's first probe. Check the connection directly.
        const open = linux ? await fixtureDescriptors(child.pid, dbPath) : []
        if (linux) expect(child.exitCode).toBeNull()
        child.stdin.end()
        let maxMs = 0, busy = 0
        // Leave the writer idle at the gate so it does not win the checkpoint's first lock attempt.
        if (!linux) {
          do {
            await Bun.sleep(5)
            const before = performance.now()
            let acquired = false
            try { writer.run("BEGIN IMMEDIATE"); acquired = true }
            catch (error) {
              if (!(error instanceof SQLiteError) || error.code !== "SQLITE_BUSY") throw error
              busy++
            }
            maxMs = Math.max(maxMs, performance.now() - before)
            if (acquired) writer.run("ROLLBACK")
          } while (child.exitCode === null)
        }
        expect(await child.exited).toBe(mode === "throw" ? 1 : mode === "exit" ? 17 : 0)
        const errors = await stderr
        if (mode === "throw") expect(errors).toContain(`error: ${fault}`)
        else expect(errors).toBe("")
        return { open, maxMs, busy, fast: busy === 0 && maxMs < budget }
      } finally {
        clearTimeout(watchdog)
        if (child.exitCode === null) child.kill()
        await child.exited
      }
    } finally { writer.close(true) }
  }

  for (const mode of ["normal", "exit", "throw"] as const) {
    const closed = linux ? "the real reader holds no fixture DB descriptors before exit" : "writer gets the WAL lock within 100 ms as the real reader leaves"
    const unclosed = linux ? "the unclosed reader holds a fixture DB descriptor before exit" : "an unclosed read-only connection exceeds the same lock budget"
    test(`${closed}: ${mode}`, async () => {
      const proof = await observeExit(mode)
      if (linux) expect(proof.open).toEqual([])
      else expect(proof.fast, JSON.stringify(proof)).toBe(true)
    }, 10_000)
    // Match each termination path; use the same handle or lock observation for its opposite control.
    test(`${unclosed}: ${mode}`, async () => {
      const proof = await observeExit(mode, true)
      if (linux) expect(proof.open).not.toEqual([])
      else {
        expect(proof.fast, JSON.stringify(proof)).toBe(false)
        expect(proof.busy).toBeGreaterThan(0)
      }
    }, 10_000)
  }
})
describe("CP-104 cooperative script origin headers", () => {
  function fixture() {
    const sent: Array<{ path: string; method: string; headers: Headers; body: any }> = []
    const client = new NativeClient("http://127.0.0.1:28940", undefined, PROJECT, async (url, init) => {
      const path = new URL(url).pathname, body = init.body === undefined ? undefined : JSON.parse(String(init.body))
      const headers = new Headers(init.headers); sent.push({ path, method: init.method!, headers, body })
      return json({ data: body?.id ? { ...inboxItem(body.id, { sessionID: "ses_target", text: body.text,
        ...(body.metadata ? { metadata: body.metadata } : {}) }), delivery: body.delivery } : {} })
    })
    return { client, sent }
  }
  test("prompt headers carry a percent-encoded Unicode claim without changing the admitted body", async () => {
    const f = fixture(), claim = "partner:modèle@项目:ses_sender"
    const result = await f.client.prompt("ses_target", "msg_input", "hello", "queue", claim)
    expect(result.id).toBe("msg_input"); expect(f.sent).toHaveLength(1)
    expect(f.sent[0]!.headers.get("x-acf-client")).toBe("interlink-cli")
    expect(f.sent[0]!.headers.get("x-acf-from")).toBe(encodeURIComponent(claim))
    expect(f.sent[0]!.body).toEqual({ id: "msg_input", text: "hello", delivery: "queue" })
    expect(f.sent[0]!.headers.has("x-opencode-no-load")).toBe(false)
  })
  test("claims are bounded before HTTP encoding and never split an astral code point", async () => {
    const f = fixture(), long = "名🧠".repeat(10_000)
    await f.client.prompt("ses_target", "msg_long", "hello", "steer", long)
    const value = f.sent[0]!.headers.get("x-acf-from")!, decoded = decodeURIComponent(value)
    expect(decoded.length).toBe(256); expect(decoded).toBe("名🧠".repeat(85) + "名")
    expect(value).toMatch(/^[\x20-\x7e]+$/)
    await f.client.prompt("ses_target", "msg_edge", "hello", "steer", "a".repeat(255) + "🧠")
    expect(decodeURIComponent(f.sent[1]!.headers.get("x-acf-from")!)).toBe("a".repeat(255))
  })
  test("null, empty and unencodable claims still post with the script route alone", async () => {
    const f = fixture()
    for (const claim of [null, "", "\ud800", "a\udfff", 7 as unknown as string]) {
      await expect(f.client.prompt("ses_target", `msg_${f.sent.length}`, "body", "steer", claim)).resolves.toMatchObject({ type: "user" })
      const headers = f.sent.at(-1)!.headers
      expect(headers.get("x-acf-client")).toBe("interlink-cli"); expect(headers.has("x-acf-from")).toBe(false)
    }
    expect(f.sent).toHaveLength(5)
  })
  test("reads and non-input writes are untouched while slash ingress keeps its script origin", async () => {
    const f = fixture()
    for (const path of ["/api/info", "/api/agent", "/api/session/ses_target", "/api/session/ses_target/inbox"])
      await f.client.request("GET", path, { claimedSender: "not-for-reads" })
    for (const path of ["/api/session", "/api/session/ses_target/agent", "/api/session/ses_target/model", "/api/session/ses_target/interrupt",
      "/api/experimental/session/ses_target/wait", "/api/session/ses_target/shell", "/api/session/ses_target/compact"])
      await f.client.request("POST", path, { body: {}, claimedSender: "not-for-other-writes" })
    expect(f.sent.every(row => !row.headers.has("x-acf-client") && !row.headers.has("x-acf-from"))).toBe(true)
    await f.client.request("POST", "/api/session/ses_target/command", { body: { name: "fixture" } })
    expect(f.sent.at(-1)!.headers.get("x-acf-client")).toBe("interlink-cli")
    expect(f.sent).toHaveLength(12) // No identity, capability or other request was added.
  })
  test("a caller abort bounds identity enrichment without changing the CLI's unresolved fallback", async () => {
    reset(); const controller = new AbortController(); let observed = false, started: (() => void) | undefined
    const seen = new Promise<void>(r => { started = r })
    const hangs: Fetcher = async (_url, init) => new Promise<Response>((_resolve, reject) => {
      started!(); const end = () => { observed = true; reject(new Error("caller aborted")) }
      if (init.signal!.aborted) end(); else init.signal!.addEventListener("abort", end, { once: true })
    })
    const pending = senderIdentity(env, { probes, fetcher: hangs, signal: controller.signal })
    await seen; controller.abort(); expect(observed).toBe(true)
    expect(await pending).toBe("(unresolved sender ses_caller)"); expect(observed).toBe(true)
  })
  test("actual send and task reuse the sender in the first line, never the free-text label", async () => {
    for (const command of ["send", "task"]) {
      reset(); state.rows = [assistant("msg_sender")]
      const result = await cli([command, "--service-file", file, "--session", "ses_target", "--async", "--headless", "--from", "pretend-other-sender", "--json", "body"])
      expect(result.json.admission).toBe("accepted"); expect(prompts()).toHaveLength(1)
      const sent = prompts()[0]!, identity = `fixture-agent:${MODEL.id}@project:ses_caller`
      expect(sent.headers["x-acf-client"]).toBe("interlink-cli")
      expect(decodeURIComponent(sent.headers["x-acf-from"]!)).toBe(identity)
      expect(sent.body.text).toContain(`«interlink message from ${identity}»`)
      expect(sent.body.text).toContain("Label (free text): pretend-other-sender")
      expect(decodeURIComponent(sent.headers["x-acf-from"]!)).not.toContain("pretend-other-sender")
    }
  })
  test("a caller without identity still sends, and an oversized resolved identity is bounded only in its header", async () => {
    reset()
    const args = ["send", "--service-file", file, "--session", "ses_target", "--json", "body"]
    expect((await cli(args, { OPENCODE_SESSION_ID: "", ISC_SESSION: "", ICM_SESSION_ID: "" })).json.admission).toBe("accepted")
    expect(prompts()[0]!.headers["x-acf-client"]).toBe("interlink-cli")
    expect(prompts()[0]!.headers["x-acf-from"]).toBeUndefined()
    expect(prompts()[0]!.body.text).toContain("«interlink message from (no session)»")
    reset(); state.rows = [assistant("msg_sender")]
    const agent = "名🧠".repeat(500); state.sessions.set("ses_caller", sessionInfo("ses_caller", { agent }))
    expect((await cli(args)).json.admission).toBe("accepted")
    const sent = prompts()[0]!, full = `${agent}:${MODEL.id}@project:ses_caller`
    expect(sent.body.text).toContain(full); expect(decodeURIComponent(sent.headers["x-acf-from"]!).length).toBeLessThanOrEqual(256)
    expect(sent.headers["x-acf-from"]).toMatch(/^[\x20-\x7e]+$/)
  })
  test("same-ID transport retries preserve the frozen sender header and payload", async () => {
    reset(); state.rows = [assistant("msg_sender")]; home.script = ["drop-before", "ok"]
    const result = await cli(["send", "--service-file", file, "--session", "ses_target", "--json", "body"])
    expect(result.json.admission).toBe("accepted"); expect(prompts()).toHaveLength(2)
    expect(prompts()[0]!.headers["x-acf-client"]).toBe("interlink-cli")
    expect(prompts()[0]!.headers["x-acf-from"]).toBe(encodeURIComponent(`fixture-agent:${MODEL.id}@project:ses_caller`))
    expect(prompts()[1]!.headers).toEqual(prompts()[0]!.headers)
    expect(prompts()[1]!.body).toEqual(prompts()[0]!.body)
  })
  test("the unresolved legacy sender form is claimed truthfully without a new lookup", async () => {
    reset()
    const identity = "(unresolved sender ses_legacy)"
    const result = await cli(["send", "--service-file", file, "--session", "ses_target", "--json", "body"],
      { OPENCODE_SESSION_ID: "", ISC_SESSION: "ses_legacy", ICM_SESSION_ID: "" })
    expect(result.json.admission).toBe("accepted")
    expect(decodeURIComponent(prompts()[0]!.headers["x-acf-from"]!)).toBe(identity)
    expect(prompts()[0]!.body.text).toContain(`«interlink message from ${identity}»`)
    expect(calls.some(path => path.includes("ses_legacy"))).toBe(false)
  })
})
describe("CP-098 v2 probe-free no-load observations", () => {
  function fixture(options: { echo?: string | null; status?: number; body?: unknown; lost?: boolean; invalid?: boolean; html?: boolean } = {}) {
    const calls: Array<{ path: string; query: URLSearchParams; method: string; headers: Headers }> = []
    const fetcher: Fetcher = async (url, init) => {
      const at = new URL(url), headers = new Headers(init.headers)
      calls.push({ path: at.pathname, query: at.searchParams, method: init.method!, headers })
      expect(headers.has("x-opencode-capabilities")).toBe(false)
      expect([...headers.keys()].some((key) => key.includes("media"))).toBe(false)
      if (at.pathname === "/api/info") return json({ version: "local", pid: state.pid, urls: [], paths: { tmp: root } })
      const seam = init.method === "GET" && (at.pathname === "/api/agent" || at.pathname === "/api/session/ses_target")
      if (seam && options.lost) throw new Error("fixture lost read response")
      const payload = seam && options.body !== undefined ? options.body :
        at.pathname === "/api/agent" ? { location: { directory: PROJECT }, data: [{ id: "fixture-agent", name: "Fixture" }] } :
        at.pathname === "/api/session/ses_target" && init.method === "GET" ? { data: sessionInfo("ses_target") } :
        at.pathname === "/api/session/active" ? { data: {} } :
        at.pathname.endsWith("/prompt") ? { data: inboxItem("msg_input", { sessionID: "ses_target" }) } :
        at.pathname.endsWith("/inbox") ? { data: [] } : { data: [], cursor: {} }
      return new Response(seam && options.html ? "<html>not native</html>" : seam && options.invalid ? "{" : JSON.stringify(payload), {
        status: seam ? options.status ?? 200 : 200,
        headers: { "content-type": seam && options.html ? "text/html" : "application/json",
          ...(seam && options.echo !== null ? { "x-opencode-no-load": options.echo ?? "1" } : {}) },
      })
    }
    return { fetcher, calls, client: new NativeClient("http://127.0.0.1:28940", undefined, PROJECT, fetcher) }
  }
  test("actual marked replies classify concurrent metadata and agents with ZERO capability requests", async () => {
    reset()
    const f = fixture()
    expect(f.client.noLoad).toBeUndefined()
    const [info, agents] = await Promise.all([f.client.getSession("ses_target"), f.client.agents()])
    expect(info.id).toBe("ses_target"); expect(agents[0]?.id).toBe("fixture-agent"); expect(f.client.noLoad).toBe(true)
    expect(f.calls.map((call) => call.path)).toEqual(["/api/session/ses_target", "/api/agent"])
    expect(f.calls.every((call) => call.headers.get("x-opencode-no-load") === "1")).toBe(true)
    expect(f.calls[1]!.query.get("location[directory]")).toBe(PROJECT)
  })
  test("Target retains its identity info request and directory views share only actual read evidence", async () => {
    reset()
    const f = fixture(), target = await Target.connect(file, "", { probes, fetcher: f.fetcher })
    expect(f.calls.map((call) => call.path)).toEqual(["/api/info"]); expect(target.client.noLoad).toBeUndefined()
    await target.at(PROJECT).client.agents(); await target.at(PROJECT).client.getSession("ses_target")
    expect(f.calls.map((call) => call.path)).toEqual(["/api/info", "/api/agent", "/api/session/ses_target"])
    expect(f.calls[0]!.headers.has("x-opencode-no-load")).toBe(false); expect(target.client.noLoad).toBe(true)
    await target.verify()
    expect(f.calls.filter((call) => call.path === "/api/info")).toHaveLength(2)
    expect(() => new NativeClient("http://127.0.0.1:28941", undefined, PROJECT, f.fetcher, undefined, undefined, undefined, target.client)).toThrow("another service")
    expect(() => new NativeClient(target.client.url, "different", PROJECT, f.fetcher, undefined, undefined, undefined, target.client)).toThrow("another service")
    state.pid++
    await expect(target.verify()).rejects.toThrow("info differs")
    expect(f.calls.filter((call) => call.path === "/api/session/ses_target")).toHaveLength(1)
    reset()
  })
  test("no echo or a non-exact echo is legacy evidence, never permission for an unmarked retry", async () => {
    reset()
    for (const echo of [null, "", "2", "1, 1"]) {
      const f = fixture({ echo })
      expect((await f.client.getSession("ses_target")).id).toBe("ses_target")
      expect((await f.client.agents())[0]?.id).toBe("fixture-agent"); expect(f.client.noLoad).toBe(false)
      expect(f.calls).toHaveLength(2); expect(f.calls.every((call) => call.headers.get("x-opencode-no-load") === "1")).toBe(true)
    }
    const result = await cli(["where", "--service-file", file, "--session", "ses_target", "--json"])
    expect(result.json).toMatchObject({ status: "idle", noLoad: false })
    expect(home.events.some((line) => line.startsWith('stderr {"noLoad":false,'))).toBe(true)
    expect((await cli(["agents", "--service-file", file, "--directory", PROJECT, "--json"])).json).toEqual([{ id: "fixture-agent", name: "Fixture" }])
  })
  test("unloaded, pending, unsupported, plugin refusal and missing metadata never become idle or retry", async () => {
    reset()
    for (const [status, body] of [[503, { state: "unloaded" }], [503, { state: "pending" }], [400, { state: "unsupported" }],
      [503, { _tag: "ServiceUnavailableError", message: "Location plugins did not finish activating", service: "plugin" }], [404, {}]] as const) {
      const f = fixture({ status, body }), target = await Target.connect(file, PROJECT, { probes, fetcher: f.fetcher })
      await expect(querySession(target, "ses_target")).rejects.toThrow(String(status))
      await expect(target.client.agents()).rejects.toThrow(String(status))
      expect(target.client.noLoad).toBe(true) // Acknowledgment is not readiness or success.
      expect(f.calls.map((call) => call.path)).toEqual(["/api/info", "/api/session/ses_target", "/api/agent"])
    }
  })
  test("failed/HTML/malformed observations remain errors, not empty reads or a loading fallback", async () => {
    for (const options of [{ lost: true }, { html: true }, { invalid: true }, { body: {} }, { status: 401 }, { status: 503, echo: null }]) {
      const f = fixture(options)
      await expect(f.client.getSession("ses_target")).rejects.toThrow()
      expect(f.calls.map((call) => call.path)).toEqual(["/api/session/ses_target"])
      if (options.lost) expect(f.client.noLoad).toBeNull()
    }
  })
  test("only agents and exact metadata are marked; identity, active, pages, inbox and every POST are unchanged", async () => {
    const f = fixture()
    await f.client.info(); await f.client.getSession("ses_target"); await f.client.agents()
    await f.client.active(); await f.client.sessions({ limit: 1 }); await f.client.messages("ses_target")
    await f.client.pending("ses_target"); await f.client.prompt("ses_target", "msg_input", "fixture")
    for (const path of ["/api/session", "/api/session/ses_target/agent", "/api/session/ses_target/model",
      "/api/session/ses_target/interrupt", "/api/experimental/session/ses_target/wait"])
      await f.client.request("POST", path, { body: {} })
    expect(f.calls.filter((call) => call.headers.has("x-opencode-no-load")).map((call) => call.path)).toEqual(["/api/session/ses_target", "/api/agent"])
    expect(f.calls.filter((call) => call.path === "/api/info")).toHaveLength(1)
    const write = fixture(); await write.client.request("POST", "/api/session/ses_target", { body: {} })
    expect(write.calls).toHaveLength(1); expect(write.client.noLoad).toBeUndefined()
  })
  test("info is always fresh and delayed identity does not gate standalone observation reads", async () => {
    reset()
    const f = fixture(), ready = Promise.withResolvers<void>()
    const client = new NativeClient(f.client.url, undefined, PROJECT, async (url, init) => {
      if (new URL(url).pathname === "/api/info") await ready.promise
      return f.fetcher(url, init)
    })
    const identity = client.info()
    await client.agents(); expect(client.noLoad).toBe(true)
    expect(f.calls.map((call) => call.path)).toEqual(["/api/agent"])
    ready.resolve(); expect((await identity).pid).toBe(12345)
    state.pid++; expect((await client.info()).pid).toBe(12346)
    expect(f.calls.filter((call) => call.path === "/api/info")).toHaveLength(2)
    reset()
  })
  test("unanswered/mixed seam reads keep bounded truthful evidence and are never capability-cached", async () => {
    const capable = fixture(), legacy = fixture({ echo: null }), failed = fixture({ lost: true })
    let fetcher = capable.fetcher
    const client = new NativeClient(capable.client.url, undefined, PROJECT, (url, init) => fetcher(url, init))
    await client.agents(); expect(client.noLoad).toBe(true)
    fetcher = failed.fetcher; await expect(client.agents()).rejects.toThrow(); expect(client.noLoad).toBeNull()
    fetcher = capable.fetcher; await client.agents(); expect(client.noLoad).toBeNull()
    fetcher = legacy.fetcher; await client.agents(); expect(client.noLoad).toBe(false)
    expect(capable.calls.length + legacy.calls.length + failed.calls.length).toBe(4)
  })
  test("a metadata refusal after a lost POST keeps exact admission unknown, without replay", async () => {
    reset()
    const f = fixture(), guarded: Array<string | null> = []
    let posts = 0
    const fetcher: Fetcher = async (url, init) => {
      const path = new URL(url).pathname
      if (path.endsWith("/prompt")) { posts++; throw new Error("fixture lost POST response") }
      if (path === "/api/session/ses_target") {
        guarded.push(new Headers(init.headers).get("x-opencode-no-load"))
        if (posts) return json({ state: "unloaded" }, 503)
      }
      if (path.endsWith("/message/msg_input")) return json({}, 404)
      return f.fetcher(url, init)
    }
    const target = await Target.connect(file, PROJECT, { probes, fetcher })
    const error = await sendHome(target, "ses_target", "fixture", { delivery: "steer", messageID: "msg_input" }).catch((error: unknown) => error)
    expect(error).toBeInstanceOf(RecordedWorkError)
    expect((error as RecordedWorkError).receipt).toMatchObject({ sessionId: "ses_target", messageId: "msg_input", admission: "unknown" })
    expect(posts).toBe(1); expect(guarded).toEqual(["1", "1"])
    expect(f.calls.filter((call) => call.path === "/api/info")).toHaveLength(1)
  })
})
describe("CP-086 §9 home client through the CLI", () => {
  test("own home: a caller running there sends by session ID alone; outside its turn it is refused, never resolved by presence", async () => {
    reset()
    const sent = await cli(["send", "--session", "ses_target", "--json", "hello"])
    expect(sent.json).toMatchObject({ serviceFile: file, sessionId: "ses_target", admission: "accepted", delivery: "steer", posts: 1 })
    expect(prompts()[0]!.body.text).toStartWith("«interlink message from fixture-agent@project:ses_caller»\n")
    state.active = {} // A background command after the turn settled: the session exists but is not running here.
    expect(String((await cli(["send", "--session", "ses_target", "hello"])).result)).toContain("--service-file")
    expect(String((await cli(["send", "--session", "ses_target", "hello"], { XDG_STATE_HOME: join(root, "snapshot") })).result)).toContain("--service-file")
    expect(prompts()).toHaveLength(1)
    expect((await cli(["send", "--service-file", file, "--session", "ses_target", "--json", "hello"])).json.admission).toBe("accepted")
  })
  test("a lost answer is reconciled by reading; a lost request is re-posted identically under the same ID; one admission", async () => {
    reset(); home.script = ["drop-after"]
    expect((await cli(["send", "--session", "ses_target", "--json", "hello"])).json).toMatchObject({ admission: "accepted", posts: 1, observed: { state: "pending" } })
    expect(prompts()).toHaveLength(1); expect(state.pending).toHaveLength(1)
    reset(); home.script = ["drop-before", "drop-before"]
    const retried = await cli(["send", "--session", "ses_target", "--json", "hello"])
    expect(retried.json).toMatchObject({ admission: "accepted", posts: 3, payloadDiffers: false })
    expect(prompts().map((post) => JSON.stringify(post.body))).toEqual(Array(3).fill(JSON.stringify(prompts()[0]!.body)))
    expect(prompts()[0]!.body.id).toBe(retried.json.messageId); expect(state.pending).toHaveLength(1)
  })
  test("exhausted attempts report admission unknown with recovery handles and exit 1; a lost read never licenses a blind re-post", async () => {
    reset(); home.script = ["drop-before", "drop-before", "drop-before"]
    const unknown = await cli(["send", "--session", "ses_target", "--json", "hello"])
    expect(unknown.result).toBe(1); expect(unknown.out).toHaveLength(1)
    expect(unknown.json).toMatchObject({ admission: "unknown", posts: 3, serviceFile: file, sessionId: "ses_target" })
    expect(unknown.json.next).toContain("--message-id"); expect(unknown.json.checkCommand).toContain(unknown.json.messageId)
    expect(new Set(prompts().map((post) => post.body.id))).toEqual(new Set([unknown.json.messageId]))
    reset(); home.script = ["drop-before"]; home.onPost = () => { home.reads = false } // The undo re-check cannot be made: stop.
    const blind = await cli(["send", "--session", "ses_target", "--json", "hello"])
    expect(blind.json).toMatchObject({ admission: "unknown", posts: 1 }); expect(blind.result).toBe(1)
  })
  test("authentication, conflict and malformed answers stop after one post with their own error, keeping S and M", async () => {
    for (const fault of [401, 409, "malformed"] as const) {
      reset(); home.script = [fault]
      const stopped = await cli(["send", "--session", "ses_target", "--json", "hello"])
      expect(stopped.out).toEqual([]); expect(prompts()).toHaveLength(1)
      expect((stopped.result as RecordedWorkError).receipt).toMatchObject({ admission: "unknown", sessionId: "ses_target", messageId: prompts()[0]!.body.id })
      expect(String((stopped.result as RecordedWorkError).receipt.cause)).not.toBe("")
    }
    reset(); home.script = ["ok", "malformed"] // A new task whose prompt answer is malformed: recovery names M, never a fresh send.
    const task = await cli(["task", "--directory", PROJECT, "--async", "--json", "hello"])
    expect((task.result as RecordedWorkError).receipt).toMatchObject({ messageId: prompts()[0]!.body.id, admission: "unknown" })
    expect(String((task.result as RecordedWorkError).receipt.warning)).toContain("never send the task again under a new ID")
  })
  test("with --json the real entry prints one JSON document on stdout for a refusal, too", async () => {
    const child = Bun.spawn([process.execPath, `--config=${join(import.meta.dir, "bunfig.toml")}`, "--no-env-file", "--no-install", DRIVER,
      "send", "--session", "ses_fixture", "--steer", "--queue", "--json", "work"],
      { env: { [TEST_MODE_ENV]: "1", [TEST_ROOT_ENV]: process.env[TEST_ROOT_ENV], [STATE_ROOT_ENV]: scope.control,
        [SCRATCH_ROOT_ENV]: scope.scratch, TEMP: scope.root, TMP: scope.root, TMPDIR: scope.root,
        ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}) }, stdout: "pipe", stderr: "pipe" })
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
    expect(code).toBe(1); expect(JSON.parse(out).error).toContain("conflict")
  })
  test("a staged undo refuses before any effect, and ends a retry it appears during", async () => {
    reset(); state.sessions.set("ses_target", session({ ...sessionInfo("ses_target"), revert: { messageID: "msg_undo" } }))
    expect(String((await cli(["task", "--session", "ses_target", "--agent", "other", "--async", "hello"])).result)).toContain("staged undo")
    expect(home.posts).toEqual([])
    reset(); home.script = ["drop-before"]
    home.onPost = () => { state.sessions.set("ses_target", session({ ...sessionInfo("ses_target"), revert: { messageID: "msg_undo" } })) }
    const stopped = await cli(["send", "--session", "ses_target", "--json", "hello"]) // After a post: unknown, never "nothing was sent".
    expect(stopped.json).toMatchObject({ admission: "unknown", posts: 1, messageId: prompts()[0]!.body.id }); expect(stopped.json.stopped).toContain("staged undo")
    expect(stopped.result).toBe(1); expect(prompts()).toHaveLength(1)
  })
  test("delivery follows intent and the overrides; a mismatched --directory or conflicting overrides change nothing", async () => {
    for (const [args, delivery] of [[["send"], "steer"], [["task", "--async"], "queue"], [["send", "--queue"], "queue"], [["task", "--async", "--steer"], "steer"]] as const) {
      reset()
      expect((await cli([...args, "--session", "ses_target", "--json", "hello"])).json.delivery).toBe(delivery)
      expect(prompts()[0]!.body.delivery).toBe(delivery)
    }
    reset()
    expect(String((await cli(["send", "--steer", "--queue", "--session", "ses_target", "hello"])).result)).toContain("conflict")
    expect(String((await cli(["send", "--directory", root, "--session", "ses_target", "hello"])).result)).toContain("never moves a session")
    expect(home.posts).toEqual([])
  })
  test("a queued task cannot switch the agent of a target observed busy; with --steer it proceeds", async () => {
    reset(); state.active.ses_target = { type: "running" }
    expect(String((await cli(["task", "--session", "ses_target", "--agent", "other", "--async", "hello"])).result)).toContain("queued task cannot also switch")
    expect(home.posts).toEqual([])
    const steered = await cli(["task", "--session", "ses_target", "--agent", "other", "--async", "--steer", "--json", "hello"])
    expect(home.posts.map((post) => post.path)).toEqual(["/api/session/ses_target/agent", "/api/session/ses_target/prompt"])
    expect(steered.json).toMatchObject({ targetBusy: true, delivery: "steer", admission: "accepted" })
  })
  test("a same-ID retry with another delivery reports what was requested and what was observed, never the original as the retry's", async () => {
    reset(); state.pending = [{ ...inboxItem("msg_retry", { sessionID: "ses_target", text: "earlier" }), delivery: "queue" }]
    const pending = await cli(["send", "--session", "ses_target", "--message-id", "msg_retry", "--json", "hello"])
    expect(pending.json).toMatchObject({ delivery: "steer", observed: { state: "pending", delivery: "queue" }, payloadDiffers: true, posts: 1 })
    expect(state.pending).toHaveLength(1)
    reset(); state.rows = [user("msg_retry")]
    const delivered = await cli(["send", "--session", "ses_target", "--message-id", "msg_retry", "--queue", "--json", "hello"])
    expect(delivered.json.observed).toEqual({ state: "delivered", text: "msg_retry" }); expect(state.pending).toEqual([])
  })
  test("the message ID reaches stderr before the prompt; --json stdout stays one document", async () => {
    reset()
    const sent = await cli(["send", "--session", "ses_target", "--json", "hello"])
    const line = home.events.findIndex((event) => event.startsWith("stderr ") && event.includes('"before-effect"') && event.includes(sent.json.messageId))
    expect(line).toBeGreaterThanOrEqual(0); expect(line).toBeLessThan(home.events.indexOf("POST /api/session/ses_target/prompt"))
    expect(sent.out).toHaveLength(1)
  })
  test("a stopped service is refused and nothing starts one; lifecycle needs a marked scratch --home even in a production-like environment", async () => {
    reset(); home.down = true
    // A registered service that does not answer is reported as unanswering (often busy), not as stopped; a missing registration is.
    const silent = String((await cli(["send", "--session", "ses_target", "hello"])).result)
    expect(silent).toContain("no answer from this home's service at http://127.0.0.1:"); expect(silent).toContain("try again"); expect(silent).not.toContain("not running")
    expect(String((await cli(["send", "--service-file", join(root, "absent.json"), "--session", "ses_target", "hello"])).result)).toContain("not running (no registration)")
    home.down = false
    for (const command of ["serve", "retire-instance", "recover-instance", "handoff"]) for (const selector of [["--service-file", file], []]) {
      const refused = await cli([command, ...selector, "--json"], { OPENCODE_DB: join(root, "share", "opencode.db") })
      expect(String(refused.result)).toMatch(/--home|lifecycle always refused/)
    }
    expect(home.posts).toEqual([])
  })
  test("creation with --fast after a lost answer recovers the same session ID; no prompt before the selection reads back", async () => {
    for (const fault of ["drop-after", "drop-before"] as const) {
      reset(); home.script = [fault]
      const made = await cli(["task", "--directory", PROJECT, "--fast", "--async", "--json", "hello"])
      const creates = home.posts.filter((post) => post.path === "/api/session")
      expect(creates.map((post) => JSON.stringify(post.body))).toEqual(Array(fault === "drop-after" ? 1 : 2).fill(JSON.stringify(creates[0]!.body)))
      expect(made.json).toMatchObject({ sessionId: creates[0]!.body.id, speed: "fast", delivery: "queue", admission: "accepted" })
      expect(home.events.findIndex((event) => event.includes('"creating":true'))).toBeLessThan(home.events.indexOf("POST /api/session"))
    }
    reset(); home.dropMetadata = true
    expect(String((await cli(["task", "--directory", PROJECT, "--fast", "--async", "hello"])).result)).toContain("speed selection was not applied")
    expect(prompts()).toEqual([])
  })
  test("collection on a home reads the successor after a service restart; old handles are noted and ignored", async () => {
    reset(); state.rows = [user("msg_done"), assistant("msg_reply"), idle("msg_idle")]
    await register("native-second", 23456); state.pid = 23456
    try {
      const collected = await cli(["collect", "--service-file", file, "--session", "ses_target", "--message", "msg_done", "--instance", "inst_old", "--generation", "gen_old", "--json"])
      expect(collected.json).toMatchObject({ nativeID: "native-second", sessionId: "ses_target", messageId: "msg_done" })
      expect(String(collected.json.turnState)).toStartWith("terminal"); expect(collected.json.warning).toBeUndefined()
      expect(home.events.some((event) => event.includes("--instance/--generation are not needed"))).toBe(true)
    } finally { await register() }
  })
  test("an old --dependency maps read-only: a creation to its session with its selection read back, a turn to its message", async () => {
    reset(); state.rows = [user("msg_done"), assistant("msg_reply"), idle("msg_idle")]
    const target = await connect(), dir = await target.ledgerDirectory(stateRoot())
    const base = { directory: PROJECT, origin: { instanceId: "inst_old", generation: "gen_old", nativeID: "native-old" }, submission: "accepted", createdAt: "t", updatedAt: "t" }
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, "work.json"), JSON.stringify({ schemaVersion: 2, targetKey: target.address.targetKey, registrationFile: target.address.registrationFile, revision: 1, work: [
      { ...base, dependencyId: "dep_create", kind: "session-create", sessionId: "ses_target", state: "released", speed: "fast" },
      { ...base, dependencyId: "dep_turn", kind: "work-turn", sessionId: "ses_target", messageId: "msg_done", state: "active" }] }))
    expect(String((await cli(["collect", "--service-file", file, "--dependency", "dep_create"])).result)).toContain("speed selection was not applied")
    state.sessions.set("ses_target", session({ ...sessionInfo("ses_target"), metadata: { acf_speed: "fast" } }))
    expect((await cli(["collect", "--service-file", file, "--dependency", "dep_create", "--json"])).json).toMatchObject({ sessionId: "ses_target", speed: "fast", warning: "exact creation recovered; no prompt sent" })
    const turn = await cli(["collect", "--service-file", file, "--dependency", "dep_turn", "--json"])
    expect(turn.json).toMatchObject({ sessionId: "ses_target", messageId: "msg_done" }); expect(String(turn.json.turnState)).toStartWith("terminal")
    expect(String((await cli(["collect", "--service-file", file, "--dependency", "dep_turn", "--session", "ses_caller"])).result)).toContain("disagree")
    expect(home.posts).toEqual([]) // Parent owns the marked fixture root and its disposition.
  })
  test("retired handles and --claude-account are refused before any effect on every dispatch path", async () => {
    reset()
    expect(String((await cli(["collect", "--service-file", file, "--dependency", "dep_old"])).result)).toContain("--session S --message M")
    calls.length = 0
    for (const args of [["send", "--session", "ses_target"], ["task", "--session", "ses_target"], ["task", "--directory", PROJECT], ["create", "--directory", PROJECT]])
      expect(String((await cli([...args, "--claude-account", "x", "hello"])).result)).toContain("deferred")
    expect(calls).toEqual([]); expect(home.posts).toEqual([])
  })
})
