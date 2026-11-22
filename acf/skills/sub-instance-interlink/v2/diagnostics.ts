// CP-ocp-073 C5 / I5 / I7. Sampled GET-only diagnosis, never collection/release authority.
import { normalize } from "node:path"
import { type Assistant, type Message, type Page, type Tool, type Transport, demand, record, sid, stable } from "./wire.ts"
import { type Collection, type Facts, CHILD_CENSUS_LIMIT, collectInterval, launchOf, readChildCensus, terminal } from "./collector.ts"

export type DiagnosticTransport = Pick<Transport, "messages" | "getMessage" | "getSession" | "sessions" | "pending" | "active">
type ProbeError = { probe: string; error: string }
async function probe<T>(errors: ProbeError[], name: string, read: () => Promise<T>): Promise<T | undefined> {
  return read().catch(() => {
    // Fetch/contract/provider errors can contain credentials, input or output. Never echo them.
    errors.push({ probe: name, error: "evidence unavailable or invalid; details withheld" })
    return undefined
  })
}

export async function boundedScope(transport: Pick<DiagnosticTransport, "messages" | "getMessage">,
  sessionID: string, limit = 50) {
  demand(Number.isInteger(limit) && limit >= 1 && limit <= 200, "diagnostic scan limit is 1..200")
  const errors: ProbeError[] = []
  const page = await probe(errors, "semantic-messages", async () => {
    const value = await transport.messages(sessionID, { order: "desc", limit })
    demand(value.data.length <= limit && new Set(value.data.map((row) => row.id)).size === value.data.length,
      "invalid bounded native page")
    return value
  })
  const rows = [...(page?.data ?? [])].reverse() // Native stored order, NOT time/ID sorting.
  const anchor = rows[0]
  const state = { probes: 0, anchors: 0, coverage: page ? "complete" : "unknown", truncated: null as boolean | null }
  if (page && !anchor) state.truncated = false
  if (page && anchor) {
    const older = await probe(errors, "coverage-probe", async () => {
      demand(page.cursor.next, "missing native next cursor")
      state.probes++
      const extra = await transport.messages(sessionID, { cursor: page.cursor.next, limit: 1 })
      demand(extra.data.length <= 1, "invalid coverage probe size")
      return extra.data.length > 0 // Deliberately NEVER inspect, retain or render the probe row.
    })
    state.anchors++
    const unchanged = await probe(errors, "coverage-anchor", async () => {
      demand(stable(await transport.getMessage(sessionID, anchor.id)) === stable(anchor), "missing/changed coverage anchor")
      return true
    })
    state.coverage = unchanged && older !== undefined ? older ? "truncated" : "complete" : "unknown"
    state.truncated = state.coverage === "unknown" ? null : older ?? null
  }
  return { messages: rows, scan: { scanLimit: limit, messagesExamined: rows.length,
    coverageProbeCount: state.probes, anchorChecks: state.anchors, coverage: state.coverage,
    scanTruncated: state.truncated, oldestBoundary: anchor ? { messageID: anchor.id, created: anchor.time.created } : null,
    probeErrors: errors } }
}

type Link = { childID?: string; parentID?: string; notificationID?: string; receipt?: string;
  source: "creating-call" | "explicit-resume" | "unverified"; activity: "running" | "not-in-current-map" | "unavailable";
  invocationLiveness: "verified-by-linked-child" | "unverified" }
function toolFact(message: Assistant, tool: Tool, current: boolean) {
  return { messageID: message.id, tool: tool.name, callID: tool.id, status: tool.state.status,
    time: { created: tool.time.created, ran: tool.time.ran, completed: tool.time.completed }, error: tool.state.error !== undefined,
    inInspectedTurn: current, unfinished: message.time.completed === undefined &&
      (tool.state.status === "streaming" || tool.state.status === "running"), link: undefined as Link | undefined }
}
function retryFact(row: Message) {
  const retry = record(row.type === "assistant" || row.type === "compaction" ? row.retry : undefined)
  if (!retry) return undefined
  return { messageID: row.id, source: `${row.type}.retry`, attempt: typeof retry.attempt === "number" ? retry.attempt : undefined,
    at: typeof retry.at === "number" ? retry.at : undefined, error: retry.error !== undefined }
}
const passive = (metadata: unknown): boolean => {
  const marker = record(record(metadata)?.stored_notice)
  return typeof marker?.producer === "string" && marker.producer.length > 0 &&
    typeof marker.key === "string" && marker.key.length > 0 && (marker.kind === "event" || marker.kind === "context")
}
const wakes = (row: Message): boolean => row.type === "assistant" || row.type === "compaction" || row.type === "user" ||
  (row.type === "synthetic" && !passive(row.metadata))

