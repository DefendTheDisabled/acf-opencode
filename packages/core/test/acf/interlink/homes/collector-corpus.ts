// CP-ocp-115 §2.6: genuine native producer rows for the collector corpus, verified and exported from stopped fixtures.
// Slice C makes the unknown-channel and same-native-parent-ID projections from these rows; nothing here classifies.
// Every scored row is decided from stopped snapshots only. Live reads during the drive are labelled wait-probes that
// pace the controller; they decide nothing, and a drive failure scores the first row failed with its diagnostics.
import { Database } from "bun:sqlite"
import { appendFile, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import type { CutInstruction } from "../../../../../cli/script/interlink-homes-controls"
import { InterlinkText } from "../../../../src/acf/interlink/text"
import { offline, type KRows } from "../peer/h/read"
import { meets } from "../peer/h/verdicts"
import type { Attempt } from "./cases"
import {
  armTool, firstTurn, idle, interruptedText, item, launchMetadata, nativeStoredNotices, prompt, received, requireFact,
  retriedDelivery, seen, session, settleTool, storedOrder, stoppedRestartReceipt, terminalTask,
} from "./assert"
import { controlled } from "./control"
import { type Home, type Homes, type Owned, until } from "./home"
import { object, writeNew } from "./manifest"
import { type Intent, matchesFixtureInput, type ScriptedRejection, scriptedRejectionMessage, type scriptedModel, type Tool } from "./model"
import { CaseInconclusive, digest, type Case, type CaseArtifact } from "./report"

type Model = ReturnType<typeof scriptedModel>
type Side = "a" | "b"
type Party = { readonly home: Home; readonly service: string }
type Parties = Readonly<Record<Side, Party>>
type Boot = { readonly child: Owned; readonly carrier: ReturnType<typeof controlled> }
/**
 * `started`: a session a remote start made. Its stored selection is the start's (`create: {location, agent}`: no model,
 * so the agent's model without a variant), and native's label omits `:<variant>` (`network/format.ts:116-118`).
 * Sessions the harness makes through the API keep the `default` variant. Each form is exact; neither accepts the other.
 */
type Who = { readonly home: Home; readonly session: string; readonly started?: true }
type PeerKind = "task" | "message" | "return" | "notice"
type FixtureInput = Extract<Intent["cue"], { role: "fixture-input" }>

const windows = process.platform === "win32"
const lane = (id: string): Case => ({
  id, lane: "instrumented",
  qualification: windows ? "Windows, instrumented (fixture ancestry and owned carrier)" : "ELF Linux, instrumented (owned carrier)",
})
export const corpusRows = {
  task: lane("Fixture-Collector-Tied-Task-Return"),
  untied: lane("Fixture-Collector-Untied-Same-Text"),
  start: lane("Fixture-Collector-Tied-Start-Return"),
  groupedTied: lane("Fixture-Collector-Grouped-Tied"),
  groupedUntied: lane("Fixture-Collector-Grouped-Untied"),
  export: lane("Fixture-Collector-Corpus-Export"),
} as const
export const unrecordedRows = {
  launch: lane("Fixture-Collector-Unrecorded-Launch"),
  export: lane("Fixture-Collector-Unrecorded-Export"),
} as const

const rejection: ScriptedRejection = { error: { status: 400, message: scriptedRejectionMessage } }
/** The literal wire answer and what native stores for it (pinned through native's own path in `model.test.ts`). */
const wireRejection = '{"error":{"message":"FixtureScriptedRejection"}}'
const storedError = "400 FixtureScriptedRejection"
const nativeFailure = { type: "provider.invalid-request", message: "FixtureScriptedRejection", status: 400, response: { body: wireRejection } }

/** The remote attested sender a fixture session's input header names, on a running home with its project loaded. */
function sender({ home, session, started }: Who) {
  return `fixture:fixture%2Fscripted${started ? "" : "%3Adefault"}@FixtureProject:${session}:Local%20device:${home.name}`
}

function peerInput(text: string, kind: PeerKind, from: Who, task?: string): FixtureInput {
  requireFact(kind !== "message" || task === undefined, "A plain message header carries no task")
  return { role: "fixture-input", text, peer: { kind, from: sender(from), clockLabel: from.home.name, ...(task ? { task } : {}) } }
}

/** An exact plain prompt: the provider's tail is this text alone (no substring selection). */
const plain = (text: string): FixtureInput => ({ role: "fixture-input", text })

function exactResponse(model: Model, side: Side, label: string, text: string, reply: string, hold?: Promise<void>) {
  model.enqueue(side, { label, cue: plain(text), reply: { text: reply }, ...(hold ? { hold } : {}) })
}

/** `assert.tool` with an exact prompt cue; its continuation stays the exact native tool follow-up. */
async function exactTool(home: Home, side: Side, session: string, model: Model, label: string, name: Tool, args: unknown, remoteField = true) {
  armTool(model, side, label, plain(label), { tool: name, args }, { remoteField })
  await prompt(home, session, label)
  const result = await settleTool(home, session, model, label, name)
  requireFact(result.state === "completed", "Scripted invocation did not complete as the real tool")
  return result
}

async function boot(homes: Homes, home: Home, cuts: readonly CutInstruction[] = []): Promise<Boot> {
  const carrier = controlled(homes, { type: "boot", fixtureAncestry: windows, cuts })
  const child = await homes.start(home, carrier)
  if (windows) requireFact(carrier.events.some((event) => event.type === "fixture-ancestry"), "Missing fixture ancestry receipt")
  await carrier.cut("n.lease.acquired")
  return { child, carrier }
}

async function linked(home: Home, side: Side, model: Model, prefix: string) {
  const caller = await session(home, `${prefix} Status`)
  let call = 0
  await until(async () => {
    const status = await exactTool(home, side, caller, model, `${prefix}-${++call}`, "session_status", { mode: "peers" })
    return meets({ links: "on" }, status.output) || undefined
  }, 60_000, `actual linked status at ${side}`)
}

/** A drive failure is recorded once, on the first row, with its stack in the private diagnostics; nothing passes. */
async function drive<T>(attempt: Attempt, first: Case, work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    return attempt(first, () => Promise.reject(error))
  }
}

// ---- Stopped native reads. Only a stopped home's own database, read-only, every statement finalized, closed. ----

type NativeRow = {
  readonly source: "history" | "pending"
  readonly id: string
  readonly session: string
  readonly type: string
  readonly seq: number
  readonly timeCreated: number
  readonly data: string
  readonly dataSha256: string
}
type ToolPart = { readonly message: string; readonly seq: number; readonly data: string; readonly dataSha256: string }
type Query = <R>(sql: string, ...args: (string | number)[]) => R[]

async function stopped<T>(homes: Homes, home: Home, read: (query: Query) => T) {
  const database = new Database(await homes.offlineDatabase(home), { readonly: true, create: false, strict: true })
  try {
    return read(<R>(sql: string, ...args: (string | number)[]) => {
      const statement = database.query<R, (string | number)[]>(sql)
      try {
        return statement.all(...args)
      } finally {
        statement.finalize()
      }
    })
  } finally {
    database.close(true)
  }
}

