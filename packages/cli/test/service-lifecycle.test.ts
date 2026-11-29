import { NodeFileSystem } from "@effect/platform-node"
import { Service } from "@opencode/client/effect/service"
import { expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { OPENCODE_VERSION } from "../src/version"
import { isolatedEnv } from "./fixture/environment"

// Real `serve --service` processes driven by the real CLI commands and client. Only behavior that
// needs real processes lives here; the client's lifecycle decisions are covered by fixture tests in
// packages/client/test. Every case ends with exactly one live server, registered and answering on
// the configured port, which a stop removes without leftovers.

const entry = path.join(import.meta.dir, "../src/index.ts")
// ACF: upstream skips these on Windows, where `pgrep` does not exist; `processes()` lists the servers there too.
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
    await exited(before.pid)
    await stopped(home)
  },
  120_000,
)

serviceTest(
  "version-agnostic clients keep an older server until a client requires the new version",
  async () => {
    await using home = await serviceHome()
    const old = Bun.spawn(
      [process.execPath, "--define", 'OPENCODE_VERSION:"2.0.0-old"', home.entry, "serve", "--service"],
      { env: home.env, stdout: "ignore", stderr: "ignore" },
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
    await using old = Bun.spawn(
      [
        process.execPath,
        path.join(import.meta.dir, "fixture/old-protocol-service.ts"),
        home.registration,
        String(home.port),
      ],
      { stdout: "ignore", stderr: "inherit" },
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
    await exited(original.pid, 30_000)
    expect(await servers(home)).toEqual([])
    expect(await fs.readFile(home.registration, "utf8")).toBe("{")

    // A start waits for the registration to become readable instead of starting a competitor. Upstream's client
    // recruits at once, so a bounded window of samples catches it; the command is still waiting at the end.
    await using start = Bun.spawn([process.execPath, home.entry, "service", "start"], {
      env: home.env,
      stdout: "ignore",
      stderr: "ignore",
    })
    expect(await sampled(home, 8_000)).toEqual([])
    expect({ exitCode: start.exitCode, signalCode: start.signalCode }).toEqual({ exitCode: null, signalCode: null })
    start.kill("SIGKILL")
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
    process.kill(recovered.pid, "SIGKILL")
    await exited(recovered.pid)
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

type Home = Awaited<ReturnType<typeof serviceHome>>
type Snapshot = Awaited<ReturnType<typeof snapshot>>

async function serviceHome(options: { readonly failBoot?: boolean } = {}) {
  // Bun resolves symlinks in the entry path, so process command lines carry the real directory.
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "opencode-service-lifecycle-")))
  const port = await availablePort()
  await fs.mkdir(path.join(root, "config"), { recursive: true })
  await fs.writeFile(path.join(root, "config", "service-local.json"), JSON.stringify({ port }))
  // A directory where the database file belongs makes boot fail after the server registers.
  if (options.failBoot) await fs.mkdir(path.join(root, "database"))
  // Servers spawned through this home's entry carry its path, so `servers()` sees only this home.
  const homeEntry = path.join(root, "opencode.ts")
  await fs.writeFile(homeEntry, `import ${JSON.stringify(entry)}\n`)
  // ACF: an explicit config file named by the runner's environment (OPENCODE_CONFIG; set in ACF's agent shells) or a
  // project config above the working folder would reach these servers; empty values keep both out, also where a
  // spawner merges the runner's environment underneath (client service-contender).
  const overrides = {
    OPENCODE_CONFIG: "",
    OPENCODE_DISABLE_PROJECT_CONFIG: "true",
    ...(options.failBoot ? { OPENCODE_DB: path.join(root, "database") } : {}),
  }
  const home = {
    root,
    port,
    entry: homeEntry,
    registration: path.join(root, "state", "opencode", "service-local.json"),
    env: Object.fromEntries(
      Object.entries(isolatedEnv(root, overrides)).filter((entry): entry is [string, string] => entry[1] !== undefined),
    ),
    async [Symbol.asyncDispose]() {
      // Only a failed case leaves processes behind: servers, or CLI commands that could still spawn one.
      const pids = await processes(homeEntry)
      pids.forEach((pid) => signal(pid, "SIGKILL"))
      await Promise.all(pids.map((pid) => exited(pid).catch(() => undefined)))
      await fs.rm(root, { recursive: true, force: true })
    },
  }
  return home
}

async function cli(home: Home, ...args: string[]) {
  const child = Bun.spawn([process.execPath, home.entry, ...args], { env: home.env, stdout: "pipe", stderr: "pipe" })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (code !== 0) throw new Error(`opencode ${args.join(" ")} exited ${code}: ${stderr.trim()}`)
  return stdout.trim()
}

function ensure(home: Home, version?: string) {
  return Effect.runPromise(
    Service.ensure({
      file: home.registration,
      version,
      command: [process.execPath, home.entry, "serve", "--service"],
      env: home.env,
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  )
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
  expect(["ConnectionRefused", "ECONNREFUSED"]).toContain(String(outcome))
}

async function snapshot(home: Home) {
  const info = await Bun.file(home.registration)
    .json()
    .then(Schema.decodeUnknownPromise(Service.Info))
    .catch(() => undefined)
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
  return { info, answer, servers: await servers(home) }
}

/** Every live `serve --service` process started through this home's entry. */
function servers(home: Home) {
  return processes(home.entry, " serve --service")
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

/** Live processes whose command line has this entry followed by `rest`; a failed listing throws instead of finding none. */
async function processes(entry: string, rest = "") {
  // ACF: Windows has no pgrep; there command lines come from CIM, matched as text, with the entry quoted or not (a
  // path with spaces is quoted).
  if (process.platform === "win32") {
    const result = await Bun.$`powershell.exe -NoProfile -NonInteractive -Command ${windowsListing}`
      .env({ ...process.env, LIFECYCLE_PLAIN: entry + rest, LIFECYCLE_QUOTED: `"${entry}"${rest}` })
      .nothrow()
      .quiet()
    if (result.exitCode !== 0) throw new Error(`Listing processes failed: ${result.stderr.toString().trim()}`)
    return pids(result.stdout.toString())
  }
  // pgrep -f takes an extended regular expression; it exits 1 when nothing matches and above 1 on an error.
  const result = await Bun.$`pgrep -f ${(entry + rest).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`.nothrow().quiet()
  if (result.exitCode > 1) throw new Error(`pgrep failed: ${result.stderr.toString().trim()}`)
  return pids(result.stdout.toString())
}

const windowsListing =
  "$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and (" +
  "$_.CommandLine.IndexOf($env:LIFECYCLE_PLAIN, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or " +
  "$_.CommandLine.IndexOf($env:LIFECYCLE_QUOTED, [StringComparison]::OrdinalIgnoreCase) -ge 0) } | " +
  "ForEach-Object { $_.ProcessId }"

function pids(output: string) {
  return output
    .split(/\r?\n/)
    .map(Number)
    .filter((pid) => Number.isInteger(pid) && pid > 0)
}

async function exited(pid: number, timeout = 10_000) {
  const deadline = Date.now() + timeout
  while (signal(pid, 0)) {
    if (Date.now() >= deadline) throw new Error(`Process ${pid} did not exit`)
    await Bun.sleep(25)
  }
}

function signal(pid: number, value: NodeJS.Signals | 0) {
  try {
    process.kill(pid, value)
    return true
  } catch {
    return false
  }
}

async function availablePort() {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = server.port
  await server.stop(true)
  if (port === undefined) throw new Error("Server did not bind a port")
  return port
}