export async function inspectSession(transport: DiagnosticTransport,
  input: { sessionID: string; directory: string; scanLimit?: number }) {
  demand(Number.isInteger(input.scanLimit ?? 50) && (input.scanLimit ?? 50) >= 1 && (input.scanLimit ?? 50) <= 200,
    "diagnostic scan limit is 1..200")
  const info = await transport.getSession(input.sessionID).catch(() => { throw new Error("inspect session unavailable; no activity inference made") })
  const directory = (value: string) => process.platform === "win32" ? normalize(value).toLowerCase() : normalize(value)
  demand(info.id === input.sessionID && input.directory && directory(info.location.directory) === directory(input.directory),
    "inspect directory mismatch; no activity inference made")
  const scope = await boundedScope(transport, input.sessionID, input.scanLimit)
  const errors: ProbeError[] = []
  const facts: Facts = { children: {}, active: await probe(errors, "active", () => transport.active()),
    inbox: await probe(errors, "inbox", () => transport.pending(input.sessionID)) }
  const reads = { children: new Set<string>(), census: false }
  const child = async (id: string) => {
    if (reads.children.has(id) || facts.children[id]) return facts.children[id]
    reads.children.add(id)
    const value = await probe(errors, `child-session:${id}`, async () => {
      const value = await transport.getSession(id)
      demand(value.id === id, "wrong child-session identity")
      return value
    })
    if (value) facts.children[id] = value
    return facts.children[id]
  }
  const census = async () => {
    if (reads.census) return
    reads.census = true
    const value = await probe(errors, "creating-call-census", () => readChildCensus(transport, input.sessionID))
    if (!value) return
    facts.childCensus = value
    facts.childrenComplete = value.children.length < CHILD_CENSUS_LIMIT
    for (const item of value.children) facts.children[item.id] = item
  }
  const rows = scope.messages
  const start = rows.findLastIndex((row) => row.type === "user")
  const root = start < 0 ? undefined : rows[start]
  const snapshot = { sessionID: input.sessionID, rootID: root?.id ?? "", messages: rows,
    complete: !!root && scope.scan.coverage !== "unknown", prefixComplete: scope.scan.coverage === "complete", pages: 1 }
  const state: { result: Collection } = { result: collectInterval(snapshot, facts) }
  const requested = new Set<string>()
  // Resolve only links the PURE bounded selector asks for; never call loadFacts/readSnapshot or page a prefix.
  for (;;) {
    const need = state.result.need
    const key = need?.childID ?? need?.creatingCall
    if (!key || requested.has(key)) break
    requested.add(key)
    if (need?.childID) await child(need.childID)
    if (need?.creatingCall) await census()
    state.result = collectInterval(snapshot, facts)
  }
  const tools: ReturnType<typeof toolFact>[] = []
  for (const [index, row] of rows.entries()) {
    if (row.type !== "assistant") continue
    for (const tool of row.content) {
      if (tool.type !== "tool") continue
      const fact = toolFact(row, tool, index > start)
      tools.push(fact)
      if (tool.name !== "subagent") continue
      const args = record(tool.state.input) ?? record(tool.state.metadata?.received_input)
      const metadata = tool.state.metadata
      const ids = [...new Set([metadata?.sessionID, args?.sessionID].filter(sid))]
      if (fact.inInspectedTurn && (fact.unfinished || launchOf(tool) || metadata?.status === "running")) {
        if (ids.length === 1) await child(ids[0]!)
        if (ids.length === 0 && fact.unfinished) await census() // Progress metadata is not necessarily persisted.
      }
      const created = Object.values(facts.children).filter((item) => item.parentID === input.sessionID &&
        record(item.metadata?.subagent_call)?.messageID === row.id && record(item.metadata?.subagent_call)?.callID === tool.id)
      const id = ids.length === 1 ? ids[0] : ids.length === 0 && facts.childrenComplete && created.length === 1 ? created[0]!.id : undefined
      const actual = id ? facts.children[id] : undefined
      const exact = ids.length <= 1 && created.length <= 1 && actual?.parentID === input.sessionID &&
        (args?.sessionID === actual.id || created.some((item) => item.id === actual.id))
      const active = actual && facts.active?.[actual.id] !== undefined
      const ongoing = fact.unfinished || state.result.execution?.linkedChildrenRunning.includes(id ?? "") === true
      fact.link = { childID: id, parentID: actual?.parentID,
        notificationID: typeof metadata?.notificationID === "string" && metadata.notificationID.startsWith("msg_") ? metadata.notificationID : undefined,
        receipt: ["started", "released", "joined-sync", "joined-async"].includes(String(metadata?.receipt)) ? String(metadata?.receipt) : undefined,
        source: exact ? args?.sessionID === actual?.id ? "explicit-resume" : "creating-call" : "unverified",
        activity: facts.active === undefined ? "unavailable" : active ? "running" : "not-in-current-map",
        invocationLiveness: exact && ongoing && active && fact.inInspectedTurn && scope.scan.coverage !== "unknown"
          ? "verified-by-linked-child" : "unverified" }
    }
  }
  // Newly read running-tool linkage may also satisfy an earlier selector request. Re-evaluate, never cache a failure.
  state.result = collectInterval(snapshot, facts)
  const result = state.result
  const recent = rows.slice(Math.max(0, start)).findLast((row) => row.type === "assistant" || row.type === "compaction")
  const retrying = recent !== undefined && retryFact(recent) !== undefined &&
    (recent.type === "assistant" ? recent.time.completed === undefined || recent.error !== undefined :
      recent.type === "compaction" && recent.status === "running")
  const closure = result.proof ? rows.findIndex((row) => row.id === result.proof!.closureID) : -1
  const resumed = closure >= 0 && rows.slice(closure + 1).some(wakes)
  // Native admission can precede promotion: an old stored return is not the pending input's return.
  const runnable = facts.inbox?.some((item) => item.type !== "synthetic" || !passive(item.payload.metadata))
  const running = facts.active?.[input.sessionID] !== undefined
  // A failed current-state probe cannot certify absence of newer execution or unpromoted input.
  const known = facts.active !== undefined && facts.inbox !== undefined
  const proved = known && !running && terminal(result) && !resumed && !retrying && !runnable && scope.scan.coverage !== "unknown"
  const waiting = tools.some((fact) => fact.link?.invocationLiveness === "verified-by-linked-child")
  const failed = proved && (result.outcome === "failed" || result.outcome === "interrupted")
  const classification: { type: "WAITING_ON_DELEGATION" | "WORKING" | "UNKNOWN" | "STALLED-FAILED" | "COMPLETED"; basis: string[] } =
    waiting ? { type: "WAITING_ON_DELEGATION", basis: ["unresolved subagent fact", "exact child/call or resume relationship", "child currently active"] } :
    running ? { type: "WORKING", basis: ["positive process-local parent execution"] } :
    proved ? { type: failed ? "STALLED-FAILED" : "COMPLETED", basis: ["ordered native effective-turn terminal proof"] } :
    { type: "UNKNOWN", basis: [!known ? "current activity/inbox evidence unavailable" : !root ? "effective user is outside the bounded scan" :
      retrying ? "retry is not terminal failure" :
      runnable ? "pending runnable input has no ordered closing proof" : resumed ? "execution evidence follows an older close" :
      "current effective-turn terminal proof is unverified"] }
  return { sessionID: input.sessionID, directory: input.directory, classification, scan: scope.scan,
    sessionStatus: { type: facts.active === undefined ? "unavailable" : running ? "running" : "not-in-current-map",
      source: "/api/session/active", durable: false },
    tools, retries: rows.flatMap((row) => retryFact(row) ?? []),
    messageErrors: rows.flatMap((row) => (row.type === "assistant" || row.type === "idle" || row.type === "compaction") && row.error !== undefined
      ? [{ messageID: row.id, source: `${row.type}.error`, details: "withheld" }] : []),
    terminalEvidence: { state: proved ? result.state : "unverified", outcome: proved ? result.outcome : undefined,
      proof: proved ? result.proof : undefined, source: "collectInterval over this bounded scan" },
    auxiliary: { session: "identity/directory verified", active: facts.active === undefined ? "unavailable" : "available",
      inbox: facts.inbox === undefined ? "unavailable" : "available", inboxRows: facts.inbox?.length, runnableInputObserved: runnable,
      childSessionIDsRead: [...reads.children],
      creatingCallCensus: reads.census ? { source: "one public session.list query, not a transcript scan", limit: CHILD_CENSUS_LIMIT,
        rows: facts.childCensus?.children.length, complete: facts.childrenComplete === true } : undefined, probeErrors: errors },
    qualifications: ["All facts/proofs refer to scan and auxiliary read coverage; this is a sampled view, not a transactional snapshot or release proof.",
      "No active-map entry is not idle, stalled, completed or safe-to-stop proof. Elapsed time and server health are not used.",
      "An unfinished tool without verified linkage has invocation liveness unverified; tool errors are layer facts, not global failure.",
      "Input, text, reasoning, tool results, error messages and arbitrary metadata are omitted from diagnosis."] }
}