function nativeRow(query: Query, id: string): NativeRow {
  const found = query<Omit<NativeRow, "dataSha256">>(
    `SELECT 'history' AS source, id, session_id AS session, type, seq, time_created AS timeCreated, data
       FROM session_message WHERE id = ?
     UNION ALL
     SELECT 'pending', id, session_id, type, enqueued_seq, time_created, payload FROM session_inbox WHERE id = ?`, id, id)
  requireFact(found.length === 1, `Expected one stopped native row for ${id}`)
  return { ...found[0]!, dataSha256: digest(found[0]!.data) }
}

function toolParts(query: Query, sessionID: string, call?: string): ToolPart[] {
  const rows = query<{ message: string; seq: number; data: string }>(
    `SELECT p.message_id AS message, m.seq AS seq, p.data AS data FROM session_part p JOIN session_message m ON m.id = p.message_id
       WHERE p.session_id = ? AND p.type = 'tool' AND (? = '' OR p.call_id = ?)
     UNION ALL
     SELECT m.id, m.seq, p.value FROM session_message m JOIN json_each(m.data, '$.content') p
       WHERE m.session_id = ? AND m.type = 'assistant' AND json_extract(p.value, '$.type') = 'tool'
         AND (? = '' OR json_extract(p.value, '$.id') = ?)
         AND NOT EXISTS (SELECT 1 FROM session_part s WHERE s.message_id = m.id)`,
    sessionID, call ?? "", call ?? "", sessionID, call ?? "", call ?? "")
  return rows.map((row) => ({ ...row, dataSha256: digest(row.data) }))
}

function oneToolPart(query: Query, sessionID: string, call: string) {
  const parts = toolParts(query, sessionID, call)
  requireFact(parts.length === 1, `Expected one stopped native tool part for ${call}`)
  const part = parts[0]!
  const parsed = object(JSON.parse(part.data))
  requireFact(parsed.id === call && parsed.name === "interlink", "The stopped tool part is not the named Interlink call")
  return { part, state: object(parsed.state) }
}

function parentOf(query: Query, sessionID: string) {
  const rows = query<{ parent: string | null }>("SELECT parent_id AS parent FROM session_v2 WHERE id = ?", sessionID)
  requireFact(rows.length === 1, "Expected the stopped native session")
  return rows[0]!.parent
}

/** K's raw row times, for B's stored group order (`il/lifecycle.ts` failed: time_created, then id). */
function rowTimes(query: Query, ids: readonly string[]) {
  return ids.map((id) => {
    const found = query<{ id: string; time_created: number }>("SELECT id, time_created FROM _acf_interlink WHERE id = ?", id)
    requireFact(found.length === 1, "Expected one stopped K row for the grouped item")
    return found[0]!
  })
}

/**
 * K cites the group's stored-first item (time_created, then id). A notice citing anything else fails; a correct citation
 * of an order that inverted the issuance order is reported as such, so the caller marks the nominated specimen untested.
 */
export function groupCitation(order: readonly { readonly id: string; readonly time_created: number }[], cited: string, nominal: string) {
  requireFact(order.length > 0 && order.some((row) => row.id === nominal), "The stored order must include the nominated item")
  const first = [...order].sort((x, y) => x.time_created - y.time_created || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))[0]!
  requireFact(first.id === cited, "The failure notice does not cite B's stored-first item")
  return cited === nominal ? "tested" as const : "inverted" as const
}

/**
 * Native renders local times in its own process's zone, which the child reports (Bun's test runner runs the service in
 * UTC; this controller runs in the machine's zone). Render native's own text in that zone, then restore this process's.
 */
export function inZone<T>(zone: string, render: () => T): T {
  // Bun keeps a TZ accessor on process.env even when the variable is unset, so `hasOwn` is true and the value is
  // undefined; assigning that back would set the string "undefined". Restore the retrieved value: a string is put
  // back, an absent value is deleted, and both the value and the effective zone are checked afterwards.
  const was = process.env.TZ
  const own = currentZone()
  process.env.TZ = zone
  try {
    requireFact(currentZone() === zone, "The controller cannot render in the child's zone")
    return render()
  } finally {
    if (typeof was === "string") process.env.TZ = was
    else delete process.env.TZ
    requireFact(process.env.TZ === was && currentZone() === own, "The controller's own TZ and zone were not restored")
  }
}

const currentZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone

/** Fixed zones far from every plausible child zone; the first whose rendering differs is the deliberate negative. */
export const offsetNegatives = ["Pacific/Kiritimati", "Etc/GMT+12"] as const

/**
 * The zone control for a rendered native text. The child's zone must give the stored text exactly. The controller's
 * own zone is a negative only where its rendering actually differs (equal renderings are recorded as non-discriminating,
 * never as a failure); a fixed zone with a different offset at these instants is always rendered and must differ.
 */
export function zoneControl(child: string, render: () => string, stored: string) {
  const expected = inZone(child, render)
  requireFact(stored === expected, "The stored text is not native's text in the writing child's zone")
  const controller = currentZone()
  const own = render()
  requireFact(controller !== child || own === expected, "The same zone rendered the same instants differently")
  const negative = offsetNegatives.map((zone) => ({ zone, text: inZone(zone, render) })).find((value) => value.text !== expected)
  requireFact(negative !== undefined && stored !== negative.text, "No fixed zone gives a different rendering of these instants")
  return { child, controller, controllerDiscriminates: own !== expected, negative: { zone: negative.zone, differs: true }, expected }
}

/** The data's Interlink metadata and origin, as stored, for a local notice: a system origin carries no attested sender. */
function localFacts(row: NativeRow) {
  const data = object(JSON.parse(row.data))
  const acf = object(object(data.metadata).acf)
  const origin = object(acf.origin)
  requireFact(!("attested" in origin), "A local notice's origin must carry no attested sender")
  return { data, interlink: object(acf.interlink), channel: origin.channel, kind: origin.kind, relation: object(origin.relation) }
}

/** The data's Interlink metadata, origin and attested sender, as stored. */
function peerFacts(row: NativeRow) {
  const data = object(JSON.parse(row.data))
  const acf = object(object(data.metadata).acf)
  const origin = object(acf.origin)
  const attested = object(origin.attested)
  return { data, interlink: object(acf.interlink), channel: origin.channel, kind: origin.kind, relation: object(origin.relation), attested }
}

function textOf(row: NativeRow) {
  const text = object(JSON.parse(row.data)).text
  requireFact(typeof text === "string", "Stored native input has no text")
  return text
}

function bodyAfterHeader(row: NativeRow) {
  const text = textOf(row)
  requireFact(text.includes("\n"), "Stored peer input has no native header")
  return text.slice(text.indexOf("\n") + 1)
}

/** An attested `interlink-peer` input at A from B's `from` session, exactly the planned native text and relation. */
function peerInputRow(row: NativeRow, caller: string, from: Who, B: string, cue: FixtureInput, relation: { kind: string; task?: string }) {
  const facts = peerFacts(row)
  requireFact(row.session === caller && facts.channel === "interlink-peer" && facts.kind === "agent" &&
    facts.interlink.kind === relation.kind && facts.interlink.task === relation.task &&
    facts.relation.kind === relation.kind && facts.relation.task === relation.task &&
    facts.attested.service === B && facts.attested.sessionID === from.session && matchesFixtureInput(textOf(row), cue),
    `The stopped row is not A's exact attested ${relation.kind} from B's planned session`)
  return facts
}

function sameJSON(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right)
}

// ---- File identity: the same database across a kill and restart, calibrated against a replaced file. ----

