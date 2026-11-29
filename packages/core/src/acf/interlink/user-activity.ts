export * as InterlinkUserActivity from "./user-activity.js"

import { sql, type SQL } from "drizzle-orm"
import { Effect } from "effect"
import { AcfUserActivity } from "@opencode/schema/acf-user-activity"
import type { InterlinkBase } from "./base.js"

// CP-ocp-125 4.3: User Activity, read live on each request and stored nowhere. One read is one deferred read
// transaction: the boundary's check, the form answers' walk, the messages' walk and the live joins see one snapshot,
// and every walk and lookup is bounded. Nothing is written.

/**
 * A position in the shared order, newest first: a message at (time, 1, rowid), a form answer at (time, 0, task ID).
 * A millisecond's messages come before its form answers.
 */
export type Key =
  | { readonly kind: "message"; readonly time: number; readonly rowid: number; readonly id: string }
  | { readonly kind: "form"; readonly time: number; readonly id: string }

/** Positive when `a` is newer than `b` in the shared order. */
export const compare = (a: Key, b: Key) => {
  if (a.time !== b.time) return a.time - b.time
  if (a.kind !== b.kind) return a.kind === "message" ? 1 : -1
  if (a.kind === "message" && b.kind === "message") return a.rowid - b.rowid
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/**
 * The opaque cursor: the boundary's whole key, as UTF-8 JSON in base64url. A message ID is any text after `msg_`
 * (`SessionMessage.ID`), so the key's JSON is encoded as UTF-8 rather than read as Latin-1 (audit M2).
 */
export const encode = (key: Key) => {
  const value =
    key.kind === "message" ? { t: key.time, k: "m", r: key.rowid, i: key.id } : { t: key.time, k: "f", i: key.id }
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url")
}

const base64url = /^[A-Za-z0-9_-]*$/
/** Malformed UTF-8 is refused rather than replaced. */
const utf8 = new TextDecoder("utf-8", { fatal: true })

const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value)
const id = (value: unknown): value is string => typeof value === "string" && value.startsWith("msg_")

/** A decoded cursor's key, or undefined when it has the wrong shape (4.3 step 1). */
const shaped = (json: unknown): Key | undefined => {
  if (typeof json !== "object" || json === null || Array.isArray(json)) return undefined
  const value = json as Record<string, unknown>
  if (!integer(value.t) || value.t < 0 || !id(value.i)) return undefined
  if (value.k === "m" && integer(value.r) && value.r > 0 && Object.keys(value).length === 4)
    return { kind: "message", time: value.t, rowid: value.r, id: value.i }
  if (value.k === "f" && Object.keys(value).length === 3) return { kind: "form", time: value.t, id: value.i }
  return undefined
}

/** The cursor's key, or undefined when it does not decode or its key has the wrong shape (4.3 step 1). */
export const decode = (cursor: string) =>
  Effect.try(() => {
    if (!base64url.test(cursor)) throw new Error("not base64url")
    return JSON.parse(utf8.decode(Buffer.from(cursor, "base64url"))) as unknown
  }).pipe(
    Effect.map(shaped),
    Effect.orElseSucceed(() => undefined),
  )

/** `limit`, clamped to 1-50 before any SQL; the maximum when absent. */
export const clamp = (limit: number | undefined) =>
  limit === undefined || !Number.isFinite(limit)
    ? AcfUserActivity.pageLimit
    : Math.min(AcfUserActivity.pageLimit, Math.max(1, Math.trunc(limit)))

/** Index entries one statement of the walk reads before the next one continues below its last (4.3 step 3). */
export const CHUNK = 2_000

/** The message filter: the origin says the terminal client sent it, and it is no handover copy. */
const kept = sql.raw(
  `coalesce(json_extract(m.data, '$.metadata.acf.origin.kind') = 'user' AND json_type(m.data, '$.metadata.acf.copyOf') IS NOT 'text', 0)`,
)

/** A position the message walk reads strictly below: a message's (time, rowid), or a whole millisecond. */
export type Below = { readonly time: number; readonly rowid?: number } | undefined

