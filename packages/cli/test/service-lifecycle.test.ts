import { NodeFileSystem } from "@effect/platform-node"
import { Service } from "@opencode/client/effect/service"
import { expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { OPENCODE_VERSION } from "../src/version"
import { managedFixtureEnv } from "./fixture/environment"
// ACF: CP-ocp-115. Enable the identical native lane on Windows without a process-name census or PID-only signals.
import {
  type Birth,
  crashIncarnation,
  namesEntry,
  readBirth,
  sameBirth,
  sameIncarnation,
} from "./fixture/owned-process"

// Real `serve --service` processes driven by the real CLI commands and client. Only behavior that
// needs real processes lives here; the client's lifecycle decisions are covered by fixture tests in
// packages/client/test. Every case ends with exactly one live server, registered and answering on
// the configured port, which a stop removes without leftovers.

const entry = path.join(import.meta.dir, "../src/index.ts")
const fixtureSentinel = "OPENCODE_CP115_ENV_SENTINEL"
const fixtureValue = "FixtureAmbientValue"
const serviceTest = test

serviceTest(
  "concurrent CLI and client starts converge on one server",
  async () => {
    await using home = await serviceHome()

    await Promise.all([
      cli(home, "service", "start"),
      cli(home, "service", "start"),
      ...Array.from({ length: 3 }, () => ensure(home, OPENCODE_VERSION)),
    ])

    await settled(home)
    await stopped(home)
  },
  120_000,
)

serviceTest(
  "racing restarts during concurrent starts leave one new server",
  async () => {
    await using home = await serviceHome()
    await ensure(home)
    const before = await settled(home)

    await Promise.all([
      cli(home, "service", "restart"),
      cli(home, "service", "restart"),
      cli(home, "service", "start"),
      ensure(home),
      ensure(home),
    ])

    const after = await steady(home)
    expect(after.pid).not.toBe(before.pid)
    await exited(home, before.pid)
    await stopped(home)
  },
  120_000,
)

serviceTest(
  "version-agnostic clients keep an older server until a client requires the new version",
  async () => {
    await using home = await serviceHome()
    const old = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "--no-install",
        "--define",
        'OPENCODE_VERSION:"2.0.0-old"',
        home.entry,
        "serve",
        "--service",
      ],
      { env: home.env, stdout: "ignore", stderr: "ignore", windowsHide: true },
    )
    const before = await settled(home, "2.0.0-old")

    await Promise.all([ensure(home), cli(home, "service", "start")])
    expect((await settled(home, "2.0.0-old")).pid).toBe(before.pid)

    await Promise.all([ensure(home, OPENCODE_VERSION), ensure(home), cli(home, "service", "start")])

    const after = await settled(home)
    expect(after.pid).not.toBe(before.pid)
    await old.exited
    await stopped(home)
  },
  120_000,
)

serviceTest(
  "an old-protocol server survives version-agnostic clients and yields to a required version",
  async () => {
    await using home = await serviceHome()
    const old = Bun.spawn(
      [process.execPath, "--no-env-file", "--no-install", home.oldEntry, home.registration, String(home.port)],
      { env: home.env, stdout: "ignore", stderr: "inherit", windowsHide: true },
    )
    await until(() => snapshot(home).then((state) => state.info))

    await expect(cli(home, "service", "start")).rejects.toThrow("incompatible health protocol")
    await expect(ensure(home)).rejects.toThrow("incompatible health protocol")
    expect(old.exitCode).toBe(null)

    await ensure(home, OPENCODE_VERSION)
    await old.exited
    await settled(home)
    await stopped(home)
  },
  120_000,
)

