// CP-ocp-115: read actual fixture facts, not a second copy of K's state machine.
import { Database } from "bun:sqlite"
import path from "node:path"
import { rows as readKRows } from "../peer/h/read"
import { type Home, request, until } from "./home"
import { beneath, canonicalDatabase, object } from "./manifest"
import { type CancelText, fixtureAgent, fixtureModel, type Intent, nativeRestartText, type Side, type Tool, type scriptedModel } from "./model"

type Model = ReturnType<typeof scriptedModel>
export type Call = {
  readonly session: string
  readonly message: string
  readonly call: string
  readonly output: string
  readonly metadata: unknown
}
type ToolTerminal =
  | (Call & { readonly state: "completed" })
  | (Omit<Call, "metadata"> & { readonly state: "error" })
type Item = {
  readonly id: string
  readonly delivery: string
  readonly peer_service: string
  readonly peer_session: string | null
  readonly task_state: string | null
  readonly return_id: string | null
}

export function requireFact(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

/**
 * CP-ocp-115 §28: a home whose file `Homes.offlineDatabase` has just proved stopped. The same checks the drive waits on
 * live read it once instead: the fact must already hold in the stopped file, so a stopped verdict re-runs the exact
 * live predicate rather than a weaker copy of it.
 */
export type StoppedHome = { readonly home: Home; readonly stopped: string }
export type Source = Home | StoppedHome

function isStopped(source: Source): source is StoppedHome {
  return "stopped" in source
}

function homeOf(source: Source): Home {
  return isStopped(source) ? source.home : source
}

/** Live: wait for the fact within `ms`. Stopped: read once; the fact must already hold. */
function settle<T>(source: Source, read: () => Promise<T | undefined>, ms: number, description: string): Promise<T> {
  if (!isStopped(source)) return until(read, ms, description)
  return read().then((value) => {
    requireFact(value !== undefined, `Not held in the stopped database: ${description}`)
    return value
  })
}

// Only an already-created home's canonical named file. No broad search, writes, or open connection between probes.
async function fixtureRead<T>(source: Source, read: (database: Database) => T) {
  const home = homeOf(source)
  requireFact(beneath(home.roots.home, home.roots.database), "Fixture database path escaped its home")
  const file = await canonicalDatabase(home.roots.database)
  requireFact(!isStopped(source) || source.stopped === file, "A stopped read must use the home's proven stopped file")
  const database = new Database(file, {
    readonly: true,
    create: false,
    strict: true,
  })
  try {
    return read(database)
  } finally {
    database.close(true)
  }
}

/** One read-only statement on a fixture file, finalized and closed (a labelled wait input when live). */
export function fixtureRows<T>(home: Source, sql: string, ...args: (string | number | null)[]) {
  return rows<T>(home, sql, ...args)
}

function rows<T>(home: Source, sql: string, ...args: (string | number | null)[]) {
  return fixtureRead(home, (database) => {
    const statement = database.query<T, (string | number | null)[]>(sql)
    try {
      return statement.all(...args)
    } finally {
      statement.finalize()
    }
  })
}

// Labelled fixture wait-probes when live. K's H verdicts use stopped snapshots; on a proven stopped file this is the same
// one-transaction reader as `offline`.
function peerWait(home: Source) {
  return fixtureRead(home, (db) => db.transaction(() => readKRows(db))())
}

/** K's typed rows from a proven stopped file, through the same reader. */
export function stoppedKRows(source: StoppedHome) {
  return peerWait(source)
}

/** K's typed rows live (a labelled wait input, re-run stopped by its caller's replay) or from a proven stopped file. */
export function kRowsOf(source: Source) {
  return peerWait(source)
}

/** Advance the held-guard plan only after its first real, counted pre-byte attempt resolved. Not verdict evidence. */
export function waitForFirstNoSend(home: Home, id: string, call: { session: string; message: string; call: string }) {
  return until(async () => {
    const { outbox } = await peerWait(home)
    const row = outbox.find((entry) => entry.id === id && entry.local_session === call.session &&
      entry.local_message === call.message && entry.local_call === call.call)
    if (row?.attempts === 1 && row.delivery === "owed" && row.in_flight === null && row.last_observation?.type === "notSent")
      return { attempts: row.attempts, nextAttempt: row.next_attempt_at, observation: row.last_observation.observation }
  }, 5_000, "live typed wait-probe of the first counted pre-byte attempt")
}

/**
 * Corpus barrier: the retried owned delivery decided accepted on attempt two, its claim cleared, and its passive notice
 * told and admitted, before the controller asks for any later input. A labelled live wait-probe; not verdict evidence.
 */
export function retriedDelivery(home: Home, id: string) {
  return until(async () => {
    const { outbox, localRows } = await peerWait(home)
    const row = outbox.find((entry) => entry.id === id)
    if (row?.delivery !== "accepted" || row.in_flight !== null || !row.told) return
    requireFact(row.attempts === 2 && row.last_observation?.type === "decided" && row.last_observation.observation === "accepted",
      "The retried delivery was not decided accepted on its second attempt")
    const told = localRows.find((entry) => entry.id === row.told)
    if (told?.kind !== "notice" || told.notice !== "delivery" || told.task !== id || told.recipient_session !== row.local_session ||
        told.admitted === "pending") return
    // Withdrawn or undeliverable also leave pending; only a successful admission lets the return follow it.
    requireFact(told.admitted === "admitted" || told.admitted === "read", "The passive notice left pending without being admitted")
    return { attempts: row.attempts, told: row.told, observation: row.last_observation, admitted: told.admitted }
  }, 35_000, "live typed wait-probe of the retried delivery's accepted decision and its passive notice")
}

/**
 * K's stored order of a group's peer inputs at their recipient (time_created, then id), so the controller can script the
 * exact citation a failure notice will carry. A labelled live wait-probe for the drive only; never verdict evidence.
 */
export function storedOrder(home: Home, ids: readonly string[]) {
  return fixtureRead(home, (db) => {
    const statement = db.query<{ id: string; time_created: number }, [string]>("SELECT id, time_created FROM _acf_interlink WHERE id = ?")
    try {
      const rows = ids.map((id) => {
        const found = statement.all(id)
        requireFact(found.length === 1, "Expected one live K row for each grouped item")
        return found[0]!
      })
      return rows.sort((x, y) => x.time_created - y.time_created || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))
    } finally {
      statement.finalize()
    }
  })
}