/**
 * The candidate seeks below a position, in order, on `session_message_time_created_idx`: within its millisecond,
 * below its rowid (the bucket seek), then earlier milliseconds (the earlier seek). A whole millisecond has only the
 * earlier seek; the top, one seek over everything.
 */
export const seeks = (below: Below): SQL[] => {
  if (below === undefined) return [sql`1 = 1`]
  const earlier = sql`time_created < ${below.time}`
  return below.rowid === undefined ? [earlier] : [sql`time_created = ${below.time} AND rowid < ${below.rowid}`, earlier]
}

/** The first `count` index entries of one seek, newest first: a covering search of the time index. */
const candidates = (seek: SQL, count: number) =>
  sql`SELECT time_created AS t, rowid AS r FROM session_message WHERE ${seek} ORDER BY time_created DESC, rowid DESC LIMIT ${count}`

/**
 * The walk's statement (4.3): the candidates, joined by rowid to read each one's `type` and, for `user` records only,
 * whether its origin passes. The outer order is the candidates' own, so SQLite runs them as a co-routine with no sort.
 */
export const walkStatement = (seek: SQL, count: number) =>
  sql`SELECT c.t AS t, c.r AS r, m.id AS id, m.session_id AS session, m.seq AS seq, ${kept} AS ok
    FROM (${candidates(seek, count)}) c JOIN session_message m ON m.rowid = c.r
    WHERE m.type = 'user' ORDER BY c.t DESC, c.r DESC`

/** The last of a seek's first `count` entries, when it has that many; from the covering index alone. */
export const lastStatement = (seek: SQL, count: number) =>
  sql`SELECT t, r FROM (${candidates(seek, count)}) LIMIT 1 OFFSET ${count - 1}`
export const countStatement = (seek: SQL, count: number) => sql`SELECT count(*) AS n FROM (${candidates(seek, count)})`

/** The form answers' statements below a boundary, through `_acf_user_task_closed_idx`, newest first. */
const formColumns = sql.raw(
  `id, sender_session, sender_message, sender_call, subject, state, answered_by, time_closed FROM _acf_user_task`,
)
export const formSeeks = (boundary: Key | undefined): ((count: number) => SQL)[] => {
  const order = sql.raw(`ORDER BY time_closed DESC, id DESC`)
  if (boundary === undefined)
    return [(count) => sql`SELECT ${formColumns} WHERE time_closed IS NOT NULL ${order} LIMIT ${count}`]
  // Below a message boundary the form answers resume at the top of its millisecond, which orders them after it.
  if (boundary.kind === "message")
    return [
      (count) =>
        sql`SELECT ${formColumns} WHERE time_closed IS NOT NULL AND time_closed <= ${boundary.time} ${order} LIMIT ${count}`,
    ]
  return [
    (count) =>
      sql`SELECT ${formColumns} WHERE time_closed IS NOT NULL AND time_closed = ${boundary.time} AND id < ${boundary.id} ORDER BY id DESC LIMIT ${count}`,
    (count) =>
      sql`SELECT ${formColumns} WHERE time_closed IS NOT NULL AND time_closed < ${boundary.time} ${order} LIMIT ${count}`,
  ]
}

interface FormRow {
  readonly id: string
  readonly sender_session: string
  readonly sender_message: string
  readonly sender_call: string
  readonly subject: string
  readonly state: string
  readonly answered_by: string | null
  readonly time_closed: number
}

interface WalkRow {
  readonly t: number
  readonly r: number
  readonly id: string
  readonly session: string
  readonly seq: number
  readonly ok: number
}

interface SessionRow {
  readonly id: string
  readonly title: string | null
  readonly project: string
  readonly agent: string | null
  readonly parent: string | null
  readonly archived: number | null
  readonly forked: string | null
  readonly boundary: string | null
}

interface ContentRow {
  readonly r: number
  readonly text: string | null
  readonly files: string
  readonly skills: string
  readonly via: string | null
  readonly task: string | null
  readonly subject: string | null
}

const zero = (): { -readonly [K in keyof AcfUserActivity.Spent]: number } => ({
  candidates: 0,
  revisits: 0,
  bodies: 0,
  tasks: 0,
  sessions: 0,
  forks: 0,
  boundaries: 0,
  calls: 0,
  links: 0,
})