serviceTest(
  "an unrelated process on the port gets an actionable error, then the service starts",
  async () => {
    await using home = await serviceHome()
    using listener = Bun.serve({ hostname: "127.0.0.1", port: home.port, fetch: () => new Response("unrelated") })

    const conflict = await cli(home, "service", "start").then(
      () => undefined,
      (error: Error) => error.message,
    )
    expect(conflict).toContain(
      `Managed service port ${home.port} on 127.0.0.1 is already in use by ${
        process.platform !== "win32" && Bun.which("lsof") ? `PID ${process.pid} (` : "another process"
      }`,
    )
    expect(conflict).toContain("opencode service set port <port>")
    expect(await servers(home)).toEqual([])
    expect(await Bun.file(home.registration).exists()).toBe(false)

    await listener.stop(true)
    await cli(home, "service", "start")
    await settled(home)
    await stopped(home)
  },
  120_000,
)

// ACF: a registration that exists but cannot be read is not absence. Its server may still be running, so no client
// starts or stops one; the server shuts itself down when its own registration stays unreadable and leaves the file,
// because it cannot prove the record is its own. Recovery is the operator's: once no server runs for the home, delete
// the file (README, Troubleshooting). Upstream treats the damaged file as absent and starts a replacement.
serviceTest(
  "a damaged registration starts nothing until the operator removes it, and a crash then gets one replacement",
  async () => {
    await using home = await serviceHome()
    await ensure(home)
    const original = await settled(home)

    // The original server rereads its registration every 5 s and shuts down at the first read that fails.
    await fs.writeFile(home.registration, "{")
    await exited(home, original.pid, 30_000)
    expect(await servers(home)).toEqual([])
    expect(await fs.readFile(home.registration, "utf8")).toBe("{")

    // A start waits for the registration to become readable instead of starting a competitor. Upstream's client
    // recruits at once, so a bounded window of samples catches it; the command is still waiting at the end.
    const start = Bun.spawn([process.execPath, "--no-env-file", "--no-install", home.entry, "service", "start"], {
      env: home.env,
      windowsHide: true,
      stdout: "ignore",
      stderr: "ignore",
    })
    // ACF: CP-ocp-115. Bind the waiting CLI to its creation and its durable fixture witness before stopping it.
    const birth = await readBirth(start.pid, home.env.SystemRoot)
    if (!birth || birth.parent !== process.pid || !namesEntry(birth, home.entry))
      throw new Error("Waiting CLI creation witness unavailable")
    await until(async () => (await witnesses(home)).find(({ record, server }) => !server && sameBirth(birth, record)))
    expect(await sampled(home, 8_000)).toEqual([])
    expect({ exitCode: start.exitCode, signalCode: start.signalCode }).toEqual({ exitCode: null, signalCode: null })
    if (!(await force(home, birth, "waiting-start"))) throw new Error("Exact waiting CLI could not be stopped")
    await start.exited
    expect(await fs.readFile(home.registration, "utf8")).toBe("{")

    // A stop refuses at once and names the file.
    const refused = await cli(home, "service", "stop").then(
      () => undefined,
      (error: Error) => error.message,
    )
    expect(refused).toContain(home.registration)
    expect(refused).toContain("could not be read")
    expect(await fs.readFile(home.registration, "utf8")).toBe("{")

    // The documented recovery: no server runs for this home, so the file is deleted and a start begins one.
    expect(await servers(home)).toEqual([])
    await fs.rm(home.registration)
    await cli(home, "service", "start")
    const recovered = await steady(home)
    expect(recovered.id).not.toBe(original.id)

    // Control: a readable registration whose server crashed gets exactly one replacement.
    const left = await fs.readFile(home.registration, "utf8")
    if (!(await crash(home, recovered.pid))) throw new Error("Exact recovered server could not be crashed")
    await exited(home, recovered.pid)
    expect(await fs.readFile(home.registration, "utf8")).toBe(left)
    await cli(home, "service", "start")
    const replacement = await steady(home)
    expect(replacement.id).not.toBe(recovered.id)
    expect(replacement.pid).not.toBe(recovered.pid)
    await stopped(home)
  },
  120_000,
)

serviceTest(
  "a server that fails to boot reports the failure without respawning",
  async () => {
    await using home = await serviceHome({ failBoot: true })

    await expect(cli(home, "service", "start")).rejects.toThrow("Background service failed to start")

    // A slow first boot can let a second startup attempt begin; it loses the port and exits.
    const info = await until(() => snapshot(home).then((state) => state.info))
    await observe(home, (state) => state.servers.length === 1 && state.servers[0] === info.pid)
    await stopped(home)
  },
  120_000,
)

// ACF: CP-ocp-115. A basename/port is not stop authority, even when it looks like this fixture's entry.
serviceTest(
  "a matching foreign process is neither counted nor signalled by the fixture",
  async () => {
    await using home = await serviceHome()
    const foreign = path.join(home.root, "Foreign", path.basename(home.entry))
    await fs.mkdir(path.dirname(foreign))
    await fs.writeFile(foreign, "for await (const _ of Bun.stdin.stream()) {}\n")
    const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", foreign, "serve", "--service"], {
      env: home.env,
      windowsHide: true,
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
    })
    try {
      const witness = await until(() => readBirth(child.pid, home.env.SystemRoot))
      expect(namesEntry(witness, foreign)).toBe(true)
      expect(namesEntry(witness, home.entry)).toBe(false)
      await ensure(home)
      await settled(home)
      expect(await servers(home)).not.toContain(child.pid)
      expect(await crash(home, child.pid)).toBe(false)
      await stopped(home)
      expect(sameIncarnation(witness, await readBirth(child.pid, home.env.SystemRoot))).toBe(true)
    } finally {
      child.stdin.end()
      expect(await child.exited).toBe(0)
    }
  },
  120_000,
)