export async function fileIdentity(file: string) {
  const found = await stat(file, { bigint: true }).catch((cause: unknown) => {
    throw new Error(`The fixture database is unexpectedly absent: ${file}`, { cause })
  })
  requireFact(found.isFile() && found.ino !== 0n, "Expected a regular file with a native file identity")
  return { dev: String(found.dev), ino: String(found.ino), birth: String(found.birthtimeNs) }
}
export type Identity = Awaited<ReturnType<typeof fileIdentity>>
export const sameFile = (left: Identity, right: Identity) => left.dev === right.dev && left.ino === right.ino && left.birth === right.birth

/** The instrument's positive and confusable negative, in this run's private folder: same path, in place versus replaced. */
export async function calibrateIdentity(privateDir: string) {
  const probe = path.join(privateDir, "identity-probe.bin")
  const replacement = path.join(privateDir, "identity-probe.new")
  await writeFile(probe, "a", { flag: "wx" })
  const first = await fileIdentity(probe)
  await appendFile(probe, "b")
  const inPlace = await fileIdentity(probe)
  await writeFile(replacement, "ab", { flag: "wx" })
  await rename(replacement, probe)
  const replaced = await fileIdentity(probe)
  await rm(probe)
  requireFact(sameFile(first, inPlace) && !sameFile(first, replaced), "File identity does not separate an in-place write from a replaced file")
  return { first, inPlace, replaced }
}

function one<T>(rows: readonly T[], what: string) {
  requireFact(rows.length === 1, `Expected one stopped ${what}`)
  return rows[0]!
}

const peerAt = (rows: KRows, id: string) => rows.peerRows.filter((row) => row.id === id)

function historyRows(rows: Omit<NativeRow, "dataSha256" | "source">[]): NativeRow[] {
  return rows.map((row) => ({ ...row, source: "history", dataSha256: digest(row.data) }))
}

function rowsAfter(query: Query, sessionID: string, seq: number) {
  return historyRows(query(`SELECT id, session_id AS session, type, seq, time_created AS timeCreated, data FROM session_message
    WHERE session_id = ? AND seq > ? ORDER BY seq`, sessionID, seq))
}

function rowsAt(query: Query, sessionID: string, seq: number) {
  return historyRows(query(`SELECT id, session_id AS session, type, seq, time_created AS timeCreated, data FROM session_message
    WHERE session_id = ? AND seq = ?`, sessionID, seq))
}

/** The failed turn's lower bound: B's previous idle marker before the failure (`il/lifecycle.ts` failed). */
function previousIdle(query: Query, sessionID: string, seq: number) {
  const found = query<{ seq: number | null }>(
    "SELECT max(seq) AS seq FROM session_message WHERE session_id = ? AND type = 'idle' AND seq < ?", sessionID, seq)
  return found[0]?.seq ?? 0
}

// ---- The corpus suite: tied task and start returns, untied same text, both grouped-failure shapes. ----

