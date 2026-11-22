// CP-ocp-115 §2.6: genuine native producer rows for the collector corpus, verified and exported from stopped fixtures.
// Slice C makes the unknown-channel and same-native-parent-ID projections from these rows; nothing here classifies.
import { Database } from "bun:sqlite"
import { appendFile, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import type { CutInstruction } from "../../../../../cli/script/interlink-homes-controls"
import { InterlinkText } from "../../../../src/acf/interlink/text"
import { offline, type KRows } from "../peer/h/read"
import { meets } from "../peer/h/verdicts"
import type { Attempt } from "./cases"
import {
  armTool, firstTurn, idle, interruptedText, item, launchMetadata, nativeStoredNotices, prompt, received, requireFact, response, seen, session,
  stoppedRestartReceipt, terminalTask, tool,
} from "./assert"
import { controlled } from "./control"
import { type Home, type Homes, type Owned, until } from "./home"
import { object, writeNew } from "./manifest"
import { type Intent, type ScriptedRejection, scriptedRejectionMessage, type scriptedModel } from "./model"
import { digest, type Case, type CaseArtifact } from "./report"

type Model = ReturnType<typeof scriptedModel>
type Side = "a" | "b"
type Party = { readonly home: Home; readonly service: string }
type Parties = Readonly<Record<Side, Party>>
type Boot = { readonly child: Owned; readonly carrier: ReturnType<typeof controlled> }
type Who = { readonly home: Home; readonly session: string }
type PeerKind = "task" | "message" | "return" | "notice"

const windows = process.platform === "win32"
const lane = (id: string): Case => ({
  id, lane: "instrumented",
  qualification: windows ? "Windows, instrumented (fixture ancestry and owned carrier)" : "ELF Linux, instrumented (owned carrier)",
})
export const corpusRows = {
  task: lane("Fixture-Collector-Tied-Task-Return"),
  start: lane("Fixture-Collector-Tied-Start-Return"),
  untied: lane("Fixture-Collector-Untied-Same-Text"),
  groupedTied: lane("Fixture-Collector-Grouped-Tied"),
  groupedUntied: lane("Fixture-Collector-Grouped-Untied"),
  export: lane("Fixture-Collector-Corpus-Export"),
} as const
export const unrecordedRows = {
  launch: lane("Fixture-Collector-Unrecorded-Launch"),
  export: lane("Fixture-Collector-Unrecorded-Export"),
} as const

const rejection: ScriptedRejection = { error: { status: 400, message: scriptedRejectionMessage } }
/** What native stores and K carries for the planned rejection (`acf/interlink/text.ts` providerError). */
const storedError = `400 ${scriptedRejectionMessage}`

/** The remote attested sender a fixture session's input header names, on a running home with its project loaded. */
function sender({ home, session }: Who) {
  return `fixture:fixture%2Fscripted%3Adefault@FixtureProject:${session}:Local%20device:${home.name}`
}

function peerInput(text: string, kind: PeerKind, from: Who, task?: string): Extract<Intent["cue"], { role: "fixture-input" }> {
  requireFact(kind !== "message" || task === undefined, "A plain message header carries no task")
  return { role: "fixture-input", text, peer: { kind, from: sender(from), clockLabel: from.home.name, ...(task ? { task } : {}) } }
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
    const status = await tool(home, side, caller, model, `${prefix}-${++call}`, "session_status", { mode: "peers" }, true)
    return meets({ links: "on" }, status.output) || undefined
  }, 60_000, `actual linked status at ${side}`)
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

async function stopped<T>(homes: Homes, home: Home, read: (query: <R>(sql: string, ...args: (string | number)[]) => R[]) => T) {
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

type Query = <R>(sql: string, ...args: (string | number)[]) => R[]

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

/** The data's Interlink metadata, origin channel and attested sender, as stored. */
function peerFacts(row: NativeRow) {
  const data = object(JSON.parse(row.data))
  const acf = object(object(data.metadata).acf)
  const origin = object(acf.origin)
  const attested = object(origin.attested)
  return { data, interlink: object(acf.interlink), channel: origin.channel, relation: origin.relation, attested }
}

function bodyAfterHeader(row: NativeRow) {
  const text = object(JSON.parse(row.data)).text
  requireFact(typeof text === "string" && text.includes("\n"), "Stored peer input has no native header")
  return text.slice(text.indexOf("\n") + 1)
}

function findPayload(value: unknown, type: string): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object") return
  const record = value as Record<string, unknown>
  if (record.type === type) return record
  for (const child of Object.values(record)) {
    const found = findPayload(child, type)
    if (found) return found
  }
}