const list = (values: readonly string[]) =>
  sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )

/**
 * An event ID as a message ID (`SessionMessage.ID.fromEvent`): `msg_` and the event ID's body, in `Identifier`'s
 * current shape (12 hex digits of time, 14 base62 characters) or its January 2026 legacy shape (`schema/src/identifier.ts`).
 */
const eventBody = /^msg_(?:[0-9a-f]{12}[0-9A-Za-z]{14}|[0-9a-f]{11}[0-9A-Za-z]{8,12})$/

/**
 * The fork's copy prefix from its first record by seq, when that record is a copy: its ID is an event ID's body as a
 * message ID, `_`, and its own seq. A fork whose first record is its own (it copied nothing, or an undo removed every
 * copy) has none.
 */
export const forkPrefix = (id: string, seq: number) => {
  const suffix = `_${seq}`
  if (!id.endsWith(suffix)) return undefined
  const prefix = id.slice(0, -suffix.length)
  return eventBody.test(prefix) ? prefix : undefined
}

/** Each forked session's first record by seq: one search of `session_message_session_seq_idx` per session. */
export const forkStatement = (sessions: readonly string[]) =>
  sql.join(
    sessions.map(
      (session) =>
        sql`SELECT * FROM (SELECT session_id AS session, id, seq FROM session_message WHERE session_id = ${session} ORDER BY seq LIMIT 1)`,
    ),
    sql` UNION ALL `,
  )

export interface Hooks {
  /** Runs after both walks and before the live joins, inside the read's transaction (T7's snapshot case). */
  readonly walked?: () => Effect.Effect<void>
}

export interface Interface {
  readonly read: (input: { readonly cursor?: string; readonly limit?: number }) => Effect.Effect<AcfUserActivity.Read>
}

