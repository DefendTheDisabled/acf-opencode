// CP-ocp-073 C2. Ordered native intervals, NOT a v1 parent-chain/supplement adapter.
import { type Assistant, type Bag, type Inbox, type Message, type Part, type Session, type Synthetic,
  type Tool, type Transport, demand, record, sid, stable } from "./wire.ts"

export type Launch = { readonly notificationID?: string; readonly childID?: string }
// The functions through select mirror Core's session/subagent-completion.ts. The native oracle checks parity.
// Production stays independent of Core; the separate oracle test imports and executes the ACTUAL native module.
export function final(message: Message): message is Assistant {
  return message.type === "assistant" && message.time.completed !== undefined && message.error === undefined &&
    message.finish !== undefined && message.finish !== "tool-calls" && message.finish !== "content-filter" &&
    message.finish !== "error" && message.finish !== "length"
}
export function launchOf(part: Part): Launch | undefined {
  if (part.type !== "tool" || part.name !== "subagent" || part.state.status !== "completed") return undefined
  const metadata = record(part.state.metadata)
  if (metadata?.status !== "running") return undefined
  if (metadata.receipt === "joined-async" || metadata.receipt === "joined-sync") return undefined
  return { ...(typeof metadata.notificationID === "string" ? { notificationID: metadata.notificationID } : {}),
    ...(typeof metadata.sessionID === "string" ? { childID: metadata.sessionID } : {}) }
}
export function commandOf(part: Part): Launch | undefined {
  if (part.type !== "tool" || part.name !== "shell" || part.state.status !== "completed") return undefined
  const metadata = record(part.state.metadata)
  if (metadata?.status !== "running" || metadata.attach !== true || typeof metadata.notificationID !== "string") return undefined
  return { notificationID: metadata.notificationID }
}
export function eligibility(messages: readonly Message[], debt: readonly Launch[] = [], recovered: readonly Launch[] = []) {
  const receipts = new Set(messages.flatMap((message) => message.type === "assistant"
    ? message.content.flatMap((part) => (launchOf(part) ?? commandOf(part))?.notificationID ?? []) : []))
  const unseen = (launch: Launch) => launch.notificationID === undefined || !receipts.has(launch.notificationID)
  const pending: Launch[] = debt.filter(unseen)
  const restart = messages.findIndex((message) => message.type === "synthetic" && record(message.metadata)?.notice === "restart")
  const result = new Map<string, boolean>()
  for (const [index, message] of messages.entries()) {
    if (index === restart) pending.push(...recovered.filter(unseen))
    if (message.type === "synthetic") {
      const metadata = record(message.metadata)
      if (metadata?.source !== "shell" && (metadata?.source !== "subagent" || metadata.reply !== undefined)) continue
      const exact = pending.findIndex((launch) => launch.notificationID === message.id)
      const index = exact >= 0 ? exact : metadata?.source === "subagent"
        ? pending.findIndex((launch) => launch.notificationID === undefined && launch.childID === metadata.childID) : -1
      if (index >= 0) pending.splice(index, 1)
      continue
    }
    if (message.type !== "assistant") continue
    if (final(message)) result.set(message.id, pending.length === 0)
    for (const part of message.content) {
      const launch = launchOf(part) ?? commandOf(part)
      if (launch !== undefined) pending.push(launch)
    }
  }
  return result
}
export function select(messages: readonly Message[], debt: readonly Launch[] = [], recovered: readonly Launch[] = []) {
  const answers = eligibility(messages, debt, recovered)
  const finals = messages.filter(final)
  const result = finals.at(-1)
  const earlier = finals.slice(0, -1).filter((message) => answers.get(message.id) === true)
  const answer = result !== undefined && answers.get(result.id) === true
  return { result, earlier, answer }
}
export function unclean(message: Message): message is Assistant {
  return message.type === "assistant" && message.time.completed !== undefined &&
    (message.error !== undefined || message.finish === "content-filter" || message.finish === "error" || message.finish === "length")
}
export function controlling(messages: readonly Message[]): Assistant | undefined {
  const last = messages.findLast((message) => final(message) || unclean(message))
  return last !== undefined && unclean(last) ? last : undefined
}
export const refused = (message: Assistant): boolean => message.finish === "content-filter" || message.error?.type === "provider.content-filter"
export function text(message: Assistant | undefined): string {
  return message?.content.flatMap((part) => part.type === "text" && part.text.trim() ? [part.text] : []).join("\n\n") ?? ""
}
function clip(value: string, max: number, head: number): string {
  const points = Array.from(value)
  return points.length <= max ? value : `${points.slice(0, head).join("")}…[${points.length - max} code points omitted]…${points.slice(points.length - (max - head)).join("")}`
}
export function evidence(message: Assistant): Bag {
  const excerpts = !refused(message)
  const texts = message.content.flatMap((part) => excerpts && part.type === "text" && part.text.length > 0 ? [part.text] : [])
  const reasoning = message.content.findLast((part) => part.type === "reasoning" && part.text.length > 0)
  const tool = message.content.findLast((part) => part.type === "tool")
  const output = tool?.type !== "tool" ? undefined : tool.state.status === "error" ? tool.state.error?.message :
    tool.state.status === "completed" ? tool.state.content?.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n") : undefined
  return { messageID: message.id, ...(message.finish === undefined ? {} : { finish: message.finish }),
    ...(message.error === undefined ? {} : { error: { type: message.error.type, message: clip(message.error.message, 1_024, 768) } }),
    time: { created: message.time.created, ...(message.time.completed === undefined ? {} : { completed: message.time.completed }) },
    ...(message.finish === "length" && message.tokens ? { tokens: { output: message.tokens.output, reasoning: message.tokens.reasoning } } : {}),
    tools: message.content.flatMap((part) => part.type === "tool" ? [{ id: part.id, tool: part.name, status: part.state.status }] : []),
    ...(texts.length ? { text: clip(texts.join("\n\n"), 512, 256) } : {}),
    ...(excerpts && reasoning?.type === "reasoning" ? { reasoning: clip(reasoning.text, 512, 256) } : {}),
    ...(!excerpts || !output ? {} : { tool_output: clip(output, 512, 256) }) }
}
export function failureReport(sessionID: string, cause: string, messages: readonly Message[],
  answers: readonly Assistant[], partial?: Assistant): string {
  const last = messages.findLast((message) => message.type === "assistant")
  const failing = last !== undefined && !final(last) ? last : messages.findLast(unclean)
  return [`Subagent failed (sessionID: ${sessionID}).`, `Cause: ${cause}`,
    ...(failing?.type === "assistant" ? [`Failure evidence: ${JSON.stringify(evidence(failing)).replaceAll("<", "\\u003c")}`] : []),
    ...(answers.length ? ["Earlier answers in this run, not delivered before (oldest first):",
      ...answers.map((message, index) => `${index + 1}. Message ${message.id}:\n${text(message)}`)] : []),
    ...(partial ? ["Earlier work in this run (partial, not the failure above):", clip(text(partial), 2_000, 1_500)] : [])].join("\n")
}