// ---- File identity: the same database across a kill and restart, calibrated against a replaced file. ----

async function fileIdentity(file: string) {
  const found = await stat(file, { bigint: true }).catch((cause: unknown) => {
    throw new Error(`The fixture database is unexpectedly absent: ${file}`, { cause })
  })
  requireFact(found.isFile() && found.ino !== 0n, "Expected a regular file with a native file identity")
  return { dev: String(found.dev), ino: String(found.ino), birth: String(found.birthtimeNs) }
}
type Identity = Awaited<ReturnType<typeof fileIdentity>>
const sameFile = (left: Identity, right: Identity) => left.dev === right.dev && left.ino === right.ino && left.birth === right.birth

/** The instrument's positive and confusable negative, in this run's private folder: same path, in place versus replaced. */
async function calibrateIdentity(privateDir: string) {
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

// ---- The corpus suite: tied task and start returns, untied same text, both grouped-failure shapes. ----

export async function collectorCorpus(homes: Homes, model: Model, attempt: Attempt, parties: Parties): Promise<Record<string, CaseArtifact>> {
  const a = parties.a.home
  const b = parties.b.home
  const A = parties.a.service
  const B = parties.b.service
  const boots = { a: await boot(homes, a), b: await boot(homes, b) }
  await linked(a, "a", model, "FixtureCorpusLinkedA")
  await linked(b, "b", model, "FixtureCorpusLinkedB")

  const callerT = await session(a, "Fixture Corpus Caller T")
  const holderT = await session(b, "Fixture Corpus Holder T")
  const task = await attempt(corpusRows.task, async () => {
    const text = "FixtureCorpusTask"
    model.enqueue("b", { label: "FixtureCorpusTaskInput", cue: peerInput(text, "task", { home: a, session: callerT }),
      reply: { text: "Fixture corpus task read" } })
    const call = await tool(a, "a", callerT, model, "FixtureCorpusLaunchTask", "interlink",
      { kind: "task", service: B, sessionID: holderT, prompt: text }, true)
    const launched = await item(a, call, "task")
    await seen(model, "FixtureCorpusTaskInput")
    await idle(b, holderT)
    await received(b, launched.id, { service: A, session: callerT }, { expected: holderT })
    const back = "FixtureCorpusReturn"
    model.enqueue("a", { label: "FixtureCorpusReturnInput", cue: peerInput(back, "return", { home: b, session: holderT }, launched.id),
      reply: { text: "Fixture corpus return read" } })
    await tool(b, "b", holderT, model, "FixtureCorpusReturnTask", "interlink", { kind: "return", task: launched.id, prompt: back }, true)
    const returned = await terminalTask(a, launched, "returned")
    requireFact(returned.return_id, "A has no durable return ID")
    await seen(model, "FixtureCorpusReturnInput")
    await idle(a, callerT)
    await received(a, returned.return_id, { service: B, session: holderT }, { expected: callerT })
    return { value: { call: call.call, item: launched.id, returned: returned.return_id, text: back }, proof: {
      observation: "A real remote task was read on B and B's holder returned it to A through the peer path",
      control: "The return's exact native header names B's holder and the task; live reads are labelled wait-probes, the export reads stopped rows",
    } }
  })

  const untied = await attempt(corpusRows.untied, async () => {
    // The same B holder sends the return's exact text again as a plain message: same sender, same body, no task tie.
    model.enqueue("a", { label: "FixtureCorpusLaterInput", cue: peerInput(task.text, "message", { home: b, session: holderT }),
      reply: { text: "Fixture corpus later read" } })
    const sent = await tool(b, "b", holderT, model, "FixtureCorpusLaterMessage", "interlink",
      { kind: "message", service: A, sessionID: callerT, prompt: task.text }, true)
    const later = await item(b, sent, "message")
    await seen(model, "FixtureCorpusLaterInput")
    await idle(a, callerT)
    await received(a, later.id, { service: B, session: holderT }, { expected: callerT })
    response(model, "a", "FixtureCorpusBoundary", "FixtureCorpusBoundary")
    await prompt(a, callerT, "FixtureCorpusBoundary")
    await seen(model, "FixtureCorpusBoundary")
    await idle(a, callerT)
    return { value: later.id, proof: {
      observation: "B's holder sent the return's exact text as a later plain message; A read it, then an ordinary A prompt followed",
      control: "The tied return precedes it in the same caller; only the stopped rows decide its shape",
    } }
  })

  const callerS = await session(a, "Fixture Corpus Caller S")
  const start = await attempt(corpusRows.start, async () => {
    const text = "FixtureCorpusStart"
    const title = "Fixture corpus start title"
    const first = "Fixture corpus start read"
    const cue = peerInput(text, "task", { home: a, session: callerS })
    model.enqueue("b",
      { label: "FixtureCorpusStartTitle", cue: { role: "title", text, peer: cue.peer }, reply: { text: title } },
      { label: "FixtureCorpusStartInput", cue, reply: { text: first } })
    const call = await tool(a, "a", callerS, model, "FixtureCorpusLaunchStart", "interlink",
      { kind: "task", service: B, target_project: b.roots.project, agent: "fixture", prompt: text }, true)
    const launched = await item(a, call, "start")
    await seen(model, "FixtureCorpusStartTitle")
    await seen(model, "FixtureCorpusStartInput")
    const inbound = await received(b, launched.id, { service: A, session: callerS }, { created: true })
    const created = inbound.recipient_session
    requireFact(created === launched.peer_session, "The remote start did not return its new native session")
    await idle(b, created)
    await firstTurn(b, created, title, first)
    const back = "FixtureCorpusStartReturn"
    model.enqueue("a", { label: "FixtureCorpusStartReturnInput", cue: peerInput(back, "return", { home: b, session: created }, launched.id),
      reply: { text: "Fixture corpus start return read" } })
    await tool(b, "b", created, model, "FixtureCorpusReturnStart", "interlink", { kind: "return", task: launched.id, prompt: back }, true)
    const returned = await terminalTask(a, launched, "returned")
    requireFact(returned.return_id, "A has no durable return ID for the start")
    await seen(model, "FixtureCorpusStartReturnInput")
    await idle(a, callerS)
    await received(a, returned.return_id, { service: B, session: created }, { expected: callerS })
    return { value: { call: call.call, item: launched.id, created, returned: returned.return_id }, proof: {
      observation: "A real remote start made a new B session, which returned to A through the peer path",
      control: "The return's native header names the created session, not a holder; A's retirement notice is a separate local row and is not used",
    } }
  })

  const callerG = await session(a, "Fixture Corpus Caller G")
  const holderG = await session(b, "Fixture Corpus Holder G")
  const tied = await attempt(corpusRows.groupedTied, async () => {
    const one = "FixtureGroupTaskOne"
    const two = "FixtureGroupTaskTwo"
    model.enqueue("b", { label: "FixtureGroupInputOne", cue: peerInput(one, "task", { home: a, session: callerG }),
      reply: { text: "Fixture group task one read" } })
    const first = await tool(a, "a", callerG, model, "FixtureGroupLaunchOne", "interlink",
      { kind: "task", service: B, sessionID: holderG, prompt: one }, true)
    const firstTask = await item(a, first, "task")
    await seen(model, "FixtureGroupInputOne")
    await idle(b, holderG)
    await received(b, firstTask.id, { service: A, session: callerG }, { expected: holderG })
    const held = Promise.withResolvers<void>()
    model.enqueue("b", { label: "FixtureGroupInputTwo", cue: peerInput(two, "task", { home: a, session: callerG }), reply: rejection,
      hold: held.promise })
    model.enqueue("a", { label: "FixtureGroupNotice",
      cue: peerInput(InterlinkText.peer.turnFailed(firstTask.id, b.name, storedError), "notice", { home: b, session: holderG }, firstTask.id),
      reply: { text: "Fixture group failure read" } })
    // B's request for task two is held at the provider until A's second native tool success has settled.
    const second = await (async () => {
      try {
        const call = await tool(a, "a", callerG, model, "FixtureGroupLaunchTwo", "interlink",
          { kind: "task", service: B, sessionID: holderG, prompt: two }, true)
        const launched = await item(a, call, "task")
        await seen(model, "FixtureGroupInputTwo")
        await received(b, launched.id, { service: A, session: callerG }, { expected: holderG })
        return { call: call.call, item: launched.id }
      } finally {
        held.resolve()
      }
    })()
    await seen(model, "FixtureGroupNotice", 45_000)
    await idle(a, callerG)
    await idle(b, holderG)
    return { value: { calls: [first.call, second.call], items: [firstTask.id, second.item] }, proof: {
      observation: "Two actual tasks succeeded at A; B's held turn on the second got the one planned 400 and A was told once",
      control: "The rejection was released only after A's second tool success; A's notice cue names the first task exactly",
    } }
  })

  const callerH = await session(a, "Fixture Corpus Caller H")
  const holderU = await session(b, "Fixture Corpus Holder U")
  const holderH = await session(b, "Fixture Corpus Holder H")
  const untiedGroup = await attempt(corpusRows.groupedUntied, async () => {
    // An unrelated outstanding A task, held by a different B session than the one that fails.
    const unrelated = "FixtureUntiedTask"
    model.enqueue("b", { label: "FixtureUntiedTaskInput", cue: peerInput(unrelated, "task", { home: a, session: callerH }),
      reply: { text: "Fixture untied task read" } })
    const launch = await tool(a, "a", callerH, model, "FixtureUntiedLaunch", "interlink",
      { kind: "task", service: B, sessionID: holderU, prompt: unrelated }, true)
    const outstanding = await item(a, launch, "task")
    await seen(model, "FixtureUntiedTaskInput")
    await idle(b, holderU)
    await received(b, outstanding.id, { service: A, session: callerH }, { expected: holderU })
    const held = Promise.withResolvers<void>()
    response(model, "b", "FixtureUntiedHold", "FixtureUntiedHold", { hold: held.promise })
    await prompt(b, holderH, "FixtureUntiedHold")
    await seen(model, "FixtureUntiedHold")
    const one = "FixtureGroupMessageOne"
    const two = "FixtureGroupMessageTwo"
    let messages: string[] = []
    let calls: string[] = []
    try {
      // Both messages steer into holder H's held turn; its next step, which reads both, gets the planned 400.
      model.enqueue("b", { label: "FixtureUntiedMessages", cue: peerInput(two, "message", { home: a, session: callerH }), reply: rejection })
      for (const [label, text] of [["FixtureUntiedSendOne", one], ["FixtureUntiedSendTwo", two]] as const) {
        const sent = await tool(a, "a", callerH, model, label, "interlink", { kind: "message", service: B, sessionID: holderH, prompt: text }, true)
        const accepted = await item(a, sent, "message")
        await received(b, accepted.id, { service: A, session: callerH }, { expected: holderH, unread: true })
        messages = [...messages, accepted.id]
        calls = [...calls, sent.call]
      }
      model.enqueue("a", { label: "FixtureUntiedNotice",
        cue: peerInput(InterlinkText.peer.turnFailed(messages[0]!, b.name, storedError), "notice", { home: b, session: holderH }, messages[0]),
        reply: { text: "Fixture untied failure read" } })
    } finally {
      held.resolve()
    }
    await seen(model, "FixtureUntiedMessages")
    await seen(model, "FixtureUntiedNotice", 45_000)
    await idle(a, callerH)
    await idle(b, holderH)
    return { value: { outstanding: { call: launch.call, item: outstanding.id }, calls, messages }, proof: {
      observation: "Two actual messages were read by B's failing step; A, which holds an unrelated outstanding task, was told once",
      control: "The outstanding task is held by a different B session; A's notice cue names the first message exactly",
    } }
  })

  await homes.stop(boots.a.child)
  await homes.stop(boots.b.child)

  const data = await attempt(corpusRows.export, async () => {
    const kA = offline(await homes.offlineDatabase(a))
    const kB = offline(await homes.offlineDatabase(b))
    const out = (id: string) => kA.outbox.filter((row) => row.id === id)
    const readA = <T>(read: (query: Query) => T) => stopped(homes, a, read)
    const readB = <T>(read: (query: Query) => T) => stopped(homes, b, read)

    // Tied returns: the completed launch part with K's metadata, A's outbox, and A's later interlink-peer return row.
    const tiedShape = async (caller: string, call: string, id: string, returned: string, holder: string, kind: "task" | "start") => {
      const outbox = one(out(id), `${kind} outbox row`)
      const { part, state } = await readA((query) => oneToolPart(query, caller, call))
      requireFact(state.status === "completed", "The launch's native tool part did not complete")
      const metadata = launchMetadata(state.metadata, { id, peer_service: B })
      requireFact(outbox.kind === kind && outbox.local_session === caller && outbox.local_message === part.message &&
        outbox.local_call === call && outbox.task_state === "returned" && outbox.return_id === returned,
        "The stopped outbox row does not tie the launch to its return")
      const row = await readA((query) => nativeRow(query, returned))
      const facts = peerFacts(row)
      requireFact(row.session === caller && row.seq > part.seq && facts.channel === "interlink-peer" &&
        facts.interlink.kind === "return" && facts.interlink.task === id && facts.attested.service === B &&
        facts.attested.sessionID === holder && one(peerAt(kA, returned), "A return peer row").task === id,
        "The stopped return row is not A's attested interlink-peer return for this launch")
      return {
        caller, callerParent: await readA((query) => parentOf(query, caller)),
        launch: { call, item: id, toolPart: part, metadata },
        outbox: { id: outbox.id, kind: outbox.kind, delivery: outbox.delivery, taskState: outbox.task_state, returnID: outbox.return_id },
        returned: row,
      }
    }
    const tiedTask = await tiedShape(callerT, task.call, task.item, task.returned, holderT, "task")
    const tiedStart = { ...(await tiedShape(callerS, start.call, start.item, start.returned, start.created, "start")), created: start.created }

    // Untied: the later same-text plain message, its row shape, and the next ordinary A prompt as the native boundary.
    const later = await readA((query) => nativeRow(query, untied))
    const laterFacts = peerFacts(later)
    const laterRow = one(peerAt(kA, untied), "A message peer row")
    requireFact(later.session === callerT && later.seq > tiedTask.returned.seq && laterFacts.channel === "interlink-peer" &&
      laterFacts.interlink.kind === "message" && !Object.hasOwn(laterFacts.interlink, "task") &&
      laterFacts.attested.service === B && laterFacts.attested.sessionID === holderT &&
      bodyAfterHeader(later) === bodyAfterHeader(tiedTask.returned) && out(untied).length === 0 &&
      laterRow.kind === "message" && laterRow.task === null,
      "The later input is not an untied plain message from the same sender with the same text")
    const following = await readA((query) => rowsAfter(query, callerT, later.seq))
    const boundary = following.findIndex((row) => row.type === "user" && object(JSON.parse(row.data)).text === "FixtureCorpusBoundary")
    requireFact(boundary >= 0, "The ordinary A prompt after the untied input is missing")
    const untiedSameText = {
      caller: callerT, sameTextAs: tiedTask.returned.id, later,
      between: following.slice(0, boundary), boundary: following[boundary],
    }

    // Grouped failures: A's launches, B's one notice and failed-turn row, A's one notice citing the group's first item.
    const grouped = async (caller: string, holder: string, calls: readonly string[], items: readonly string[], kind: "task" | "message") => {
      const cited = items[0]!
      const launches = []
      for (const [index, id] of items.entries()) {
        const call = calls[index]!
        const { part, state } = await readA((query) => oneToolPart(query, caller, call))
        const outbox = one(out(id), "grouped outbox row")
        requireFact(state.status === "completed" && outbox.kind === kind && outbox.local_session === caller &&
          outbox.local_call === call && outbox.local_message === part.message, "A grouped outbox row does not tie to its launch")
        launches.push({ call, item: id, toolPart: part, metadata: state.metadata ?? null,
          outbox: { id, kind: outbox.kind, delivery: outbox.delivery, taskState: outbox.task_state } })
      }
      const notice = one(kB.outbox.filter((row) => row.kind === "notice" && row.peer_session === caller), "B failure notice")
      const payload = findPayload(notice.payload, "turn-failed")
      const seq = Number(/^failed:(\d+)$/.exec(notice.notice_key ?? "")?.[1])
      requireFact(Number.isSafeInteger(seq) && notice.task === cited && payload?.targetItemID === cited && payload.error === storedError,
        "B's stopped failure notice does not cite the group's first item with the planned error")
      const atB = items.map((id) => {
        const row = one(kB.peerRows.filter((value) => value.id === id && value.peer_service === A), "B peer row")
        requireFact(row.recipient_session === holder && (kind === "message" || row.state === "open") &&
          row.read_seq !== null && row.read_seq <= seq, "B's grouped item was not held and read by the failed turn")
        return { id, kind: row.kind, state: row.state, readSeq: row.read_seq, admitted: row.admitted }
      })
      const failure = await readB((query) => rowsAt(query, holder, seq))
      requireFact(failure.length === 1 && failure[0]!.data.includes(scriptedRejectionMessage),
        "B's failed-turn row is not at the notice's sequence")
      const told = one(kA.peerRows.filter((row) => row.kind === "notice" && row.recipient_session === caller), "A failure notice")
      requireFact(told.id === notice.id && told.notice === "failed" && told.task === cited, "A's notice is not B's one failure notice")
      return {
        caller, holder, launches,
        b: { notice: { id: notice.id, key: notice.notice_key, task: notice.task, payload }, items: atB, failure: failure[0] },
        a: { notice: await readA((query) => nativeRow(query, told.id)) },
      }
    }
    const groupedTied = await grouped(callerG, holderG, tied.calls, tied.items, "task")
    const { part: unrelatedPart, state: unrelatedState } = await readA((query) => oneToolPart(query, callerH, untiedGroup.outstanding.call))
    const unrelated = one(out(untiedGroup.outstanding.item), "outstanding outbox row")
    requireFact(unrelatedState.status === "completed" && unrelated.kind === "task" && unrelated.local_session === callerH &&
      unrelated.return_id === null && unrelated.task_state !== "returned", "The unrelated A task is not an outstanding launch")
    const groupedUntied = {
      ...(await grouped(callerH, holderH, untiedGroup.calls, untiedGroup.messages, "message")),
      outstanding: { call: untiedGroup.outstanding.call, item: unrelated.id, toolPart: unrelatedPart, taskState: unrelated.task_state,
        metadata: launchMetadata(unrelatedState.metadata, { id: unrelated.id, peer_service: B }) },
    }
    const observed = model.observations()
    requireFact(["FixtureGroupInputTwo", "FixtureUntiedMessages"].every((label) =>
      observed.filter((step) => step.side === "b" && step.label === label).length === 1),
      "Each planned rejection must be served exactly once")
    return {
      value: {
        platform: process.platform, qualification: corpusRows.export.qualification, source: homes.run.start,
        rejection: { status: 400, body: { error: { message: scriptedRejectionMessage } }, stored: storedError },
        shapes: { tiedTask, tiedStart, untiedSameText, groupedTied, groupedUntied },
      },
      proof: {
        observation: "Exported each shape's genuine native and K rows from the stopped fixtures, with digests",
        control: "Every row is read from the stopped databases; no row is written, relabelled or projected here",
        facts: { tiedTask: tiedTask.returned.dataSha256, tiedStart: tiedStart.returned.dataSha256, untied: later.dataSha256,
          groupedTied: groupedTied.a.notice.dataSha256, groupedUntied: groupedUntied.a.notice.dataSha256 },
      },
    }
  })
  return { "Fixture-Collector-Corpus.json": { caseID: corpusRows.export.id, data } }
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

// ---- The unrecorded-launch suite: a kill after the claim commits, before any bytes and before native tool success. ----

export async function unrecordedLaunch(homes: Homes, model: Model, attempt: Attempt, parties: Parties): Promise<Record<string, CaseArtifact>> {
  const a = parties.a.home
  const b = parties.b.home
  const A = parties.a.service
  const B = parties.b.service
  const calibration = await calibrateIdentity(homes.run.privateDir)
  let bootA = await boot(homes, a)
  const bootB = await boot(homes, b)
  await linked(a, "a", model, "FixtureUnrecordedLinkedA")
  await linked(b, "b", model, "FixtureUnrecordedLinkedB")
  const caller = await session(a, "Fixture Unrecorded Caller")
  const holder = await session(b, "Fixture Unrecorded Holder")
  const text = "FixtureUnrecordedTask"
  const back = "FixtureUnrecordedReturn"
  const label = "FixtureUnrecordedLaunch"
  const resumeLabel = "FixtureUnrecordedResume"
  const resumeReply = "Fixture unrecorded resume acknowledged"

  const launch = await attempt(unrecordedRows.launch, async () => {
    // A stat reads file metadata only; it opens no database connection on the live fixture.
    const live = await fileIdentity(a.roots.database)
    const cursor = await bootA.carrier.arm({ name: "k.claim.after-commit", action: "kill", repeat: "once" })
    armTool(model, "a", label, { role: "user", text: label },
      { tool: "interlink", args: { kind: "task", service: B, sessionID: holder, prompt: text } }, { remoteField: true })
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
    requireFact(sameFile(live, atKill), "The killed boot's database is not the file the live boot used")
    const before = offline(database)
    const owed = one(before.outbox.filter((row) => row.local_session === caller), "killed outbox row")
    const { part, state } = await stopped(homes, a, (query) => oneToolPart(query, caller, call))
    const metadata = state.metadata
    requireFact(owed.kind === "task" && owed.local_call === call && owed.local_message === part.message && owed.delivery === "owed" &&
      owed.attempts === 1 && owed.in_flight === 1 && owed.last_observation === null && state.status === "running" &&
      (metadata === undefined || (typeof metadata === "object" && metadata !== null && Object.keys(metadata).length === 0)),
      "The kill must leave one committed, unsent claim and a running call with no launch metadata")
    await writeNew(path.join(homes.run.privateDir, "unrecorded-killed.json"), { cut, retired, owed, part })
    // The interrupted call never gets its continuation; native's restart cue is answered with text only.
    model.abandonCompletion("a", label)
    model.enqueue("a", { label: resumeLabel, cue: { role: "native-restart", after: label }, reply: { text: resumeReply } })
    const beforeRestart = await fileIdentity(await homes.offlineDatabase(a))
    requireFact(sameFile(atKill, beforeRestart), "The fixture database changed identity before the restart")
    // Hold the retry's claim once, after it commits, until native's restart turn is answered and idle.
    bootA = await boot(homes, a, [{ name: "k.claim.after-commit", action: "hold", repeat: "once" }])
    await seen(model, resumeLabel, 30_000)
    await idle(a, caller)
    const hold = await bootA.carrier.cut("k.claim.after-commit", 0, "hold")
    model.enqueue("b", { label: "FixtureUnrecordedInput", cue: peerInput(text, "task", { home: a, session: caller }),
      reply: { text: "Fixture unrecorded task read" } })
    const released = Date.now()
    bootA.carrier.resume(hold)
    await received(b, owed.id, { service: A, session: caller }, { expected: holder })
    await seen(model, "FixtureUnrecordedInput")
    await idle(b, holder)
    model.enqueue("a", { label: "FixtureUnrecordedReturnInput", cue: peerInput(back, "return", { home: b, session: holder }, owed.id),
      reply: { text: "Fixture unrecorded return read" } })
    await tool(b, "b", holder, model, "FixtureUnrecordedReturnTask", "interlink", { kind: "return", task: owed.id, prompt: back }, true)
    const returned = await terminalTask(a, owed, "returned")
    requireFact(returned.return_id, "A has no durable return ID")
    await seen(model, "FixtureUnrecordedReturnInput")
    await idle(a, caller)
    await received(a, returned.return_id, { service: B, session: holder }, { expected: caller })
    return {
      value: { call, item: owed.id, returned: returned.return_id, database, identities: { live, atKill, beforeRestart },
        killed: { cut, exit: killed.exit, signal: killed.signal, retired }, killedPart: part,
        owed: { id: owed.id, kind: owed.kind, delivery: owed.delivery, attempts: owed.attempts, inFlight: owed.in_flight },
        hold: { cut: hold, released } },
      proof: {
        observation: "A's real task claim committed and the exact boot was killed before any bytes; the same home restarted and B returned the task",
        control: "Exact-birth kill, matching-registration retirement and the same database file across the kill and restart; the retry's claim held until native's restart turn was answered",
      },
    }
  })

  await homes.stop(bootA.child)
  await homes.stop(bootB.child)

  const data = await attempt(unrecordedRows.export, async () => {
    const database = await homes.offlineDatabase(a)
    const final = await fileIdentity(database)
    requireFact(database === launch.database && sameFile(launch.identities.atKill, final),
      "The fixture database is not the same file across the kill and restart")
    const kA = offline(database)
    const kB = offline(await homes.offlineDatabase(b))
    const outbox = one(kA.outbox.filter((row) => row.local_session === caller), "final outbox row")
    requireFact(outbox.id === launch.item && outbox.delivery === "accepted" && outbox.attempts === 2 &&
      outbox.task_state === "returned" && outbox.return_id === launch.returned, "The one launch did not end accepted on attempt two and returned")
    const read = await stopped(homes, a, (query) => ({
      parts: toolParts(query, caller),
      returned: nativeRow(query, launch.returned),
    }))
    const interlink = read.parts.filter((part) => object(JSON.parse(part.data)).name === "interlink")
    const killed = one(interlink, "Interlink tool part")
    const killedData = object(JSON.parse(killed.data))
    const killedState = object(killedData.state)
    const error = object(killedState.error)
    requireFact(killedData.id === launch.call && killedState.status === "error" && error.type === "aborted" &&
      error.message === interruptedText.kill && !("metadata" in killedState),
      "The interrupted call must end as native's interruption with no metadata, and be the only Interlink call")
    const restart = await stoppedRestartReceipt(a, caller, launch.call, resumeReply, "kill")
    const passive = one(kA.localRows.filter((row) => row.kind === "notice" && row.notice === "delivery" && row.task === launch.item &&
      row.recipient_session === caller), "passive delivery notice")
    requireFact(passive.payload?.wake === false && typeof passive.payload.text === "string", "The retry's delivery notice is not passive")
    const passiveText = passive.payload.text
    const stored = await nativeStoredNotices(a, caller, launch.item, (value) => value === passiveText)
    requireFact(stored.length === 1 && stored[0]!.id === passive.id, "The passive notice is not one marked native stored notice")
    const notice = await stopped(homes, a, (query) => nativeRow(query, passive.id))
    const facts = peerFacts(read.returned)
    requireFact(read.returned.session === caller && read.returned.seq > restart.markerSeq && facts.channel === "interlink-peer" &&
      facts.interlink.kind === "return" && facts.interlink.task === launch.item && facts.attested.service === B &&
      facts.attested.sessionID === holder, "The later return is not A's attested interlink-peer row for the unrecorded launch")
    const receipts = kB.receipts.filter((row) => row.id === launch.item && row.peer_service === A)
    requireFact(receipts.length === 1 && receipts[0]!.decision === "accepted", "B must hold one accepted receipt for the launch")
    const observed = model.observations().filter((step) => step.side === "a")
    requireFact(observed.filter((step) => step.label === label).length === 1 &&
      !observed.some((step) => step.label === `${label}-Complete`), "The model must have issued the one launch call and no continuation")
    return {
      value: {
        platform: process.platform, qualification: unrecordedRows.export.qualification, source: homes.run.start,
        fileIdentity: { calibration, ...launch.identities, final },
        killed: { ...launch.killed, toolPart: launch.killedPart, outbox: launch.owed },
        restart, hold: launch.hold,
        final: { toolPart: killed, outbox: { id: outbox.id, delivery: outbox.delivery, attempts: outbox.attempts,
          taskState: outbox.task_state, returnID: outbox.return_id }, passive: notice, returned: read.returned },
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