function post(home: Home, endpoint: `/${string}`, payload?: unknown, directory?: string) {
  return request(
    home,
    endpoint,
    {
      method: "POST",
      ...(payload === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          }),
      signal: AbortSignal.timeout(30_000),
    },
    directory,
  ).then((response) => {
    if (!response.ok) throw new Error(`Fixture native request ${response.status} at ${endpoint}`)
    return response
  })
}

/**
 * A labelled live wait input: one outbox row's kind and delivery, read once to build the exact text of the native
 * notice the harness must answer. It scores nothing; the verdict reads the stopped rows.
 */
export async function outboxDelivery(home: Home, id: string) {
  const found = await rows<{ id: string; kind: string; delivery: string; in_flight: number | null }>(home,
    "SELECT id, kind, delivery, in_flight FROM _acf_interlink_out WHERE id = ?", id)
  requireFact(found.length === 1, "Expected the exact outbox row")
  return found[0]!
}

/**
 * A labelled live wait input: the one peer notice row of `notice` kind for `task` from the exact peer service and holder,
 * once K has admitted it (not pending) and native holds its input under the row's ID. It returns the ID, the admission
 * and native's own record (inbox or transcript: text and stored-notice marker), never the row's `payload`, which
 * promotion clears (`il/projectors.ts:58-65`, `il/rows.ts:92-110`). It scores nothing.
 */
export function peerNoticeLanded(home: Home, task: string, service: string, holder: string, notice: string, within = 60_000) {
  return until(async () => {
    const { peerRows, native } = await peerWait(home)
    const found = peerRows.filter((row) => row.kind === "notice" && row.task === task && row.peer_service === service &&
      row.peer_session === holder && row.notice === notice)
    requireFact(found.length <= 1, "More than one peer notice of this kind for the task")
    const row = found[0]
    if (!row || row.admitted === "pending" || !native[row.id]) return
    return { id: row.id, admitted: row.admitted, native: native[row.id]! }
  }, within, `live typed wait-probe of the peer ${notice} notice for ${task}`)
}

/**
 * The one transcript user message in `session` whose whole text is exactly `text` (a labelled live wait input: it only
 * names the boundary native's revert acts on). Native's own revert then refuses an unknown or moved boundary.
 */
export async function userMessageByText(home: Home, session: string, text: string) {
  requireFact(/^ses_[A-Za-z0-9_-]+$/.test(session), "Not an exact owned fixture session ID")
  const found = (await rows<{ id: string; data: string }>(home,
    "SELECT id, data FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY seq", session))
    .filter((row) => {
      const value = JSON.parse(row.data) as { text?: unknown; content?: unknown }
      const parts = typeof value.text === "string" ? [value.text] : Array.isArray(value.content)
        ? value.content.flatMap((part) => part !== null && typeof part === "object" && (part as { type?: unknown }).type === "text" &&
          typeof (part as { text?: unknown }).text === "string" ? [(part as { text: string }).text] : [])
        : []
      return parts.join("") === text
    })
  requireFact(found.length === 1 && /^msg_[A-Za-z0-9_-]+$/.test(found[0]!.id), "Expected exactly one user message with the boundary's exact text")
  return found[0]!.id
}

/**
 * Native's revert, as a user's undo (`/api/session/:id/revert/stage` and `/commit`). Stage is messages-only
 * (`files: false`, K's plan): the fixture project holds no file change. Returns native's staged answer.
 */
export async function revertSession(home: Home, session: string, action: "stage" | "commit", messageID?: string) {
  requireFact(/^ses_[A-Za-z0-9_-]+$/.test(session) && (action === "stage") === (messageID !== undefined),
    "A revert stage names its exact message; a commit names none")
  if (action === "commit") {
    const response = await post(home, `/api/session/${session}/revert/commit`)
    requireFact(response.status === 204, `Native revert commit did not confirm (${response.status})`)
    return { action, status: response.status } as const
  }
  const response = await post(home, `/api/session/${session}/revert/stage`, { messageID, files: false })
  requireFact(response.status === 200, `Native revert stage did not answer 200 (${response.status})`)
  const answer = object(object(await response.json()).data)
  // A fresh stage with `files: false` answers the selected boundary and an explicit empty `restoreFiles`
  // (core/session/revert.ts:39-80). `messagesOnly` reports the transcript's snapshot coverage, not this request.
  requireFact(answer.messageID === messageID && Array.isArray(answer.restoreFiles) && answer.restoreFiles.length === 0,
    "Native did not stage the exact revert, restoring no file")
  return { action, status: response.status, staged: answer } as const
}

export async function startedInProject(source: Source, existing: string, started: string) {
  const home = homeOf(source)
  const locations = await rows<{ id: string; project_id: string; directory: string }>(
    source,
    "SELECT id, project_id, directory FROM session_v2 WHERE id IN (?, ?)",
    existing,
    started,
  )
  requireFact(
    locations.length === 2 &&
      locations[0].project_id === locations[1].project_id &&
      locations.every(
        ({ directory }) => path.isAbsolute(directory) && path.relative(home.roots.project, directory) === "",
      ),
    "Receiver's persistent native sessions do not share the exact prepared project",
  )
  const project = locations[0].project_id
  return { project, directory: path.relative(home.roots.project, locations[0].directory) }
}

/**
 * A started session bound to the home's own prepared project when the plan names no session there to compare with:
 * its directory is the prepared project, and its project ID is the one every other session in that directory holds
 * (at least one, the linked setup's own status session). No plan alias is borrowed.
 */
