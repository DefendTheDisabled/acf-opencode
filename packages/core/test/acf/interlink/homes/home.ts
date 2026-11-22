// Controller-side only. The ordinary lane invokes the prepared native CLI, not a server import.
import { randomBytes, randomUUID } from "node:crypto"
import { appendFile, mkdir, open, readFile, unlink } from "node:fs/promises"
import path from "node:path"
import { type Birth, namesEntry, readBirth, sameBirth } from "../../../../../cli/test/fixture/owned-process"
import { beneath, canonical, entry, homeEnv, homeRoots, object, type Roots, type Run, writeNew } from "./manifest"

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

async function newHome(run: Run, name: string, port: number, config: unknown): Promise<Home> {
  const roots = homeRoots(run.root, name)
  await mkdir(roots.home, { mode: 0o700 })
  for (const folder of [roots.data, roots.state, roots.config, roots.cache, roots.project, roots.tmp, roots.work])
    await mkdir(folder, { recursive: true, mode: 0o700 })
  const { ServiceConfig } = await import("../../../../../cli/src/services/service-config")
  const filename = ServiceConfig.filename(run.channel)
  const password = randomBytes(32).toString("base64url")
  const serviceConfig = path.join(roots.config, filename)
  const configuration = path.join(roots.config, "opencode.json")
  await writeNew(serviceConfig, { hostname: "127.0.0.1", port, password, env: { OPENCODE_DB: roots.database } })
  await writeNew(configuration, config)
  return Object.freeze({
    name,
    roots: Object.freeze(roots),
    env: Object.freeze(homeEnv(run, roots)),
    origin: `http://127.0.0.1:${port}`,
    port,
    password,
    registration: path.join(roots.state, filename),
    serviceConfig,
    configuration,
    reference: path.join(roots.state, "interlink-peer.json"),
  })
}