// ACF: CP-ocp-115. The witness also needs a confusable positive, not just an absent field.
serviceTest(
  "the real ensure client cannot merge ambient runner variables into its contender",
  async () => {
    await using home = await serviceHome()
    const saved = process.env[fixtureSentinel]
    process.env[fixtureSentinel] = fixtureValue
    try {
      expect(process.env[fixtureSentinel]).toBe(fixtureValue)
      await ensure(home)
      const registered = await settled(home)
      const actual = (await processes(home)).find((item) => item.record.pid === registered.pid)
      const [client, ...extraClients] = (await witnesses(home)).filter(
        (item) => item.record.parent === process.pid && !item.server,
      )
      expect(extraClients).toHaveLength(0)
      expect(client?.sentinel).toBe(false)
      expect(actual?.record.parent).toBe(client?.record.pid)
      expect(actual?.sentinel).toBe(false)

      const control = Bun.spawn([process.execPath, "--no-env-file", "--no-install", home.entry, "fixture-sentinel"], {
        env: { ...home.env, [fixtureSentinel]: fixtureValue },
        windowsHide: true,
        stdout: "ignore",
        stderr: "inherit",
      })
      expect(await control.exited).toBe(0)
      expect((await witnesses(home)).find((item) => item.record.pid === control.pid)?.sentinel).toBe(true)
      await stopped(home)
    } finally {
      if (saved === undefined) delete process.env[fixtureSentinel]
      else process.env[fixtureSentinel] = saved
    }
  },
  120_000,
)

type Home = Awaited<ReturnType<typeof serviceHome>>
type Snapshot = Awaited<ReturnType<typeof snapshot>>
type Witness = { record: Birth; server: boolean; sentinel: boolean }

async function serviceHome(options: { readonly failBoot?: boolean } = {}) {
  // Bun resolves symlinks in the entry path, so process command lines carry the real directory.
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "opencode-service-lifecycle-")))
  const port = await availablePort()
  const witnesses = path.join(root, "witnesses")
  await fs.mkdir(path.join(root, "config"), { recursive: true })
  await fs.mkdir(path.join(root, "tmp"))
  await fs.mkdir(witnesses)
  await fs.writeFile(path.join(root, "config", "service-local.json"), JSON.stringify({ hostname: "127.0.0.1", port }))
  // A directory where the database file belongs makes boot fail after the server registers.
  if (options.failBoot) await fs.mkdir(path.join(root, "database"))
  // Native `selfCommand()` respawns this unique fixture entry. Only its own successful birth observation nominates a PID.
  const support = path.join(import.meta.dir, "fixture/owned-process.ts")
  const client = path.join(import.meta.dir, "fixture/managed-ensure.ts")
  const homeEntry = path.join(root, "opencode.ts")
  const oldEntry = path.join(root, "old-opencode.ts")
  const boot = (script: string, old: boolean) => `
    import { readBirth } from ${JSON.stringify(support)}
    import { rename, writeFile } from "node:fs/promises"
    import path from "node:path"
    const record = await readBirth(process.pid, process.env.SystemRoot)
    if (!record) throw new Error("Fixture child birth unavailable")
    const server = ${old} || (process.argv.includes("serve") && process.argv.includes("--service"))
    const name = path.join(${JSON.stringify(witnesses)}, process.pid + "-" + record.born)
    const sentinel = process.env[${JSON.stringify(fixtureSentinel)}] === ${JSON.stringify(fixtureValue)}
    await writeFile(name + ".pending", JSON.stringify({ record, server, sentinel }), { flag: "wx", mode: 0o600 })
    await rename(name + ".pending", name + ".json")
    const action = process.argv[2]
    if (!${old} && action === "fixture-ensure") {
      const { managedEnsure } = await import(${JSON.stringify(client)})
      await managedEnsure(import.meta.path, process.argv[3])
    } else if (${old} || action !== "fixture-sentinel") await import(${JSON.stringify(script)})
  `
  await fs.writeFile(homeEntry, boot(entry, false))
  await fs.writeFile(oldEntry, boot(path.join(import.meta.dir, "fixture/old-protocol-service.ts"), true))
  const env = managedFixtureEnv(
    root,
    path.join(root, "config"),
    options.failBoot ? path.join(root, "database") : undefined,
  )
  const home = {
    root,
    port,
    entry: homeEntry,
    oldEntry,
    witnesses,
    registration: path.join(root, "state", "opencode", "service-local.json"),
    env,
    async [Symbol.asyncDispose]() {
      // Only a failed case leaves processes behind: servers, or CLI commands that could still spawn one.
      // Make the service's own shutdown path run first. Refuse to touch an unproved current registration.
      const state = await snapshot(home)
      if (state.info && state.servers.includes(state.info.pid)) await fs.unlink(home.registration)
      await until(async () => ((await processes(home)).length === 0 ? true : undefined), 6_000).catch(() => undefined)
      for (const { record } of await processes(home)) {
        if (!(await force(home, record, "cleanup"))) throw new Error("Fixture process exit not established")
        await exited(home, record.pid)
      }
      if (process.env.OPENCODE_CP115_RETAIN !== "1") await fs.rm(root, { recursive: true, force: true })
    },
  }
  return home
}