export async function startedInHomeProject(source: Source, started: string) {
  const home = homeOf(source)
  const inProject = (directory: string) => path.isAbsolute(directory) && path.relative(home.roots.project, directory) === ""
  const locations = await rows<{ id: string; project_id: string; directory: string }>(source,
    "SELECT id, project_id, directory FROM session_v2")
  const created = locations.find((row) => row.id === started)
  const others = locations.filter((row) => row.id !== started && inProject(row.directory))
  requireFact(created && path.isAbsolute(created.directory) && path.relative(home.roots.project, created.directory) === "" &&
    others.length > 0 && others.every((row) => row.project_id === created.project_id),
    "Receiver's started session is not in the home's exact prepared project")
  return { project: created.project_id, directory: "", anchors: others.map((row) => row.id) }
}

export async function firstTurn(home: Source, started: string, title: string, reply: string) {
  await settle(
    home,
    async () => {
      const row = (await rows<{ title: string }>(home, "SELECT title FROM session_v2 WHERE id = ?", started))[0]
      return row?.title === title ? row : undefined
    },
    4_000,
    "persisted title of the started fixture session",
  )
  const assistants = await rows<{ id: string; data: string }>(
    home,
    "SELECT id, data FROM session_message WHERE session_id = ? AND type = 'assistant' ORDER BY seq",
    started,
  )
  requireFact(successfulReply(assistants[0], reply), "The new session did not persist its successful first native reply")
  return { title, assistant: assistants[0]!.id }
}

/**
 * A peer start actually created at the receiver: the native input with the start's item ID, from the attested sender,
 * in exactly one session, and K's row for that item naming the same session with a stored numeric creation time.
 * Works live and on a stopped file; a missing row or session is absence, never creation.
 */
export async function peerStartCreated(source: Source, item: string, sender: string) {
  requireFact(/^msg_[A-Za-z0-9_-]+$/.test(item), "Not an exact peer item")
  const inputs = await rows<{ session_id: string; seq: number }>(source, `SELECT session_id, seq FROM session_message
    WHERE id = ? AND type = 'user'
      AND json_extract(data, '$.metadata.acf.origin.channel') = 'interlink-peer'
      AND json_extract(data, '$.metadata.acf.origin.attested.service') = ?`, item, sender)
  const kernel = await rows<{ recipient_session: string | null; created: number; created_at: number | null; kind: string }>(source,
    "SELECT recipient_session, created, created_at, kind FROM _acf_interlink WHERE id = ? AND peer_service = ?", item, sender)
  requireFact(inputs.length === 1 && kernel.length === 1 && kernel[0]!.kind === "task" && kernel[0]!.created === 1 &&
    typeof kernel[0]!.created_at === "number" && kernel[0]!.recipient_session === inputs[0]!.session_id,
    "The peer start was not created: no single attested input in its reserved session with K's stored creation")
  const first = await rows<{ id: string }>(source,
    "SELECT id FROM session_message WHERE session_id = ? ORDER BY seq LIMIT 1", inputs[0]!.session_id)
  requireFact(first[0]?.id === item, "The start's input is not its created session's first native message")
  return { recipient: inputs[0]!.session_id, seq: inputs[0]!.seq, createdAt: kernel[0]!.created_at }
}

export function nativePeerRecipient(home: Home, item: string, sender: string) {
  return until(async () => {
    const found = await rows<{ session_id: string }>(home, `SELECT session_id FROM session_message
      WHERE id = ? AND type = 'user'
        AND json_extract(data, '$.metadata.acf.origin.channel') = 'interlink-peer'
        AND json_extract(data, '$.metadata.acf.origin.attested.service') = ?`, item, sender)
    requireFact(found.length < 2, "One peer item appeared in multiple native sessions")
    return found[0]?.session_id
  }, 20_000, "native attested input for the recorded peer item")
}

function successfulReply(row: { data: string } | undefined, reply: string) {
  const message = row && object(JSON.parse(row.data))
  return (
    message &&
    message.error === undefined &&
    Array.isArray(message.content) &&
    message.content.map(object).some((part) => part.type === "text" && part.text === reply)
  )
}

/**
 * A peer input as native holds it, by the item's own ID in its recipient's history: the attested sending service and
 * session, the Interlink relation, the exact text, and the first assistant reply after it, successful with `reply`.
 */
export async function peerInputReceipt(
  source: Source,
  id: string,
  recipient: string,
  from: { readonly service: string; readonly session: string },
  relation: { readonly kind: string; readonly task?: string },
  match: (text: string) => boolean,
  reply: string,
) {
  // Native writes every peer input as a synthetic row (`il/rows.ts:358-367`).
  const inputs = await rows<{ seq: number; time: number; data: string }>(source,
    "SELECT seq, time_created AS time, data FROM session_message WHERE id = ? AND session_id = ? AND type = 'synthetic'", id, recipient)
  requireFact(inputs.length === 1, "The peer item is not one synthetic native input in its recipient's history")
  const input = inputs[0]!
  const data = object(JSON.parse(input.data))
  const acf = object(object(data.metadata).acf)
  const origin = object(acf.origin)
  const attested = object(origin.attested)
  const interlink = object(acf.interlink)
  requireFact(origin.channel === "interlink-peer" && attested.service === from.service && attested.sessionID === from.session &&
    interlink.kind === relation.kind && (relation.task === undefined || interlink.task === relation.task) &&
    typeof data.text === "string" && match(data.text), "The native peer input's attested origin, relation or text differs")
  const answers = await rows<{ id: string; seq: number; data: string }>(source,
    "SELECT id, seq, data FROM session_message WHERE session_id = ? AND type = 'assistant' AND seq > ? ORDER BY seq LIMIT 1",
    recipient, input.seq)
  requireFact(successfulReply(answers[0], reply), "The first reply after the native peer input is not the successful scripted one")
  return { id, seq: input.seq, time: input.time, reply: { id: answers[0]!.id, seq: answers[0]!.seq } }
}

