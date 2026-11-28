// CP-ocp-125 H (T1, T13): History, the recently ended User Tasks in the list's response, through the real graph. Each
// outcome is classified as CP-ocp-123's `get` reads it, in one read with the open list; the stored-ended pool is
// filtered by owner and call row by row, classified, ranked by when each task ended and only then cut; the new index
// arrives with the first committed send and the reads are right before it does.
import { beforeEach, describe, expect } from "bun:test"
import { sql, type SQL } from "drizzle-orm"
import { Effect, Fiber } from "effect"
import type { AcfUserTasks } from "@opencode/schema/acf-user-tasks"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkUserActivity } from "@opencode/core/acf/interlink/user-activity"
import { InterlinkUserTasks } from "@opencode/core/acf/interlink/user-tasks/user-tasks"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Session } from "@opencode/core/session"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { call, enabled, eventually, execution, idle, location, party, step, text, withDir, type Party } from "./harness"
import { changes, config, idOf, on, pendingForm, replyForm, rows, stored, userTask } from "./user-tasks-harness"

beforeEach(() => {
  execution.running.clear()
  execution.stopping.clear()
  execution.wakes.length = 0
  execution.interrupts.length = 0
})

const tui = { acf: { origin: { kind: "user", channel: "tui", at: 1 } } }
const service = AcfInterlink.Service
const list = service.use((s) => s.userTasks.list())
const get = (id: string) => service.use((s) => s.userTasks.get(id))
const answer = (id: string, body: string, messageID = SessionMessage.ID.create()) =>
  service.use((s) =>
    s.userTasks.answer({ id, messageID, prompt: { text: body } as never, metadata: tui }).pipe(Effect.as(messageID)),
  )
const sent = (from: Party, subject: string) =>
  userTask(from, "Explanation for " + subject, { description: subject }).pipe(Effect.map(idOf))
const promote = (from: Party) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const bus = yield* Bus.Service
    while (yield* SessionInbox.promote(db, bus, from.session.id, "input")) {}
  })
const db = Database.Service.pipe(Effect.map((database) => database.db))
const run = (statement: ReturnType<typeof sql>) =>
  Effect.gen(function* () {
    yield* (yield* db).run(statement).pipe(Effect.orDie)
  })
const one = <T>(statement: ReturnType<typeof sql>) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* db).all<T>(statement).pipe(Effect.orDie)
    return row
  })
const callOf = (id: string) =>
  one<{ message: string }>(sql`SELECT sender_message AS message FROM _acf_user_task WHERE id = ${id}`).pipe(
    Effect.map((row) => row!.message),
  )
const dropCall = (id: string) =>
  Effect.gen(function* () {
    yield* run(sql`DELETE FROM session_message WHERE id = ${yield* callOf(id)}`)
  })
const recentOf = (value: AcfUserTasks.List) =>
  value.recent.map((item) => ({
    id: item.task.id as string,
    ended: item.ended,
    ...(item.by === undefined ? {} : { by: item.by }),
    ...(item.queued ? { queued: true } : {}),
    ...(item.at === undefined ? {} : { at: item.at }),
  }))

/** Every task row, read as CP-ocp-123's `get` reads it. */
const oracle = Effect.gen(function* () {
  const all = yield* rows()
  const found: { id: string; source: string; status: string }[] = []
  for (const row of all) {
    const value = yield* get(row.id)
    if (value) found.push({ id: row.id, source: value.source, status: value.status })
  }
  return found
})

/**
 * Seeds stored task rows straight into the table, for counts and times a test sets: `count` rows of one state in the
 * session, each on the session's own call message, closed at `closed + n` (n from 1).
 */
const seed = (input: {
  readonly prefix: string
  readonly session: string
  readonly message: string
  readonly count: number
  readonly state: "open" | "answered" | "closed"
  readonly closed?: number
  readonly created?: number
}) =>
  run(
    sql.raw(`INSERT INTO _acf_user_task (id, schema_version, sender_session, sender_message, sender_call, subject, state, answered_by, time_created, time_closed)
      SELECT printf('msg_${input.prefix}_%05d', n), 1, '${input.session}', '${input.message}', printf('call_${input.prefix}_%05d', n),
             '${input.prefix} ' || n, '${input.state}', NULL, ${input.created ?? 1} + n,
             ${input.closed === undefined ? "NULL" : `${input.closed} + n`}
        FROM (WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < ${input.count}) SELECT n FROM c)`),
  )

