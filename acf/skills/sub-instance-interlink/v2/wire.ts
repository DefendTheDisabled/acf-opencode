// Native ACF wire contract; source launches separately verify the checkout containing this driver.
export type Bag = Record<string, unknown>
export type Model = { providerID: string; id: string; variant?: string }
export type Failure = { type: string; message: string; [key: string]: unknown }
export type Time = { created: number; completed?: number; streamed?: number }
export type Tool = {
  type: "tool"; id: string; name: string; executed?: boolean; time: Time & { ran?: number }
  state: { status: "streaming" | "running" | "completed" | "error"; input: string | Bag;
    metadata?: Bag; content?: Part[]; error?: Failure }
}
export type Part = Tool | { type: "text" | "reasoning"; text: string }
type Base = { id: string; metadata?: Bag; time: Time }
export type Assistant = Base & { type: "assistant"; agent: string; model: Model; content: Part[];
  finish?: "stop" | "length" | "tool-calls" | "content-filter" | "error" | "unknown";
  error?: Failure; retry?: Bag; tokens?: { output: number; reasoning: number } }
export type Synthetic = Base & { type: "synthetic"; text: string; description?: string }
export type User = Base & { type: "user"; text: string }
export type Other = Base & { type: "system" | "skill" | "shell" | "compaction" | "agent-switched" |
  "model-switched" | "location-switched"; [key: string]: unknown }
export type Idle = Base & { type: "idle"; outcome: "succeeded" | "failed" | "interrupted"; error?: Failure }
export type Message = Assistant | Synthetic | User | Other | Idle
export type Inbox = { id: string; sessionID: string; type: "user" | "synthetic" | "compaction" | "move";
  payload: Bag; delivery: "steer" | "queue"; time: { created: number } }
export type Session = { id: string; parentID?: string; agent?: string; model?: Model; revert?: { messageID: string };
  location: { directory: string }; metadata?: Bag; [key: string]: unknown }
export type Page<T> = { data: T[]; cursor: { previous?: string; next?: string } }
export const record = (value: unknown): Bag | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Bag : undefined
export class ContractError extends Error {}
export function demand(ok: unknown, message: string): asserts ok {
  if (!ok) throw new ContractError(message)
}
export const stable = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => {
  const object = record(item)
  return object ? Object.fromEntries(Object.keys(object).sort().map((key) => [key, object[key]])) : item
}) ?? "undefined"
export const sid = (value: unknown): value is string => typeof value === "string" && value.startsWith("ses")
export const mid = (value: unknown): value is string => typeof value === "string" && value.startsWith("msg_")
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)
function time(value: unknown): void {
  const item = record(value)
  demand(item && finite(item.created), "invalid native message time")
  for (const key of ["completed", "streamed", "ran"]) demand(item[key] === undefined || finite(item[key]), "invalid native time")
}
function failure(value: unknown): void {
  const item = record(value)
  demand(item && typeof item.type === "string" && typeof item.message === "string", "invalid native error")
}
export function model(value: unknown): Model {
  const item = record(value)
  demand(item && typeof item.providerID === "string" && item.providerID && typeof item.id === "string" && item.id,
    "invalid native model (requires providerID/id)")
  demand(item.variant === undefined || typeof item.variant === "string", "invalid native variant")
  return item as Model
}
function part(value: unknown): void {
  const item = record(value)
  demand(item, "invalid native assistant content")
  if (item.type === "text" || item.type === "reasoning") {
    demand(typeof item.text === "string", "invalid native text content")
    return
  }
  const state = record(item.state)
  demand(item.type === "tool" && typeof item.id === "string" && typeof item.name === "string" && state,
    "invalid native tool content")
  time(item.time)
  demand(["streaming", "running", "completed", "error"].includes(String(state.status)), "invalid native tool status")
  demand(state.status === "streaming" ? typeof state.input === "string" : record(state.input), "invalid native tool input")
  demand(state.metadata === undefined || record(state.metadata), "invalid native tool metadata")
  if (state.status === "running") demand(record(state.metadata), "missing native running metadata")
  if (state.status === "completed") demand(Array.isArray(state.content) && state.content.length > 0, "invalid native tool result")
  if (state.status === "error") failure(state.error)
}
const TYPES = new Set(["user", "synthetic", "system", "skill", "shell", "assistant", "compaction", "idle",
  "agent-switched", "model-switched", "location-switched"])