/**
 * A peer item's one native input by its own ID, wherever native holds it (its recipient's inbox, or history once
 * promoted): recipient session, type, whole text, attested origin and relation. A labelled wait input when live.
 */
export async function nativePeerInput(source: Source, id: string) {
  // Both locations in one read transaction, so a promotion between two reads cannot hide the input or show it twice.
  // Native keeps an inbox entry's type in its own column, not in the payload (`session/sql.ts` SessionInboxTable).
  const { history, inbox } = await fixtureRead(source, (database) => database.transaction(() => {
    const read = <T>(sql: string) => {
      const statement = database.query<T, [string]>(sql)
      try {
        return statement.all(id)
      } finally {
        statement.finalize()
      }
    }
    return {
      history: read<{ session: string; type: string; data: string }>("SELECT session_id AS session, type, data FROM session_message WHERE id = ?"),
      inbox: read<{ session: string; type: string; payload: string }>("SELECT session_id AS session, type, payload FROM session_inbox WHERE id = ?"),
    }
  })())
  requireFact(history.length + inbox.length === 1, "The peer item is not exactly one native input")
  const where = history.length ? "history" as const : "inbox" as const
  const session = history[0]?.session ?? inbox[0]!.session
  const data = object(JSON.parse(history[0]?.data ?? inbox[0]!.payload))
  const type = history[0]?.type ?? inbox[0]!.type
  const acf = object(object(data.metadata).acf)
  const origin = object(acf.origin)
  return {
    id, where, session, type,
    text: typeof data.text === "string" ? data.text : undefined,
    channel: origin.channel,
    attested: { service: object(origin.attested).service, session: object(origin.attested).sessionID },
    relation: object(acf.interlink),
  }
}

/** The one successful reply between a tool message and a later notice, by its native row ID and position. */
export async function nativeReplyBetween(home: Source, session: string, toolMessage: string, noticeSeq: number, reply: string) {
  const candidates = await rows<{ id: string; seq: number; data: string }>(home,
    `SELECT id, seq, data FROM session_message WHERE session_id = ? AND type = 'assistant'
     AND seq > (SELECT seq FROM session_message WHERE id = ? AND session_id = ?) AND seq < ?`,
    session, toolMessage, session, noticeSeq)
  const replies = candidates.filter((row) => successfulReply(row, reply))
  requireFact(replies.length === 1,
    "The pending acknowledgement must succeed separately before admission of the accepted cancel notice")
  return { id: replies[0]!.id, seq: replies[0]!.seq }
}

export async function nativeNoticeReceipt(
  home: Source,
  recipient: string,
  task: string,
  cue: string | ((text: string) => boolean),
  reply?: string,
  attested?: { readonly service: string; readonly session: string },
) {
  const records = await rows<{ id: string; seq: number; time: number; text: string | null }>(
    home,
    `SELECT id, seq, time_created AS time, json_extract(data, '$.text') AS text FROM session_message
     WHERE session_id = ? AND type = 'synthetic'
       AND json_extract(data, '$.metadata.acf.interlink.kind') = 'notice'
       AND json_extract(data, '$.metadata.acf.interlink.task') = ?${attested ? `
       AND json_extract(data, '$.metadata.acf.origin.channel') = 'interlink-peer'
       AND json_extract(data, '$.metadata.acf.origin.attested.service') = ?
       AND json_extract(data, '$.metadata.acf.origin.attested.sessionID') = ?` : ""}`,
    recipient,
    task,
    ...(attested ? [attested.service, attested.session] : []),
  )
  const exact = records.filter(({ text }) => text !== null && (typeof cue === "string" ? text.includes(cue) : cue(text)))
  requireFact(exact.length === 1, "The native notice does not tie to the exact session and task")
  const { id, seq, time, text } = exact[0]
  requireFact(text !== null, "The selected native notice has no text")
  if (reply !== undefined) {
    const [assistant] = await rows<{ id: string; seq: number; time: number; data: string }>(
      home,
      `SELECT id, seq, time_created AS time, data FROM session_message WHERE session_id = ? AND type = 'assistant' AND seq > ? ORDER BY seq LIMIT 1`,
      recipient,
      seq,
    )
    requireFact(successfulReply(assistant, reply), "The sender did not persist its successful notice reply")
    return { id, seq, time, text, reply: { id: assistant!.id, seq: assistant!.seq, time: assistant!.time } }
  }
  return { id, seq, time, text }
}

export async function fixtureProjectID(home: Home, sessionID: string) {
  const facts = await rows<{ project: string; directory: string }>(home,
    "SELECT project_id AS project, directory FROM session_v2 WHERE id = ?", sessionID)
  requireFact(facts.length === 1 && /^[0-9a-f]{40}$/.test(facts[0]!.project) &&
    path.isAbsolute(facts[0]!.directory) && path.relative(home.roots.project, facts[0]!.directory) === "",
    "The stored sender must name this exact native fixture project")
  return facts[0]!.project
}

/** Native user Stop on the already validated fixture session, not the operational Interlink interrupt command. */
export function stopFixtureTurn(home: Home, recipient: string) {
  requireFact(/^ses_[A-Za-z0-9_-]+$/.test(recipient), "Not an exact owned fixture session ID")
  return request(home, `/api/session/${recipient}/interrupt`, { method: "POST", signal: AbortSignal.timeout(25_000) }).then(
    async (response) => {
      requireFact(response.ok && object(await response.json()).interrupted === true, `Fixture native Stop did not interrupt (${response.status})`)
      return { result: "interrupted", at: Date.now() } as const
    },
    (error: unknown) => {
      // The exercise can cut the connection before the native reply. A timeout/refusal is not that proof.
      const code = error !== null && typeof error === "object" && "code" in error ? error.code : undefined
      if (code !== "ConnectionClosed" && code !== "ECONNRESET" && code !== "EPIPE") throw error
      return { result: "connection-lost", at: Date.now() } as const
    },
  )
}

