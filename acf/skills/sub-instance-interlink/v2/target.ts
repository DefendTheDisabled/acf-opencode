// One external-service connection boundary: never ensure, start, stop or rewrite a home here.
import { lstat, readFile, readdir, realpath } from "node:fs/promises"
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { type Fetcher, HttpError, NativeClient, demand, infoShape, record, stable } from "./wire.ts"
import { type LaunchDescription, type ServerLease, type ViewerRootHints, EARLIER_LINUX_SERVICE, TEST_MODE_ENV, TEST_ROOT_ENV, authorityPath, checkoutRoot, currentServer,
  earlierLinuxLaunch, exactPath, exactWithin, homeDirectory, linkedComponent, nativeFile, readHome, sameAuthorityPath, samePath, pathWithin, scratchHome, sampleProcess, viewerRootHints } from "./state.ts"
import { PowerShellPolicyError, windowsProof } from "./windows.ts"
import { linuxListeners } from "./linux.ts"

export type Registration = { id: string; version?: string; url: string; pid: number; password?: string }
export type ProcessIdentity = { pid: number; processStartedAtMs: number; executable: string; commandLine: string; parentPid?: number }
export type ListenerEvidence = { known: boolean; pids: number[] }
export type Platform = { process: (pid: number, signal?: AbortSignal, remaining?: () => number) => Promise<ProcessIdentity | undefined>;
  listeners: (port: number, signal?: AbortSignal, remaining?: () => number) => Promise<ListenerEvidence> }
export type Address = { class: "external-service" | "agent-task"; owner: null; targetKey: string; registrationFile: string; home?: string;
  nativeID: string; instanceId: string; generation: string; url: string; process?: ProcessIdentity; driver?: string; checkoutRoot?: string;
  limits: string[] }
const hash = (value: string): string => createHash("sha256").update(value).digest("hex")
export { exactPath as sameRegistrationSpelling }
export function endpoint(value: string): URL {
  const url = (() => { try { return new URL(value) } catch { throw new Error("invalid loopback service endpoint") } })()
  // Match revalidated ISC registration: a parsed numeric IPv4 hostname already has four valid octets.
  const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(url.hostname)
  demand(url.protocol === "http:" && loopback &&
    !url.username && !url.password && !url.search && !url.hash && url.pathname === "/", "service endpoint must be credential-free loopback HTTP")
  return url
}
function testRegistrationPath(path: string): void {
  if (process.env[TEST_MODE_ENV] === "1") demand(process.env[TEST_ROOT_ENV] && pathWithin(process.env[TEST_ROOT_ENV]!, path),
    "TEST SAFETY: registration must be below the explicitly marked test root")
}
async function testResolvedRegistration(path: string): Promise<void> {
  if (process.env[TEST_MODE_ENV] === "1") demand(exactWithin(await authorityPath(process.env[TEST_ROOT_ENV]!), path),
    "TEST SAFETY: resolved registration is outside the explicitly marked test root")
}
export async function readRegistration(path: string): Promise<Registration> {
  demand(isAbsolute(path), "explicit absolute --service-file required")
  testRegistrationPath(path)
  path = await authorityPath(path)
  await testResolvedRegistration(path)
  demand(await lstat(path).then((item) => item.isFile() && !item.isSymbolicLink(), () => false), "native registration missing, unreadable or not a regular file")
  const item = await readFile(path, "utf8").then((text) => record(JSON.parse(text)))
    .catch(() => { throw new Error("native registration unavailable or undecodable; no server will be started") })
  demand(item && typeof item.id === "string" && item.id.trim() && Number.isSafeInteger(item.pid) && (item.pid as number) > 0 &&
    typeof item.url === "string" && (item.version === undefined || typeof item.version === "string") &&
    (item.password === undefined || typeof item.password === "string"), "native registration has no verified incarnation/endpoint")
  endpoint(item.url)
  return { id: item.id, pid: item.pid as number, url: item.url,
    ...(item.version === undefined ? {} : { version: item.version as string }),
    ...(item.password === undefined ? {} : { password: item.password as string }) }
}
export const unknownListeners: ListenerEvidence = { known: false, pids: [] }
export function listenerEvidence(value: unknown): ListenerEvidence {
  const pids = record(value)?.pids
  return !Array.isArray(pids) || !pids.every((pid) => Number.isSafeInteger(pid) && pid > 0) ? unknownListeners :
    { known: true, pids: [...new Set(pids as number[])].sort((a, b) => a - b) }
}
export const unavailable = <T>(fallback: T) => (error: unknown): T => {
  if (error instanceof PowerShellPolicyError) throw error
  return fallback
}
export const platformFor = (launch?: LaunchDescription): Platform => ({
  process: async (pid, signal, remaining) => {
    if (process.platform !== "win32" && process.platform !== "linux") return undefined
    const found = await sampleProcess(pid, launch?.powershell, signal, remaining)
    return found.present ? found.identity : undefined
  },
  listeners: async (port, signal, remaining) => {
    if (process.platform === "linux" && launch?.linux) return linuxListeners(port, launch.linux.ss, signal, remaining)
    if (process.platform !== "win32") return unknownListeners
    return listenerEvidence(await windowsProof("listeners", { port }, launch?.powershell, signal, remaining).catch(unavailable(undefined)))
  },
})
export const platform = platformFor() // Windows viewer helpers only; owned services use their recorded launch.