export function message(value: unknown): Message {
  const item = record(value)
  demand(item && mid(item.id) && TYPES.has(String(item.type)), "invalid native message shape")
  time(item.time)
  demand(item.metadata === undefined || record(item.metadata), "invalid native message metadata")
  if (["user", "synthetic", "system", "skill"].includes(String(item.type))) demand(typeof item.text === "string", "missing native text")
  if (item.type === "assistant") {
    demand(typeof item.agent === "string" && Array.isArray(item.content), "invalid native assistant")
    model(item.model)
    item.content.forEach(part)
    demand(item.finish === undefined || ["stop", "length", "tool-calls", "content-filter", "error", "unknown"].includes(String(item.finish)), "invalid native finish")
    if (item.error !== undefined) failure(item.error)
  }
  if (item.type === "idle") demand(["succeeded", "failed", "interrupted"].includes(String(item.outcome)), "invalid native idle")
  return item as Message
}
export function inbox(value: unknown, sessionID: string): Inbox {
  const item = record(value)
  demand(item && mid(item.id) && item.sessionID === sessionID && record(item.payload), "invalid/wrong-session native inbox row")
  demand(["user", "synthetic", "compaction", "move"].includes(String(item.type)) && ["steer", "queue"].includes(String(item.delivery)), "invalid native inbox type/delivery")
  time(item.time)
  if (item.type === "user" || item.type === "synthetic") demand(typeof (item.payload as Bag).text === "string", "invalid native inbox payload")
  return item as Inbox
}
export function session(value: unknown, expected?: string): Session {
  const item = record(value)
  const location = record(item?.location)
  demand(item && sid(item.id) && (expected === undefined || item.id === expected) && typeof location?.directory === "string", "invalid/wrong native session")
  if (item.model !== undefined) model(item.model)
  demand(item.agent === undefined || typeof item.agent === "string", "invalid native session agent")
  demand(item.metadata === undefined || record(item.metadata), "invalid native session metadata")
  demand(item.parentID === undefined || sid(item.parentID), "invalid native session parent")
  demand(item.revert === undefined || mid(record(item.revert)?.messageID), "invalid native staged undo")
  return item as Session
}
export function data(value: unknown): unknown {
  const item = record(value)
  demand(item && Object.hasOwn(item, "data"), "missing native raw HTTP data wrapper")
  return item.data
}
export function page<T>(value: unknown, decode: (value: unknown) => T): Page<T> {
  const item = record(value)
  const cursor = record(item?.cursor)
  demand(item && Array.isArray(item.data) && cursor, "invalid native HTTP page")
  // An empty native page serializes absent cursors as null on the wire; normalize null to absent.
  for (const key of ["previous", "next"]) demand(cursor[key] == null || (typeof cursor[key] === "string" && cursor[key]), "invalid native cursor")
  demand(item.data.length === 0 || (cursor.previous && cursor.next), "nonempty native page lacks cursors")
  return { data: item.data.map((value) => decode(value)), cursor: Object.fromEntries(["previous", "next"].flatMap((key) =>
    typeof cursor[key] === "string" ? [[key, cursor[key]]] : [])) as Page<T>["cursor"] }
}