describe("CP-ocp-125 T1: History's outcomes, as get reads them", () => {
  enabled.live("each outcome once, timed as it ended; the owner and the call decide first; open rows as CP-123", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const sessions = yield* Session.Service
        const make = () => party(where, "principal")

        // Answered on its form: the waiting call's real settlement.
        const f = yield* make()
        const waiting = yield* userTask(f, "Pick a date", { description: "On the form", async: false }).pipe(
          Effect.forkScoped,
        )
        const form = yield* pendingForm(f.scoped)
        yield* replyForm(f.scoped, form.id, { answer: "Tuesday" })
        yield* Fiber.join(waiting)
        const onForm = (yield* rows(f.session.id))[0]!.id
        expect((yield* stored(onForm))?.answered_by).toBe(form.id)

        // A v0.8 reply: stored answered, by an inbox ID.
        const v = yield* make()
        const v08 = yield* sent(v, "Answered in v0.8")
        yield* run(
          sql`UPDATE _acf_user_task SET state = 'answered', answered_by = 'msg_v08_inbox', time_closed = 7 WHERE id = ${v08}`,
        )

        // Answered by a delivered message: timed at its delivery, after its admission.
        const d = yield* make()
        const delivered = yield* sent(d, "Answered by a message")
        const reply = yield* answer(delivered, "Here it is")
        const admitted = (yield* one<{ at: number }>(
          sql`SELECT time_created AS at FROM session_inbox WHERE id = ${reply}`,
        ))!.at
        yield* Effect.sleep("25 millis")
        yield* promote(d)
        const deliveredAt = (yield* one<{ at: number }>(
          sql`SELECT time_created AS at FROM session_message WHERE id = ${reply}`,
        ))!.at
        expect(deliveredAt).toBeGreaterThan(admitted)

        // Answered, still queued: timed at its admission.
        const q = yield* make()
        const queued = yield* sent(q, "Answer still queued")
        const waitingReply = yield* answer(queued, "Queued answer")
        const queuedAt = (yield* one<{ at: number }>(
          sql`SELECT time_created AS at FROM session_inbox WHERE id = ${waitingReply}`,
        ))!.at

        // A queued answer withdrawn, and a delivered one undone: both back in the open list, not in History.
        const w = yield* make()
        const withdrawn = yield* sent(w, "Withdrawn answer")
        const withdrawnReply = yield* answer(withdrawn, "never mind")
        yield* sessions.cancelInbox({ sessionID: w.session.id, inboxID: withdrawnReply })
        const u = yield* make()
        const undone = yield* sent(u, "Undone answer")
        const undoneReply = yield* answer(undone, "undo me")
        yield* promote(u)
        yield* sessions.revert.stage({ sessionID: u.session.id, messageID: undoneReply, files: false })
        yield* sessions.revert.commit(u.session.id)

        // Cancelled by the agent.
        const c = yield* make()
        const cancelled = yield* sent(c, "Cancelled one")
        yield* call(c, "interlink", { cancel: cancelled })
        const cancelledAt = (yield* one<{ at: number }>(
          sql`SELECT time_closed AS at FROM _acf_user_task WHERE id = ${cancelled}`,
        ))!.at

        // Stored closed with a linked answer (a close that landed while the answer was prepared): answered.
        const l = yield* make()
        const linked = yield* sent(l, "Closed, then answered")
        const linkedReply = yield* answer(linked, "late answer")
        yield* promote(l)
        yield* run(sql`UPDATE _acf_user_task SET state = 'closed', time_closed = 5 WHERE id = ${linked}`)
        const linkedAt = (yield* one<{ at: number }>(
          sql`SELECT time_created AS at FROM session_message WHERE id = ${linkedReply}`,
        ))!.at

        // Gone calls: an open task's, a cancelled task's and a form-answered task's.
        const g = yield* make()
        const goneOpen = yield* sent(g, "Gone while open")
        const g2 = yield* make()
        const goneCancelled = yield* sent(g2, "Gone after a cancel")
        yield* call(g2, "interlink", { cancel: goneCancelled })
        const g3 = yield* make()
        const goneForm = yield* sent(g3, "Gone after a form answer")
        yield* run(
          sql`UPDATE _acf_user_task SET state = 'answered', answered_by = 'frm_gone', time_closed = 9 WHERE id = ${goneForm}`,
        )
        for (const id of [goneOpen, goneCancelled, goneForm]) yield* dropCall(id)

        // A deleted owner and an archived owner, each with a cancelled task: in neither section.
        const x = yield* make()
        const deletedOwner = yield* sent(x, "Owner deleted")
        yield* call(x, "interlink", { cancel: deletedOwner })
        yield* run(sql`DELETE FROM session_v2 WHERE id = ${x.session.id}`)
        const y = yield* make()
        const archivedOwner = yield* sent(y, "Owner archived")
        yield* call(y, "interlink", { cancel: archivedOwner })
        yield* sessions.archive(y.session.id)

        // An open one, for the open section.
        const o = yield* make()
        const open = yield* sent(o, "Still open")

        const value = yield* list
        expect(value.enabled).toBe(true)
        const byID = new Map(recentOf(value).map((item) => [item.id, item]))
        expect(byID.get(onForm)).toMatchObject({ ended: "answered", by: "form" })
        expect(byID.get(v08)).toEqual({ id: v08, ended: "answered", by: "message", at: 7 })
        expect(byID.get(delivered)).toEqual({ id: delivered, ended: "answered", by: "message", at: deliveredAt })
        expect(byID.get(queued)).toEqual({ id: queued, ended: "answered", by: "message", queued: true, at: queuedAt })
        expect(byID.get(cancelled)).toEqual({ id: cancelled, ended: "cancelled", at: cancelledAt })
        expect(byID.get(linked)).toEqual({ id: linked, ended: "answered", by: "message", at: linkedAt })
        for (const id of [goneOpen, goneCancelled, goneForm]) expect(byID.get(id)).toEqual({ id, ended: "gone" })
        for (const id of [deletedOwner, archivedOwner, withdrawn, undone, open]) expect(byID.has(id)).toBe(false)
        // Nine here: the six timed ones first, newest ended first, then the three gone ones.
        const shown = recentOf(value)
        expect(shown).toHaveLength(9)
        const firstGone = shown.findIndex((item) => item.ended === "gone")
        expect(shown.slice(firstGone).every((item) => item.ended === "gone")).toBe(true)
        const times = shown.slice(0, firstGone).map((item) => item.at!)
        expect(times).toEqual(times.toSorted((a, b) => b - a))

        // The open section: exactly the rows `get` reads open with a live source, newest first, as CP-123 lists them.
        const read = yield* oracle
        const openIDs = value.tasks.map((task) => task.id as string)
        expect(new Set(openIDs)).toEqual(
          new Set(read.filter((row) => row.source === "live" && row.status === "open").map((row) => row.id)),
        )
        expect(openIDs).toContain(open)
        expect(openIDs).toContain(withdrawn)
        expect(openIDs).toContain(undone)
        // Disjoint, and each History row agrees with `get`.
        expect(openIDs.some((id) => byID.has(id))).toBe(false)
        const status = new Map(read.map((row) => [row.id, row]))
        for (const item of shown) {
          const expected = item.ended === "gone" ? "ended" : item.ended === "cancelled" ? "closed" : "answered"
          expect(status.get(item.id)?.status).toBe(expected)
          expect(status.get(item.id)?.source).not.toBe("archived")
        }
      }),
    ),
  )
})