/**
 * Native's two exact interruption texts for a tool still running when its process ended: a graceful stop interrupts
 * the running step (`session/runner/step.ts` TOOLS_INTERRUPTED); after a kill, the restart settles the stale stored
 * call (`session/runner/llm.ts` settleStaleTools) with the tool's name.
 */
export const interruptedText = {
  stop: "Tool execution interrupted",
  kill: "Tool execution interrupted: interlink",
} as const

/** In a stopped witness, tie the host restart marker to the same authored call, terminalized as interrupted. */
export async function stoppedRestartReceipt(home: Source, session: string, call: string, reply: string, ended: keyof typeof interruptedText) {
  const native = await rows<{ id: string; seq: number; type: string; data: string }>(home,
    `SELECT id, seq, type, data FROM session_message WHERE session_id = ? AND type IN ('synthetic','assistant') ORDER BY seq`, session)
  const callRows = native.flatMap((row) => {
    if (row.type !== "assistant") return []
    const message = object(JSON.parse(row.data))
    return Array.isArray(message.content) ? message.content.map(object).flatMap((part) =>
      part.type === "tool" && part.id === call ? [{ part, row }] : []) : []
  })
  requireFact(callRows.length === 1 && callRows[0]!.part.name === "interlink", "Expected only the original native Interlink call")
  const { part, row } = callRows[0]!
  const state = object(part.state)
  const error = object(state.error)
  requireFact(state.status === "error" && error.type === "aborted" && error.message === interruptedText[ended],
    "Native recovery must retain the selected call as interrupted, not successful")
  const markers = native.filter((candidate) => {
    if (candidate.type !== "synthetic" || candidate.seq <= row.seq) return false
    const data = object(JSON.parse(candidate.data))
    return data.text === nativeRestartText && object(data.metadata).notice === "restart"
  })
  requireFact(markers.length === 1, "Expected one actual native restart marker after the original call")
  const marker = markers[0]!
  const answer = native.find((candidate) => candidate.type === "assistant" && candidate.seq > marker.seq)
  requireFact(successfulReply(answer, reply), "Expected a native text-only reply after restart without another call")
  return { session, call, toolMessage: row.id, marker: marker.id, markerSeq: marker.seq, answer: answer!.id, answerSeq: answer!.seq }
}

/** A native 404 must name the exact intended session; an auth, routing, transport or parse error is not absence. */
export async function probeReservedSession(home: Home, sessionID: string, item: string) {
  requireFact(/^ses_[A-Za-z0-9_-]+$/.test(sessionID) && /^msg_[A-Za-z0-9_-]+$/.test(item), "Not an exact stopped reservation")
  const response = await request(home, `/api/session/${sessionID}`)
  const body = object(await response.json())
  const at = Date.now()
  if (response.status === 404 && body._tag === "SessionNotFoundError" && body.sessionID === sessionID)
    return { sessionID, exists: false, prompted: false, at }
  requireFact(response.ok && object(body.data).id === sessionID, `Native exact session lookup failed (${response.status})`)
  const inputs = await rows<{ id: string }>(home, `SELECT id FROM session_message WHERE session_id = ? AND id = ?
    UNION ALL SELECT id FROM session_inbox WHERE session_id = ? AND id = ?`, sessionID, item, sessionID, item)
  return { sessionID, exists: true, prompted: inputs.length > 0, at }
}

export async function nativeNotice(...args: Parameters<typeof nativeNoticeReceipt>) {
  const { seq, time } = await nativeNoticeReceipt(...args)
  return { seq, time }
}

/** One selector for native notices in both locations, used live and against a stopped file. */
const noticeCandidatesSQL = `SELECT id, payload AS data, 'pending' AS source FROM session_inbox WHERE session_id = ? AND type = 'synthetic'
       AND json_extract(payload, '$.metadata.acf.interlink.kind') = 'notice'
       AND (? IS NULL OR json_extract(payload, '$.metadata.acf.interlink.task') = ?)
     UNION ALL
     SELECT id, data, 'history' AS source FROM session_message WHERE session_id = ? AND type = 'synthetic'
       AND json_extract(data, '$.metadata.acf.interlink.kind') = 'notice'
       AND (? IS NULL OR json_extract(data, '$.metadata.acf.interlink.task') = ?)`
type CandidateRow = { id: string; data: string; source: "pending" | "history" }
const candidateArgs = (session: string, task: string | undefined) => {
  const target = task ?? null
  return [session, target, target, session, target, target] as const
}
function candidatesFrom(found: readonly CandidateRow[], match: (text: string) => boolean) {
  return found.flatMap((row) => {
    const data = object(JSON.parse(row.data))
    return typeof data.text === "string" && match(data.text) ? [{ ...row, text: data.text }] : []
  })
}

/** Count native notices in both locations. A differently worded or unmarked delivery is still a notice. */
export async function nativeNoticeCandidates(home: Source, session: string, task: string | undefined, match: (text: string) => boolean) {
  return candidatesFrom(await rows<CandidateRow>(home, noticeCandidatesSQL, ...candidateArgs(session, task)), match)
}

/** A passive receipt additionally requires the exact persisted, native stored-notice marker. */
export async function nativeStoredNotices(home: Source, session: string, task: string | undefined, match: (text: string) => boolean) {
  return (await nativeNoticeCandidates(home, session, task, match)).filter((row) => {
    const data = object(JSON.parse(row.data))
    const meta = object(data.metadata)
    if (!meta.stored_notice) return false
    const marker = object(meta.stored_notice)
    return marker.producer === "interlink" && marker.key === row.id && marker.kind === "event"
  })
}