export type Snapshot = { sessionID: string; rootID: string; messages: Message[]; complete: boolean;
  prefixComplete: boolean; diagnostic?: string; pages: number }
export const CHILD_CENSUS_LIMIT = 4096
export type ChildCensus = { parentID: string; limit: number; children: Session[] }
export type NoChildCall = { messageID: string; callID: string }
export type Facts = { children: Record<string, Session>; childrenComplete?: boolean; inbox?: Inbox[];
  active?: Record<string, { type: "running" }>; verifiedCalls?: string[]; childCensus?: ChildCensus }
type LinkNeed = { childID?: string; creatingCall?: string }
class MissingLink extends Error {
  constructor(readonly need: LinkNeed) { super("exact child/creating-call evidence has not yet been read") }
}
type Debt = Launch & { key: string; messageID: string; callID: string; owned: boolean; recovered?: boolean }
export type Proof = { rootID: string; effectiveUserID: string; closureID: string; absorbedBy?: string;
  ownReturnID?: string; callbackIDs: string[]; pendingCallbackIDs: string[]; dispatchMessageIDs: string[];
  messageIDs: string[]; childIDs: string[]; passive?: true; noChildCalls?: NoChildCall[] }
export type Collection = { state: "active" | "unknown" | "terminal" | "terminal-merged" | "terminal-detached";
  outcome?: "succeeded" | "failed" | "interrupted" | "no-integrated-reply"; assistant?: Assistant;
  earlier?: string[]; yieldID?: string; diagnostic?: string; failure?: string; proof?: Proof;
  delegationOutcomes?: Array<{ notificationID: string; childID: string; state: string; pending: boolean }>;
  execution?: { mapKnown: boolean; rootRunning: boolean; linkedChildrenRunning: string[] }; backgroundDirectiveIDs?: string[];
  need?: LinkNeed }
export const terminal = (result: Collection): boolean => result.proof !== undefined && result.state.startsWith("terminal")
const stored = (metadata: unknown): boolean => {
  const marker = record(record(metadata)?.stored_notice)
  return typeof marker?.producer === "string" && marker.producer.length > 0 && typeof marker.key === "string" &&
    marker.key.length > 0 && (marker.kind === "event" || marker.kind === "context")
}
type NativeInput = { kind: "foreign" | "continuation" } | { kind: "unknown"; cause: string; unrecordedLaunch?: true }
const taskID = (value: unknown): value is string => typeof value === "string" && value.startsWith("msg_") && value.length > 4
// Row-3 Core91da: rows.ts:461–490, lifecycle.ts:421–466; completed tool receipts: plugin.ts:303–334.
// Native tasks are causality evidence, NOT subagent/command debt. Only launches inside U's own interval count.
function nativeInputs(rows: readonly Message[], root: number, sessionID: string): Map<string, NativeInput> {
  const result = new Map<string, NativeInput>(), launched = new Set<string>(), sentMessages = new Set<string>()
  let own = true, uncertainLaunch = false
  for (const row of rows.slice(root + 1)) {
    if (row.type === "user") { own = false; continue }
    if (own && row.type === "assistant") for (const part of row.content) {
      if (part.type !== "tool" || part.name !== "interlink") continue
      const receipt = record(part.state.metadata), call = record(part.state.input)
      // CP-ocp-121 C8a: a completed User Task receipt (send or close) describes only a private row, not a peer launch.
      // Raw input.user is not evidence: the peer-only schema can drop it before dispatch while history retains it.
      const userTask = record(receipt?.user_task)
      if (part.state.status === "completed" && taskID(userTask?.id) &&
        (userTask?.action === "sent" || userTask?.action === "closed") && receipt?.kind === undefined &&
        receipt?.id === undefined && receipt?.recipient === undefined && receipt?.acf_interlink === undefined) continue
      // A completed cancel receipt proves no launch, even if the stored input also says kind: "task".
      if (part.state.status === "completed" && receipt?.kind === "cancel") continue
      if (part.state.status === "completed" && receipt?.kind === "task" && taskID(receipt.id)) launched.add(receipt.id)
      else if (call === undefined || call.kind === "task" || receipt?.kind === "task") uncertainLaunch = true
      if (part.state.status === "completed" && receipt?.kind === "message" && taskID(receipt.id)) sentMessages.add(receipt.id)
    }
    if (row.type !== "synthetic") continue
    const metadata = record(row.metadata), acf = record(metadata?.acf), origin = record(acf?.origin)
    if (metadata?.source !== "interlink" && acf?.interlink === undefined && origin?.channel !== "interlink") continue
    const input = record(acf?.interlink), relation = record(origin?.relation), kind = input?.kind, task = input?.task
    const unknown = (cause: string, unrecordedLaunch = false) => {
      result.set(row.id, { kind: "unknown", cause, ...(unrecordedLaunch ? { unrecordedLaunch: true as const } : {}) }); own = false
    }
    if (metadata?.source !== "interlink" || typeof kind !== "string" || !["task", "return", "message", "notice"].includes(kind) ||
      origin?.channel !== "interlink" || relation?.kind !== kind || relation?.task !== task ||
      (task !== undefined && !taskID(task)) || (kind !== "message" && !taskID(task)) || (kind === "task" && task !== row.id)) {
      unknown("unrecognized or conflicting native kind/task metadata"); continue
    }
    if (metadata.stored_notice !== undefined) {
      const marker = record(metadata.stored_notice)
      if (kind === "notice" && stored(metadata) && marker?.producer === "interlink" && marker.key === row.id && marker.kind === "event")
        result.set(row.id, { kind: "continuation" }) // Native passive notice, never new input or an awaited result.
      else unknown("native stored-notice metadata does not match a passive notice")
      continue
    }
    // N CP111: the child flag is only a label. forCall freezes the sender's real parentID in its identity.
    // Like a native child callback, this is the target's own work, including an older/deleted child.
    const sender = record(origin.sender), identity = record(sender?.identity), senderID = sender?.sessionID, parent = identity?.parentID
    if (kind === "message" && task === undefined && parent !== undefined) {
      if (origin.kind !== "agent" || !sid(senderID) || identity?.sessionID !== senderID ||
        identity?.scope !== "attempt" || !sid(parent) || parent === senderID) {
        unknown("unrecognized or conflicting native sender/parent identity"); continue
      }
      if (parent === sessionID) { result.set(row.id, { kind: "continuation" }); continue }
    }
    // A failure notice names the first TASK, else MESSAGE, in a sender group. Its metadata omits the other IDs.
    // A known message reference excludes any open task in that group; it never establishes a continuation tie.
    const excludesTask = kind === "notice" && taskID(task) && sentMessages.has(task)
    if (!excludesTask && kind !== "task" && taskID(task) && launched.has(task)) result.set(row.id, { kind: "continuation" })
    else if (!excludesTask && kind !== "task" && task !== undefined && uncertainLaunch) unknown("an own native launch has no usable recorded task ID", true)
    else if (!excludesTask && kind === "notice" && own && launched.size > 0)
      unknown("native notice group metadata names only one ID and cannot exclude an own launch")
    else { result.set(row.id, { kind: "foreign" }); own = false }
  }
  return result
}
const tools = (message: Message): Tool[] => message.type === "assistant" ? message.content.filter((part): part is Tool => part.type === "tool" && part.name === "subagent") : []
const joined = (tool: Tool): boolean => tool.state.status === "completed" &&
  ["joined-async", "joined-sync"].includes(String(tool.state.metadata?.receipt))