describe("CP-ocp-125 T1: ranked, then cut", () => {
  /** A live session with its own call message, and the table, from one real send. */
  const ready = (dir: string) =>
    Effect.gen(function* () {
      const where = yield* location(dir, config())
      const p = yield* party(where, "principal")
      const first = yield* sent(p, "first")
      yield* call(p, "interlink", { cancel: first })
      yield* run(sql`UPDATE _acf_user_task SET time_closed = 1 WHERE id = ${first}`)
      const message = yield* step(p.session.id, "principal")
      return { where, p, first, message }
    })

  enabled.live("the newest ten timed, then gone tasks fill; gone calls never take a timed task's place", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p, first, message } = yield* ready(dir)
        yield* seed({ prefix: "timed", session: p.session.id, message, count: 12, state: "closed", closed: 1000 })
        // Gone tasks newer than every timed one: their call is a message that does not exist.
        yield* seed({
          prefix: "gone",
          session: p.session.id,
          message: "msg_absent",
          count: 3,
          state: "closed",
          closed: 5000,
          created: 9000,
        })
        const ids = (value: AcfUserTasks.List) => value.recent.map((item) => item.task.id as string)
        const timed = (n: number) => `msg_timed_${String(n).padStart(5, "0")}`
        const gone = (n: number) => `msg_gone_${String(n).padStart(5, "0")}`
        expect(ids(yield* list)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3].map(timed))
        // With eight timed (and the first), the gone ones fill the rest, newest created first.
        yield* run(sql`DELETE FROM _acf_user_task WHERE id IN (${timed(1)}, ${timed(2)}, ${timed(3)}, ${timed(4)})`)
        expect(ids(yield* list)).toEqual([...[12, 11, 10, 9, 8, 7, 6, 5].map(timed), first, gone(3)])
      }),
    ),
  )

  enabled.live("filtered before the cut (R2): newer closes in an archived session never hide an older live one", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { where, p, first, message } = yield* ready(dir)
        const sessions = yield* Session.Service
        const hidden = yield* party(where, "principal")
        const hiddenMessage = yield* step(hidden.session.id, "principal")
        yield* seed({ prefix: "live", session: p.session.id, message, count: 1, state: "closed", closed: 100 })
        yield* seed({
          prefix: "hidden",
          session: hidden.session.id,
          message: hiddenMessage,
          count: 200,
          state: "closed",
          closed: 1000,
        })
        yield* sessions.archive(hidden.session.id)
        const ids = (value: AcfUserTasks.List) => value.recent.map((item) => item.task.id as string)
        // The pool holds 202 rows: the archived 200 are skipped row by row, the live ones kept.
        expect(ids(yield* list)).toEqual(["msg_live_00001", first])
        // 500 newer archived closes fill the pool: the live ones are outside it, and History is empty, as disclosed.
        yield* seed({
          prefix: "more",
          session: hidden.session.id,
          message: hiddenMessage,
          count: 300,
          state: "closed",
          closed: 2000,
        })
        expect(InterlinkUserTasks.HISTORY_POOL).toBe(500)
        expect(ids(yield* list)).toEqual([])
      }),
    ),
  )

  /**
   * Ten ordinary closes at 11-20 and a close at 10 whose linked reply arrived later: queued at 30, then delivered at
   * 40. Ranked by when each ended, the close at 10 comes first and the close at 11 drops out. The control, a close at
   * 10 with no link, is the ten closes at 20 down to 11.
   */
  enabled.live("ranked before the cut: a late reply to an older close outranks newer closes", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { where, message, p } = yield* ready(dir)
        yield* run(sql`DELETE FROM _acf_user_task WHERE sender_session = ${p.session.id}`)
        yield* seed({ prefix: "close", session: p.session.id, message, count: 10, state: "closed", closed: 10 })
        const l = yield* party(where, "principal")
        const late = yield* sent(l, "Closed at 10")
        const ids = (value: AcfUserTasks.List) => value.recent.map((item) => item.task.id as string)
        const close = (n: number) => `msg_close_${String(n).padStart(5, "0")}`
        const ordinary = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map(close)

        // The control: closed at 10 with no link.
        yield* run(sql`UPDATE _acf_user_task SET state = 'closed', time_closed = 10 WHERE id = ${late}`)
        expect(ids(yield* list)).toEqual(ordinary)

        // Its reply, queued at 30 (admitted while it was open; the close landed during the answer's preparation).
        yield* run(sql`UPDATE _acf_user_task SET state = 'open', time_closed = NULL WHERE id = ${late}`)
        const reply = yield* answer(late, "late reply")
        yield* run(sql`UPDATE _acf_user_task SET state = 'closed', time_closed = 10 WHERE id = ${late}`)
        yield* run(sql`UPDATE session_inbox SET time_created = 30 WHERE id = ${reply}`)
        const queued = yield* list
        expect(ids(queued)).toEqual([late, ...ordinary.slice(0, 9)])
        expect(queued.recent[0]).toMatchObject({ ended: "answered", by: "message", queued: true, at: 30 })

        // Delivered at 40.
        yield* promote(l)
        yield* run(sql`UPDATE session_message SET time_created = 40 WHERE id = ${reply}`)
        const answered = yield* list
        expect(ids(answered)).toEqual([late, ...ordinary.slice(0, 9)])
        expect(answered.recent[0]).toMatchObject({ ended: "answered", by: "message", at: 40 })
        expect(answered.recent[0]?.queued).toBeUndefined()
      }),
    ),
  )
})