export async function session(home: Home, label: string, mode: "normal" | "project-off" = "normal") {
  const directory = mode === "normal" ? home.roots.project : home.offProject
  requireFact(directory, "Project configuration control wasn't prepared for this home")
  const response = object(
    await (
      await post(
        home,
        "/api/session",
        {
          title: label,
          location: { directory },
          agent: fixtureAgent,
          model: fixtureModel,
        },
        directory,
      )
    ).json(),
  )
  const info = object(response.data)
  requireFact(typeof info.id === "string" && /^ses_[A-Za-z0-9_-]+$/.test(info.id), "Native session ID missing")
  return info.id
}

export function prompt(home: Home, session: string, text: string, directory?: string) {
  // One admission attempt. Never use a new message ID to compensate for an ambiguous request.
  return post(home, `/api/session/${session}/prompt`, { text, resume: true }, directory)
}

export function idle(home: Home, session: string, directory?: string) {
  return post(home, `/api/experimental/session/${session}/wait`, undefined, directory).then(() => undefined)
}

export function seen(model: Model, label: string, within = 20_000) {
  return until(async () => model.observations().find((encoded) => encoded.label === label), within, label)
}

export function response(
  model: Model,
  side: Side,
  label: string,
  text: string,
  options?: Pick<Intent, "hold" | "expectRemoteField" | "expectInterlink">,
) {
  model.enqueue(side, { label, cue: { role: "user", text }, reply: { text: "Fixture reply" }, ...options })
}

export async function tool(
  home: Home,
  side: Side,
  session: string,
  model: Model,
  label: string,
  name: Tool,
  args: unknown,
  remoteField?: boolean,
): Promise<Call & { readonly state: "completed" }> {
  armTool(model, side, label, { role: "user", text: label }, { tool: name, args }, { remoteField })
  await prompt(home, session, label)
  const result = await settleTool(home, session, model, label, name)
  requireFact(result.state === "completed", "Scripted invocation did not complete as the real tool")
  return result
}

export function armTool(
  model: Model,
  side: Side,
  label: string,
  cue: Intent["cue"],
  reply: Extract<Intent["reply"], { readonly tool: Tool }>,
  options?: { remoteField?: boolean; cancelRetry?: CancelText },
) {
  model.enqueue(
    side,
    {
      label,
      cue,
      reply,
      expectRemoteField: options?.remoteField,
    },
    {
      label: `${label}-Complete`,
      cue: options?.cancelRetry
        ? { role: "cancel-continuation", after: label, ...options.cancelRetry }
        : { role: "tool", after: label },
      reply: { text: "Fixture completed" },
    },
  )
}

/** A planned refusal is terminal evidence too, but never supplies success metadata. */
export async function settleTool(home: Home, session: string, model: Model, label: string, name: Tool): Promise<ToolTerminal> {
  const started = await seen(model, label)
  await seen(model, `${label}-Complete`)
  await idle(home, session)
  const call = `FixtureCall${started.call}`
  // Fresh messages store their content inline. Native history prefers split parts on a migrated message.
  const matches = await rows<{ message_id: string; data: string }>(
    home,
    `SELECT message_id, data FROM session_part WHERE session_id = ? AND type = 'tool' AND call_id = ?
     UNION ALL
     SELECT m.id, p.value FROM session_message m JOIN json_each(m.data, '$.content') p
     WHERE m.session_id = ? AND m.type = 'assistant' AND json_extract(p.value, '$.type') = 'tool'
       AND json_extract(p.value, '$.id') = ?
       AND NOT EXISTS (SELECT 1 FROM session_part s WHERE s.message_id = m.id)`,
    session,
    call,
    session,
    call,
  )
  requireFact(matches.length === 1, "No unique persisted native tool part for the scripted call")
  const part = object(JSON.parse(matches[0].data))
  const state = object(part.state)
  requireFact(part.name === name, "Persisted native tool is not the named invocation")
  const identity = { session, call, message: matches[0].message_id }
  const terminal = toolOutput(state)
  return { ...identity, ...terminal }
}

/**
 * A live-read verdict input, by its native identity, for the stopped re-read before scoring. `name` is the verdict's
 * alias; `tool` is the native tool name the live selector required. A notice carries the qualifiers its live selector
 * checked; a count carries its selector and the exact matched row IDs.
 */
export type Attested =
  | { readonly kind: "tool"; readonly name: string; readonly tool: string; readonly session: string; readonly call: string;
      readonly message: string; readonly state: "completed" | "error"; readonly output: string; readonly metadata?: unknown }
  | { readonly kind: "notice"; readonly name: string; readonly session: string; readonly id: string; readonly text: string;
      readonly facts: NoticeFacts }
  | { readonly kind: "count"; readonly name: string; readonly session: string; readonly task: string | null;
      readonly selector: string; readonly match: (text: string) => boolean; readonly ids: readonly string[] }

/** The qualifiers a notice selector checks, shared by the live and stopped reads; its location may move inbox→history. */
export type NoticeFacts = {
  readonly type: string
  readonly interlink: { readonly kind: unknown; readonly task: unknown }
  readonly stored: unknown
}
export function noticeFacts(type: string, data: string): NoticeFacts {
  const meta = object(object(JSON.parse(data)).metadata)
  const interlink = object(object(meta.acf).interlink)
  return { type, interlink: { kind: interlink.kind, task: interlink.task }, stored: meta.stored_notice ?? null }
}
const noticeRowSQL = `SELECT session_id AS session, type, data, 'history' AS source FROM session_message WHERE id = ?
       UNION ALL SELECT session_id, type, payload, 'pending' FROM session_inbox WHERE id = ?`
type NoticeRow = { session: string; type: string; data: string; source: "history" | "pending" }

/** The live notice row's qualifiers, through the stopped reader's own selector; a labelled wait input only. */
export async function liveNoticeFacts(home: Home, id: string) {
  const found = await rows<NoticeRow>(home, noticeRowSQL, id, id)
  requireFact(found.length === 1, "The live notice is not one native row")
  return noticeFacts(found[0]!.type, found[0]!.data)
}