const interrupted = (tool: Tool): boolean => tool.state.status === "error" && tool.state.error?.type === "aborted" &&
  tool.state.error.message.startsWith("Tool execution interrupted: subagent")
function input(tool: Tool): Bag {
  return record(tool.state.input) ?? record(tool.state.metadata?.received_input) ?? {}
}
function foregroundTerminal(tool: Tool, childID: string): boolean {
  if (tool.time.completed === undefined || tool.state.metadata?.receipt !== undefined || tool.state.metadata?.notificationID !== undefined) return false
  if (tool.state.status === "completed") return tool.state.metadata?.status === "completed" && tool.state.metadata.sessionID === childID
  if (tool.state.status !== "error" || tool.state.error?.type !== "tool.execution" || input(tool).async === true || input(tool).background === true) return false
  // Native subagent.ts:299–306 -> toSessionError:70–75 -> ToolStateError. Match a verified child's template,
  // never extract its identity from text. Generic tool errors and aborted crash/promotion calls are NOT this proof.
  const message = tool.state.error.message
  const failed = `Subagent failed (sessionID: ${childID}).`
  const cancelled = `Subagent cancelled (sessionID: ${childID})`
  return message === failed || message.startsWith(`${failed}\n`) || message === cancelled || message.startsWith(`${cancelled}: `)
}
function childOf(sessionID: string, message: Message, tool: Tool, facts: Facts): string {
  const ids = [tool.state.metadata?.sessionID, input(tool).sessionID].filter((value): value is string => typeof value === "string" && value.length > 0)
  demand(new Set(ids).size <= 1, "conflicting child IDs in one subagent call")
  const created = Object.values(facts.children).filter((child) => child.parentID === sessionID &&
    record(child.metadata?.subagent_call)?.messageID === message.id && record(child.metadata?.subagent_call)?.callID === tool.id)
  const call = `${message.id}/${tool.id}`
  if (!ids.length && !facts.childrenComplete && !facts.verifiedCalls?.includes(call)) {
    demand(!facts.childCensus, "atomic child census is capped/incomplete; creating-call uniqueness remains UNKNOWN")
    throw new MissingLink({ creatingCall: call })
  }
  const childID = ids[0] ?? (created.length === 1 ? created[0]!.id : undefined)
  demand(childID, "subagent child identity needs a complete exact creating-call proof")
  const child = facts.children[childID]
  if (!child && ids.length) throw new MissingLink({ childID })
  demand(child?.parentID === sessionID, "subagent child parent is missing/conflicting")
  demand(input(tool).sessionID === childID || created.some((item) => item.id === childID), "subagent child does not match creating call or explicit resume")
  demand(created.length <= 1, "ambiguous duplicate creating-call children")
  return childID
}
function obligation(sessionID: string, message: Message, tool: Tool, facts: Facts, owned: boolean): Debt {
  demand(tool.state.metadata?.notificationID === undefined || (typeof tool.state.metadata.notificationID === "string" &&
    tool.state.metadata.notificationID.startsWith("msg_")), "invalid exact subagent notification identity")
  const launch = launchOf(tool) ?? (interrupted(tool) && typeof tool.state.metadata?.notificationID === "string"
    ? { notificationID: tool.state.metadata.notificationID } : undefined)
  const childID = childOf(sessionID, message, tool, facts)
  return { ...launch, childID, key: launch?.notificationID ?? `${message.id}/${tool.id}`, messageID: message.id, callID: tool.id,
    owned, ...(interrupted(tool) ? { recovered: true } : {}) }
}
function callback(message: Synthetic, pending: Debt[], facts: Facts, sessionID: string,
  settled: Map<string, Debt>): Debt | undefined {
  const metadata = message.metadata
  if (metadata?.source !== "subagent" || metadata.reply !== undefined) return undefined
  const exact = pending.filter((debt) => debt.notificationID === message.id)
  const fallback = pending.filter((debt) => debt.notificationID === undefined && debt.childID === metadata.childID)
  const matches = exact.length ? exact : fallback
  if (matches.length === 0) {
    demand(!settled.has(message.id), "duplicate terminal subagent callback")
    demand(![...settled.values()].some((debt) => debt.notificationID === undefined && debt.childID === metadata.childID),
      "duplicate terminal child-fallback notices")
    return undefined // Unrelated old-child activity is not this input's debt.
  }
  demand(matches.length === 1, matches.some((debt) => debt.recovered)
    ? "indeterminate recovered obligations for the same child; exact generation/receipt evidence is needed" : "ambiguous callback fallback")
  const debt = matches[0]!
  demand(typeof metadata.childID === "string" && debt.childID === metadata.childID &&
    facts.children[metadata.childID]?.parentID === sessionID, "callback child/parent conflicts with original call")
  demand(["completed", "error", "cancelled"].includes(String(metadata.state)), "subagent callback is not terminal")
  const marker = record(metadata.stored_notice)
  if (metadata.stored_notice !== undefined) demand(marker?.producer === "subagent" && marker.key === message.id &&
    ["event", "context"].includes(String(marker.kind)), "malformed passive terminal subagent marker")
  demand(!settled.has(message.id), "duplicate terminal subagent notice")
  pending.splice(pending.indexOf(debt), 1)
  settled.set(message.id, debt)
  return debt
}
function commandNotice(message: Synthetic, commands: Map<string, string | undefined>): { passive: boolean } | undefined {
  const metadata = message.metadata
  if (metadata?.source !== "shell" || !commands.has(message.id)) return undefined
  const shellID = commands.get(message.id)
  demand(["completed", "error", "cancelled"].includes(String(metadata.state)), "attached command notice is not terminal")
  demand(shellID === undefined || metadata.shellID === shellID, "attached command notice conflicts with its shell")
  const marker = record(metadata.stored_notice)
  if (metadata.stored_notice !== undefined) demand(marker?.producer === "shell" && marker.key === message.id && stored(metadata),
    "malformed passive terminal attached command marker")
  return { passive: metadata.stored_notice !== undefined }
}
function priorDebts(sessionID: string, tool: Tool, prefix: readonly Message[], facts: Facts): Debt[] {
  const childID = tool.state.metadata?.sessionID ?? input(tool).sessionID
  const notice = tool.state.metadata?.notificationID
  const pending: Debt[] = []
  const settled = new Map<string, Debt>()
  const recovered = prefix.flatMap((message) => tools(message).filter((part) => interrupted(part) &&
    (part.state.metadata?.sessionID === childID || input(part).sessionID === childID ||
      (record(facts.children[String(childID)]?.metadata?.subagent_call)?.messageID === message.id &&
        record(facts.children[String(childID)]?.metadata?.subagent_call)?.callID === part.id)))
    .map((part) => obligation(sessionID, message, part, facts, true)))
    .filter((debt) => notice === undefined || debt.notificationID === notice)
  const restart = prefix.find((message) => message.type === "synthetic" && message.metadata?.notice === "restart")
  for (const message of prefix) {
    if (message === restart) for (const debt of recovered) {
      const recorded = pending.find((item) => item.key === debt.key || (item.messageID === debt.messageID && item.callID === debt.callID))
      if (recorded) { demand(recorded.childID === debt.childID, "recovered inherited receipt conflicts with its child"); continue }
      pending.push(debt)
    }
    for (const part of tools(message)) {
      const launch = launchOf(part)
      if (launch && (notice ? launch.notificationID === notice : launch.childID === childID)) pending.push(obligation(sessionID, message, part, facts, true))
    }
    if (message.type === "synthetic") callback(message, pending, facts, sessionID, settled)
  }
  return pending
}