describe("CP-ocp-125 audit M1: a delivered answer refreshes History", () => {
  /**
   * A reply held in the queue reads "answer queued" at its admission. Its delivery publishes the changed event, so a
   * watching client re-reads and sees it answered at the delivery, ranked by that time. A delivery that links no task
   * publishes nothing, even in a session that sent User Tasks.
   */
  enabled.live("a queued answer's delivery publishes the changed event; an unrelated delivery publishes none", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const sessions = yield* Session.Service
        const seen = yield* changes
        const watched = () => Effect.sleep("100 millis").pipe(Effect.map(() => seen.length))
        const q = yield* party(where, "principal")
        const held = yield* sent(q, "Answer held in the queue")
        const reply = yield* answer(held, "held reply")
        const admitted = (yield* one<{ at: number }>(
          sql`SELECT time_created AS at FROM session_inbox WHERE id = ${reply}`,
        ))!.at
        yield* Effect.sleep("25 millis")
        // Another task, cancelled after the admission and before the delivery.
        const c = yield* party(where, "principal")
        const between = yield* sent(c, "Cancelled between")
        yield* call(c, "interlink", { cancel: between })
        yield* Effect.sleep("25 millis")

        // Painted as queued, behind the later cancel.
        const before = recentOf(yield* list)
        expect(before.map((item) => item.id)).toEqual([between, held])
        expect(before[1]).toEqual({ id: held, ended: "answered", by: "message", queued: true, at: admitted })

        // Delivered: the changed event names its session, and the re-read ranks it first, at the delivery.
        const from = yield* watched()
        yield* promote(q)
        yield* eventually(Effect.sync(() => seen.slice(from).includes(q.session.id)))
        const deliveredAt = (yield* one<{ at: number }>(
          sql`SELECT time_created AS at FROM session_message WHERE id = ${reply}`,
        ))!.at
        expect(deliveredAt).toBeGreaterThan(admitted)
        const after = recentOf(yield* list)
        expect(after.map((item) => item.id)).toEqual([held, between])
        expect(after[0]).toEqual({ id: held, ended: "answered", by: "message", at: deliveredAt })

        // Unrelated deliveries publish nothing: in a session that sent User Tasks, and in one that sent none.
        const quiet = yield* watched()
        const other = yield* party(where, "principal")
        for (const target of [c, other]) {
          yield* sessions.prompt({ sessionID: target.session.id, text: "unrelated", metadata: tui, resume: false })
          yield* promote(target)
        }
        expect(yield* watched()).toBe(quiet)
      }),
    ),
  )
})

