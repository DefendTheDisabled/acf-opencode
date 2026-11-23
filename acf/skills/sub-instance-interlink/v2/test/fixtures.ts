// Source-derived fixtures, NOT runtime receipts. Every oracle scenario is decoded by the real pinned schema.
// Shapes: schema/session-message.ts, session-inbox.ts, session.ts; handler cursor encoding at server/handlers/message.ts.
import { type Assistant, type Bag, type Inbox, type Message, type Session, type Synthetic, type Tool,
  type Transport, message, record, session } from "../wire.ts"
import { type Facts, type Snapshot } from "../collector.ts"
import { mkdir, readFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path"
import { type Build, type LaunchDescription, DRIVER, SCRATCH_ROOT_ENV, STATE_ROOT_ENV, TEST_MODE_ENV, TEST_ROOT_ENV,
  ensureStateRoot, noRedirect } from "../state.ts"
import { linuxHost } from "../linux.ts"
import { checkNativeBun } from "../source.ts"

// A parent allocates and labels this root. An unset/relative value must not turn into cwd or a real home.
export const TEST_ROOT = process.env[TEST_ROOT_ENV] ?? ""
if (!isAbsolute(TEST_ROOT)) throw new Error(`${TEST_ROOT_ENV} must name an absolute parent-owned marked fixture root`)
// Distinct processes cannot plant configuration into each other's project; basename stays source-shaped.
export const PROJECT = join(TEST_ROOT, "projects", randomUUID(), "project")
const ACTIVE_SCOPE = Symbol.for("acf.interlink.source-test.active-fixture-scope")
const active = globalThis as unknown as Record<symbol, string | undefined>
const checkout = resolve(dirname(DRIVER), "..", "..", "..")

/** Isolate each test file's public control/scratch namespaces; always restore its caller's environment. */
export function fixtureScope(name: string) {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error("invalid fixture suite name")
  const root = join(TEST_ROOT, "suites", `${name}-${randomUUID()}`)
  const scratch = join(root, "scratch"), control = join(root, "control")
  const values = { [TEST_MODE_ENV]: "1", [TEST_ROOT_ENV]: TEST_ROOT, [STATE_ROOT_ENV]: control, [SCRATCH_ROOT_ENV]: scratch }
  const ambient = ["OPENCODE_WORK_DIR", "OPENCODE_SYSTEM_TMPDIR", "OPENCODE_SESSION_ID"]
  let previous: Record<string, string | undefined> | undefined
  const restore = () => {
    if (!previous) return
    for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value
    previous = undefined
    if (active[ACTIVE_SCOPE] === root) delete active[ACTIVE_SCOPE]
  }
  return { root, scratch, control, restore, async setup() {
    if (previous) throw new Error("fixture suite already active")
    const owner = process.env.OPENCODE_INTERLINK_V2_TEST_OWNER
    await noRedirect(TEST_ROOT)
    await noRedirect(join(TEST_ROOT, "test-root-owner.json"))
    const marker = record(JSON.parse(await readFile(join(TEST_ROOT, "test-root-owner.json"), "utf8")))
    if (!owner || marker?.owner_session !== owner || !marker.purpose || !marker.retention)
      throw new Error("marked fixture root owner, purpose and retention must match the parent")
    const manifest = record(JSON.parse(await readFile(join(checkout, "package.json"), "utf8").catch(() => {
      throw new Error("Run the shipped tests inside the fork checkout containing this skill and its root package.json")
    })))
    checkNativeBun(manifest?.packageManager, process.versions.bun, true)
    if (active[ACTIVE_SCOPE]) throw new Error("fixture suites share process.env; run test files serially or in separate processes")
    active[ACTIVE_SCOPE] = root
    previous = Object.fromEntries([...Object.keys(values), ...ambient].map((key) => [key, process.env[key]]))
    for (const key of ambient) delete process.env[key]
    Object.assign(process.env, values)
    try {
      await noRedirect(scratch)
      await noRedirect(PROJECT)
      await mkdir(scratch, { recursive: true, mode: 0o700 })
      await mkdir(PROJECT, { recursive: true, mode: 0o700 })
      await ensureStateRoot()
    } catch (error) { restore(); throw error }
  } }
}

/** Schema-valid placeholders, never executables or a private checkout. DRIVER remains the actual P entry. */
export function fixtureBuild(): Build {
  const packageDir = join(checkout, "packages", "cli")
  return { packageDir, entry: join(packageDir, "src", "index.ts"),
    preload: join(checkout, "node_modules", "@opentui", "solid", "scripts", "preload.js"), commit: "b".repeat(40) }
}
export function fixtureLaunch(scratch: string): LaunchDescription {
  const tools = join(TEST_ROOT, "fixture-tools")
  const win = process.platform === "win32"
  const bun = join(tools, win ? "bun.exe" : "bun")
  const git = join(tools, win ? "git.exe" : "git")
  const powershell = win ? join(tools, "powershell.exe") : ""
  const ss = process.platform === "linux" ? Bun.which("ss") : null
  if (process.platform === "linux" && !ss) throw new Error("Linux source-test prerequisite: executable ss on PATH")
  const linux = ss ? linuxHost(ss) : undefined // Real host identity is checked even with injected lifecycle effects.
  return { version: 1, driver: DRIVER, bun, bunVersion: Bun.version, git, powershell,
    path: [tools].join(delimiter), scratchRoot: scratch, ...(linux ? { linux } : {}) }
}
export const ROOT = "ses_fixture_root"
export const CHILD = "ses_fixture_child"
export const MODEL = { providerID: "fixture", id: "fixture-model", variant: "default" }
export const user = (id = "msg_U1", stamp = 100): Message => message({ type: "user", id, text: id, time: { created: stamp } })
export const synthetic = (id: string, metadata?: Bag, stamp = 200): Synthetic => message({ type: "synthetic", id,
  text: "source-derived synthetic fixture", ...(metadata ? { metadata } : {}), time: { created: stamp } }) as Synthetic
// Core 1a9f native rows.ts:206–243,449–481 and send.ts:71–79. Generic schema metadata also decodes on 8b36.
export function nativeInput(id: string, kind: string, options: { task?: string; sender?: string; parent?: string; passive?: boolean; stamp?: number } = {}): Synthetic {
  const at = options.stamp ?? 200, peer = options.sender ?? "ses_native_peer"
  const task = options.task ?? (kind === "task" ? id : undefined)
  const relation = { kind, ...(task === undefined ? {} : { task }) }
  const identity = { sessionID: peer, projectID: "fixture-project", agentID: "principal-opus",
    ...(options.parent === undefined ? {} : { parentID: options.parent }),
    profile: { state: "unknown", reason: "selection-unavailable" },
    served: { state: "known", model: MODEL, assistantMessageID: "msg_peer_issuer" }, scope: "attempt" }
  return synthetic(id, { source: "interlink", acf: {
    origin: { kind: kind === "notice" ? "system" : "agent", channel: "interlink", at, relation: { ...relation },
      ...(kind === "notice" ? {} : { sender: { sessionID: peer, identity } }) }, interlink: { ...relation } },
    ...(options.passive ? { stored_notice: { producer: "interlink", key: id, kind: "event" } } : {}) }, at)
}
// Core91da lifecycle.ts:421–466 / rows.ts:461–490. Only the first group ID is metadata; the rest are display text.
export function nativeFailure(id: string, options: { tasks?: string[]; messages?: string[]; passive?: boolean; stamp?: number } = {}): Synthetic {
  const tasks = options.tasks ?? [], messages = options.messages ?? [], first = tasks[0] ?? messages[0]
  if (first === undefined) throw new Error("A source-derived failure notice needs a group input")
  const notice = nativeInput(id, "notice", { task: first, passive: options.passive, stamp: options.stamp })
  return message({ ...notice, description: "Interlink: failed", text: `[Interlink notice]\nA turn of session ses_native_peer ended with an error: "503 fixture outage". ${
    tasks.length ? `Your tasks ${tasks.join(", ")} stay open with it. ` : ""}${messages.length ? `Your messages ${messages.join(", ")} reached that turn or are waiting for it.` : ""}` }) as Synthetic
}
// Actual completed interlink tool receipt, plugin.ts:303–334; it does not create subagent/command debt.
export function nativeTask(id = "msg_native_owned_task", options: { kind?: string; task?: string; stamp?: number; running?: boolean; error?: boolean; metadata?: Bag } = {}): Tool {
  const kind = options.kind ?? "task", at = options.stamp ?? 130
  const input = { kind, sessionID: "ses_native_peer", prompt: "source-derived native fixture", ...(options.task ? { task: options.task } : {}) }
  const state = options.running ? { status: "running", input, metadata: {} } : options.error
    ? { status: "error", input, error: { type: "tool.execution", message: "Source-derived native refusal" }, metadata: options.metadata ?? {} }
    : { status: "completed", input,
    content: [{ type: "text", text: `Accepted native ${kind}` }], metadata: { title: `Interlink ${kind}`,
      acf_interlink: { sessions: [ROOT, "ses_native_peer"] }, id, kind, recipient: "ses_native_peer",
      ...(options.task ? { task: options.task } : {}), ...options.metadata } }
  return { type: "tool", id: `call_${id}`, name: "interlink", state,
    time: { created: at, ...(options.running ? {} : { completed: at + 10 }) } } as Tool
}
export const assistant = (id: string, options: { finish?: Assistant["finish"] | null; content?: Assistant["content"];
  completed?: number | null; error?: Assistant["error"]; stamp?: number; retry?: Bag } = {}): Assistant => message({
    id, type: "assistant", agent: "fixture-agent", model: MODEL, content: options.content ?? [{ type: "text", text: `Reply ${id}` }],
    ...(options.finish === null ? {} : { finish: options.finish ?? "stop" }), ...(options.error ? { error: options.error } : {}),
    ...(options.retry ? { retry: options.retry } : {}), time: { created: options.stamp ?? 300,
      ...(options.completed === null ? {} : { completed: options.completed ?? 400 }) },
  }) as Assistant
export const idle = (id = "msg_idle", outcome: "succeeded" | "failed" | "interrupted" = "succeeded"): Message =>
  message({ id, type: "idle", outcome, time: { created: 500 } })
export function tool(options: { id?: string; child?: string | null; notification?: string | null;
  receipt?: "started" | "released" | "joined-async" | "joined-sync" | null; input?: Bag;
  status?: "streaming" | "running" | "completed" | "error"; nested?: "running" | "completed"; error?: Assistant["error"] } = {}): Tool {
  const status = options.status ?? "completed"
  const receipt = options.receipt === undefined ? status === "completed" && options.nested !== "completed" ? "started" : undefined : options.receipt ?? undefined
  const joined = receipt === "joined-async" || receipt === "joined-sync"
  const child = options.child === undefined ? status === "completed" ? CHILD : undefined : options.child ?? undefined
  const notification = options.notification === undefined ? status === "completed" && !joined && (receipt === "started" || receipt === "released") ? "msg_notice" : undefined : options.notification ?? undefined
  const metadata = { ...(child ? { sessionID: child } : {}), ...(status === "completed" ? { status: options.nested ?? "running" } : {}),
    ...(notification ? { notificationID: notification } : {}), ...(receipt ? { receipt } : {}) }
  const state = status === "streaming" ? { status, input: "{\"agent\":\"fixture-agent\"}" } :
    { status, input: options.input ?? { agent: "fixture-agent", prompt: "fixture child input", description: "fixture", async: status === "completed" && options.nested !== "completed" && receipt !== "joined-sync" },
      ...(status === "error" ? { error: options.error ?? { type: "aborted", message: "Tool execution interrupted: subagent" } } : {}),
      ...(status === "completed" ? { content: [{ type: "text", text: "source-shaped receipt" }], metadata } :
        status === "running" ? { metadata: {} } : Object.keys(metadata).length ? { metadata } : {}) }
  return { type: "tool", id: options.id ?? "call_launch", name: "subagent", state,
    time: { created: 310, ...(status === "completed" || status === "error" ? { completed: 320 } : {}) } } as Tool
}
export const callback = (id = "msg_notice", options: { child?: string; state?: "completed" | "error" | "cancelled";
  early?: string; passive?: boolean } = {}): Synthetic => synthetic(id, { source: "subagent", childID: options.child ?? CHILD,
  agent: "fixture-agent", state: options.state ?? "completed", ...(options.early ? { reply: options.early } : {}),
  ...(options.passive ? { stored_notice: { producer: "subagent", key: id, kind: "event" } } : {}) })
export function inboxItem(id: string, options: { sessionID?: string; type?: "user" | "synthetic"; metadata?: Bag;
  text?: string } = {}): Inbox {
  return { id, sessionID: options.sessionID ?? ROOT, type: options.type ?? "user", delivery: "steer", time: { created: 100 },
    payload: { text: options.text ?? "fixture input", ...(options.metadata ? { metadata: options.metadata } : {}) } }
}
export const pendingCallback = (id = "msg_notice", options: Parameters<typeof callback>[1] = {}): Inbox => {
  const row = callback(id, { ...options, passive: true })
  return inboxItem(id, { type: "synthetic", metadata: row.metadata, text: row.text })
}
export function sessionInfo(id = ROOT, options: { directory?: string; parentID?: string; callMessage?: string; callID?: string;
  model?: Session["model"]; agent?: string } = {}): Session {
  return session({ id, projectID: "fixture-project", agent: options.agent ?? "fixture-agent", model: options.model ?? MODEL,
    cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: 10, updated: 20 },
    location: { directory: options.directory ?? PROJECT }, ...(options.parentID ? { parentID: options.parentID } : {}),
    ...(options.callMessage ? { metadata: { subagent_call: { messageID: options.callMessage, callID: options.callID ?? "call_launch" } } } : {}) })
}
export function snapshot(rows: Message[], options: { rootID?: string; prefixComplete?: boolean } = {}): Snapshot {
  return { sessionID: ROOT, rootID: options.rootID ?? "msg_U1", messages: rows, complete: true,
    prefixComplete: options.prefixComplete ?? false, pages: 1 }
}
export function facts(options: { child?: Session; inbox?: Inbox[]; active?: Facts["active"]; complete?: boolean } = {}): Facts {
  const child = options.child ?? sessionInfo(CHILD, { parentID: ROOT, callMessage: "msg_launch" })
  return { children: { [child.id]: child }, childrenComplete: options.complete ?? true, inbox: options.inbox ?? [], active: options.active ?? {} }
}
export const cursor = (id: string, direction = "next", order = "desc"): string =>
  Buffer.from(JSON.stringify({ id, order, direction })).toString("base64url")