export function collectInterval(snapshot: Snapshot, facts: Facts): Collection {
  if (!snapshot.complete) return { state: "unknown", diagnostic: snapshot.diagnostic ?? "incomplete native interval" }
  const rows = snapshot.messages
  if (new Set(rows.map((message) => message.id)).size !== rows.length) return { state: "unknown", diagnostic: "duplicate native message IDs" }
  const start = rows.findIndex((message) => message.id === snapshot.rootID && message.type === "user")
  if (start < 0) return { state: "unknown", diagnostic: "exact delivered user is missing" }
  const native = nativeInputs(rows, start, snapshot.sessionID)
  const state = { root: rows[start]!, user: rows[start]!, absorbedBy: undefined as string | undefined,
    own: [] as Message[], interval: [] as Message[], initial: [] as Launch[], recovered: [] as Launch[],
    pending: [] as Debt[], callbacks: [] as string[], pendingCallbacks: [] as string[], dispatch: [] as string[],
    used: new Set<string>([snapshot.rootID]), children: new Set<string>(), terminalBefore: false,
    restarted: false, issues: [] as string[], settled: new Map<string, Debt>(), lastCallback: undefined as Synthetic | undefined,
    delegationOutcomes: [] as NonNullable<Collection["delegationOutcomes"]>, backgroundDirectiveIDs: [] as string[], noChildCalls: [] as NoChildCall[],
    commands: new Map<string, string | undefined>(), passiveCommands: false, admittedCommands: [] as string[] }
  const recoveredFor = (offset: number): Debt[] => {
    // Public projection cannot distinguish an ordinary foreground crash (no callback record) from promotion
    // persisted before its receipt/directive. Conservatively retain the obligation; do NOT promise a callback.
    // Core job.ts, execution/restart.ts and SessionStore.releaseChildClaims.
    const next = rows.findIndex((message, index) => index > offset && (message.type === "user" ||
      native.get(message.id)?.kind === "foreign" || native.get(message.id)?.kind === "unknown"))
    return rows.slice(offset + 1, next < 0 ? rows.length : next).flatMap((message) => tools(message).filter(interrupted).flatMap((tool) => {
      const created = Object.values(facts.children).some((child) => child.parentID === snapshot.sessionID &&
        record(child.metadata?.subagent_call)?.messageID === message.id && record(child.metadata?.subagent_call)?.callID === tool.id)
      const specified = tool.state.metadata?.sessionID !== undefined || input(tool).sessionID !== undefined ||
        record(tool.state.metadata?.received_input)?.sessionID !== undefined || tool.state.metadata?.notificationID !== undefined
      if (specified || created) return [obligation(snapshot.sessionID, message, tool, facts, state.absorbedBy === undefined)]
      // Native streaming settlement keeps unparsed input as received_text. That cannot prove a fresh call.
      demand(tool.state.metadata?.received_text === undefined, "interrupted raw input cannot exclude an existing-child resume")
      if (!facts.childCensus) throw new MissingLink({ creatingCall: `${message.id}/${tool.id}` })
      demand(completeCensus(facts.childCensus, snapshot.sessionID), "atomic child census is capped/incomplete; no-child evidence remains UNKNOWN")
      demand(!facts.childCensus.children.some((child) => record(child.metadata?.subagent_call)?.messageID === message.id &&
        record(child.metadata?.subagent_call)?.callID === tool.id), "atomic census contradicts no-child creating-call evidence")
      if (!state.noChildCalls.some((call) => call.messageID === message.id && call.callID === tool.id)) state.noChildCalls.push({ messageID: message.id, callID: tool.id })
      state.used.add(message.id)
      return [] // No creating-call child/local recovered obligation; NOT a claim that no external effect ran.
    }))
  }
  const proof = (closure: string, result?: Assistant, passive = false): Proof => ({ rootID: snapshot.rootID,
    effectiveUserID: state.user.id, closureID: closure, ...(state.absorbedBy ? { absorbedBy: state.absorbedBy } : {}),
    ...(result ? { ownReturnID: result.id } : {}), callbackIDs: [...state.callbacks], pendingCallbackIDs: [...state.pendingCallbacks],
    dispatchMessageIDs: [...new Set(state.dispatch)], messageIDs: [...state.used, ...(rows.some((row) => row.id === closure) ? [closure] : [])],
    childIDs: [...state.children], ...(passive ? { passive: true as const } : {}),
    ...(state.noChildCalls.length ? { noChildCalls: [...state.noChildCalls] } : {}) })
  const close = (closure: Message, passive = false): Collection => {
    const picked = select(state.interval, state.initial, state.recovered)
    const failed = controlling(state.interval)
    const outcome = closure.type === "idle" ? closure.outcome : failed ? "failed" : "succeeded"
    const successful = !passive && outcome === "succeeded" && picked.answer && !failed
    if (state.absorbedBy) return { state: "terminal-merged", outcome: outcome === "succeeded" ? "no-integrated-reply" : outcome,
      yieldID: state.own.filter(final).at(-1)?.id, proof: proof(closure.id, undefined, passive), delegationOutcomes: state.delegationOutcomes,
      diagnostic: "own input absorbed; no absorber reply returned" }
    const own = successful ? picked.result : undefined
    const cause = failed?.error?.message ?? (failed?.finish === "length" ? "the response reached its output limit" :
      failed?.finish === "content-filter" ? "the provider refused the response (content filter)" : `native period ended ${outcome}`)
    return { state: own ? "terminal" : "terminal-detached", outcome: own ? "succeeded" : outcome === "succeeded" ? "no-integrated-reply" : outcome,
      ...(own ? { assistant: own } : {}), earlier: picked.earlier.map((message) => message.id), delegationOutcomes: state.delegationOutcomes,
      ...(picked.result && !own ? { yieldID: picked.result.id } : {}), proof: proof(closure.id, own, passive),
      ...(!successful && (outcome !== "succeeded" || failed) ? { failure: failureReport(snapshot.sessionID, cause, state.interval,
        picked.earlier, picked.result) } : {}),
      ...(passive ? { diagnostic: "terminal background result evidence without continuation; no integrated answer" } :
        !own ? { diagnostic: "terminal period has no eligible integrated own reply" } : {}) }
  }
  try {
    for (let index = start + 1; index < rows.length; index++) {
      const message = rows[index]!
      const decision = native.get(message.id)
      if (decision?.kind === "unknown") return { state: "unknown", diagnostic:
        `Native Interlink input ${message.id}: ${decision.cause}; dependency stays kept. Read the session and inspect its input metadata and preceding interlink task receipts using the same session/message IDs; never resend the input${decision.unrecordedLaunch ? ". Collect again only if the relevant launch can still settle" : ""}` }
      if (decision) state.used.add(message.id) // The proof must exact-read the native metadata used for attribution.
      if (message.type === "user" || decision?.kind === "foreign") {
        const last = state.interval.findLast((item) => item.type === "assistant")
        const picked = select(state.interval, state.initial, state.recovered)
        if (!state.issues.length && !state.pending.length && !state.commands.size && last && final(last) && picked.answer && picked.result?.id === last.id) return close(message)
        state.absorbedBy ??= message.id
        state.user = message
        state.used.add(message.id)
        state.initial = [...state.pending, ...[...state.commands.keys()].map(notificationID => ({ notificationID }))]
        state.recovered = []
        state.interval = []
        state.restarted = false
        state.terminalBefore = false
        continue
      }
      state.interval.push(message)
      if (state.absorbedBy === undefined) state.own.push(message)
      if (message.type === "assistant" || message.type === "idle") state.used.add(message.id)
      if (message.type === "assistant") state.terminalBefore = false // An older idle does not end a later resumed period.
      if (message.type === "synthetic" && message.metadata?.notice === "restart") state.terminalBefore = false
      if (message.type === "synthetic" && message.metadata?.notice === "restart" && !state.restarted) {
        state.restarted = true
        state.used.add(message.id)
        const boundary = rows.findIndex((item) => item.id === state.user.id)
        for (const debt of recoveredFor(boundary)) {
          const recorded = state.pending.find((item) => item.key === debt.key ||
            (item.messageID === debt.messageID && item.callID === debt.callID))
          if (recorded) { demand(recorded.childID === debt.childID, "recovered receipt conflicts with its recorded child"); continue }
          state.pending.push(debt)
          state.recovered.push(debt)
          state.dispatch.push(debt.messageID)
          state.used.add(debt.messageID)
          state.children.add(debt.childID!)
        }
      }
      if (message.type === "synthetic") {
        const command = commandNotice(message, state.commands)
        if (command) {
          state.commands.delete(message.id)
          state.used.add(message.id)
          if (command.passive) state.passiveCommands = true
          else state.terminalBefore = false // A shell wake still needs its continuation, not the preceding pause's idle.
        }
        if (decision?.kind === "continuation" && !stored(message.metadata)) state.terminalBefore = false
        if (message.metadata?.source === "subagent" && !stored(message.metadata)) state.terminalBefore = false
        if (message.metadata?.source === "background") {
          state.terminalBefore = false
          state.backgroundDirectiveIDs.push(message.id)
          state.used.add(message.id) // Positive session-level release directive; never an invented per-Job receipt.
        }
        const debt = callback(message, state.pending, facts, snapshot.sessionID, state.settled)
        if (debt) {
          state.callbacks.push(message.id); state.used.add(message.id); state.lastCallback = message
          state.delegationOutcomes.push({ notificationID: message.id, childID: debt.childID!, state: String(message.metadata!.state), pending: false })
        }
      }
      // Native shell.ts records a completed TOOL with status:running, attach:true and an exact result notice ID.
      // Top-level sessions can idle here; only that notice discharges the command, never process inactivity.
      if (message.type === "assistant") for (const part of message.content) {
        const command = commandOf(part)
        if (!command) continue
        const notificationID = command.notificationID
        demand(typeof notificationID === "string" && notificationID.startsWith("msg_"), "invalid attached command notification identity")
        demand(!state.commands.has(notificationID), "duplicate attached command receipt")
        const shellID = part.type === "tool" ? part.state.metadata?.shellID : undefined
        state.commands.set(notificationID, typeof shellID === "string" ? shellID : undefined)
      }
      for (const tool of tools(message)) {
        if (tool.state.status === "streaming" || tool.state.status === "running") state.issues.push("unsettled subagent call; invocation lifetime is unverified")
        const launch = launchOf(tool)
        if (launch) {
          const debt = obligation(snapshot.sessionID, message, tool, facts, state.absorbedBy === undefined)
          demand(!state.pending.some((item) => item.key === debt.key), "duplicate subagent launch receipt")
          state.pending.push(debt)
          state.dispatch.push(message.id)
          state.children.add(debt.childID!)
        }
        if (joined(tool)) {
          const childID = childOf(snapshot.sessionID, message, tool, facts)
          state.children.add(childID)
          demand(tool.state.metadata?.notificationID === undefined || (typeof tool.state.metadata.notificationID === "string" &&
            tool.state.metadata.notificationID.startsWith("msg_")), "invalid joined subagent notification identity")
          const notice = typeof tool.state.metadata?.notificationID === "string" ? tool.state.metadata.notificationID : undefined
          const foreground = tools(message).filter((part) => part !== tool && foregroundTerminal(part, childID))
          if (tool.state.metadata?.receipt === "joined-sync" && notice === undefined && foreground.length) {
            demand(foreground.length === 1 && childOf(snapshot.sessionID, message, foreground[0]!, facts) === childID,
              "joined-sync has no unique source-proved foreground sibling")
            continue // A terminal invocation failure is a tool fact, not async debt or global parent failure.
          }
          // Parts finish/register concurrently: a same-row receipt may occur AFTER the join in content order.
          const siblings = tools(message).filter((part) => part !== tool && launchOf(part)?.childID === childID)
            .map((part) => obligation(snapshot.sessionID, message, part, facts, state.absorbedBy === undefined))
          const candidates = new Map(state.pending.filter((debt) => debt.childID === childID).map((debt) => [debt.key, debt]))
          for (const debt of siblings) candidates.set(debt.key, debt)
          if (notice === undefined || ![...candidates.values()].some((debt) => debt.notificationID === notice)) {
            demand(snapshot.prefixComplete || notice !== undefined, "join requires targeted complete pre-input receipt coverage")
            for (const debt of priorDebts(snapshot.sessionID, tool, rows.slice(0, start), facts)) candidates.set(debt.key, debt)
          }
          const matches = [...candidates.values()].filter((debt) => notice === undefined || debt.notificationID === notice)
          demand(matches.length === 1, "join has no uniquely proved outstanding generation; older/same-row obligations are ambiguous")
          const debt = matches[0]!
          if (!state.pending.some((item) => item.key === debt.key) && !siblings.some((item) => item.key === debt.key)) {
            state.pending.push(debt)
            state.initial.push(debt)
            state.dispatch.push(debt.messageID)
            state.used.add(debt.messageID)
          }
        }
      }
      if (message.type === "idle" && !state.pending.length && !state.commands.size && !state.issues.length) return close(message)
      // A finished/failed STEP does not end an execution: shutdown omits idle and recovery may still resume it.
      if (message.type === "idle") state.terminalBefore = true
    }
    // A stopped parent's exact terminal notice can remain in the inbox forever. It is a fact, not a fabricated model turn.
    for (const item of facts.inbox ?? []) {
      if (item.type !== "synthetic") continue
      const metadata = record(item.payload.metadata)
      const synthetic: Synthetic = { id: item.id, type: "synthetic", text: String(item.payload.text), metadata, time: item.time }
      const command = commandNotice(synthetic, state.commands)
      if (command?.passive) {
        state.commands.delete(item.id); state.pendingCallbacks.push(item.id); state.passiveCommands = true
      } else if (command) state.admittedCommands.push(`${item.id} (${String(metadata!.state)})`)
      if (metadata?.source !== "subagent" || metadata.reply !== undefined || metadata.stored_notice === undefined) continue
      const debt = callback(synthetic, state.pending, facts, snapshot.sessionID, state.settled)
      if (debt) {
        state.callbacks.push(item.id); state.pendingCallbacks.push(item.id); state.lastCallback = synthetic
        state.delegationOutcomes.push({ notificationID: item.id, childID: debt.childID!, state: String(metadata!.state), pending: true })
      }
    }
    const runnable = facts.inbox?.some((item) => item.type !== "synthetic" || !stored(item.payload.metadata))
    if (state.terminalBefore && (state.callbacks.length > 0 || state.passiveCommands) && !state.pending.length && !state.commands.size && !state.issues.length &&
      facts.active !== undefined && facts.active[snapshot.sessionID] === undefined && runnable === false) {
      // Stopped command evidence does not wake the session. Its last idle retains failed/interrupted outcomes.
      return close(state.passiveCommands ? state.interval.findLast((message) => message.type === "idle")! : state.lastCallback!, true)
    }
    const linked = [...new Set(state.pending.flatMap((debt) => debt.childID && facts.active?.[debt.childID] ? [debt.childID] : []))]
    const rootRunning = facts.active?.[snapshot.sessionID] !== undefined
    const delegationDiagnostic = state.pending.some((debt) => debt.recovered && debt.notificationID === undefined &&
      state.pending.filter((other) => other.recovered && other.notificationID === undefined && other.childID === debt.childID).length > 1)
      ? "indeterminate recovered obligations for the same child; separate calls may be joins or distinct generations; child-only callbacks cannot identify them"
      : state.pending.some((debt) => debt.recovered)
      ? `interrupted subagent: exact terminal callback would resolve the ambiguity but is not promised; ${state.backgroundDirectiveIDs.length ? "session background-release directive observed, not a per-Job receipt" : "foreground/persisted-background mode unverified"}`
      : state.pending.length ? "exact async subagent results remain owed" : ""
    const commandDiagnostic = !state.commands.size ? "" : state.admittedCommands.length
      ? `pending: attached background command result admitted, not integrated: ${state.admittedCommands.join(", ")}; session ${rootRunning ? "running" : facts.active ? "not running" : "activity unknown"}; inspect the session/recovery state before continuation; never replay the input`
      : "pending: attached background command result not yet observed; execution is unverified; collect again with the same session/message IDs, or inspect recovery/delivery state; never replay the input"
    return { state: !state.issues.length && (rootRunning || linked.length > 0) ? "active" : "unknown",
      execution: { mapKnown: facts.active !== undefined, rootRunning, linkedChildrenRunning: linked },
      backgroundDirectiveIDs: state.backgroundDirectiveIDs, yieldID: state.own.filter(final).at(-1)?.id,
      diagnostic: state.issues.join("; ") || [commandDiagnostic, delegationDiagnostic].filter(Boolean).join("; ") || "no positive ordered closing boundary" }
  } catch (error) {
    if (error instanceof MissingLink) return { state: "unknown", need: error.need, diagnostic: error.message }
    return { state: "unknown", diagnostic: error instanceof Error ? error.message : "native interval proof failed" }
  }
}