export async function verifyHome(run: Run, home: Home) {
  if ((await canonical(run.root, "folder")) !== run.root) throw new Error("Run root moved")
  for (const dir of Object.values(home.roots).filter((item) => item !== home.roots.database)) {
    if (!beneath(run.root, dir) || (await canonical(dir, "folder")) !== dir)
      throw new Error("Home tuple escaped or changed")
  }
  const db = await entry(home.roots.database)
  if (db) await canonical(home.roots.database, "file")
  for (const file of [home.serviceConfig, home.configuration]) await canonical(file, "file")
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

export function cliArgv(run: Run, script: string, args: readonly string[]) {
  const cli = path.join(run.build, "packages", "cli")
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

export function helperArgs(run: Run, home: Home, action: "enroll" | "retire" | "inspect", grant?: string) {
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
    run.channel,
    ...(action === "retire" ? ["--grant", grant!] : []),
  ]
}

export async function until<T>(read: () => Promise<T | undefined>, ms: number, description: string): Promise<T> {
  const deadline = performance.now() + ms
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (performance.now() >= deadline) throw new Error(`Timed out: ${description}`)
    await Bun.sleep(80)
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
  birth?: Birth
  birthFailure?: "unavailable" | "mismatch"
  binding?: Registration
}

export class Homes {
  #homes = new Set<Home>()
  #children: Owned[] = []
  constructor(readonly run: Run) {}

  async create(name: string, port: number, config: unknown) {
    if (![this.run.ports.a, this.run.ports.b].includes(port) || [...this.#homes].some((home) => home.port === port))
      throw new Error("Home port must be an unassigned port from the manifest")
    const home = await newHome(this.run, name, port, config)
    this.#homes.add(home)
    return home
  }

  // The caller needn't collect passwords piecemeal or guess which homes ever started.
  passwords() {
    return [...this.#homes].map((home) => ({ kind: "text" as const, bytes: home.password }))
  }

  async #spawn(
    home: Home,
    argv: string[],
    expectedEntry: string,
    options: { readonly ipc?: (message: unknown, process: Bun.Subprocess) => void } = {},
  ) {
    if (!this.#homes.has(home)) throw new Error("Home was not created by this controller")
    await verifyHome(this.run, home)
    if (argv[0] !== this.run.bun || !argv.includes(expectedEntry) || !beneath(this.run.build, expectedEntry))
      throw new Error("Spawn does not name the exact prepared entry and runtime")
    await canonical(expectedEntry, "file")
    const stem = path.join(this.run.privateDir, `${home.name}-${randomUUID()}`)
    const log = { stdout: `${stem}.stdout`, stderr: `${stem}.stderr` }
    const stdout = await open(log.stdout, "wx", 0o600)
    try {
      const stderr = await open(log.stderr, "wx", 0o600)
      try {
        const child = Bun.spawn(argv, {
          env: { ...home.env },
          cwd: home.roots.project,
          stdin: "ignore",
          stdout: stdout.fd,
          stderr: stderr.fd,
          ...(options.ipc ? { ipc: options.ipc } : {}),
        })
        const owned: Owned = { process: child, home, log }
        this.#children.push(owned)
        const birth = await readBirth(child.pid, this.run.systemRoot).catch(() => undefined)
        if (!birth) owned.birthFailure = "unavailable"
        else if (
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
          expectedEntry,
          argv,
          roots: home.roots,
          origin: home.origin,
        })
        return owned
      } finally {
        await stderr.close()
      }
    } finally {
      await stdout.close()
    }
  }

  async start(
    home: Home,
    launch?: {
      readonly argv: string[]
      readonly entry: string
      readonly ipc?: (message: unknown, process: Bun.Subprocess) => void
    },
  ) {
    // This does not adopt a registration, even when it is in a fixture. A case must establish its own stopped/restart state.
    if (!this.#homes.has(home)) throw new Error("Home was not created by this controller")
    if (this.#children.some((child) => child.home === home && alive(child)) || (await entry(home.registration)))
      throw new Error("No fresh managed launch: a child or exact registration remains")
    await available(home.port)
    const script = "src/index.ts"
    const child = await this.#spawn(
      home,
      launch?.argv ?? cliArgv(this.run, script, ["serve", "--service"]),
      launch?.entry ?? path.join(this.run.build, "packages", "cli", script),
      launch,
    )
    child.binding = await until(
      async () => {
        if (!alive(child)) throw new Error("Managed child exited before readiness; see private logs")
        if (!child.birth) throw new Error(`Managed child's creation witness ${child.birthFailure ?? "unavailable"}`)
        const seen = await readRegistration(home.registration)
        if (seen === undefined) return
        if (!matchesRegistration(seen, child.process.pid, home.origin, home.password))
          throw new Error("Registration is not from the created child")
        const response = await request(home, "/api/info").catch(() => undefined)
        if (!response?.ok) return
        const info = object(await response.json())
        const locations = object(info.paths)
        if (
          info.pid !== child.process.pid ||
          !Array.isArray(info.urls) ||
          !info.urls.includes(home.origin) ||
          path.relative(path.join(home.roots.tmp, "opencode"), String(locations.tmp)) !== ""
        )
          throw new Error("Authenticated native ready check selected a different fixture")
        if (!sameBirth(child.birth, await readBirth(child.process.pid, this.run.systemRoot)))
          throw new Error("Birth changed before native ready")
        await canonical(home.roots.database, "file")
        return seen
      },
      45_000,
      "created child registration and authenticated readiness",
    )
    return child
  }

  async helper(
    home: Home,
    argv: string[],
    expected: string,
    ipc?: (message: unknown, process: Bun.Subprocess) => void,
  ) {
    if (!this.#homes.has(home)) throw new Error("Home was not created by this controller")
    if (this.#children.some((child) => child.home === home && alive(child)) || (await entry(home.registration)))
      throw new Error("Stopped-home action refused: target not proved stopped")
    const child = await this.#spawn(home, argv, expected, { ipc })
    const code = await deadline(child.process.exited, 40_000)
    if (code === undefined) throw new Error("Stopped-home helper did not exit within its bound")
    return { code, stdout: await Bun.file(child.log.stdout).text(), stderr: await Bun.file(child.log.stderr).text() }
  }

  async stop(child: Owned, mode: "graceful" | "crash" = "graceful") {
    if (!this.#children.includes(child)) throw new Error("Refused: child is not a creation of this controller")
    if (!alive(child)) return
    const confirm = async () => {
      if (!child.birth) throw new Error(`Refused: creation witness ${child.birthFailure ?? "unavailable"}`)
      const current = await readBirth(child.process.pid, this.run.systemRoot)
      if (!current) throw new Error("Refused: fresh birth query unavailable")
      if (!sameBirth(child.birth, current) || !(await runToken(current, this.run.id)))
        throw new Error("Refused: fresh witness differs from creation")
    }
    await confirm()
    const binding = child.binding
    const seen = mode === "graceful" && binding ? await readRegistration(child.home.registration) : undefined
    if (binding && matchesRegistration(seen, binding.pid, binding.url, child.home.password) && seen.id === binding.id) {
      // The native registration watcher initiates shutdown. Do not use CLIENT's fallback PID signal path.
      await unlink(child.home.registration)
      if ((await deadline(child.process.exited, 12_000)) !== undefined) return
    }
    if (mode === "graceful" && process.platform !== "win32") {
      await confirm()
      child.process.kill("SIGTERM")
      if ((await deadline(child.process.exited, 8_000)) !== undefined) return
    }
    if (!alive(child)) return
    await confirm()
    child.process.kill("SIGKILL") // creation-bound Bun subprocess handle, never process.kill(pid)
    await appendFile(
      path.join(this.run.privateDir, "forced.jsonl"),
      `${JSON.stringify({ pid: child.process.pid, mode })}\n`,
    )
    if ((await deadline(child.process.exited, 8_000)) === undefined) throw new Error("Owned child exit not established")
    if (mode === "graceful") throw new Error("Graceful teardown failed; child exited after forced termination")
  }

  async close() {
    const unresolved: { pid: number; reason: string }[] = []
    for (const child of this.#children.toReversed()) {
      await this.stop(child).catch((error: Error) => {
        child.process.unref()
        unresolved.push({ pid: child.process.pid, reason: error.message })
      })
    }
    for (const home of new Set(this.#children.map((child) => child.home))) {
      if (await entry(home.registration))
        unresolved.push({ pid: 0, reason: `Registration retained: ${home.registration}` })
      await available(home.port).catch(() =>
        unresolved.push({ pid: 0, reason: `Loopback port ${home.port} not released` }),
      )
    }
    await writeNew(path.join(this.run.privateDir, "cleanup.json"), {
      scope: "Direct child exit, home port and registration; vault/descendants need case evidence",
      unresolved,
    })
    return unresolved
  }
}

async function runToken(birth: Birth, id: string) {
  if (process.platform !== "linux") return true
  const env = await readFile(`/proc/${birth.pid}/environ`, "utf8").catch(() => "")
  return env.split("\0").includes(`OPENCODE_FIXTURE_RUN=${id}`) && sameBirth(birth, await readBirth(birth.pid))
}

function alive(child: Owned) {
  return child.process.exitCode === null && child.process.signalCode === null
}

async function readRegistration(file: string): Promise<unknown> {
  if (!(await entry(file))) return
  await canonical(file, "file")
  return JSON.parse(await readFile(file, "utf8"))
}

export function request(home: Home, endpoint: `/${string}`, init: RequestInit = {}) {
  const url = new URL(endpoint, home.origin)
  if (url.origin !== home.origin) throw new Error("Request escaped the exact fixture origin")
  const headers = new Headers(init.headers)
  headers.set("authorization", `Basic ${Buffer.from(`opencode:${home.password}`).toString("base64")}`)
  return fetch(url, { ...init, headers, redirect: "error", signal: init.signal ?? AbortSignal.timeout(3_000) })
}