async function cli(home: Home, ...args: string[]) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", home.entry, ...args], {
    env: home.env,
    windowsHide: true,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (code !== 0) throw new Error(`opencode ${args.join(" ")} exited ${code}: ${stderr.trim()}`)
  return stdout.trim()
}

function ensure(home: Home, version?: string) {
  return cli(home, "fixture-ensure", ...(version === undefined ? [] : [version]))
}

/** One live server, registered and ready with the expected version on the configured port. */
async function settled(home: Home, version = OPENCODE_VERSION) {
  const state = await observe(home, (state) => isSettled(home, state, version))
  if (state.info === undefined) throw new Error("Settled service has no registration")
  return state.info
}

/** Settled, and still the same server after its registration self-check has run. */
async function steady(home: Home) {
  const info = await settled(home)
  await Bun.sleep(5_500)
  const state = await snapshot(home)
  expect({ settled: isSettled(home, state, OPENCODE_VERSION), id: state.info?.id }).toEqual({
    settled: true,
    id: info.id,
  })
  return info
}

function isSettled(home: Home, state: Snapshot, version: string) {
  return (
    state.info !== undefined &&
    state.info.version === version &&
    new URL(state.info.url).port === String(home.port) &&
    state.answer?.pid === state.info.pid &&
    state.servers.length === 1 &&
    state.servers[0] === state.info.pid
  )
}

async function observe(home: Home, accept: (state: Snapshot) => boolean) {
  const deadline = Date.now() + 30_000
  while (true) {
    const state = await snapshot(home)
    if (accept(state)) return state
    if (Date.now() >= deadline) throw new Error(`Service did not settle: ${JSON.stringify(state)}`)
    await Bun.sleep(100)
  }
}

async function until<A>(read: () => Promise<A | undefined>, timeout = 30_000) {
  const deadline = Date.now() + timeout
  while (true) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition")
    await Bun.sleep(50)
  }
}

/** Stopping leaves no server, no state files, and nothing accepting connections on the port. */
async function stopped(home: Home) {
  const current = await snapshot(home)
  if (!current.info || !current.servers.includes(current.info.pid))
    throw new Error("Registration does not name a fixture witness")
  await Effect.runPromise(Service.stop({ file: home.registration }).pipe(Effect.provide(NodeFileSystem.layer)))
  // Allow the OS a moment to reap exited processes; `stop` itself waits for the owner to exit.
  await until(async () => ((await servers(home)).length === 0 ? true : undefined), 2_000).catch(() => undefined)
  expect(await servers(home)).toEqual([])
  expect(await fs.readdir(path.dirname(home.registration)).catch(() => [])).toEqual([])
  // ACF: binding the port again proves nothing on Windows, where any process may take a freed ephemeral port for an
  // outgoing connection (.opencode/skills/unit-tests, "Windows-only failures"); the connection must be refused. Bun
  // 1.4.2 names a refused fetch `ConnectionRefused`, 1.4.4 `ECONNREFUSED`.
  const outcome = await fetch(`http://127.0.0.1:${home.port}/api/info`, { signal: AbortSignal.timeout(2_000) }).then(
    (response) => `listening (${response.status})`,
    (error: { readonly code?: string }) => error.code,
  )
  if (outcome === undefined) throw new Error("Loopback stop probe supplied no error code")
  expect(["ConnectionRefused", "ECONNREFUSED"]).toContain(outcome)
}