function inheritedNeeded(rows: readonly Message[], rootID: string, sessionID: string): boolean {
  const root = rows.findIndex((message) => message.id === rootID)
  if (root < 0) return false
  const native = nativeInputs(rows, root, sessionID)
  const pending: Launch[] = []
  const commands = new Set<string>()
  const interval: Message[] = []
  const state = { uncertain: false, initial: [] as Launch[], settled: new Set<string>(), fallbacks: new Set<string>() }
  for (const message of rows.slice(root + 1)) {
    const decision = native.get(message.id)
    if (decision?.kind === "unknown") return false // Pre-U history cannot establish malformed/missing native causality; collection stays UNKNOWN.
    if (message.type === "user" || decision?.kind === "foreign") {
      const last = interval.findLast((row) => row.type === "assistant")
      if (!state.uncertain && pending.length === 0 && !commands.size && last && final(last) && select(interval, state.initial).answer) return false
      state.initial = [...pending]; interval.length = 0
      continue
    }
    interval.push(message)
    if (message.type === "synthetic" && message.metadata?.source === "shell") commands.delete(message.id)
    if (message.type === "assistant") for (const part of message.content) {
      const command = commandOf(part)
      if (command?.notificationID) commands.add(command.notificationID)
    }
    if (message.type === "synthetic" && message.metadata?.source === "subagent" && message.metadata.reply === undefined) {
      const metadata = message.metadata
      const exact = pending.filter((launch) => launch.notificationID === message.id)
      const matches = exact.length ? exact : pending.filter((launch) => launch.notificationID === undefined && launch.childID === metadata.childID)
      const marker = record(metadata.stored_notice)
      if (matches.length === 1 && matches[0]!.childID === metadata.childID && ["completed", "error", "cancelled"].includes(String(metadata.state)) &&
        (metadata.stored_notice === undefined || (marker?.producer === "subagent" && marker.key === message.id && stored(metadata)))) {
        const debt = matches[0]!
        pending.splice(pending.indexOf(debt), 1); state.settled.add(message.id)
        if (debt.notificationID === undefined && debt.childID !== undefined) state.fallbacks.add(debt.childID)
      } else if (matches.length || state.settled.has(message.id) || (typeof metadata.childID === "string" && state.fallbacks.has(metadata.childID))) state.uncertain = true
    }
    for (const tool of tools(message)) {
      const launch = launchOf(tool)
      if (launch) pending.push(launch)
      if (interrupted(tool) || tool.state.status === "running" || tool.state.status === "streaming") state.uncertain = true
    }
    for (const tool of tools(message)) {
      const child = tool.state.metadata?.sessionID ?? input(tool).sessionID
      if (joined(tool) && typeof child === "string") {
        const notice = tool.state.metadata?.notificationID
        const earlier = rows.slice(0, root)
        if (tool.state.metadata?.receipt === "joined-sync" && notice === undefined &&
          tools(message).filter((part) => part !== tool && foregroundTerminal(part, child)).length === 1) continue
        if (typeof notice === "string" && pending.filter((launch) => launch.notificationID === notice && launch.childID === child).length === 1) continue
        if (typeof notice === "string" && earlier.flatMap(tools).filter((part) => launchOf(part)?.notificationID === notice).length === 1) continue
        return true
      }
    }
    // A paging-demand decision only: exact callback debt + a native close, never a returned terminal proof.
    // Parent/creating-call facts are still verified by collectInterval/loadFacts before any release.
    if (message.type === "idle" && pending.length === 0 && !commands.size && !state.uncertain) return false
  }
  return false
}
export async function readSnapshot(transport: Transport, sessionID: string, rootID: string): Promise<Snapshot> {
  const state = { desc: [] as Message[], seen: new Map<string, Message>(), cursors: new Set<string>(),
    cursor: undefined as string | undefined, anchor: undefined as Message | undefined, pages: 0 }
  try {
    for (;;) {
      const page = await transport.messages(sessionID, state.cursor ? { limit: 200, cursor: state.cursor } : { limit: 200, order: "desc" })
      state.pages++
      if (page.data.length === 0) {
        if (state.anchor) demand(stable(await transport.getMessage(sessionID, state.anchor.id)) === stable(state.anchor), "empty page has missing/changed native anchor")
        const rows = [...state.desc].reverse()
        const root = rows.find((message) => message.id === rootID)
        return { sessionID, rootID, messages: rows, complete: root?.type === "user", prefixComplete: true, pages: state.pages,
          ...(root?.type === "user" ? {} : { diagnostic: "exact root is absent from complete paged history" }) }
      }
      for (const message of page.data) {
        const previous = state.seen.get(message.id)
        demand(previous === undefined || stable(previous) === stable(message), "changed duplicate across native pages")
        if (!previous) { state.desc.push(message); state.seen.set(message.id, message) }
      }
      const rows = [...state.desc].reverse()
      if (state.seen.get(rootID)?.type === "user" && !inheritedNeeded(rows, rootID, sessionID)) return {
        sessionID, rootID, messages: rows, complete: true, prefixComplete: false, pages: state.pages }
      demand(page.cursor.next && !state.cursors.has(page.cursor.next), "missing/repeated native next cursor")
      state.cursors.add(page.cursor.next)
      state.cursor = page.cursor.next
      state.anchor = page.data.at(-1)
    }
  } catch (error) {
    return { sessionID, rootID, messages: [...state.desc].reverse(), complete: false, prefixComplete: false, pages: state.pages,
      diagnostic: error instanceof Error ? error.message : "native paging failed" }
  }
}
export async function refreshTail(transport: Transport, snapshot: Snapshot, throughID?: string): Promise<Snapshot | undefined> {
  if (!snapshot.complete || snapshot.messages.length === 0) return undefined
  const tail = await transport.messages(snapshot.sessionID, { order: "desc", limit: 16 })
  const old = snapshot.messages.slice(-8).reverse()
  const overlap = tail.data.findIndex((message) => message.id === old[0]!.id)
  if (overlap < 0 || tail.data.length - overlap < old.length) return undefined
  if (!old.every((message, index) => tail.data[overlap + index]?.id === message.id)) return undefined
  const changed = new Map(tail.data.map((message) => [message.id, message]))
  const start = snapshot.messages.findIndex((message) => message.id === snapshot.rootID && message.type === "user")
  if (start < 0) return undefined
  const end = throughID === undefined ? -1 : snapshot.messages.findIndex((message) => message.id === throughID)
  const interval = snapshot.messages.slice(start + 1, end < 0 ? undefined : end + 1)
  const current = interval.findLast((message) => message.type === "assistant")
  const mutable = interval.filter((message): message is Assistant => message.type === "assistant" && !changed.has(message.id) &&
    (message === current || message.time.completed === undefined || message.retry !== undefined || message.content.some((part) =>
      part.type === "tool" && (part.state.status === "streaming" || part.state.status === "running"))))
  // One current step plus exceptional unsettled rows, not an exact GET for the whole history on every poll.
  // Overflow/missing/type drift asks the caller to recollect outside the lock; it is never terminal evidence.
  if (mutable.length > 16) return undefined
  for (const before of mutable) {
    const actual = await transport.getMessage(snapshot.sessionID, before.id)
    if (actual?.id !== before.id || actual.type !== "assistant") return undefined
    changed.set(actual.id, actual) // A same-ID retry can change created/finish/error/content/completed natively.
  }
  const messages = snapshot.messages.map((message) => changed.get(message.id) ?? message)
  messages.push(...tail.data.slice(0, overlap).reverse())
  const scope = end < 0 ? messages : messages.slice(0, end + 1)
  if (!snapshot.prefixComplete && inheritedNeeded(scope, snapshot.rootID, snapshot.sessionID)) return undefined
  return { ...snapshot, messages }
}
function completeCensus(census: ChildCensus, parentID: string): boolean {
  return census.parentID === parentID && census.limit === CHILD_CENSUS_LIMIT && census.children.length < census.limit &&
    census.children.every((child) => child.parentID === parentID)
}
export async function readChildCensus(transport: Pick<Transport, "sessions">, parentID: string): Promise<ChildCensus> {
  // Session.list has NO 200 cap. One uncursored SQL query is atomic; two live cursor passes are not absence proof.
  // Cost: up to 4096 SessionInfo rows (no transcripts), shared across this snapshot's needed calls and re-read at publication.
  const page = await transport.sessions({ parentID, limit: CHILD_CENSUS_LIMIT, order: "desc" })
  demand(page.data.length <= CHILD_CENSUS_LIMIT && page.data.every((child) => child.parentID === parentID), "atomic child census escaped parent filter/cap")
  demand(new Set(page.data.map((child) => child.id)).size === page.data.length, "duplicate child in atomic census")
  return { parentID, limit: CHILD_CENSUS_LIMIT, children: page.data }
}
export async function loadFacts(transport: Transport, snapshot: Snapshot, previous?: Facts): Promise<Facts> {
  const facts: Facts = { children: { ...previous?.children }, childrenComplete: !!previous?.childCensus && completeCensus(previous.childCensus, snapshot.sessionID),
    verifiedCalls: [...(previous?.verifiedCalls ?? [])], childCensus: previous?.childCensus,
    inbox: await transport.pending(snapshot.sessionID), active: await transport.active() }
  const requested = new Set<string>()
  for (;;) {
    // Let the actual interval proof ask for its links. Do NOT prefetch children of an unrelated prefix or
    // post-close wake: a missing old child must not withhold this input's independently completed answer.
    const result = collectInterval(snapshot, facts)
    if (!result.need) return facts
    const key = result.need.childID ?? result.need.creatingCall!
    demand(!requested.has(key), "child evidence request made no progress")
    requested.add(key)
    if (result.need.childID) {
      facts.children[result.need.childID] = await transport.getSession(result.need.childID)
      continue
    }
    facts.childCensus = await readChildCensus(transport, snapshot.sessionID)
    for (const child of facts.childCensus.children) facts.children[child.id] = child
    facts.childrenComplete = completeCensus(facts.childCensus, snapshot.sessionID)
    if (facts.childrenComplete) facts.verifiedCalls = [...new Set([...facts.verifiedCalls!, result.need.creatingCall!, ...snapshot.messages.flatMap((row) => tools(row)
      .filter(interrupted).map((tool) => `${row.id}/${tool.id}`))])]
  }
}
export async function refreshProof(transport: Transport, snapshot: Snapshot, facts: Facts, proof: Proof): Promise<boolean> {
  const tail = await refreshTail(transport, snapshot, proof.closureID)
  if (!tail) return false
  // Activity AFTER the first positive close cannot steal or indefinitely withhold an older own answer.
  // Re-evaluate the bounded refresh, then exact-read every relied-on row below. This is not a transactional snapshot.
  const current = collectInterval(tail, facts)
  if (!current.proof || current.proof.closureID !== proof.closureID || current.proof.effectiveUserID !== proof.effectiveUserID ||
    current.proof.ownReturnID !== proof.ownReturnID || stable(current.proof.callbackIDs) !== stable(proof.callbackIDs) ||
    stable(current.proof.noChildCalls) !== stable(proof.noChildCalls)) return false
  for (const id of new Set(proof.messageIDs)) {
    const before = snapshot.messages.find((message) => message.id === id)
    if (!before || stable(await transport.getMessage(snapshot.sessionID, id)) !== stable(before)) return false
  }
  for (const id of proof.childIDs) {
    const before = facts.children[id]
    const after = await transport.getSession(id)
    if (!before || stable({ id: before.id, parentID: before.parentID, call: before.metadata?.subagent_call }) !==
      stable({ id: after.id, parentID: after.parentID, call: after.metadata?.subagent_call })) return false
  }
  if (proof.noChildCalls?.length) {
    const census = await readChildCensus(transport, snapshot.sessionID)
    if (!completeCensus(census, snapshot.sessionID) || proof.noChildCalls.some((call) => census.children.some((child) =>
      record(child.metadata?.subagent_call)?.messageID === call.messageID && record(child.metadata?.subagent_call)?.callID === call.callID))) return false
  }
  if (!proof.passive) return true // A positively closed older interval is not invalidated by unrelated current work.
  const inbox = await transport.pending(snapshot.sessionID)
  for (const id of proof.pendingCallbackIDs) if (stable(inbox.find((item) => item.id === id)) !== stable(facts.inbox?.find((item) => item.id === id))) return false
  if (inbox.some((item) => item.type !== "synthetic" || !stored(item.payload.metadata))) return false
  return (await transport.active())[snapshot.sessionID] === undefined
}