export const make = (base: InterlinkBase.Part, hooks?: Hooks): Interface => {
  const db = base.db
  /**
   * One deferred read transaction (2.3, R1). It holds the process's one connection until the read ends, so no write
   * lands between the boundary's check, the walks and the joins.
   */
  const snapshot = <A, E>(effect: Effect.Effect<A, E>) =>
    db.transaction(() => effect, { behavior: "deferred" }).pipe(Effect.orDie)

  /**
   * Step 2: the form answers below the boundary, at most `formLimit` rows read, keeping stored-answered rows with a form's
   * ID, at most `limit`. The frontier is the last kept row if the cap stopped the read, else the last row read if the
   * row limit did.
   */
  const forms = (boundary: Key | undefined, limit: number, spent: ReturnType<typeof zero>) =>
    Effect.gen(function* () {
      const found: FormRow[] = []
      let frontier: Key | undefined
      let read = 0
      for (const statement of formSeeks(boundary)) {
        if (frontier !== undefined || read >= AcfUserActivity.formLimit) break
        const rows = yield* db.all<FormRow>(statement(AcfUserActivity.formLimit - read))
        spent.tasks += rows.length
        for (const row of rows) {
          read++
          if (row.state !== "answered" || !row.answered_by?.startsWith("frm_")) continue
          found.push(row)
          if (found.length === limit) {
            frontier = { kind: "form", time: row.time_closed, id: row.id }
            break
          }
        }
        const last = rows.at(-1)
        if (frontier === undefined && read >= AcfUserActivity.formLimit && last)
          frontier = { kind: "form", time: last.time_closed, id: last.id }
      }
      return { found, frontier }
    })

  /**
   * Step 3: the messages below the boundary, at most `walkLimit` index entries, keeping those the filter passes, at most
   * `limit`. Each statement reads at most `CHUNK` entries and the next continues below its last, so the walk stops
   * within a chunk of where the cap is reached. The frontier is the last kept record if the cap stopped the walk, else
   * the last entry if the entry limit did, else none: the walk reached the oldest record.
   */
  const messages = (start: Below, limit: number, spent: ReturnType<typeof zero>) =>
    Effect.gen(function* () {
      const found: WalkRow[] = []
      let below = start
      for (;;) {
        const budget = AcfUserActivity.walkLimit - spent.candidates
        let chunk = Math.min(CHUNK, budget)
        let full = false
        for (const seek of seeks(below)) {
          if (chunk === 0) break
          const rows = yield* db.all<WalkRow>(walkStatement(seek, chunk))
          spent.bodies += rows.length
          for (const row of rows) {
            if (!row.ok) continue
            found.push(row)
            if (found.length === limit) {
              // How far the statement read past the cap: the rest of its chunk, counted as visited.
              const [count] = yield* db.all<{ n: number }>(countStatement(seek, chunk))
              spent.candidates += count?.n ?? 0
              spent.revisits += count?.n ?? 0
              return {
                found,
                frontier: { kind: "message", time: row.t, rowid: row.r, id: row.id } as Key,
              }
            }
          }
          const [last] = yield* db.all<{ t: number; r: number }>(lastStatement(seek, chunk))
          if (last !== undefined) {
            // The seek held the whole chunk: continue below its last entry.
            spent.candidates += chunk
            spent.revisits += chunk
            below = { time: last.t, rowid: last.r }
            full = true
            break
          }
          // The seek ended inside the chunk: count what it held and go on to the next seek.
          const [count] = yield* db.all<{ n: number }>(countStatement(seek, chunk))
          const held = count?.n ?? 0
          spent.candidates += held
          spent.revisits += held * 2
          chunk -= held
        }
        if (!full) return { found, frontier: undefined }
        if (spent.candidates >= AcfUserActivity.walkLimit) {
          const at = below!
          const [row] = yield* db.all<{ id: string }>(sql`SELECT id FROM session_message WHERE rowid = ${at.rowid}`)
          return {
            found,
            frontier: { kind: "message", time: at.time, rowid: at.rowid!, id: row?.id ?? "" } as Key,
          }
        }
      }
    })

  const read: Interface["read"] = (input) =>
    Effect.gen(function* () {
      const limit = clamp(input.limit)
      const boundary = input.cursor === undefined ? undefined : yield* decode(input.cursor)
      if (input.cursor !== undefined && boundary === undefined) return { status: "reload" } as const
      return yield* snapshot(
        Effect.gen(function* () {
          // 1. A message boundary must still name the same record: rowid, ID and time.
          if (boundary?.kind === "message") {
            const [row] = yield* db.all<{ id: string; t: number }>(
              sql`SELECT id, time_created AS t FROM session_message WHERE rowid = ${boundary.rowid}`,
            )
            if (row === undefined || row.id !== boundary.id || row.t !== boundary.time)
              return { status: "reload" } as const
          }
          const spent = zero()
          // 2. Form answers, once a User Task exists.
          const formPart = base.state.userReady
            ? yield* forms(boundary, limit, spent)
            : { found: [] as FormRow[], frontier: undefined }
          // 3. Messages: below a form boundary they resume below its millisecond.
          const messagePart = yield* messages(
            boundary === undefined
              ? undefined
              : boundary.kind === "message"
                ? { time: boundary.time, rowid: boundary.rowid }
                : { time: boundary.time },
            limit,
            spent,
          )
          if (hooks?.walked) yield* hooks.walked()

          // 4. The live joins.
          const sessionIDs = [
            ...new Set([
              ...messagePart.found.map((row) => row.session),
              ...formPart.found.map((row) => row.sender_session),
            ]),
          ]
          const sessions = new Map<string, SessionRow>()
          if (sessionIDs.length > 0) {
            const rows = yield* db.all<SessionRow>(
              sql`SELECT id, title, project_id AS project, agent, parent_id AS parent, time_archived AS archived,
                        fork_session_id AS forked, json_extract(revert, '$.messageID') AS boundary
                      FROM session_v2 WHERE id IN (${list(sessionIDs)})`,
            )
            spent.sessions += rows.length
            for (const row of rows) sessions.set(row.id, row)
          }
          // Fork copies, by their native identity: the fork event's ID as a message ID, `_`, and the copy's own seq
          // (`projector.ts` `forkedID`). The event's payload is kept only where the service persists events, which the
          // daily service does not, so the prefix is read from the fork's first record by seq: a fork copies its parent's
          // history first, under its parent's seqs, and its own records follow them.
          const forked = [...sessions.values()].filter((row) => row.forked !== null).map((row) => row.id)
          const prefixes = new Map<string, string>()
          if (forked.length > 0) {
            const rows = yield* db.all<{ session: string; id: string; seq: number }>(forkStatement(forked))
            spent.forks += rows.length
            for (const row of rows) {
              const prefix = forkPrefix(row.id, row.seq)
              if (prefix !== undefined) prefixes.set(row.session, prefix)
            }
          }
          // Staged undos: each session's stored boundary, as its seq.
          const staged = [...sessions.values()].flatMap((row) => (row.boundary === null ? [] : [row.boundary]))
          const boundaries = new Map<string, number>()
          if (staged.length > 0) {
            const rows = yield* db.all<{ id: string; session: string; seq: number }>(
              sql`SELECT id, session_id AS session, seq FROM session_message WHERE id IN (${list(staged)})`,
            )
            spent.boundaries += rows.length
            for (const row of rows)
              if (sessions.get(row.session)?.boundary === row.id) boundaries.set(row.session, row.seq)
          }
          // Form answers' calls, which must exist in the task's session.
          const calls = new Map<string, { session: string; seq: number }>()
          if (formPart.found.length > 0) {
            const rows = yield* db.all<{ id: string; session: string; seq: number }>(
              sql`SELECT id, session_id AS session, seq FROM session_message WHERE id IN (${list(formPart.found.map((row) => row.sender_message))})`,
            )
            spent.calls += formPart.found.length
            for (const row of rows) calls.set(row.id, { session: row.session, seq: row.seq })
          }
          const hidden = (session: string, seq: number) => {
            const at = boundaries.get(session)
            return at !== undefined && seq >= at
          }

          type Candidate =
            | { readonly key: Key; readonly kind: "message"; readonly row: WalkRow; readonly session: SessionRow }
            | { readonly key: Key; readonly kind: "form"; readonly row: FormRow; readonly session: SessionRow }
          const remaining: Candidate[] = []
          for (const row of messagePart.found) {
            const session = sessions.get(row.session)
            if (session === undefined) continue
            const prefix = prefixes.get(row.session)
            if (prefix !== undefined && row.id === `${prefix}_${row.seq}`) continue
            if (hidden(row.session, row.seq)) continue
            remaining.push({
              key: { kind: "message", time: row.t, rowid: row.r, id: row.id },
              kind: "message",
              row,
              session,
            })
          }
          for (const row of formPart.found) {
            const session = sessions.get(row.sender_session)
            const call = calls.get(row.sender_message)
            if (session === undefined || call === undefined || call.session !== row.sender_session) continue
            if (hidden(row.sender_session, call.seq)) continue
            remaining.push({ key: { kind: "form", time: row.time_closed, id: row.id }, kind: "form", row, session })
          }

          // 5. The page: every remaining entry at or above the newest of the frontiers and the cut.
          remaining.sort((a, b) => compare(b.key, a.key))
          const cut = remaining.length >= limit ? remaining[limit - 1]!.key : undefined
          const next = [formPart.frontier, messagePart.frontier, cut]
            .filter((key): key is Key => key !== undefined)
            .reduce<
              Key | undefined
            >((best, key) => (best === undefined || compare(key, best) > 0 ? key : best), undefined)
          const page = next === undefined ? remaining : remaining.filter((item) => compare(item.key, next) >= 0)

          // The page's messages' content: their text, file labels and skill names, never a file's body.
          const content = new Map<number, ContentRow>()
          const messageRowids = page.flatMap((item) => (item.kind === "message" ? [item.row.r] : []))
          if (messageRowids.length > 0) {
            const rows = yield* db.all<ContentRow>(
              sql`SELECT m.rowid AS r, substr(json_extract(m.data, '$.text'), 1, ${AcfUserActivity.textLimit + 1}) AS text,
                        (SELECT json_group_array(coalesce(json_extract(f.value, '$.name'),
                           CASE WHEN json_extract(f.value, '$.source.type') = 'uri' THEN json_extract(f.value, '$.source.uri') ELSE 'attachment' END))
                         FROM json_each(m.data, '$.files') f) AS files,
                        (SELECT json_group_array(json_extract(k.value, '$.name')) FROM json_each(m.data, '$.skills') k) AS skills,
                        json_extract(m.data, '$.metadata.acf.origin.via') AS via,
                        json_extract(m.data, '$.metadata.acf.origin.answers.task') AS task,
                        json_extract(m.data, '$.metadata.acf.origin.answers.subject') AS subject
                      FROM session_message m WHERE m.rowid IN (${sql.join(
                        messageRowids.map((value) => sql`${value}`),
                        sql`, `,
                      )})`,
            )
            for (const row of rows) content.set(row.r, row)
          }
          // v0.8 replies, marked by their stored link: `answered_by` holds the reply's ID, which delivery keeps as
          // its message's. One batched read through `_acf_user_task_answered_idx`, for messages with no link.
          const legacy = new Map<string, { task: string; subject: string; session: string }>()
          const needLinks = page.flatMap((item) =>
            item.kind === "message" && content.get(item.row.r)?.task === null ? [item.row.id] : [],
          )
          if (needLinks.length > 0 && base.state.userReady) {
            const rows = yield* db.all<{ id: string; subject: string; session: string; answered: string }>(
              sql`SELECT id, subject, sender_session AS session, answered_by AS answered FROM _acf_user_task
                      WHERE answered_by IN (${list(needLinks)})`,
            )
            spent.links += 1
            for (const row of rows)
              legacy.set(row.answered, { task: row.id, subject: row.subject, session: row.session })
          }

          const sessionOf = (row: SessionRow): AcfUserActivity.Session => ({
            ...(row.title === null ? {} : { title: row.title }),
            projectID: row.project as AcfUserActivity.Session["projectID"],
            ...(row.agent === null ? {} : { agent: row.agent }),
            ...(row.parent === null ? {} : { parentID: row.parent as AcfUserActivity.Session["parentID"] }),
            archived: row.archived !== null,
          })
          const entries = page.flatMap((item): AcfUserActivity.Entry[] => {
            if (item.kind === "form")
              return [
                {
                  kind: "form",
                  taskID: item.row.id as AcfUserActivity.Form["taskID"],
                  sessionID: item.row.sender_session as AcfUserActivity.Form["sessionID"],
                  messageID: item.row.sender_message as AcfUserActivity.Form["messageID"],
                  callID: item.row.sender_call,
                  time: item.row.time_closed,
                  subject: item.row.subject,
                  session: sessionOf(item.session),
                },
              ]
            const found = content.get(item.row.r)
            if (found === undefined) return []
            const points = Array.from(found.text ?? "")
            const link =
              found.task !== null && found.subject !== null
                ? { task: found.task, subject: found.subject }
                : (() => {
                    const stored = legacy.get(item.row.id)
                    return stored !== undefined && stored.session === item.row.session
                      ? { task: stored.task, subject: stored.subject }
                      : undefined
                  })()
            return [
              {
                kind: "message",
                messageID: item.row.id as AcfUserActivity.Message["messageID"],
                sessionID: item.row.session as AcfUserActivity.Message["sessionID"],
                time: item.row.t,
                text: points.slice(0, AcfUserActivity.textLimit).join(""),
                ...(points.length > AcfUserActivity.textLimit ? { cut: true as const } : {}),
                files: (JSON.parse(found.files) as unknown[]).filter(
                  (value): value is string => typeof value === "string",
                ),
                skills: (JSON.parse(found.skills) as unknown[]).filter(
                  (value): value is string => typeof value === "string",
                ),
                ...(found.via === null ? {} : { via: found.via }),
                ...(link === undefined
                  ? {}
                  : { answers: { task: link.task as AcfUserActivity.Message["messageID"], subject: link.subject } }),
                session: sessionOf(item.session),
              },
            ]
          })
          return {
            status: "page" as const,
            entries,
            ...(next === undefined ? {} : { cursor: encode(next), through: next.time }),
            more: next !== undefined,
            spent,
          }
        }),
      )
    })

  return { read }
}

/** The disabled service: User Activity is off. */
export const disabled: Interface = { read: () => Effect.succeed({ status: "disabled" }) }