export async function collectorCorpus(homes: Homes, model: Model, attempt: Attempt, parties: Parties): Promise<Record<string, CaseArtifact>> {
  const a = parties.a.home
  const b = parties.b.home
  const A = parties.a.service
  const B = parties.b.service

  // ---- Drive: real native exchanges only. Nothing here is scored. ----
  const driven = await drive(attempt, corpusRows.task, async () => {
    const boots = { a: await boot(homes, a), b: await boot(homes, b) }
    await linked(a, "a", model, "FixtureCorpusLinkedA")
    await linked(b, "b", model, "FixtureCorpusLinkedB")

    // Tied task: A's real task to B's holder, B's holder returns it.
    const callerT = await session(a, "Fixture Corpus Caller T")
    const holderT = await session(b, "Fixture Corpus Holder T")
    const taskText = "FixtureCorpusTask"
    const back = "FixtureCorpusReturn"
    model.enqueue("b", { label: "FixtureCorpusTaskInput", cue: peerInput(taskText, "task", { home: a, session: callerT }),
      reply: { text: "Fixture corpus task read" } })
    const taskCall = await exactTool(a, "a", callerT, model, "FixtureCorpusLaunchTask", "interlink",
      { kind: "task", service: B, sessionID: holderT, prompt: taskText })
    const taskItem = await item(a, taskCall, "task")
    await seen(model, "FixtureCorpusTaskInput")
    await idle(b, holderT)
    await received(b, taskItem.id, { service: A, session: callerT }, { expected: holderT })
    model.enqueue("a", { label: "FixtureCorpusReturnInput", cue: peerInput(back, "return", { home: b, session: holderT }, taskItem.id),
      reply: { text: "Fixture corpus return read" } })
    await exactTool(b, "b", holderT, model, "FixtureCorpusReturnTask", "interlink", { kind: "return", task: taskItem.id, prompt: back })
    const taskReturned = await terminalTask(a, taskItem, "returned")
    requireFact(taskReturned.return_id, "A has no durable return ID")
    await seen(model, "FixtureCorpusReturnInput")
    await idle(a, callerT)
    await received(a, taskReturned.return_id, { service: B, session: holderT }, { expected: callerT })

    // Untied: the same B holder sends the return's exact text again as a plain message, then an ordinary A prompt.
    model.enqueue("a", { label: "FixtureCorpusLaterInput", cue: peerInput(back, "message", { home: b, session: holderT }),
      reply: { text: "Fixture corpus later read" } })
    const laterCall = await exactTool(b, "b", holderT, model, "FixtureCorpusLaterMessage", "interlink",
      { kind: "message", service: A, sessionID: callerT, prompt: back })
    const later = await item(b, laterCall, "message")
    await seen(model, "FixtureCorpusLaterInput")
    await idle(a, callerT)
    await received(a, later.id, { service: B, session: holderT }, { expected: callerT })
    exactResponse(model, "a", "FixtureCorpusBoundary", "FixtureCorpusBoundary", "Fixture reply")
    await prompt(a, callerT, "FixtureCorpusBoundary")
    await seen(model, "FixtureCorpusBoundary")
    await idle(a, callerT)

    // Tied start: A's real start makes a new B session, which returns to A.
    const callerS = await session(a, "Fixture Corpus Caller S")
    const startText = "FixtureCorpusStart"
    const title = "Fixture corpus start title"
    const firstReply = "Fixture corpus start read"
    const startCue = peerInput(startText, "task", { home: a, session: callerS })
    model.enqueue("b",
      { label: "FixtureCorpusStartTitle", cue: { role: "title", text: startText, peer: startCue.peer }, reply: { text: title } },
      { label: "FixtureCorpusStartInput", cue: startCue, reply: { text: firstReply } })
    const startCall = await exactTool(a, "a", callerS, model, "FixtureCorpusLaunchStart", "interlink",
      { kind: "task", service: B, target_project: b.roots.project, agent: "fixture", prompt: startText })
    const startItem = await item(a, startCall, "start")
    await seen(model, "FixtureCorpusStartTitle")
    await seen(model, "FixtureCorpusStartInput")
    const inbound = await received(b, startItem.id, { service: A, session: callerS }, { created: true })
    const created = inbound.recipient_session
    requireFact(created === startItem.peer_session, "The remote start did not return its new native session")
    await idle(b, created)
    await firstTurn(b, created, title, firstReply)
    const startBack = "FixtureCorpusStartReturn"
    model.enqueue("a", { label: "FixtureCorpusStartReturnInput", cue: peerInput(startBack, "return", { home: b, session: created, started: true }, startItem.id),
      reply: { text: "Fixture corpus start return read" } })
    await exactTool(b, "b", created, model, "FixtureCorpusReturnStart", "interlink", { kind: "return", task: startItem.id, prompt: startBack })
    const startReturned = await terminalTask(a, startItem, "returned")
    requireFact(startReturned.return_id, "A has no durable return ID for the start")
    await seen(model, "FixtureCorpusStartReturnInput")
    await idle(a, callerS)
    await received(a, startReturned.return_id, { service: B, session: created }, { expected: callerS })

    // Grouped, tied: two actual tasks; B's held request for the second gets the one planned 400 after both A successes.
    const callerG = await session(a, "Fixture Corpus Caller G")
    const holderG = await session(b, "Fixture Corpus Holder G")
    model.enqueue("b", { label: "FixtureGroupInputOne", cue: peerInput("FixtureGroupTaskOne", "task", { home: a, session: callerG }),
      reply: { text: "Fixture group task one read" } })
    const groupOneCall = await exactTool(a, "a", callerG, model, "FixtureGroupLaunchOne", "interlink",
      { kind: "task", service: B, sessionID: holderG, prompt: "FixtureGroupTaskOne" })
    const groupOne = await item(a, groupOneCall, "task")
    await seen(model, "FixtureGroupInputOne")
    await idle(b, holderG)
    await received(b, groupOne.id, { service: A, session: callerG }, { expected: holderG })
    const heldG = Promise.withResolvers<void>()
    model.enqueue("b", { label: "FixtureGroupInputTwo", cue: peerInput("FixtureGroupTaskTwo", "task", { home: a, session: callerG }),
      reply: rejection, hold: heldG.promise })
    let groupTwoCall: Awaited<ReturnType<typeof exactTool>>
    let groupTwo: Awaited<ReturnType<typeof item>>
    let tiedOrder: Awaited<ReturnType<typeof storedOrder>>
    try {
      groupTwoCall = await exactTool(a, "a", callerG, model, "FixtureGroupLaunchTwo", "interlink",
        { kind: "task", service: B, sessionID: holderG, prompt: "FixtureGroupTaskTwo" })
      groupTwo = await item(a, groupTwoCall, "task")
      await seen(model, "FixtureGroupInputTwo")
      await received(b, groupTwo.id, { service: A, session: callerG }, { expected: holderG })
      // Script A's notice for the item B actually stored first (labelled live probe); the stopped scorer decides.
      tiedOrder = await storedOrder(b, [groupOne.id, groupTwo.id])
      const cite = tiedOrder[0]!.id
      model.enqueue("a", { label: "FixtureGroupNotice",
        cue: peerInput(InterlinkText.peer.turnFailed(cite, b.name, storedError), "notice", { home: b, session: holderG }, cite),
        reply: { text: "Fixture group failure read" } })
    } finally {
      heldG.resolve()
    }
    await seen(model, "FixtureGroupNotice", 45_000)
    await idle(a, callerG)
    await idle(b, holderG)

    // Grouped, untied: an unrelated A task outstanding at holder U; two A messages read by holder H's failing step.
    const callerH = await session(a, "Fixture Corpus Caller H")
    const holderU = await session(b, "Fixture Corpus Holder U")
    const holderH = await session(b, "Fixture Corpus Holder H")
    model.enqueue("b", { label: "FixtureUntiedTaskInput", cue: peerInput("FixtureUntiedTask", "task", { home: a, session: callerH }),
      reply: { text: "Fixture untied task read" } })
    const outstandingCall = await exactTool(a, "a", callerH, model, "FixtureUntiedLaunch", "interlink",
      { kind: "task", service: B, sessionID: holderU, prompt: "FixtureUntiedTask" })
    const outstanding = await item(a, outstandingCall, "task")
    await seen(model, "FixtureUntiedTaskInput")
    await idle(b, holderU)
    await received(b, outstanding.id, { service: A, session: callerH }, { expected: holderU })
    const heldH = Promise.withResolvers<void>()
    const messageCalls: Awaited<ReturnType<typeof exactTool>>[] = []
    const messages: string[] = []
    let untiedOrder: Awaited<ReturnType<typeof storedOrder>>
    try {
      exactResponse(model, "b", "FixtureUntiedHold", "FixtureUntiedHold", "Fixture reply", heldH.promise)
      await prompt(b, holderH, "FixtureUntiedHold")
      await seen(model, "FixtureUntiedHold")
      // Both messages steer into holder H's held turn; its next step, which reads both, gets the planned 400.
      model.enqueue("b", { label: "FixtureUntiedMessages", cue: peerInput("FixtureGroupMessageTwo", "message", { home: a, session: callerH }),
        reply: rejection })
      for (const [label, text] of [["FixtureUntiedSendOne", "FixtureGroupMessageOne"], ["FixtureUntiedSendTwo", "FixtureGroupMessageTwo"]] as const) {
        const sent = await exactTool(a, "a", callerH, model, label, "interlink", { kind: "message", service: B, sessionID: holderH, prompt: text })
        const accepted = await item(a, sent, "message")
        await received(b, accepted.id, { service: A, session: callerH }, { expected: holderH, unread: true })
        messageCalls.push(sent)
        messages.push(accepted.id)
      }
      untiedOrder = await storedOrder(b, messages)
      const cite = untiedOrder[0]!.id
      model.enqueue("a", { label: "FixtureUntiedNotice",
        cue: peerInput(InterlinkText.peer.turnFailed(cite, b.name, storedError), "notice", { home: b, session: holderH }, cite),
        reply: { text: "Fixture untied failure read" } })
    } finally {
      heldH.resolve()
    }
    await seen(model, "FixtureUntiedMessages")
    await seen(model, "FixtureUntiedNotice", 45_000)
    await idle(a, callerH)
    await idle(b, holderH)

    await homes.stop(boots.a.child)
    await homes.stop(boots.b.child)
    return {
      task: { caller: callerT, holder: holderT, call: taskCall.call, item: taskItem.id, returned: taskReturned.return_id, text: back },
      untied: { message: later.id, call: laterCall.call },
      start: { caller: callerS, call: startCall.call, item: startItem.id, created, returned: startReturned.return_id },
      tied: { caller: callerG, holder: holderG, calls: [groupOneCall.call, groupTwoCall!.call], items: [groupOne.id, groupTwo!.id],
        orderProbe: { scope: "live, drive only: scripted the notice cue; not verdict evidence", order: tiedOrder! } },
      untiedGroup: { caller: callerH, holder: holderH, other: holderU, outstanding: { call: outstandingCall.call, item: outstanding.id },
        calls: messageCalls.map((call) => call.call), messages,
        orderProbe: { scope: "live, drive only: scripted the notice cue; not verdict evidence", order: untiedOrder! } },
    }
  })

  // ---- Stopped verdicts. Each row is decided only by the stopped databases below. ----
  const kA = offline(await homes.offlineDatabase(a))
  const kB = offline(await homes.offlineDatabase(b))
  const out = (id: string) => kA.outbox.filter((row) => row.id === id)
  const readA = <T>(read: (query: Query) => T) => stopped(homes, a, read)
  const readB = <T>(read: (query: Query) => T) => stopped(homes, b, read)
  const receipt = (rows: KRows, id: string, from: string) => one(rows.receipts.filter((row) => row.id === id && row.peer_service === from), "receipt")

  /** A completed launch at A with K's exact launch metadata and its tied outbox row. */
  const launch = async (caller: string, call: string, id: string, kind: "task" | "start") => {
    const { part, state } = await readA((query) => oneToolPart(query, caller, call))
    requireFact(state.status === "completed", "The launch's native tool part did not complete")
    const metadata = launchMetadata(state.metadata, { id, peer_service: B })
    const outbox = one(out(id), `${kind} outbox row`)
    requireFact(outbox.kind === kind && outbox.local_session === caller && outbox.local_message === part.message &&
      outbox.local_call === call && outbox.delivery === "accepted" && outbox.peer_service === B, "The stopped outbox row does not tie to its launch")
    return { part, metadata, outbox }
  }

  const tiedShape = async (shape: { caller: string; call: string; item: string; returned: string }, holder: string, kind: "task" | "start",
      cue: FixtureInput) => {
    const { part, metadata, outbox } = await launch(shape.caller, shape.call, shape.item, kind)
    requireFact(outbox.task_state === "returned" && outbox.return_id === shape.returned, "The stopped outbox row is not returned by this return")
    const row = await readA((query) => nativeRow(query, shape.returned))
    requireFact(row.source === "history" && row.seq > part.seq, "The return is not a later history row in the caller")
    peerInputRow(row, shape.caller, { home: b, session: holder }, B, cue, { kind: "return", task: shape.item })
    const atA = one(peerAt(kA, shape.returned), "A return peer row")
    requireFact(atA.kind === "return" && atA.task === shape.item && atA.recipient_session === shape.caller && atA.peer_service === B,
      "A's K row is not this launch's return")
    return {
      caller: shape.caller, callerParent: await readA((query) => parentOf(query, shape.caller)),
      launch: { call: shape.call, item: shape.item, toolPart: part, metadata },
      outbox: { id: outbox.id, kind: outbox.kind, delivery: outbox.delivery, taskState: outbox.task_state, returnID: outbox.return_id },
      returned: row,
    }
  }

  const tiedTask = await attempt(corpusRows.task, async () => {
    const value = await tiedShape(driven.task, driven.task.holder, "task",
      peerInput(driven.task.text, "return", { home: b, session: driven.task.holder }, driven.task.item))
    requireFact(receipt(kB, driven.task.item, A).decision === "accepted", "B did not accept the task")
    return { value, proof: {
      observation: "Stopped A holds the completed launch with K's metadata, its returned outbox row and B's holder's attested return",
      control: "Exact native text, relation and attestation; the return is a later history row of the same caller",
    } }
  })

  const untiedSameText = await attempt(corpusRows.untied, async () => {
    const later = await readA((query) => nativeRow(query, driven.untied.message))
    requireFact(later.source === "history" && later.seq > tiedTask.returned.seq, "The later message is not a later history row")
    peerInputRow(later, driven.task.caller, { home: b, session: driven.task.holder }, B,
      peerInput(driven.task.text, "message", { home: b, session: driven.task.holder }), { kind: "message" })
    const laterRow = one(peerAt(kA, driven.untied.message), "A message peer row")
    requireFact(bodyAfterHeader(later) === bodyAfterHeader(tiedTask.returned) && out(driven.untied.message).length === 0 &&
      laterRow.kind === "message" && laterRow.task === null, "The later input is not an untied plain message with the same text")
    const sent = one(kB.outbox.filter((row) => row.id === driven.untied.message), "B message outbox row")
    requireFact(sent.kind === "message" && sent.task === null && sent.local_session === driven.task.holder &&
      sent.local_call === driven.untied.call, "B's later send is not a plain message from the holder")
    const following = await readA((query) => rowsAfter(query, driven.task.caller, later.seq))
    const boundary = following.findIndex((row) => row.type === "user" && object(JSON.parse(row.data)).text === "FixtureCorpusBoundary")
    requireFact(boundary >= 0, "The ordinary A prompt after the untied input is missing")
    return { value: {
      caller: driven.task.caller, sameTextAs: tiedTask.returned.id, later,
      between: following.slice(0, boundary), boundary: following[boundary],
    }, proof: {
      observation: "Stopped A holds B's holder's later plain message with the return's exact text, then an ordinary A prompt",
      control: "No task in its relation, header or K row, no A outbox item; the tied return precedes it in the same caller",
    } }
  })

  const tiedStart = await attempt(corpusRows.start, async () => {
    const shape = driven.start
    const value = await tiedShape(shape, shape.created, "start",
      peerInput("FixtureCorpusStartReturn", "return", { home: b, session: shape.created, started: true }, shape.item))
    requireFact(value.outbox.kind === "start" && one(out(shape.item), "start").peer_session === shape.created,
      "A's start does not name the created session")
    // Stopped B: the reserved, created session from this start, accepted, and its first input from A's caller.
    const atB = one(kB.peerRows.filter((row) => row.id === shape.item && row.peer_service === A), "B start peer row")
    requireFact(atB.created === true && atB.recipient_session === shape.created && atB.sender_session === null &&
      atB.peer_session === shape.caller && receipt(kB, shape.item, A).decision === "accepted", "B's stopped start row is not this created start")
    // The created session's earliest stored message is the start itself, read at that sequence (not merely present).
    const { first, input } = await readB((query) => ({
      first: query<{ id: string; type: string; seq: number }>(
        "SELECT id, type, seq FROM session_message WHERE session_id = ? ORDER BY seq LIMIT 1", shape.created),
      input: nativeRow(query, shape.item),
    }))
    const earliest = one(first, "created session's earliest row")
    const facts = peerFacts(input)
    requireFact(earliest.id === shape.item && earliest.type === "user" && atB.read_seq === earliest.seq &&
      input.session === shape.created && input.source === "history" && input.type === "user" && input.seq === earliest.seq &&
      facts.kind === "agent" && facts.channel === "interlink-peer" && facts.attested.service === A && facts.attested.sessionID === shape.caller &&
      facts.relation.kind === "task" && facts.relation.task === shape.item && facts.interlink.kind === "task" && facts.interlink.task === shape.item &&
      matchesFixtureInput(textOf(input), peerInput("FixtureCorpusStart", "task", { home: a, session: shape.caller }, shape.item)),
      "B's created session's first input is not A's exact start, read at its own sequence")
    return { value: { ...value, created: shape.created, createdInput: input }, proof: {
      observation: "Stopped B holds the created session from A's start; stopped A holds the created session's attested return",
      control: "The return's attestation names the created session, not a holder; no retirement notice is used",
    } }
  })

  /** B's one failure notice and its typed failed idle row; A's one attested native notice citing B's stored-first item. */
  const grouped = async (caller: string, holder: string, items: readonly string[], kind: "task" | "message") => {
    const notice = one(kB.outbox.filter((row) => row.kind === "notice" && row.peer_session === caller && row.peer_service === A),
      "B failure notice")
    const seq = Number(/^failed:([1-9]\d*)$/.exec(notice.notice_key ?? "")?.[1])
    requireFact(Number.isSafeInteger(seq) && notice.notice_key === `failed:${seq}`, "B's failure notice key is not canonical")
    // B's stored group order decides "first", before the notice is scored; anything else cited fails.
    const order = await readB((query) => rowTimes(query, items))
    const citation = groupCitation(order, notice.task ?? "", items[0]!)
    const cited = notice.task!
    const body = object(object(notice.payload).payload)
    requireFact(object(notice.payload).kind === "notice" &&
      sameJSON(Object.keys(body).sort(), ["error", "originDecision", "reportedAt", "targetItemID", "type"]) &&
      body.type === "turn-failed" && body.targetItemID === cited && body.error === storedError,
      "B's stopped failure notice is not the exact turn-failed envelope for the group's first item")
    const failure = one(await readB((query) => rowsAt(query, holder, seq)), "B failed idle row")
    const failed = object(JSON.parse(failure.data))
    requireFact(failure.type === "idle" && failed.outcome === "failed" && sameJSON(failed.error, nativeFailure),
      "B's row at the notice's sequence is not the typed failed idle of the planned 400")
    const since = await readB((query) => previousIdle(query, holder, seq))
    const members = items.map((id, index) => {
      const row = one(kB.peerRows.filter((value) => value.id === id && value.peer_service === A), "B grouped peer row")
      requireFact(row.kind === kind && row.recipient_session === holder && row.sender_session === null && row.peer_session === caller &&
        row.admitted === "read" && row.read_seq !== null && row.read_seq <= seq && receipt(kB, id, A).decision === "accepted",
        "B's grouped item is not held and read by this holder")
      // A read message belongs to the failed turn only inside (previous idle, failure]; an open task belongs either way,
      // and the second task, whose request failed, was read in it.
      if (kind === "message" || index > 0) requireFact((row.read_seq ?? 0) > since, "The grouped item was not read in the failed turn")
      if (kind === "task") requireFact(row.state === "open", "A grouped task is not open at the failure")
      return { id, kind: row.kind, state: row.state, readSeq: row.read_seq, admitted: row.admitted }
    })
    // K groups per (peer service, peer session, context): the members belong to the notice's own context.
    const contexts = await readB((query) => ({
      notice: query<{ context: string }>("SELECT context FROM _acf_interlink_out WHERE id = ?", notice.id),
      members: items.map((id) => query<{ peer_context: string }>("SELECT peer_context FROM _acf_interlink WHERE id = ?", id)),
    }))
    const context = one(contexts.notice, "B notice context").context
    requireFact(typeof context === "string" && contexts.members.every((rows) => one(rows, "member context").peer_context === context),
      "B's grouped items are not in the failure notice's context")
    // Every failed notice A holds for this dedicated caller from B: exactly B's one, synthetic in the caller's history.
    const told = one(kA.peerRows.filter((row) => row.kind === "notice" && row.notice === "failed" && row.recipient_session === caller &&
      row.peer_service === B), "A failure notice for the caller")
    requireFact(told.id === notice.id && told.task === cited, "A's notice is not B's one failure notice to this caller")
    const native = await readA((query) => nativeRow(query, told.id))
    requireFact(native.source === "history" && native.type === "synthetic", "A's failure notice is not a synthetic row in the caller's history")
    peerInputRow(native, caller, { home: b, session: holder }, B,
      peerInput(InterlinkText.peer.turnFailed(cited, b.name, storedError), "notice", { home: b, session: holder }, cited),
      { kind: "notice", task: cited })
    // The ordering disposition goes back to the shape, which runs its remaining stopped predicates before an otherwise
    // correct inversion is invalidated (`invalidateInversion`), so a separate defect is never hidden behind it.
    return {
      citation,
      value: {
        b: { notice: { id: notice.id, key: notice.notice_key, task: notice.task, body, context }, members, failure, previousIdle: since, order },
        a: { notice: native },
      },
    }
  }
  const invalidateInversion = (citation: "tested" | "inverted") => {
    if (citation === "inverted")
      throw new CaseInconclusive("B stored another item first and the notice cites it correctly; the nominated first is not tested")
  }

  const groupedTied = await attempt(corpusRows.groupedTied, async () => {
    const shape = driven.tied
    const launches = []
    for (const [index, id] of shape.items.entries()) {
      const { part, metadata, outbox } = await launch(shape.caller, shape.calls[index]!, id, "task")
      requireFact(outbox.task_state === "open" && outbox.peer_session === shape.holder, "A grouped task is not open at the holder")
      launches.push({ call: shape.calls[index]!, item: id, toolPart: part, metadata,
        outbox: { id, kind: outbox.kind, delivery: outbox.delivery, taskState: outbox.task_state } })
    }
    const group = await grouped(shape.caller, shape.holder, shape.items, "task")
    const value = { caller: shape.caller, holder: shape.holder, launches, ...group.value }
    invalidateInversion(group.citation)
    return { value, proof: {
      observation: "Two completed A launches with K's metadata; B's typed failed idle of the planned 400 with both tasks open; A's one notice cites the first",
      control: "Exact envelope, typed error, failure window and stored order; A's native notice text, relation and attestation",
    } }
  })

  const groupedUntied = await attempt(corpusRows.groupedUntied, async () => {
    const shape = driven.untiedGroup
    const launches = []
    for (const [index, id] of shape.messages.entries()) {
      const call = shape.calls[index]!
      const { part, state } = await readA((query) => oneToolPart(query, shape.caller, call))
      const metadata = object(state.metadata)
      const outbox = one(out(id), "message outbox row")
      requireFact(state.status === "completed" && metadata.kind === "message" && metadata.id === id && !Object.hasOwn(metadata, "task") &&
        outbox.kind === "message" && outbox.task === null && outbox.local_session === shape.caller && outbox.local_call === call &&
        outbox.local_message === part.message && outbox.delivery === "accepted", "A message send is not a plain message success")
      launches.push({ call, item: id, toolPart: part, metadata, outbox: { id, kind: outbox.kind, delivery: outbox.delivery } })
    }
    // The unrelated task: a completed launch, accepted and open at the OTHER holder; it does not explain the failure.
    const unrelated = await launch(shape.caller, shape.outstanding.call, shape.outstanding.item, "task")
    requireFact(unrelated.outbox.return_id === null && unrelated.outbox.task_state === "open" && unrelated.outbox.peer_session === shape.other,
      "The unrelated A task is not outstanding at the other holder")
    const atU = one(kB.peerRows.filter((row) => row.id === shape.outstanding.item && row.peer_service === A), "B unrelated task row")
    requireFact(atU.kind === "task" && atU.recipient_session === shape.other && atU.state === "open" &&
      receipt(kB, shape.outstanding.item, A).decision === "accepted", "The unrelated task is not open at the other holder")
    const group = await grouped(shape.caller, shape.holder, shape.messages, "message")
    const value = { caller: shape.caller, holder: shape.holder, launches,
      outstanding: { call: shape.outstanding.call, item: shape.outstanding.item, toolPart: unrelated.part, metadata: unrelated.metadata,
        taskState: unrelated.outbox.task_state, holder: shape.other },
      ...group.value }
    requireFact(value.b.notice.task !== shape.outstanding.item, "The unrelated task must not explain the failure")
    // A's settlement of the cited message: native's turn-failed loss reason on that outbox row (`peer/receive.ts:1341-1359`).
    const reasons = await readA((query) => shape.messages.map((id) => ({ id,
      reason: one(query<{ task_reason: string | null }>("SELECT task_reason FROM _acf_interlink_out WHERE id = ?", id), "message outbox").task_reason })))
    requireFact(reasons.find((row) => row.id === value.b.notice.task)?.reason === InterlinkText.peer.messageLost["turn-failed"],
      "A's cited message does not carry native's turn-failed reason")
    invalidateInversion(group.citation)
    return { value: { ...value, messageReasons: reasons }, proof: {
      observation: "Two plain A messages read in B's failed turn; A, with an unrelated task open at another holder, was told once citing the first message",
      control: "No task launch success for the cited item; the unrelated task is accepted and open at a different B session",
    } }
  })

  const data = await attempt(corpusRows.export, async () => {
    const answered = model.responses().filter((step) => step.side === "b" && step.sent === "rejection")
    requireFact(answered.length === 2 && ["FixtureGroupInputTwo", "FixtureUntiedMessages"].every((label) =>
      answered.filter((step) => step.label === label).length === 1), "Each planned rejection must be answered exactly once")
    return {
      value: {
        platform: process.platform, qualification: corpusRows.export.qualification, source: homes.run.start,
        rejection: { status: 400, body: wireRejection, stored: storedError, native: nativeFailure },
        shapes: { tiedTask, tiedStart, untiedSameText, groupedTied, groupedUntied },
      },
      proof: {
        observation: "Exported each shape's genuine native and K rows from the stopped fixtures, with digests",
        control: "Every row is read from the stopped databases; no row is written, relabelled or projected here",
        facts: { tiedTask: tiedTask.returned.dataSha256, tiedStart: tiedStart.returned.dataSha256, untied: untiedSameText.later.dataSha256,
          groupedTied: groupedTied.a.notice.dataSha256, groupedUntied: groupedUntied.a.notice.dataSha256 },
      },
    }
  })
  return { "Fixture-Collector-Corpus.json": { caseID: corpusRows.export.id, data } }
}