// One native /api/info shape for ready client reads and authenticated boot-identity reads alike.
export type Info = { version: string; pid: number; urls: string[]; paths: { tmp: string } }
export function infoShape(value: unknown, message: string): Info {
  const item = record(value)
  demand(item && typeof item.version === "string" && Number.isInteger(item.pid) && (item.pid as number) >= 0 && Array.isArray(item.urls) &&
    item.urls.every((url) => typeof url === "string") && typeof record(item.paths)?.tmp === "string", message)
  return item as Info
}
export class HttpError extends Error {
  constructor(readonly status: number | undefined, readonly operation: string) {
    // Never echo server error bodies, URLs containing secrets, fetch errors or headers.
    super(status === undefined ? `native HTTP transport failed (${operation})` : `native HTTP ${status} (${operation})`)
  }
}
export type Fetcher = (url: string, init: RequestInit) => Promise<Response>
// CP-ocp-104 §2.1 / schema/acf-origin.ts:64. A cooperative route/claim, never a verified native sender.
// Mirror CLAIM_LIMIT=256 UTF-16 units on a code-point boundary; percent encoding keeps HTTP values ASCII.
function originHeaders(claimedSender: string | null | undefined): Record<string, string> {
  const headers: Record<string, string> = { "x-acf-client": "interlink-cli" }
  if (typeof claimedSender !== "string" || !claimedSender) return headers
  let claim = ""
  for (const point of claimedSender) {
    if (claim.length + point.length > 256) break
    claim += point
  }
  // A lone surrogate (or other unencodable claim) must not prevent an otherwise valid admission.
  try { if (claim) headers["x-acf-from"] = encodeURIComponent(claim) } catch { /* route without a sender claim */ }
  return headers
}
export class NativeClient {
  #password: string | undefined
  #observation: { reads: number; acknowledged: number; legacy: boolean }
  constructor(readonly url: string, password: string | undefined, readonly directory: string,
    readonly fetcher: Fetcher = fetch, readonly guard: () => Promise<void> = async () => {}, readonly signal?: AbortSignal,
    readonly remaining?: () => number, source?: NativeClient) {
    this.#password = password
    demand(!source || (source.url === url && source.#password === password), "native observation evidence belongs to another service")
    this.#observation = source ? source.#observation : { reads: 0, acknowledged: 0, legacy: false }
  }
  // Actual marked-read replies, not a capability cache or readiness/idle evidence. No probe or loading retry.
  get noLoad(): boolean | null | undefined {
    const sample = this.#observation
    return !sample.reads ? undefined : sample.legacy ? false : sample.acknowledged === sample.reads ? true : null
  }
  async request(method: "GET" | "POST", path: string, options: { query?: Record<string, string | number | undefined>;
    body?: unknown; timeout?: number; claimedSender?: string | null } = {}): Promise<unknown> {
    this.signal?.throwIfAborted()
    await this.guard()
    const url = new URL(path, this.url)
    for (const [key, value] of Object.entries(options.query ?? {})) if (value !== undefined) url.searchParams.set(key, String(value))
    const headers: Record<string, string> = { Accept: "application/json", ...(this.directory ? { "x-opencode-directory": encodeURIComponent(this.directory) } : {}) }
    // Only the server's origin-stamped input ingresses; no reads, selection, creation, waits or lifecycle calls.
    // A synthetic without a supplied caller claim makes no agent-origin claim. Prompt/command keep their existing route.
    if (method === "POST" && /^\/api\/session\/ses[^/]*\/(?:prompt|command)$/.test(url.pathname))
      Object.assign(headers, originHeaders(options.claimedSender))
    // Only these two native v2 seams can load a Location while observing. Database pages and writes stay unchanged.
    const observation = method === "GET" && (path === "/api/agent" || /^\/api\/session\/ses[^/]*$/.test(path))
    if (observation) { headers["x-opencode-no-load"] = "1"; this.#observation.reads++ }
    if (this.#password !== undefined) headers.Authorization = `Basic ${Buffer.from(`opencode:${this.#password}`).toString("base64")}`
    if (options.body !== undefined) headers["Content-Type"] = "application/json"
    const timeout = AbortSignal.timeout(Math.max(1, Math.floor(Math.min(options.timeout ?? 30_000, this.remaining?.() ?? Infinity))))
    // Service URLs are loopback, even when the caller has configured an HTTP_PROXY.
    const init: RequestInit & { proxy: false } = { method, headers, redirect: "error", proxy: false,
      signal: this.signal ? AbortSignal.any([this.signal, timeout]) : timeout,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) }
    const response = await this.fetcher(url.href, init)
      .catch(() => { throw new HttpError(undefined, path) })
    await this.guard()
    this.signal?.throwIfAborted()
    if (observation) {
      if (response.headers.get("x-opencode-no-load") === "1") this.#observation.acknowledged++
      else this.#observation.legacy = true
    }
    if (!response.ok) throw new HttpError(response.status, path)
    if (response.status === 204) return undefined
    demand(response.headers.get("content-type")?.toLowerCase().includes("application/json"), "native HTTP response is not JSON")
    return response.json().catch(() => { throw new HttpError(response.status, "invalid JSON") })
  }
  async info(): Promise<Info> { return infoShape(await this.request("GET", "/api/info"), "not the native v2 info contract") }
  async getSession(id: string): Promise<Session> {
    demand(sid(id), "invalid session ID")
    return session(data(await this.request("GET", `/api/session/${encodeURIComponent(id)}`)), id)
  }
  async getMessage(sessionID: string, id: string): Promise<Message | undefined> {
    demand(sid(sessionID) && mid(id), "invalid exact message identity")
    try {
      const result = message(data(await this.request("GET", `/api/session/${encodeURIComponent(sessionID)}/message/${encodeURIComponent(id)}`)))
      demand(result.id === id, "exact message response returned another ID")
      return result
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return undefined
      throw error
    }
  }
  async messages(sessionID: string, query: { limit?: number; order?: "asc" | "desc"; cursor?: string; type?: string } = {}): Promise<Page<Message>> {
    demand(sid(sessionID) && (!query.cursor || query.order === undefined), "invalid native message query")
    demand(query.limit === undefined || (Number.isInteger(query.limit) && query.limit >= 1 && query.limit <= 200), "native message limit is 1..200")
    return page(await this.request("GET", `/api/session/${encodeURIComponent(sessionID)}/message`, { query }), message)
  }
  async pending(sessionID: string): Promise<Inbox[]> {
    const value = data(await this.request("GET", `/api/session/${encodeURIComponent(sessionID)}/inbox`))
    demand(Array.isArray(value), "invalid native inbox list")
    const result = value.map((row) => inbox(row, sessionID))
    demand(new Set(result.map((row) => row.id)).size === result.length, "duplicate native inbox IDs")
    return result
  }
  async active(timeout?: number): Promise<Record<string, { type: "running" }>> {
    const value = record(data(await this.request("GET", "/api/session/active", { timeout })))
    demand(value && Object.entries(value).every(([key, row]) => sid(key) && record(row)?.type === "running"), "invalid native active map")
    return value as Record<string, { type: "running" }>
  }
  async sessions(query: Record<string, string | number | undefined>): Promise<Page<Session>> {
    return page(await this.request("GET", "/api/session", { query }), session)
  }
  async agents(): Promise<Bag[]> {
    const value = record(await this.request("GET", "/api/agent", { query: { "location[directory]": this.directory } }))
    demand(value && record(value.location)?.directory === this.directory && Array.isArray(value.data), "invalid/wrong-location native agent wrapper")
    return value.data.map((row) => {
      const agent = record(row)
      demand(agent && typeof agent.id === "string" && typeof agent.name === "string", "invalid native agent")
      return agent
    })
  }
  async prompt(sessionID: string, id: string, text: string, delivery: "steer" | "queue" = "steer", claimedSender: string | null = null): Promise<Inbox> {
    return inbox(data(await this.request("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`,
      { body: { id, text, delivery }, timeout: 60_000, claimedSender })), sessionID)
  }
  async wait(sessionID: string, timeout: number): Promise<void> {
    await this.request("POST", `/api/experimental/session/${encodeURIComponent(sessionID)}/wait`, { timeout })
  }
}

export type Transport = Pick<NativeClient, "messages" | "getMessage" | "pending" | "active" | "getSession" | "sessions" | "wait">
export async function confirmAdmission(transport: Pick<NativeClient, "pending" | "getMessage">,
  sessionID: string, messageID: string, type: "user" | "synthetic" = "user"): Promise<{ state: "accepted" | "unknown"; via?: "inbox" | "message"; diagnostic?: string }> {
  // Native AttachedReturn.admitted. Inbox MUST precede exact GET: promotion removes one and inserts the other atomically.
  const pending = await transport.pending(sessionID).catch(() => undefined)
  const found = pending?.find((row) => row.id === messageID)
  if (found) return found.type === type ? { state: "accepted", via: "inbox" } : { state: "unknown", diagnostic: "caller ID has conflicting inbox type" }
  const exact = await transport.getMessage(sessionID, messageID).catch(() => undefined)
  if (exact) return exact.type === type ? { state: "accepted", via: "message" } : { state: "unknown", diagnostic: "caller ID has conflicting delivered type" }
  return { state: "unknown", diagnostic: "no positive admission proof; do not resend" }
}
// CP-ocp-086 §3 #12-#14. Only a transport failure (no response) is retried; every answer, auth/409/malformed included, stops.
const lost = (error: unknown): boolean => error instanceof HttpError && error.status === undefined
export const undo = (info: Session): void => demand(!info.revert, `session ${info.id} has a staged undo: a new prompt would make it permanent. Nothing was sent; its user must finish or clear the undo first.`)
export type Seen = { state: "pending"; delivery: "steer" | "queue"; text: string } | { state: "delivered"; text: string }
// Inbox before the exact message (promotion moves one to the other atomically). A transport failure reads as "unreadable".
export async function locate(client: Pick<NativeClient, "pending" | "getMessage">, sessionID: string, id: string): Promise<Seen | "unreadable" | undefined> {
  try {
    const pending = (await client.pending(sessionID)).find((row) => row.id === id)
    if (pending) { demand(pending.type === "user", "message ID names another kind of input"); return { state: "pending", delivery: pending.delivery, text: String(pending.payload.text) } }
    const row = await client.getMessage(sessionID, id)
    if (row) demand(row.type === "user", "message ID names another kind of message")
    return row?.type === "user" ? { state: "delivered", text: row.text } : undefined
  } catch (error) { if (lost(error)) return "unreadable"; throw error }
}
export type Frozen = { id: string; text: string; delivery: "steer" | "queue"; claimedSender?: string | null }
export type Admission = { admission: "accepted"; observed: Seen | "unreadable"; payloadDiffers: boolean; posts: number } | { admission: "unknown"; posts: number; stopped?: string }
// The request is frozen once; every post reuses it. Positive evidence is read before the undo re-check, so an input
// that already landed is reported as landed rather than refused; nothing is re-posted without both checks.
export async function admit(client: NativeClient, sessionID: string, request: Frozen, attempts = 3): Promise<Admission> {
  for (let posts = 1; ; posts++) {
    const row = await client.prompt(sessionID, request.id, request.text, request.delivery, request.claimedSender).catch((error: unknown) => { if (lost(error)) return undefined; throw error })
    if (row) {
      demand(row.id === request.id && row.sessionID === sessionID && row.type === "user", "admission answered with another input")
      const observed = await locate(client, sessionID, request.id).then((value) => value ?? "unreadable", () => "unreadable" as const)
      return { admission: "accepted", observed, payloadDiffers: String(row.payload.text) !== request.text, posts }
    }
    const seen = await locate(client, sessionID, request.id)
    if (seen && seen !== "unreadable") return { admission: "accepted", observed: seen, payloadDiffers: seen.text !== request.text, posts }
    if (posts >= attempts) return { admission: "unknown", posts }
    const fresh = await client.getSession(sessionID).catch((error: unknown) => { if (lost(error)) return undefined; throw error })
    if (!fresh) return { admission: "unknown", posts }
    if (fresh.revert) return { admission: "unknown", posts, stopped: "the session now has a staged undo, so nothing more was posted; an earlier post may have landed" }
  }
}
// Creation is idempotent for a client-chosen session ID: re-post the same body, reading the session back between posts.
export async function createSession(client: NativeClient, body: Bag & { id: string }, attempts = 3): Promise<Session | undefined> {
  for (let posts = 1; ; posts++) {
    const made = await client.request("POST", "/api/session", { body, timeout: 60_000 }).then((value) => session(data(value), body.id),
      (error: unknown) => { if (lost(error)) return undefined; throw error })
    if (made) return made
    const found = await client.getSession(body.id).catch((error: unknown) => {
      if (lost(error) || (error instanceof HttpError && error.status === 404)) return undefined
      throw error
    })
    if (found || posts >= attempts) return found
  }
}