/** A count's exact matched row IDs, sorted, from the shared candidate selector. */
export async function countedNotices(home: Home, session: string, task: string | undefined, match: (text: string) => boolean) {
  return (await nativeNoticeCandidates(home, session, task, match)).map((row) => row.id).sort()
}

/** The digestible form of an entry: a count's predicate is named by its selector, not serialized. */
export function attestedRecord(entry: Attested) {
  if (entry.kind !== "count") return entry
  const { match: _match, ...rest } = entry
  return rest
}

/** Key-order-independent JSON, for comparing a stored value read twice. */
export function canonicalJSON(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(",")}]`
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJSON((value as Record<string, unknown>)[key])}`).join(",")}}`
  return JSON.stringify(value) ?? "undefined"
}

type StoppedValue =
  | { readonly message: string; readonly tool: unknown; readonly state: "completed" | "error"; readonly output: string; readonly metadata?: unknown }
  | { readonly message: string; readonly tool: unknown; readonly invalid: string }
  | { readonly session: string; readonly text: unknown; readonly facts: NoticeFacts; readonly source: string }
  | { readonly ids: readonly string[] }

/**
 * The exact fields a stopped re-read compares for one input, live side: the same projection decides equality and
 * digests both sides of a report, so equal values always show equal digests. The selection keys (session, call, id)
 * are not compared values; they chose the stopped row.
 */
export function comparedLive(entry: Attested): unknown {
  if (entry.kind === "tool")
    return { tool: entry.tool, message: entry.message, state: entry.state, output: entry.output, metadata: entry.metadata }
  if (entry.kind === "count") return { ids: [...entry.ids].sort() }
  return { session: entry.session, text: entry.text, facts: entry.facts }
}

/** The stopped side of `comparedLive`; a stopped part that is not terminal stays its own (unequal) record. */
export function comparedStopped(stopped: StoppedValue | undefined): unknown {
  if (stopped === undefined) return null
  if ("invalid" in stopped) return stopped
  if ("ids" in stopped) return { ids: stopped.ids }
  if ("output" in stopped)
    return { tool: stopped.tool, message: stopped.message, state: stopped.state, output: stopped.output,
      metadata: stopped.state === "completed" ? stopped.metadata : undefined }
  return { session: stopped.session, text: stopped.text, facts: stopped.facts }
}

const comparedEqual = (entry: Attested, stopped: StoppedValue) =>
  canonicalJSON(comparedLive(entry)) === canonicalJSON(comparedStopped(stopped))

/**
 * Re-read live verdict inputs from a stopped fixture's database (the path its `offlineDatabase` returned): each tool part
 * by (session, call) through the same split/inline precedence, with its native name; each notice by its row ID with the
 * qualifiers its live selector checked; each count through the same candidate selector. Returns the stopped values and
 * every difference, one per input, including a stopped part that is not terminal; the caller reports a difference as a
 * finding and never reconciles it. Read-only; finalized.
 */
export function stoppedAttestation(file: string, entries: readonly Attested[]) {
  const database = new Database(file, { readonly: true, create: false, strict: true })
  try {
    const part = database.query<{ message_id: string; data: string }, [string, string, string, string]>(
      `SELECT message_id, data FROM session_part WHERE session_id = ? AND type = 'tool' AND call_id = ?
       UNION ALL
       SELECT m.id, p.value FROM session_message m JOIN json_each(m.data, '$.content') p
       WHERE m.session_id = ? AND m.type = 'assistant' AND json_extract(p.value, '$.type') = 'tool'
         AND json_extract(p.value, '$.id') = ?
         AND NOT EXISTS (SELECT 1 FROM session_part s WHERE s.message_id = m.id)`)
    const row = database.query<NoticeRow, [string, string]>(noticeRowSQL)
    const candidates = database.query<CandidateRow, [string, string | null, string | null, string, string | null, string | null]>(noticeCandidatesSQL)
    type Read = { entry: Attested; stopped: StoppedValue | undefined; difference: string | undefined }
    // A malformed stopped row is a difference for its own input, reported with the rest, never an escape from the report.
    const guarded = (entry: Attested, read: () => Read): Read => {
      try {
        return read()
      } catch (error) {
        return { entry, stopped: undefined, difference: `malformed stopped row: ${error instanceof Error ? error.message : String(error)}` }
      }
    }
    try {
      return entries.map((entry) => guarded(entry, (): Read => {
        if (entry.kind === "tool") {
          const found = part.all(entry.session, entry.call, entry.session, entry.call)
          if (found.length !== 1) return { entry, stopped: undefined, difference: `${found.length} stopped parts for ${entry.call}` }
          const data = object(JSON.parse(found[0]!.data))
          const state = object(data.state)
          let terminal: ReturnType<typeof toolOutput>
          try {
            terminal = toolOutput(state)
          } catch (error) {
            const invalid = `stopped part is not a terminal tool state (${String(state.status)}): ${error instanceof Error ? error.message : String(error)}`
            return { entry, stopped: { message: found[0]!.message_id, tool: data.name, invalid }, difference: invalid }
          }
          const stopped: StoppedValue = { message: found[0]!.message_id, tool: data.name, ...terminal }
          return { entry, stopped, difference: comparedEqual(entry, stopped) ? undefined : "live and stopped tool part differ" }
        }
        if (entry.kind === "count") {
          const ids = candidatesFrom(candidates.all(...candidateArgs(entry.session, entry.task ?? undefined)), entry.match)
            .map((value) => value.id).sort()
          const stopped: StoppedValue = { ids }
          return { entry, stopped, difference: comparedEqual(entry, stopped) ? undefined : "live and stopped counted notices differ" }
        }
        const found = row.all(entry.id, entry.id)
        if (found.length !== 1) return { entry, stopped: undefined, difference: `${found.length} stopped rows for ${entry.id}` }
        const text = object(JSON.parse(found[0]!.data)).text
        const stopped: StoppedValue = { session: found[0]!.session, text, facts: noticeFacts(found[0]!.type, found[0]!.data), source: found[0]!.source }
        return { entry, stopped, difference: comparedEqual(entry, stopped) ? undefined : "live and stopped notice differ" }
      }))
    } finally {
      part.finalize()
      row.finalize()
      candidates.finalize()
    }
  } finally {
    database.close(true)
  }
}

export function toolOutput(state: Record<string, unknown>) {
  if (state.status === "error") {
    const message = object(state.error).message
    requireFact(typeof message === "string" && message.length > 0, "No persisted native tool refusal text")
    return { state: "error" as const, output: message }
  }
  requireFact(
    state.status === "completed" && Array.isArray(state.content),
    "Scripted invocation did not complete as the real tool",
  )
  const output = state.content
    .map(object)
    .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
    .join("\n")
  requireFact(output !== "", "No persisted native tool output text")
  return { state: "completed" as const, output, metadata: state.metadata }
}

export function launchMetadata(raw: unknown, expected: { id: string; peer_service: string }) {
  requireFact(raw, "No persisted CP-ocp-113 tool-success metadata")
  const { kind, id, task, service, delivery, ...other } = object(raw)
  requireFact(
    kind === "task" &&
      id === expected.id &&
      task === id &&
      service === expected.peer_service &&
      typeof delivery === "string" &&
      ["owed", "uncertain", "accepted", "refused", "withdrawn", "expired", "ended"].includes(delivery) &&
      !Object.hasOwn(other, "recipient"),
    "Persisted remote launch metadata does not match the actual task and peer service",
  )
  // A later durable outbox state corroborates identity; these values are from the completed tool part itself.
  return { kind, id, task, service, delivery }
}

export async function item(home: Source, call: Pick<Call, "session" | "message" | "call">, kind: "task" | "message" | "start") {
  return settle(
    home,
    async () => {
      const found = (await peerWait(home)).outbox.filter(
        (row) => row.local_session === call.session && row.local_message === call.message && row.local_call === call.call && row.kind === kind,
      )
      requireFact(found.length < 2, "The native call produced more than one outbox record")
      const row = found[0]
      if (row && ["refused", "withdrawn", "ended", "expired"].includes(row.delivery))
        throw new Error("Remote item reached a non-accepting final state")
      return row?.delivery === "accepted" ? row : undefined
    },
    35_000,
    `accepted ${kind} outbox item`,
  )
}

export async function cancellation(caller: Source, receiver: Source, call: Pick<Call, "session">, task: Pick<Item, "id" | "peer_service">,
  sourceService: string) {
  // K keys cancel on (task, notice_key), not on the tool call triple used for task/message/start.
  return settle(
    caller,
    async () => {
      const sent = (await peerWait(caller)).outbox.find(
        (row) => row.kind === "cancel" && row.notice_key === "cancel" && row.task === task.id &&
          row.local_session === call.session && row.peer_service === task.peer_service,
      )
      if (sent?.delivery !== "accepted") return
      const { receipts, peerRows } = await peerWait(receiver)
      const accepted = receipts.find((row) => row.id === sent.id && row.peer_service === sourceService && row.kind === "cancel")
      const target = peerRows.find((row) => row.id === task.id && row.peer_service === sourceService)
      requireFact(
        accepted?.decision === "accepted" && target?.state === "cancelled" && target.read_seq === null,
        "Cancel was not accepted by the right receiver with the target still unread",
      )
      return sent
    },
    35_000,
    "accepted cancellation tied to the exact task",
  )
}

export async function received(
  home: Source,
  id: string,
  from: { service: string; session: string },
  options: { expected?: string; created?: boolean; unread?: boolean } = {},
) {
  return settle(
    home,
    async () => {
      const { receipts, peerRows } = await peerWait(home)
      const proof = peerRows.find((row) => row.id === id && row.peer_service === from.service)
      const decision = receipts.find((row) => row.id === id && row.peer_service === from.service)?.decision
      if (!proof || !decision) return
      requireFact(
        proof.sender_session === null &&
          proof.peer_session === from.session &&
          decision === "accepted" &&
          (options.expected === undefined || proof.recipient_session === options.expected) &&
          proof.created === (options.created ?? false),
        "Receipt or durable peer attribution differs from the expected home/session",
      )
      if (options.unread) requireFact(proof.read_seq === null, "Queued cancel fixture was read before cancellation")
      else {
        if (proof.admitted !== "read") return
        const [origin] = await rows<{ channel: string | null; attested: string | null }>(home,
          `SELECT json_extract(data, '$.metadata.acf.origin.channel') AS channel,
                  json_extract(data, '$.metadata.acf.origin.attested.service') AS attested
           FROM session_message WHERE id = ? AND session_id = ?`, id, proof.recipient_session)
        if (origin?.channel !== "interlink-peer" || origin.attested !== from.service) return
      }
      return proof
    },
    30_000,
    "durable peer receipt and native input",
  )
}

export async function terminalTask(home: Source, task: Pick<Item, "id">, want: "returned" | "cancelled") {
  return settle(
    home,
    async () => {
      const result = (await peerWait(home)).outbox.find((row) => row.id === task.id)
      if (result?.task_state !== want) return
      return result
    },
    30_000,
    `native terminal task ${want}`,
  )
}

export async function sameService(home: Source, call: Pick<Call, "session" | "message" | "call">, holder: string) {
  const matches = await rows<{ id: string; sender_session: string; recipient_session: string; admitted: string }>(
    home,
    `SELECT id, sender_session, recipient_session, admitted FROM _acf_interlink
     WHERE sender_session = ? AND sender_message = ? AND sender_call = ? AND kind = 'message'`,
    call.session,
    call.message,
    call.call,
  )
  requireFact(
    matches.length === 1 && matches[0].recipient_session === holder && matches[0].admitted === "read",
    "Same-service send did not create the expected native read row",
  )
  requireFact(!(await peerWait(home)).present.outbox, "Never-enrolled control unexpectedly has a peer outbox")
  return matches[0].id
}