// ---- The unrecorded-launch suite: a kill after the claim commits, before any bytes and before native tool success. ----

export async function unrecordedLaunch(homes: Homes, model: Model, attempt: Attempt, parties: Parties): Promise<Record<string, CaseArtifact>> {
  const a = parties.a.home
  const b = parties.b.home
  const A = parties.a.service
  const B = parties.b.service
  const text = "FixtureUnrecordedTask"
  const back = "FixtureUnrecordedReturn"
  const label = "FixtureUnrecordedLaunch"
  const resumeLabel = "FixtureUnrecordedResume"
  const resumeReply = "Fixture unrecorded resume acknowledged"

  const driven = await drive(attempt, unrecordedRows.launch, async () => {
    const calibration = await calibrateIdentity(homes.run.privateDir)
    // The first boot parks K's worker at its idle scan, so the tool's own inline claim is the one the kill meets.
    let bootA = await boot(homes, a, [{ name: "k.worker.after-scan", action: "hold", repeat: "once" }])
    const bootB = await boot(homes, b)
    await linked(a, "a", model, "FixtureUnrecordedLinkedA")
    await linked(b, "b", model, "FixtureUnrecordedLinkedB")
    const parked = await bootA.carrier.cut("k.worker.after-scan", 0, "hold")
    const caller = await session(a, "Fixture Unrecorded Caller")
    const holder = await session(b, "Fixture Unrecorded Holder")
    // A stat reads file metadata only; it opens no database connection on the live fixture.
    const live = await fileIdentity(a.roots.database)
    const cursor = await bootA.carrier.arm({ name: "k.claim.after-commit", action: "kill", repeat: "once" })
    armTool(model, "a", label, plain(label), { tool: "interlink", args: { kind: "task", service: B, sessionID: holder, prompt: text } },
      { remoteField: true })
    await prompt(a, caller, label)
    const issued = await seen(model, label)
    const call = `FixtureCall${issued.call}`
    const cut = await bootA.carrier.cut("k.claim.after-commit", cursor, "kill")
    const killed = await bootA.carrier.crash(cut)
    requireFact(killed.child === bootA.child, "The cut did not exit its own exact boot")
    const retired = await homes.retireCrashRegistration(killed.child)
    requireFact(retired.registration === "removed", "The planned kill did not leave its exact still-matching registration")
    const database = await homes.offlineDatabase(a)
    requireFact(database === retired.database, "The stopped fixture database is not the killed boot's")
    const atKill = await fileIdentity(database)
    // The stopped snapshot between kill and restart: A is down, so this is a stopped read.
    const kill = offline(database)
    const killedPart = await stopped(homes, a, (query) => oneToolPart(query, caller, call))
    await writeNew(path.join(homes.run.privateDir, "unrecorded-killed.json"), { cut, retired, parked, outbox: kill.outbox, part: killedPart })
    // The interrupted call never gets its continuation; native's restart cue is answered with text only.
    model.abandonCompletion("a", label)
    model.enqueue("a", { label: resumeLabel, cue: { role: "native-restart", after: label }, reply: { text: resumeReply } })
    const beforeRestart = await fileIdentity(await homes.offlineDatabase(a))
    requireFact(sameFile(atKill, beforeRestart), "The fixture database changed identity before the restart")
    // The restarted worker owns the retry. Hold its claim once, after it commits, until native's restart turn is idle.
    bootA = await boot(homes, a, [{ name: "k.claim.after-commit", action: "hold", repeat: "once" }])
    await seen(model, resumeLabel, 30_000)
    await idle(a, caller)
    const hold = await bootA.carrier.cut("k.claim.after-commit", 0, "hold")
    model.enqueue("b", { label: "FixtureUnrecordedInput", cue: peerInput(text, "task", { home: a, session: caller }),
      reply: { text: "Fixture unrecorded task read" } })
    const owed = one(kill.outbox.filter((row) => row.local_session === caller), "killed outbox row")
    const released = Date.now()
    bootA.carrier.resume(hold)
    await received(b, owed.id, { service: A, session: caller }, { expected: holder })
    await seen(model, "FixtureUnrecordedInput")
    await idle(b, holder)
    // Barrier: attempt two decided accepted at A, claim cleared, passive notice told and admitted, before B's return.
    const barrier = await retriedDelivery(a, owed.id)
    await writeNew(path.join(homes.run.privateDir, "unrecorded-passive-barrier.json"), {
      scope: "Live typed fixture read used only to order B's return after A's retry outcome; not verdict evidence", ...barrier,
    })
    model.enqueue("a", { label: "FixtureUnrecordedReturnInput", cue: peerInput(back, "return", { home: b, session: holder }, owed.id),
      reply: { text: "Fixture unrecorded return read" } })
    await exactTool(b, "b", holder, model, "FixtureUnrecordedReturnTask", "interlink", { kind: "return", task: owed.id, prompt: back })
    const returned = await terminalTask(a, owed, "returned")
    requireFact(returned.return_id, "A has no durable return ID")
    await seen(model, "FixtureUnrecordedReturnInput")
    await idle(a, caller)
    await received(a, returned.return_id, { service: B, session: holder }, { expected: caller })
    // The zone the restarted A (the passive notice's writer) renders local times in, reported by that exact child.
    const zone = (await bootA.carrier.clockBeacon()).zone
    requireFact(typeof zone === "string" && zone.length > 0, "The restarted A child did not report its time zone")
    await homes.stop(bootA.child)
    await homes.stop(bootB.child)
    return { calibration, caller, holder, call, live, atKill, beforeRestart, database, kill, killedPart, owed: owed.id,
      killed: { cut, exit: killed.exit, signal: killed.signal, retired, parked }, hold: { cut: hold, released }, barrier,
      returned: returned.return_id, zone }
  })

  // ---- Stopped verdicts. ----
  const launch = await attempt(unrecordedRows.launch, async () => {
    const { caller, call, kill, killedPart } = driven
    // At the kill (stopped): one committed, unsent claim, and a running call with no launch metadata.
    const owed = one(kill.outbox.filter((row) => row.local_session === caller), "killed outbox row")
    const metadata = killedPart.state.metadata
    requireFact(owed.kind === "task" && owed.local_call === call && owed.local_message === killedPart.part.message &&
      owed.delivery === "owed" && owed.attempts === 1 && owed.in_flight === 1 && owed.last_observation === null &&
      killedPart.state.status === "running" &&
      (metadata === undefined || (typeof metadata === "object" && metadata !== null && Object.keys(metadata).length === 0)),
      "The kill must leave one committed, unsent claim and a running call with no launch metadata")
    requireFact(driven.killed.parked.action === "hold" && sameFile(driven.live, driven.atKill) && sameFile(driven.atKill, driven.beforeRestart),
      "The killed boot did not park its worker or keep the same database file")
    // Final (stopped): the same file; the one launch accepted on attempt two and returned.
    const database = await homes.offlineDatabase(a)
    const final = await fileIdentity(database)
    requireFact(database === driven.database && sameFile(driven.atKill, final), "The fixture database is not the same file across the kill and restart")
    const kA = offline(database)
    const outbox = one(kA.outbox.filter((row) => row.local_session === caller), "final outbox row")
    requireFact(outbox.id === owed.id && outbox.delivery === "accepted" && outbox.attempts === 2 && outbox.in_flight === null &&
      outbox.last_observation?.type === "decided" && outbox.last_observation.observation === "accepted" &&
      outbox.task_state === "returned" && outbox.return_id === driven.returned, "The one launch did not end accepted on attempt two and returned")
    return { value: { owed, final, outbox: { id: outbox.id, delivery: outbox.delivery, attempts: outbox.attempts,
      observation: outbox.last_observation, taskState: outbox.task_state, returnID: outbox.return_id, told: outbox.told } }, proof: {
      observation: "Stopped at the kill: one committed unsent claim and a running call; stopped at the end: the same launch accepted on attempt two and returned",
      control: "Exact-birth kill with the worker parked, matching-registration retirement, and the same database file across the kill and restart",
    } }
  })

  const data = await attempt(unrecordedRows.export, async () => {
    const { caller, holder, call } = driven
    const database = await homes.offlineDatabase(a)
    const kA = offline(database)
    const kB = offline(await homes.offlineDatabase(b))
    const read = await stopped(homes, a, (query) => ({
      parts: toolParts(query, caller),
      returned: nativeRow(query, driven.returned),
      out: query<{ decided_at: number; time_created: number; told: string }>(
        "SELECT decided_at, time_created, told FROM _acf_interlink_out WHERE id = ?", driven.owed),
      told: query<{ time_created: number; kind: string; notice: string; task: string; recipient_session: string; payload: string | null }>(
        "SELECT time_created, kind, notice, task, recipient_session, payload FROM _acf_interlink WHERE id = ?", launch.outbox.told ?? ""),
    }))
    const interlink = read.parts.filter((part) => object(JSON.parse(part.data)).name === "interlink")
    const killed = one(interlink, "Interlink tool part")
    const killedData = object(JSON.parse(killed.data))
    const killedState = object(killedData.state)
    const error = object(killedState.error)
    requireFact(killedData.id === call && killedState.status === "error" && error.type === "aborted" &&
      error.message === interruptedText.kill && !("metadata" in killedState),
      "The interrupted call must end as native's interruption with no metadata, and be the only Interlink call")
    const restart = await stoppedRestartReceipt(a, caller, call, resumeReply, "kill")
    // The passive delivery notice: K's told row, native's same-ID stored notice, exact text from the persisted times.
    const outRow = one(read.out, "raw outbox row")
    const tellRow = one(read.told, "told K row")
    requireFact(tellRow.kind === "notice" && tellRow.notice === "delivery" && tellRow.task === driven.owed && tellRow.recipient_session === caller,
      "The told row is not the launch's delivery notice to its caller")
    const notice = await stopped(homes, a, (query) => nativeRow(query, outRow.told))
    const facts = localFacts(notice)
    // Native's text from the persisted instants, in the writing child's zone; the zone control records whether the
    // controller's own zone discriminates and always renders a fixed different-offset negative.
    const zones = zoneControl(driven.zone, () =>
      `${InterlinkText.notice.label(driven.owed, tellRow.time_created)}\n` +
      InterlinkText.peer.outcome.delivered(driven.owed, b.name, outRow.decided_at, outRow.time_created), textOf(notice))
    const expected = zones.expected
    requireFact(notice.session === caller && notice.type === "synthetic" && textOf(notice) === expected && facts.kind === "system" &&
      facts.channel === "interlink" && facts.relation.kind === "notice" && facts.relation.task === driven.owed &&
      facts.interlink.kind === "notice" && facts.interlink.task === driven.owed,
      "The passive notice is not native's exact local delivery notice for the launch")
    const marked = await nativeStoredNotices(a, caller, driven.owed, (value) => value === expected)
    requireFact(marked.length === 1 && marked[0]!.id === outRow.told, "The passive notice is not one marked native stored notice")
    // This shape's barrier admits the passive notice before B's return; the return's wake promotes the earlier steer first.
    // Both are stopped history rows, in that order (a pending witness belongs only to the separate passive case).
    peerInputRow(read.returned, caller, { home: b, session: holder }, B,
      peerInput(back, "return", { home: b, session: holder }, driven.owed), { kind: "return", task: driven.owed })
    requireFact(notice.source === "history" && read.returned.source === "history" && notice.seq < read.returned.seq,
      "The passive notice and the later return must both be history rows, the notice first")
    requireFact(read.returned.seq > restart.markerSeq, "The later return precedes native's restart marker")
    const receipts = kB.receipts.filter((row) => row.id === driven.owed && row.peer_service === A)
    requireFact(receipts.length === 1 && receipts[0]!.decision === "accepted", "B must hold one accepted receipt for the launch")
    const observed = model.observations().filter((step) => step.side === "a")
    requireFact(observed.filter((step) => step.label === label).length === 1 &&
      !observed.some((step) => step.label === `${label}-Complete`), "The model must have issued the one launch call and no continuation")
    requireFact(kA.outbox.filter((row) => row.local_session === caller).length === 1, "A must hold one outbox row for the caller")
    return {
      value: {
        platform: process.platform, qualification: unrecordedRows.export.qualification, source: homes.run.start,
        fileIdentity: { calibration: driven.calibration, live: driven.live, atKill: driven.atKill, beforeRestart: driven.beforeRestart,
          final: launch.final },
        killed: { ...driven.killed, toolPart: driven.killedPart.part, outbox: launch.owed },
        restart, hold: driven.hold, zones: { child: zones.child, controller: zones.controller, controllerDiscriminates: zones.controllerDiscriminates,
          negative: zones.negative },
        barrier: { scope: "live, drive only: ordered B's return after A's retry outcome; not verdict evidence", ...driven.barrier },
        final: { toolPart: killed, outbox: launch.outbox, passive: notice, passiveText: expected, returned: read.returned },
      },
      proof: {
        observation: "Exported the unrecorded launch's stopped call, claim, restart, passive notice and later genuine return",
        control: "One Interlink call, interrupted with no metadata and no repeat; the same database file throughout; nothing written or projected",
        facts: { toolPart: killed.dataSha256, returned: read.returned.dataSha256, passive: notice.dataSha256 },
      },
    }
  })
  return { "Fixture-Collector-Unrecorded.json": { caseID: unrecordedRows.export.id, data } }
}