async function snapshot(home: Home) {
  const candidates = await servers(home)
  const record = await Bun.file(home.registration)
    .json()
    .then(Schema.decodeUnknownPromise(Service.Info))
    .catch(() => undefined)
  const info = record?.url === `http://127.0.0.1:${home.port}` && candidates.includes(record.pid) ? record : undefined
  const answer =
    info === undefined
      ? undefined
      : await fetch(new URL("/api/info", info.url), {
          headers: Service.headers({
            url: info.url,
            auth:
              info.password === undefined
                ? undefined
                : { type: "basic", username: "opencode", password: info.password },
          }),
          signal: AbortSignal.timeout(1_000),
        })
          // Starting, stopping, and failed servers also report their PID, with a non-200 status.
          .then((response) => (response.ok ? (response.json() as Promise<{ readonly pid?: number }>) : undefined))
          .catch(() => undefined)
  return { info, answer, servers: candidates }
}

/** Every live `serve --service` process started through this home's entry. */
async function servers(home: Home) {
  return (await processes(home)).filter((item) => item.server).map((item) => item.record.pid)
}

/**
 * The `serve --service` processes of this home seen in samples taken over the window, from the first sample that
 * finds one; empty when none does. A process that starts and exits between two samples is not seen.
 */
async function sampled(home: Home, window: number) {
  const deadline = Date.now() + window
  while (Date.now() < deadline) {
    const found = await servers(home)
    if (found.length > 0) return found
    await Bun.sleep(100)
  }
  return []
}

async function witnesses(home: Home) {
  const names = (await fs.readdir(home.witnesses)).filter((name) => !/^\d+-\d+\.pending$/.test(name))
  return Promise.all(
    names.map(async (name) => {
      const match = /^(\d+)-(\d+)\.json$/.exec(name)
      if (!match) throw new Error("Unrecognized fixture witness")
      const item = JSON.parse(await fs.readFile(path.join(home.witnesses, name), "utf8")) as Witness
      if (
        item.record.pid !== Number(match[1]) ||
        item.record.born !== match[2] ||
        ![home.entry, home.oldEntry].some((entry) => namesEntry(item.record, entry))
      )
        throw new Error("Fixture witness does not name a created entry")
      return item
    }),
  )
}

/** Read only this home's launcher-written birth records; a failed listing/check throws, never masquerades as empty. */
async function processes(home: Home) {
  const live = await Promise.all(
    (await witnesses(home)).map(async (item) =>
      sameIncarnation(item.record, await readBirth(item.record.pid, home.env.SystemRoot)) ? item : undefined,
    ),
  )
  return live.filter((item) => item !== undefined)
}

async function exited(home: Home, pid: number, timeout = 10_000) {
  await until(async () => ((await processes(home)).some((item) => item.record.pid === pid) ? undefined : true), timeout)
}

async function force(home: Home, record: Birth, reason: "waiting-start" | "readable-crash" | "cleanup") {
  const sent = await crashIncarnation(record, [home.entry, home.oldEntry], home.env.SystemRoot)
  if (sent && process.env.OPENCODE_CP115_RETAIN === "1")
    await fs.appendFile(
      path.join(home.root, "forced.jsonl"),
      `${JSON.stringify({ reason, pid: record.pid, born: record.born })}\n`,
    )
  return sent
}

async function crash(home: Home, pid: number) {
  const child = (await processes(home)).find((item) => item.server && item.record.pid === pid)
  return child ? force(home, child.record, "readable-crash") : false
}

async function availablePort() {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = server.port
  await server.stop(true)
  if (port === undefined) throw new Error("Server did not bind a port")
  return port
}