// schema/session.ts:108–139 and core/session.ts:387–409: filters + time/ID anchor, encoded base64url JSON.
export const sessionCursor = (row: Session, direction = "next"): string => Buffer.from(JSON.stringify({ parentID: ROOT, order: "desc",
  anchor: { id: row.id, time: record(row.time)?.updated ?? 20, direction } })).toString("base64url")
export function memoryTransport(rows: Message[], options: { inbox?: Inbox[]; children?: Session[]; active?: Facts["active"] } = {}) {
  const calls: Array<{ operation: string; query?: unknown; id?: string }> = []
  const state = { rows, inbox: options.inbox ?? [], children: options.children ?? [], active: options.active ?? {},
    missing: new Set<string>(), changeAnchor: undefined as string | undefined, repeat: false,
    mutateAfterInbox: undefined as (() => void) | undefined }
  const transport: Transport = {
    messages: async (_sessionID, query = {}) => {
      calls.push({ operation: "messages", query })
      const decoded = query.cursor ? JSON.parse(Buffer.from(query.cursor, "base64url").toString()) as { id: string; order: string } : undefined
      const order = decoded?.order ?? query.order ?? "desc" // Native cursors carry their order (server/handlers/message.ts).
      const ordered = order === "desc" ? [...state.rows].reverse() : [...state.rows]
      const anchor = decoded ? ordered.findIndex((row) => row.id === decoded.id && !state.missing.has(row.id)) : -1
      const values = decoded && anchor < 0 ? [] : ordered.slice(anchor + 1, anchor + 1 + (query.limit ?? 50))
      return { data: values, cursor: values.length ? { previous: cursor(values[0]!.id, "previous", order),
        next: state.repeat && query.cursor ? query.cursor : cursor(values.at(-1)!.id, "next", order) } : {} }
    },
    getMessage: async (_sessionID, id) => {
      calls.push({ operation: "exact", id })
      if (state.missing.has(id)) return undefined
      const found = state.rows.find((row) => row.id === id)
      return state.changeAnchor === id && found ? { ...found, metadata: { changed: true } } : found
    },
    pending: async () => {
      calls.push({ operation: "inbox" })
      const items = [...state.inbox]
      state.mutateAfterInbox?.()
      return items
    },
    active: async () => { calls.push({ operation: "active" }); return state.active },
    getSession: async (id) => {
      calls.push({ operation: "session", id })
      const child = state.children.find((row) => row.id === id)
      if (child) return child
      if (id === ROOT) return sessionInfo()
      throw new Error("fixture session not found")
    },
    sessions: async (query) => {
      calls.push({ operation: "children", query })
      const anchor = query.cursor ? record(record(JSON.parse(Buffer.from(String(query.cursor), "base64url").toString()))?.anchor) : undefined
      const offset = anchor ? state.children.findIndex((row) => row.id === anchor.id) + 1 : 0
      const data = state.children.slice(offset, offset + Number(query.limit ?? 200))
      return { data, cursor: data.length ? { previous: sessionCursor(data[0]!, "previous"), next: sessionCursor(data.at(-1)!) } : {} }
    },
    wait: async (_sessionID, timeout) => { calls.push({ operation: "wait", query: { timeout } }) },
  }
  return { transport, state, calls }
}