describe("CP-ocp-125 T13: the index", () => {
  /** The statement's plan, printed for the evidence. */
  const plan = (statement: string | SQL, state: string) =>
    Effect.gen(function* () {
      const found = yield* (yield* db)
        .all<{
          detail: string
        }>(
          typeof statement === "string"
            ? sql.raw(`EXPLAIN QUERY PLAN ${statement}`)
            : sql`EXPLAIN QUERY PLAN ${statement}`,
        )
        .pipe(Effect.orDie)
      console.log(`CP-ocp-125 T13 plan, ${state}:\n  ${found.map((row) => row.detail).join("\n  ")}`)
      return found.map((row) => row.detail)
    })
  // The log's form read (CP-ocp-125 4.3 step 2), from the top.
  const formRead = () => InterlinkUserActivity.formSeeks(undefined)[0]!(500)
  const forms = service
    .use((s) => s.userActivity.read({}))
    .pipe(
      Effect.map((value) =>
        value.status === "page" ? value.entries.flatMap((entry) => (entry.kind === "form" ? [entry.taskID] : [])) : [],
      ),
    )
  const indexed = one<{ name: string }>(
    sql`SELECT name FROM sqlite_master WHERE type = 'index' AND name = '_acf_user_task_closed_idx'`,
  ).pipe(Effect.map((row) => row !== undefined))
  const pool = (details: readonly string[]) => details.find((line) => line.includes("_acf_user_task")) ?? ""
  // Dropped before any plan is read here: a DROP run after an EXPLAIN on the connection failed with SQLITE_LOCKED.
  const dropIndex = run(sql`DROP INDEX _acf_user_task_closed_idx`)

  enabled.live("absent, then still absent after a send that inserts nothing, then created by a committed send", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        // One User Task per turn, so a second send in the turn is refused inside its transaction.
        const where = yield* location(dir, config({ interlink: { ...on, per_turn: 1 } }))
        const p = yield* party(where, "principal")
        const first = yield* sent(p, "first")
        yield* call(p, "interlink", { cancel: first })
        expect(yield* indexed).toBe(true)

        // A database from before this change: the table without the index. History and the log's form read are
        // right by a scan. (The first task is made a form answer here, so the log has one to list.)
        yield* dropIndex
        expect(yield* indexed).toBe(false)
        yield* run(sql`UPDATE _acf_user_task SET state = 'answered', answered_by = 'frm_t13' WHERE id = ${first}`)
        const scanned = pool(yield* plan(InterlinkUserTasks.HistorySql.ended, "no index"))
        expect(scanned).toContain("SCAN")
        expect(scanned).not.toContain("_acf_user_task_closed_idx")
        const formScan = pool(yield* plan(formRead(), "the log's form read, no index"))
        expect(formScan).toContain("SCAN")
        expect(formScan).not.toContain("_acf_user_task_closed_idx")
        expect((yield* list).recent.map((item) => item.task.id as string)).toEqual([first])
        expect(yield* forms).toEqual([first])

        // A send that inserts nothing (refused at the turn's cap, after its `ensure`) rolls the index back with it.
        expect(text(yield* userTask(p, "never stored"))).toBe(InterlinkText.refusal.perTurn(1))
        expect((yield* rows()).length).toBe(1)
        expect(yield* indexed).toBe(false)
        expect(
          pool(yield* plan(InterlinkUserTasks.HistorySql.ended, "after a send that inserted nothing")),
        ).not.toContain("_acf_user_task_closed_idx")
        expect(pool(yield* plan(formRead(), "the log's form read, after a send that inserted nothing"))).not.toContain(
          "_acf_user_task_closed_idx",
        )
        expect(yield* forms).toEqual([first])

        // The next committed send, in a new turn, creates it, and the read uses it.
        yield* idle(p.session.id)
        const second = yield* sent(p, "second")
        expect(yield* indexed).toBe(true)
        expect(pool(yield* plan(InterlinkUserTasks.HistorySql.ended, "after a committed send"))).toContain(
          "_acf_user_task_closed_idx",
        )
        expect(pool(yield* plan(formRead(), "the log's form read, after a committed send"))).toContain(
          "_acf_user_task_closed_idx",
        )
        expect(yield* forms).toEqual([first])
        yield* plan(InterlinkUserTasks.HistorySql.open, "the open set")
        const value = yield* list
        expect(value.recent.map((item) => item.task.id as string)).toEqual([first])
        expect(value.tasks.map((task) => task.id as string)).toEqual([second])
      }),
    ),
  )
})