async function homeAuthority(file: string) {
  const parent = dirname(file), home = dirname(dirname(parent))
  if (!samePath(parent, dirname(nativeFile(home)))) return undefined
  const authority = homeDirectory(home)
  const type = await lstat(authority).catch((error: unknown) => {
    if (record(error)?.code === "ENOENT") return undefined
    throw new Error("owned authority presence unresolved; no external fallback")
  })
  return type && { home, authority, type } // Positive absence, regardless of the caller's configured scratch parent.
}
export async function homeBinding(file: string): Promise<{ home: string; lease: ServerLease } | undefined> {
  const reserved = await homeAuthority(file)
  if (!reserved) return undefined
  const { home, authority, type } = reserved
  demand(type.isDirectory() && !type.isSymbolicLink() && await sameAuthorityPath(file, nativeFile(home)),
    "reserved home authority or selected registration conflicts; no external fallback")
  await authorityPath(authority)
  const declared = await scratchHome(home)
  const state = await readHome(declared.home), lease = state && currentServer(state)
  demand(!lease || !earlierLinuxLaunch(lease.launch), EARLIER_LINUX_SERVICE)
  demand(state && await sameAuthorityPath(state.database, declared.database) && lease && lease.nativeID && lease.child && lease.runner,
    "partial/conflicting Interlink home binding; no caller-local ledger fallback")
  return { home: declared.home, lease }
}
export class ProbeUnavailable extends Error {}
// Native /api/info is authenticated even during boot (503/500 with the SAME shape). This is not readiness.
export async function bootInfo(registration: Registration, directory: string, fetcher: Fetcher = fetch): Promise<{ pid: number; version: string; ready: boolean }> {
  const headers: Record<string, string> = { Accept: "application/json", "x-opencode-directory": encodeURIComponent(directory) }
  if (registration.password !== undefined) headers.Authorization = `Basic ${Buffer.from(`opencode:${registration.password}`).toString("base64")}`
  // A registered loopback service must not send its credentials through the caller's environment proxy.
  const init: RequestInit & { proxy: false } = { method: "GET", headers, redirect: "error", proxy: false, signal: AbortSignal.timeout(5_000) }
  const response = await fetcher(new URL("/api/info", registration.url).href, init)
    .catch(() => { throw new ProbeUnavailable("authenticated boot info unavailable") })
  demand([200, 500, 503].includes(response.status) && response.headers.get("content-type")?.includes("application/json"), "authenticated boot info contract refused")
  const value = infoShape(await response.json().catch(() => undefined), "not native boot info/PID; no binding")
  demand(value.pid === registration.pid, "not native boot info/PID; no binding")
  return { pid: registration.pid, version: value.version, ready: response.status === 200 }
}
export class Target {
  #registration: Registration
  readonly client: NativeClient
  private constructor(readonly address: Address, registration: Registration, readonly directory: string, readonly registrationLocation: string,
    private readonly probes: Platform, fetcher?: Fetcher, private readonly stopping = false, signal?: AbortSignal, remaining?: () => number,
    source?: NativeClient, readonly launch?: LaunchDescription) {
    this.#registration = registration
    this.client = new NativeClient(address.url, registration.password, directory, fetcher,
      () => this.checkRegistration(), signal, remaining, source)
  }
  static async connect(file: string, directory: string, options: { instanceId?: string; generation?: string;
    probes?: Platform; fetcher?: Fetcher; ownedHome?: boolean; stopping?: boolean; signal?: AbortSignal; remaining?: () => number;
    expectedLocation?: string } = {}): Promise<Target> {
    demand(isAbsolute(file), "absolute --service-file required")
    demand(!(options.probes || options.fetcher) || process.env[TEST_MODE_ENV] === "1", "injected target evidence/HTTP is test-only")
    testRegistrationPath(file)
    const down = "this home's service is not running (no registration). Interlink never starts one; the launcher does"
    const silent = (url: string) => `no answer from this home's service at ${url}: it may be busy or restarting, so try again in a minute; ` +
      "if it keeps failing, it may have stopped (Interlink never starts one; the launcher does)"
    const inspectError = (error: unknown): never => {
      throw new Error(record(error)?.code === "ENOENT" ? down : "native registration unreadable; service status unknown")
    }
    // Resolve only the containing folders. A service writes through a linked state folder, but never through a link at the file.
    const parent = dirname(file), actualParent = await realpath(parent).catch(inspectError)
    const selectedLeaf = join(actualParent, basename(file))
    testRegistrationPath(selectedLeaf)
    await testResolvedRegistration(selectedLeaf)
    const leaf = await lstat(selectedLeaf).catch(inspectError)
    demand(!leaf.isSymbolicLink(), `native registration file is a link to another file: ${file}`)
    // Ordinary Windows case spellings (including drive-letter case) are not redirects. Inspect the user's path.
    const alias = await linkedComponent(parent).catch(inspectError)
    const location = await realpath(selectedLeaf).catch(inspectError)
    demand(exactPath(dirname(location), actualParent) && samePath(location, selectedLeaf) &&
      exactPath(await realpath(parent).catch(inspectError), actualParent), "native registration path changed during selection; nothing sent")
    testRegistrationPath(location)
    await testResolvedRegistration(location)
    demand(options.expectedLocation === undefined || exactPath(location, options.expectedLocation), "own-home registration folder changed during selection; nothing sent")
    if (alias) {
      const [named, resolved] = await Promise.all([homeAuthority(file), homeAuthority(location)])
      demand(!options.ownedHome && !named && !resolved,
        "linked registration folders are only supported for external homes; select the marked scratch home's original canonical registration")
    }
    const binding = alias ? undefined : await homeBinding(location)
    const registration = await readRegistration(location) // The file and all resolved ancestors must still be unredirected at the read.
    demand(!options.ownedHome || binding, "owned-home invocation has no exact Interlink binding")
    if (binding) demand(binding.lease.nativeID === registration.id && binding.lease.child!.pid === registration.pid &&
      Number(endpoint(registration.url).port) === binding.lease.port, "native registration conflicts with owned home generation")
    const probes = options.probes ?? platformFor(binding?.lease.launch)
    options.signal?.throwIfAborted()
    const identity = binding ? await probes.process(registration.pid, options.signal, options.remaining).catch(unavailable(undefined)) : undefined
    if (binding) demand(identity && identity.pid === registration.pid, "native service process identity unknown")
    demand(!registration.password || !identity?.commandLine.includes(registration.password), "connection credential unexpectedly appears in process argv; refusing disclosure")
    // Preserve the supplied name in receipts, but a later alias retarget cannot reuse an existing viewer mark.
    const targetKey = hash(alias ? JSON.stringify([resolve(file), location]) : location)
    if (binding) demand(stable(identity) === stable(binding.lease.child), "bound native child PID/start/command changed")
    const address: Address = { class: options.ownedHome ? "agent-task" : "external-service", owner: null, targetKey, registrationFile: file,
      ...(binding ? { home: binding.home, driver: binding.lease.launch.driver, checkoutRoot: checkoutRoot(binding.lease.build) } : {}), nativeID: registration.id,
      instanceId: binding?.lease.instanceId ?? `inst_${targetKey}`, generation: binding?.lease.generation ?? registration.id,
      url: endpoint(registration.url).origin, ...(identity ? { process: Object.freeze({ ...identity }) } : {}),
      limits: [options.ownedHome ? "Owned marked scratch; lifecycle still requires exact authority and acceptance" : "HTTP client only; no server lifecycle authority", "version local is not a loaded-build/DB attestation",
        binding ? "process/listener evidence is sampled, not an OS sandbox" : "authenticated home client; no process/listener or database attestation"] }
    if (binding && (options.instanceId !== undefined || options.generation !== undefined)) demand(options.instanceId === address.instanceId &&
      options.generation === address.generation, "service generation changed: rediscover with instance-address, then collect by session and message; do not resend")
    const target = new Target(Object.freeze(address), registration, directory, location, probes, options.fetcher, options.stopping, options.signal, options.remaining, undefined, binding?.lease.launch)
    await target.verify().catch((error: unknown) => { throw !binding && error instanceof HttpError && error.status === undefined ? new Error(silent(address.url)) : error })
    return target
  }
  at(directory: string): Target {
    return new Target(this.address, this.#registration, directory, this.registrationLocation, this.probes, this.client.fetcher, this.stopping, this.client.signal, this.client.remaining, this.client, this.launch)
  }
  async checkRegistration(): Promise<void> {
    if (!this.address.home) return // A named external home's successor serves the same DB; this client doesn't pin its incarnation.
    demand(stable(await readRegistration(this.registrationLocation)) === stable(this.#registration),
      "native registration changed: this scratch generation was replaced; rediscover with instance-address, then collect by session and message; do not resend")
    await this.assertAdmission()
  }
  async assertAdmission(): Promise<void> {
    if (!this.address.home) return
    const binding = await homeBinding(this.registrationLocation)
    demand(binding && binding.lease.generation === this.address.generation && binding.lease.nativeID === this.address.nativeID &&
      (binding.lease.state === "listening" || (this.stopping && ["starting", "stopping"].includes(binding.lease.state))), "this scratch generation is retiring or was replaced: nothing more is sent to it; rediscover with instance-address; do not resend")
  }
  async verify(): Promise<void> {
    await this.checkRegistration()
    if (!this.address.home) {
      const info = await this.client.info()
      demand(info.pid === this.#registration.pid && (this.#registration.version === undefined || info.version === this.#registration.version),
        "authenticated info differs from the native home registration")
      return
    }
    demand(this.address.process, "owned scratch requires process identity")
    this.client.signal?.throwIfAborted()
    const identity = await this.probes.process(this.address.process.pid, this.client.signal, this.client.remaining).catch(unavailable(undefined))
    if (!identity) throw new ProbeUnavailable("native PID/start/command probe unavailable; identity not established")
    demand(stable(identity) === stable(this.address.process), "native PID/start/command identity changed")
    const listeners = await this.probes.listeners(Number(endpoint(this.address.url).port || 80), this.client.signal, this.client.remaining).catch(unavailable(unknownListeners))
    if (!listeners.known) throw new ProbeUnavailable("native listener probe unavailable")
    demand(listeners.pids.length === 1 && listeners.pids[0] === this.address.process.pid, "native sole-listener proof conflicting")
    const info = this.stopping ? await bootInfo(this.#registration, this.directory, this.client.fetcher) : await this.client.info()
    demand(info.pid === this.address.process.pid, "authenticated info does not bind the registered PID")
    demand(this.#registration.version === undefined || info.version === this.#registration.version,
      "authenticated info differs from the declared registration version; not a loaded-build attestation")
    await this.checkRegistration()
  }
  async viewerHints(): Promise<ViewerRootHints> {
    if (!this.address.home) return {}
    await this.verify()
    const binding = await homeBinding(this.registrationLocation)
    demand(binding && binding.lease.state === "listening" && binding.lease.generation === this.address.generation &&
      binding.lease.instanceId === this.address.instanceId && binding.lease.nativeID === this.address.nativeID,
    "owned viewer generation changed; refresh status before attaching")
    return viewerRootHints(binding.lease.controlRoot, binding.lease.launch.scratchRoot, this.registrationLocation)
  }
  async ledgerDirectory(root: string): Promise<string> {
    if (!this.address.home && !exactPath(this.address.registrationFile, this.registrationLocation)) demand(!await homeAuthority(this.address.registrationFile),
      "owned authority appeared at the selected registration path; no external ledger fallback")
    const binding = await homeBinding(this.registrationLocation)
    demand(!this.address.home || (binding && exactPath(binding.home, this.address.home) && binding.lease.generation === this.address.generation), "home ledger generation changed")
    demand(!binding || this.address.home, "home authority appeared since target verification; no external ledger fallback")
    return binding ? homeDirectory(binding.home) : join(resolve(root), "targets", this.address.targetKey)
  }
}
// One state base and one candidate. Never try another registration after a refusal.
export async function ownTarget(env: NodeJS.ProcessEnv = process.env, options: { probes?: Platform; fetcher?: Fetcher; signal?: AbortSignal } = {}): Promise<Target> {
  const recipe = "Your own v2 home was not found: this command is not running inside your turn on a v2 home (a v1 caller, or a background command after your turn ended). Name the home with --service-file; every receipt prints it"
  const caller = env.OPENCODE_SESSION_ID
  demand(caller && /^ses_[A-Za-z0-9_]+$/.test(caller), recipe)
  const parent = env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  demand(isAbsolute(parent), "relative XDG_STATE_HOME refused; name the home with --service-file")
  const dir = join(parent, "opencode")
  testRegistrationPath(dir)
  const unreadable = () => new Error("own-home registration directory unreadable; name the home with --service-file")
  const location = await realpath(dir).catch((error: unknown) => {
    if (record(error)?.code === "ENOENT") return undefined
    throw unreadable()
  })
  if (location) { testRegistrationPath(location); await testResolvedRegistration(location) }
  const names = location ? await readdir(location, { withFileTypes: true }).catch((error: unknown) => {
    if (record(error)?.code === "ENOENT") return []
    throw unreadable()
  }) : []
  const candidates = names.filter((entry) => /^service(?:-[A-Za-z0-9_.-]+)?\.json$/.test(process.platform === "win32" ? entry.name.toLowerCase() : entry.name))
  demand(candidates.length > 0, "this home's service is not running (no registration); name the home with --service-file")
  demand(location && candidates.length === 1, "own-home registration ambiguous; name the original home registration with --service-file")
  const file = join(dir, candidates[0]!.name)
  const target = await Target.connect(file, "", { ...options, expectedLocation: join(location, candidates[0]!.name) }).catch((error: unknown) => { throw new Error(`${error instanceof Error ? error.message : "home unavailable"}. ` +
    `Looked for your own v2 home at ${file}; outside your turn on a v2 home, name the home with --service-file (every receipt prints it)`) })
  demand(Object.hasOwn(await target.client.active(), caller), recipe)
  return target
}