export function renderInspection(result: Awaited<ReturnType<typeof inspectSession>>): string {
  return [`session: ${result.sessionID}`, `live status: ${result.sessionStatus.type} (process-local)`,
    `scan: examined=${result.scan.messagesExamined} limit=${result.scan.scanLimit} coverage=${result.scan.coverage}` +
      ` coverage-probes=${result.scan.coverageProbeCount} truncated=${result.scan.scanTruncated} oldest=${result.scan.oldestBoundary?.messageID ?? "none"}`,
    `auxiliary: active=${result.auxiliary.active} inbox=${result.auxiliary.inbox} child-reads=${result.auxiliary.childSessionIDsRead.length}` +
      (result.auxiliary.creatingCallCensus ? ` creating-call-census=${result.auxiliary.creatingCallCensus.rows ?? "unavailable"}/${result.auxiliary.creatingCallCensus.limit}` +
        ` complete=${result.auxiliary.creatingCallCensus.complete}` : " creating-call-census=not-requested"),
    ...result.tools.map(renderTool), ...result.retries.map((item) => `retry: ${item.source} message=${item.messageID} attempt=${item.attempt ?? "?"} at=${item.at ?? "?"}`),
    `terminal: state=${result.terminalEvidence.state} outcome=${result.terminalEvidence.outcome ?? "unverified"}` +
      ` effective-user=${result.terminalEvidence.proof?.effectiveUserID ?? "unverified"} closure=${result.terminalEvidence.proof?.closureID ?? "unverified"}` +
      ` own-return=${result.terminalEvidence.proof?.ownReturnID ?? "none proved"}`,
    `classification: ${result.classification.type} (${result.classification.basis.join(" + ")})`,
    ...[...result.scan.probeErrors, ...result.auxiliary.probeErrors].map((item) => `probe error: ${item.probe}: ${item.error}`),
    ...result.qualifications].join("\n")
}
function renderTool(fact: ReturnType<typeof toolFact>): string {
  return `[tool: ${fact.tool} status=${fact.status} call=${fact.callID} created=${fact.time.created}` +
    ` ran=${fact.time.ran ?? "unavailable"} completed=${fact.time.completed ?? "unavailable"}` +
    (fact.link ? ` child=${fact.link.childID ?? "unverified"} parent=${fact.link.parentID ?? "unverified"}` +
      ` receipt=${fact.link.receipt ?? "none"} notification=${fact.link.notificationID ?? "none"}` +
      ` correlation=${fact.link.invocationLiveness}` : "") + "]" +
    (fact.status === "streaming" || fact.status === "running" ? ` (${fact.status}; no result yet)` : "")
}
// v1 `read` parity on native pages. --last: newest 1..200 in stored order; --cursor: that native page as returned;
// --since N: zero-based NATIVE row index (idle/synthetic rows count, unlike v1), at most 200 rows per call.
// --wait: raw wait until the newest stored row is a native idle close. RAW only: never collection/release or stall proof.
export async function rawRead(transport: Pick<Transport, "messages" | "wait" | "pending">, sessionID: string, input: { last?: number; since?: number;
  cursor?: string; waitMs?: number; clock?: () => number; sleep?: (ms: number) => Promise<void> }):
  Promise<{ order: string; rows: Message[]; cursor?: Page<Message>["cursor"]; nextSince?: number; timedOut: boolean }> {
  demand(input.since === undefined || (Number.isSafeInteger(input.since) && input.since >= 0), "--since is a nonnegative native row index")
  demand(!(input.since !== undefined && input.cursor), "--since and --cursor are separate paging modes")
  const clock = input.clock ?? (() => performance.now())
  const deadline = clock() + (input.waitMs ?? 0)
  const timedOut = input.waitMs !== undefined && await (async () => {
    for (;;) {
      // An admitted input can wait unpromoted in the inbox behind the previous idle (v1 saw it as the last message).
      if ((await transport.messages(sessionID, { order: "desc", limit: 1 })).data[0]?.type === "idle" &&
        !((await transport.pending(sessionID).catch(() => undefined))?.some((row) => row.type === "user") ?? true)) return false // Unknown inbox keeps waiting.
      if (deadline - clock() <= 0) return true
      const before = clock()
      await transport.wait(sessionID, Math.max(1, deadline - clock())).catch(() => undefined) // Blocking hint only; 204 proves nothing.
      const delay = Math.min(Math.max(0, deadline - clock()), Math.max(0, 2_000 - (clock() - before)))
      if (delay > 0) await (input.sleep ?? Bun.sleep)(delay)
    }
  })()
  if (input.since === undefined) {
    const page = await transport.messages(sessionID, input.cursor ? { cursor: input.cursor, limit: input.last ?? 50 } : { order: "desc", limit: input.last ?? 50 })
    return { order: input.cursor ? "as returned by the native cursor" : "stored", rows: input.cursor ? page.data : [...page.data].reverse(), cursor: page.cursor, timedOut }
  }
  const state = { seen: 0, rows: [] as Message[], cursor: undefined as string | undefined, end: false }
  while (!state.end && state.rows.length < 200) {
    const page = await transport.messages(sessionID, state.cursor ? { cursor: state.cursor, limit: 200 } : { order: "asc", limit: 200 })
    const skip = Math.max(0, input.since - state.seen)
    state.rows.push(...page.data.slice(skip, skip + 200 - state.rows.length))
    state.seen += page.data.length; state.cursor = page.cursor.next; state.end = page.data.length < 200 || !state.cursor
  }
  return { order: "stored", rows: state.rows, nextSince: input.since + state.rows.length, timedOut }
}
// Explicit RAW view only. Never embed this output in diagnostics, lifecycle receipts or audits.
export function renderNativeProgress(rows: readonly Message[], textOnly = false): string {
  return ["RAW NATIVE PROGRESS — not collection/release proof; wait expiry is collection timeout, not a stall determination.",
    ...rows.flatMap((row) => [ `${row.type} ${row.id} created=${row.time.created}`,
      ...(row.type === "user" || row.type === "synthetic" ? [row.text] : []),
      ...(row.type === "assistant" ? row.content.flatMap((part) => {
        if (part.type !== "tool") return textOnly && part.type === "reasoning" ? [] : [part.text]
        if (textOnly) return []
        const fact = toolFact(row, part, false)
        const args = record(part.state.input)
        const metadata = part.state.metadata
        const declared = metadata?.sessionID ?? args?.sessionID
        fact.link = part.name === "subagent" ? { childID: sid(declared) ? declared : undefined,
          notificationID: typeof metadata?.notificationID === "string" ? metadata.notificationID : undefined,
          receipt: typeof metadata?.receipt === "string" ? metadata.receipt : undefined,
          source: "unverified", activity: "unavailable", invocationLiveness: "unverified" } : undefined
        const output = part.state.status === "error" ? part.state.error?.message : part.state.status === "completed"
          ? part.state.content?.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n") : undefined
        return [renderTool(fact), ...(output ? [output] : [])].join("\n")
      }) : []) ])].join("\n")
}
