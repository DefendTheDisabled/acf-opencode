// CP-ocp-125 L (T4-T7): the User Activity read through the real graph. Which rows it lists (the stamped origin, never
// a copy), what it joins live (sessions, forks, staged and committed undos, form answers' calls, v0.8 links), the
// merged stream's order, frontiers and checked cursor, the read's single snapshot, and the work each read meters.
import path from "path"
import { beforeEach, describe, expect } from "bun:test"
import { sql, type SQL } from "drizzle-orm"
import { Deferred, Effect, Fiber } from "effect"
import { AcfOrigin } from "@opencode/schema/acf-origin"
import { AcfUserActivity } from "@opencode/schema/acf-user-activity"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkConfig } from "@opencode/core/acf/interlink/config"
import { InterlinkUserActivity } from "@opencode/core/acf/interlink/user-activity"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { Session } from "@opencode/core/session"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { call, enabled, eventually, execution, location, metadata, party, withDir, withSettings } from "./harness"
import { config, idOf, reload, userTask } from "./user-tasks-harness"

beforeEach(() => {
  execution.running.clear()
  execution.stopping.clear()
  execution.wakes.length = 0
  execution.interrupts.length = 0
})

const service = AcfInterlink.Service
const read = (input: { cursor?: string; limit?: number } = {}) => service.use((s) => s.userActivity.read(input))
const stamp = (kind: string, channel: string, extra: Record<string, unknown> = {}) => ({
  [AcfOrigin.NAMESPACE]: { [AcfOrigin.ORIGIN]: { kind, channel, at: Date.now(), ...extra } },
})
const tui = stamp("user", "tui")
const db = Database.Service.pipe(Effect.map((database) => database.db))
const run = (statement: SQL) =>
  Effect.gen(function* () {
    yield* (yield* db).run(statement).pipe(Effect.orDie)
  })
const all = <T>(statement: SQL) =>
  Effect.gen(function* () {
    return yield* (yield* db).all<T>(statement).pipe(Effect.orDie)
  })
const deliver = (sessionID: string) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const bus = yield* Bus.Service
    while (yield* SessionInbox.promote(db, bus, Session.ID.make(sessionID), "input")) {}
  })
/** A prompt admitted to the session and delivered, with the origin a client's route stamped on it, if any. */
const prompt = (sessionID: string, body: string, origin?: Record<string, unknown>) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const id = SessionMessage.ID.create()
    yield* sessions.prompt({
      sessionID: Session.ID.make(sessionID),
      id,
      text: body,
      ...(origin === undefined ? {} : { metadata: origin }),
      resume: false,
    })
    yield* deliver(sessionID)
    return id as string
  })
const typed = (sessionID: string, body: string, extra: Record<string, unknown> = {}) =>
  prompt(sessionID, body, stamp("user", "tui", extra))

type Page = Extract<AcfUserActivity.Read, { status: "page" }>
const page = (value: AcfUserActivity.Read): Page => {
  if (value.status !== "page") throw new Error(`expected a page, read ${value.status}`)
  return value
}
/** Every page from the top, in order, until the read reaches the end. */
const pages = (limit?: number) =>
  Effect.gen(function* () {
    const found: Page[] = []
    let cursor: string | undefined
    for (let index = 0; index < 100; index++) {
      const value = page(yield* read({ cursor, limit }))
      found.push(value)
      if (!value.more) return found
      cursor = value.cursor
    }
    throw new Error("the read did not reach its end")
  })
const entries = (limit?: number) => pages(limit).pipe(Effect.map((found) => found.flatMap((value) => value.entries)))
const label = (entry: AcfUserActivity.Entry) => (entry.kind === "message" ? entry.text : `form: ${entry.subject}`)

/** A User Task sent and cancelled, so the table and its indexes exist; its call message carries seeded form answers. */
const ready = (dir: string) =>
  Effect.gen(function* () {
    const where = yield* location(dir, config())
    const p = yield* party(where, "principal")
    const first = idOf(yield* userTask(p, "Explanation", { description: "first" }))
    yield* call(p, "interlink", { cancel: first })
    const [row] = yield* all<{ message: string; call: string }>(
      sql`SELECT sender_message AS message, sender_call AS call FROM _acf_user_task WHERE id = ${first}`,
    )
    yield* run(sql`UPDATE _acf_user_task SET time_closed = 1 WHERE id = ${first}`)
    return { where, p, first, message: row!.message }
  })

/** Seeds form answers on one call message: `count` answered rows with a form's ID, closed at `closed(n)`. */
const forms = (input: {
  readonly prefix: string
  readonly session: string
  readonly message: string
  readonly count: number
  readonly closed: number
  readonly state?: string
  readonly by?: string
}) =>
  run(
    sql.raw(`INSERT INTO _acf_user_task (id, schema_version, sender_session, sender_message, sender_call, subject, state, answered_by, time_created, time_closed)
      SELECT printf('msg_${input.prefix}_%05d', n), 1, '${input.session}', '${input.message}', printf('call_${input.prefix}_%05d', n),
             '${input.prefix} ' || n, '${input.state ?? "answered"}', ${input.by === undefined ? `printf('frm_${input.prefix}_%05d', n)` : `'${input.by}'`}, 1, ${input.closed} + n
        FROM (WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < ${input.count}) SELECT n FROM c)`),
  )

/**
 * Seeds `count` records into the session at one millisecond, `time`, with seqs from `seq`: every `every`-th a user
 * record stamped by the terminal, the rest assistant records whose data is never read.
 */
const tie = (input: {
  readonly session: string
  readonly prefix: string
  readonly time: number
  readonly count: number
  readonly every: number
  readonly seq?: number
}) =>
  run(
    sql.raw(`INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
      SELECT printf('msg_${input.prefix}_%06d', n), '${input.session}', CASE WHEN n % ${input.every} = 0 THEN 'user' ELSE 'assistant' END,
             ${input.seq ?? 1_000_000} + n, ${input.time}, ${input.time},
             CASE WHEN n % ${input.every} = 0
               THEN json_object('text', '${input.prefix} ' || n, 'metadata', json_object('acf', json_object('origin', json_object('kind', 'user', 'channel', 'tui', 'at', ${input.time}))), 'time', json_object('created', ${input.time}))
               ELSE '{}' END
        FROM (WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < ${input.count}) SELECT n FROM c)`),
  )

/** One raw record, as a test shapes it: a copy, a body, a time or a rowid the routes would not give it. */
const record = (input: {
  readonly id: string
  readonly session: string
  readonly seq: number
  readonly time: number
  readonly data: Record<string, unknown>
  readonly type?: string
  readonly rowid?: number
}) =>
  run(
    input.rowid === undefined
      ? sql`INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
          VALUES (${input.id}, ${input.session}, ${input.type ?? "user"}, ${input.seq}, ${input.time}, ${input.time}, ${JSON.stringify(input.data)})`
      : sql`INSERT INTO session_message (rowid, id, session_id, type, seq, time_created, time_updated, data)
          VALUES (${input.rowid}, ${input.id}, ${input.session}, ${input.type ?? "user"}, ${input.seq}, ${input.time}, ${input.time}, ${JSON.stringify(input.data)})`,
  )
const rowOf = (id: string) =>
  all<{ r: number; t: number; seq: number }>(
    sql`SELECT rowid AS r, time_created AS t, seq FROM session_message WHERE id = ${id}`,
  ).pipe(Effect.map((rows) => rows[0]!))
const setTime = (id: string, time: number) =>
  run(sql`UPDATE session_message SET time_created = ${time} WHERE id = ${id}`)

describe("CP-ocp-125 T4: the predicate", () => {
  enabled.live("only what the terminal client stamped as the user's is listed, once each", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const sessions = yield* Session.Service
        const s = yield* party(where, "principal")
        const peer = yield* party(where, "principal")

        // Must appear. These are predicate fixtures: each supplies the stamp ingress would give it, and the read is
        // tested on what is stored. Which client gets which stamp is CP-ocp-104's ingress, unchanged here; T11's
        // terminal and headerless requests over HTTP are the ingress pair.
        yield* typed(s.session.id, "typed in the terminal")
        // A predicate fixture for Mini: Mini sends the terminal's client header, so its rows are stored user/tui too.
        yield* typed(s.session.id, "typed in Mini")
        // A predicate fixture for a slash command: a stored user/tui stamp with `via`.
        yield* typed(s.session.id, "/review the change", { via: "review" })
        const task = idOf(yield* userTask(s, "Explanation", { description: "Pick a day" }))
        yield* service.use((x) =>
          x.userTasks.answer({
            id: task,
            messageID: SessionMessage.ID.create(),
            prompt: { text: "Tuesday" } as never,
            metadata: tui,
          }),
        )
        yield* deliver(s.session.id)
        const child = yield* sessions.create({ parentID: s.session.id, agent: Agent.ID.make("worker") })
        yield* typed(child.id, "a command's child prompt", { via: "plan" })

        // A predicate fixture for an answer to a retained task in a Location whose Interlink was switched off since:
        // the answer operation stamps it whatever the Location's switch (CP-ocp-123), with the terminal's stamp given here.
        const offDir = path.join(dir, "off")
        const off = yield* party(yield* location(offDir, config()), "principal")
        const retained = idOf(yield* userTask(off, "Explanation", { description: "Retained" }))
        yield* Effect.promise(() =>
          Bun.write(
            path.join(offDir, "opencode.json"),
            JSON.stringify(config({ interlink: { enabled: false, user_tasks: true } })),
          ),
        )
        yield* reload(off.scoped)
        yield* eventually(
          Config.Service.use((value) => value.entries()).pipe(
            Effect.map((found) => !InterlinkConfig.read(found).on),
            Effect.provide(off.scoped),
          ),
        )
        yield* service.use((x) =>
          x.userTasks.answer({
            id: retained,
            messageID: SessionMessage.ID.create(),
            prompt: { text: "answered while off" } as never,
            metadata: tui,
          }),
        )
        yield* deliver(off.session.id)

        // Must not appear.
        yield* prompt(s.session.id, "from the Interlink CLI", stamp("agent", "interlink-cli", { claimedSender: "x" }))
        yield* call(peer, "interlink", { sessionID: s.session.id, prompt: "a peer's message" })
        const sentTask = metadata(
          yield* call(peer, "interlink", { kind: "task", sessionID: s.session.id, prompt: "a peer's task" }),
        )
        yield* deliver(s.session.id)
        yield* call(s, "interlink", { kind: "return", task: sentTask.id, prompt: "the task's return" })
        yield* deliver(peer.session.id)
        yield* sessions.synthetic({
          sessionID: s.session.id,
          text: "an ICM notice",
          metadata: { source: "icm" },
          resume: false,
        })
        yield* sessions.synthetic({
          sessionID: s.session.id,
          text: "a SAMS notice",
          metadata: { source: "sams" },
          resume: false,
        })
        yield* deliver(s.session.id)
        const subagent = yield* sessions.create({ parentID: s.session.id, agent: Agent.ID.make("worker") })
        yield* prompt(subagent.id, "a tool's prompt to its subagent")
        yield* prompt(s.session.id, "an unstamped prompt")
        yield* prompt(s.session.id, "from a script", stamp("unknown", "api"))
        yield* prompt(s.session.id, "a system input on the terminal", stamp("system", "tui"))

        const found = yield* entries()
        expect(found.map(label)).toEqual([
          "answered while off",
          "a command's child prompt",
          "Tuesday",
          "/review the change",
          "typed in Mini",
          "typed in the terminal",
        ])
        const byText = (value: string) => found.find((entry) => entry.kind === "message" && entry.text === value)
        expect(byText("/review the change")).toMatchObject({ via: "review" })
        expect(byText("Tuesday")).toMatchObject({ answers: { task, subject: "Pick a day" } })
        expect(byText("answered while off")).toMatchObject({ answers: { task: retained, subject: "Retained" } })
        expect(byText("a command's child prompt")).toMatchObject({ via: "plan", session: { parentID: s.session.id } })
        expect(byText("typed in the terminal")).toMatchObject({
          sessionID: s.session.id,
          session: { projectID: s.session.projectID, agent: "principal", archived: false },
          files: [],
          skills: [],
        })
      }),
    ),
  )
})

describe("CP-ocp-125 T6: live joins and copies", () => {
  enabled.live("staged undo hides, clearing shows, committing removes; archived is marked, deleted is gone", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p, message } = yield* ready(dir)
        const sessions = yield* Session.Service
        const first = yield* typed(p.session.id, "first")
        const second = yield* typed(p.session.id, "second")
        yield* forms({ prefix: "form", session: p.session.id, message, count: 1, closed: Date.now() + 1000 })
        expect((yield* entries()).map(label)).toEqual(["form: form 1", "second", "first"])

        // A staged undo from `second` hides it; the form answer's call is older, so it stays.
        yield* sessions.revert.stage({
          sessionID: p.session.id,
          messageID: SessionMessage.ID.make(second),
          files: false,
        })
        expect((yield* entries()).map(label)).toEqual(["form: form 1", "first"])
        yield* sessions.revert.clear(p.session.id)
        expect((yield* entries()).map(label)).toEqual(["form: form 1", "second", "first"])

        // A staged undo from the call's message hides the form answer and everything after the call. The marker is
        // set directly: staging refuses here because the fixture's assistant steps carry no file snapshots, and the
        // log reads only the stored marker's message.
        yield* run(
          sql`UPDATE session_v2 SET revert = ${JSON.stringify({ messageID: message })} WHERE id = ${p.session.id}`,
        )
        expect((yield* entries()).map(label)).toEqual([])
        yield* run(sql`UPDATE session_v2 SET revert = NULL WHERE id = ${p.session.id}`)
        expect((yield* entries()).map(label)).toEqual(["form: form 1", "second", "first"])

        // Committed: the row is deleted and leaves the log.
        yield* sessions.revert.stage({
          sessionID: p.session.id,
          messageID: SessionMessage.ID.make(second),
          files: false,
        })
        yield* sessions.revert.commit(p.session.id)
        expect((yield* entries()).map(label)).toEqual(["form: form 1", "first"])

        yield* sessions.archive(p.session.id)
        const archived = yield* entries()
        expect(archived.map((entry) => entry.session.archived)).toEqual([true, true])
        yield* sessions.unarchive(p.session.id)
        yield* sessions.remove(p.session.id)
        expect(yield* entries()).toEqual([])
        expect(first).toBeDefined()
      }),
    ),
  )

  enabled.live("a real fork's copies appear once, by their native identity, also after its parent is deleted", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const sessions = yield* Session.Service
        const s = yield* party(where, "principal")
        yield* typed(s.session.id, "before the fork 1")
        yield* typed(s.session.id, "before the fork 2")
        const fork = yield* sessions.fork({ sessionID: s.session.id })
        const copies = yield* all<{ id: string; seq: number }>(
          sql`SELECT id, seq FROM session_message WHERE session_id = ${fork.id} AND type = 'user'`,
        )
        expect(copies.length).toBe(2)
        // As on the daily service, the graph keeps no event payloads, so the fork event cannot name the copies.
        expect(yield* all(sql`SELECT id FROM event LIMIT 1`)).toEqual([])
        // Each copy's ID is one shared prefix, `_`, and its own seq.
        const prefix = copies[0]!.id.slice(0, -`_${copies[0]!.seq}`.length)
        expect(copies.map((row) => row.id)).toEqual(copies.map((row) => `${prefix}_${row.seq}`))
        // A message delivered in the fork's first millisecond is its own, not a copy.
        const own = yield* typed(fork.id, "in the fork")
        const [created] = yield* all<{ t: number }>(sql`SELECT time_created AS t FROM session_v2 WHERE id = ${fork.id}`)
        yield* setTime(own, created!.t)
        expect((yield* rowOf(own)).t).toBe(created!.t)
        expect((yield* entries()).map(label)).toEqual(["in the fork", "before the fork 2", "before the fork 1"])
        // The fork's own first record, its first copy, survives the parent's deletion and still names the copies, so
        // they stay excluded once the parent is gone.
        yield* sessions.remove(s.session.id)
        expect((yield* entries()).map(label)).toEqual(["in the fork"])
      }),
    ),
  )

  enabled.live("a fork whose first record is its own has no copies: empty history, and an ID ending in its seq", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const sessions = yield* Session.Service
        const s = yield* party(where, "principal")
        yield* typed(s.session.id, "in the parent")
        // Forked before the parent's first record: nothing is copied.
        const [first] = yield* all<{ id: string }>(
          sql`SELECT id FROM session_message WHERE session_id = ${s.session.id} ORDER BY seq LIMIT 1`,
        )
        const fork = yield* sessions.fork({ sessionID: s.session.id, before: SessionMessage.ID.make(first!.id) })
        expect(yield* all(sql`SELECT id FROM session_message WHERE session_id = ${fork.id}`)).toEqual([])
        yield* typed(fork.id, "the fork's own first")
        // A client-supplied ID that ends in `_<its seq>`, as the fork's first record: not an event ID's shape.
        const time = Date.now() + 10_000
        yield* record({
          id: "msg_reply_0",
          session: fork.id,
          seq: 0,
          time,
          data: { text: "a client's ID", metadata: tui, time: { created: time } },
        })
        expect((yield* entries()).map(label)).toEqual(["a client's ID", "the fork's own first", "in the parent"])
        expect(InterlinkUserActivity.forkPrefix("msg_reply_0", 0)).toBeUndefined()
        expect(InterlinkUserActivity.forkPrefix(`${first!.id}_7`, 7)).toBe(first!.id)
        expect(InterlinkUserActivity.forkPrefix(`${first!.id}_7`, 8)).toBeUndefined()
      }),
    ),
  )

  enabled.live("handover copies are excluded; a carried copy of an answer leaves the original marked", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const s = yield* party(where, "principal")
        const plain = yield* typed(s.session.id, "a stamped message")
        const task = idOf(yield* userTask(s, "Explanation", { description: "Pick a day" }))
        const reply = SessionMessage.ID.create()
        yield* service.use((x) =>
          x.userTasks.answer({ id: task, messageID: reply, prompt: { text: "Thursday" } as never, metadata: tui }),
        )
        yield* deliver(s.session.id)
        // Carried copies, as a handover writes them beside the originals: same type, time and origin, and `copyOf`.
        let seq = 2_000_000
        for (const id of [plain, reply]) {
          const original = yield* rowOf(id)
          const [stored] = yield* all<{ data: string }>(sql`SELECT data FROM session_message WHERE id = ${id}`)
          const data = JSON.parse(stored!.data) as { metadata: { acf: Record<string, unknown> } }
          data.metadata.acf.copyOf = id
          yield* record({ id: SessionMessage.ID.create(), session: s.session.id, seq: seq++, time: original.t, data })
        }
        const found = yield* entries()
        expect(found.map(label)).toEqual(["Thursday", "a stamped message"])
        expect(found[0]).toMatchObject({ messageID: reply, answers: { task, subject: "Pick a day" } })
      }),
    ),
  )

  enabled.live("v0.8 replies are marked by their stored link, in their own session only", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p, where } = yield* ready(dir)
        const other = yield* party(where, "principal")
        const legacy = yield* typed(p.session.id, "Thursday works.")
        const chat = yield* typed(p.session.id, "an ordinary message")
        const elsewhere = yield* typed(p.session.id, "named by another session's task")
        const task = (id: string, session: string, answered: string, subject: string) =>
          run(sql`INSERT INTO _acf_user_task (id, schema_version, sender_session, sender_message, sender_call, subject, state, answered_by, time_created, time_closed)
            VALUES (${id}, 1, ${session}, 'msg_call', ${`call_${id}`}, ${subject}, 'answered', ${answered}, 1, 2)`)
        yield* task("msg_v08_task", p.session.id, legacy, "Which day?")
        yield* task("msg_v08_lost", p.session.id, "msg_never_delivered", "Lost")
        yield* task("msg_v08_other", other.session.id, elsewhere, "Not here")
        const found = yield* entries()
        const of = (id: string) => found.find((entry) => entry.kind === "message" && entry.messageID === id)
        expect(of(legacy)).toMatchObject({ answers: { task: "msg_v08_task", subject: "Which day?" } })
        expect(of(chat)).not.toHaveProperty("answers")
        expect(of(elsewhere)).not.toHaveProperty("answers")
        expect(found.map(label)).toEqual(["named by another session's task", "an ordinary message", "Thursday works."])
      }),
    ),
  )

  enabled.live("content: text cut at 4,000 characters, file labels as the transcript draws them, skill names", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const s = yield* party(where, "principal")
        const time = Date.now() + 5_000
        const origin = { acf: { origin: { kind: "user", channel: "tui", at: time } } }
        const long = "é".repeat(AcfUserActivity.textLimit + 10)
        yield* record({
          id: "msg_content_long",
          session: s.session.id,
          seq: 3_000_001,
          time,
          data: { text: long, metadata: origin, time: { created: time } },
        })
        yield* record({
          id: "msg_content_files",
          session: s.session.id,
          seq: 3_000_002,
          time: time + 1,
          data: {
            text: "with attachments",
            files: [
              { data: "aGk=", mime: "text/plain", source: { type: "inline" }, name: "notes.txt" },
              { data: "", mime: "text/plain", source: { type: "uri", uri: "file:///tmp/plan.md" } },
              { data: "aGk=", mime: "image/png", source: { type: "inline" } },
            ],
            skills: [{ id: "skl_1", name: "review", text: "the skill's body" }],
            agents: [{ name: "helper" }],
            metadata: origin,
            time: { created: time + 1 },
          },
        })
        const [files, cut] = yield* entries()
        expect(files).toMatchObject({
          text: "with attachments",
          files: ["notes.txt", "file:///tmp/plan.md", "attachment"],
          skills: ["review"],
        })
        expect(files).not.toHaveProperty("cut")
        expect(cut).toMatchObject({ cut: true })
        expect(cut!.kind === "message" && Array.from(cut!.text).length).toBe(AcfUserActivity.textLimit)
      }),
    ),
  )
})

/** The statement's plan, printed for the evidence. */
const plan = (statement: SQL, name: string) =>
  Effect.gen(function* () {
    const found = yield* all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${statement}`)
    console.log(`CP-ocp-125 T5 plan, ${name}:\n  ${found.map((row) => row.detail).join("\n  ")}`)
    return found.map((row) => row.detail).join("\n")
  })
const timed = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const start = performance.now()
    const value = yield* effect
    console.log(`CP-ocp-125 T5 time, ${name}: ${(performance.now() - start).toFixed(1)} ms`)
    return value
  })

describe("CP-ocp-125 T5: plans, visits and paging", () => {
  enabled.live("both seeks are covering-index searches with no sort; the form read uses the new index", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        yield* ready(dir)
        const [top] = InterlinkUserActivity.seeks(undefined)
        const [bucket, earlier] = InterlinkUserActivity.seeks({ time: 100, rowid: 5 })
        const walkTop = yield* plan(InterlinkUserActivity.walkStatement(top!, 2_000), "walk, top")
        const walkBucket = yield* plan(InterlinkUserActivity.walkStatement(bucket!, 2_000), "walk, bucket seek")
        const walkEarlier = yield* plan(InterlinkUserActivity.walkStatement(earlier!, 2_000), "walk, earlier seek")
        const last = yield* plan(InterlinkUserActivity.lastStatement(bucket!, 2_000), "frontier, bucket seek")
        const count = yield* plan(InterlinkUserActivity.countStatement(earlier!, 2_000), "count, earlier seek")
        expect(walkTop).toContain("USING COVERING INDEX session_message_time_created_idx")
        expect(walkBucket).toContain(
          "SEARCH session_message USING COVERING INDEX session_message_time_created_idx (time_created=? AND rowid<?)",
        )
        expect(walkEarlier).toContain(
          "SEARCH session_message USING COVERING INDEX session_message_time_created_idx (time_created<?)",
        )
        expect(last).toContain("(time_created=? AND rowid<?)")
        expect(count).toContain("(time_created<?)")
        for (const value of [walkTop, walkBucket, walkEarlier, last, count]) expect(value).not.toContain("TEMP B-TREE")
        for (const value of [walkTop, walkBucket, walkEarlier]) expect(value).toContain("USING INTEGER PRIMARY KEY")

        const forms = [
          ...InterlinkUserActivity.formSeeks(undefined),
          ...InterlinkUserActivity.formSeeks({ kind: "message", time: 100, rowid: 5, id: "msg_x" }),
          ...InterlinkUserActivity.formSeeks({ kind: "form", time: 100, id: "msg_x" }),
        ]
        for (const [index, statement] of forms.entries()) {
          const value = yield* plan(statement(500), `form read ${index + 1}`)
          expect(value).toContain("_acf_user_task_closed_idx")
          expect(value).not.toContain("TEMP B-TREE")
        }
      }),
    ),
  )

  enabled.live(
    "a tie longer than the walk in one millisecond, 50 matches in it: bounded reads, five pages with no gap",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, config())
          const s = yield* party(where, "principal")
          const time = Date.now() + 100_000
          // The walk covers the newest `walkLimit` of these records, n = 38 and up; every `walkLimit / 50`th is a
          // match, 50 in all.
          const count = AcfUserActivity.walkLimit + 37
          const every = AcfUserActivity.walkLimit / 50
          yield* tie({ session: s.session.id, prefix: "tie", time, count, every })
          const top = Math.floor(count / every) * every
          const expected = Array.from({ length: 50 }, (_, index) => `tie ${top - index * every}`)
          // Every match, read on to the end: when `every` is under 37, the records below the first walk hold one more.
          const all = Array.from({ length: Math.floor(count / every) }, (_, index) => `tie ${top - index * every}`)

          const one = page(yield* timed("50 entries over the tie", read()))
          expect(one.entries.map(label)).toEqual(expected)
          expect(one.spent.candidates).toBeLessThanOrEqual(AcfUserActivity.walkLimit)
          // The cap's chunk holds no user record after the 50th match: every body read was kept.
          expect(one.spent.bodies).toBe(50)
          expect(one.more).toBe(true)
          console.log(`CP-ocp-125 T5 spent, 50 entries over the tie: ${JSON.stringify(one.spent)}`)

          const found = yield* pages(10)
          for (const value of found) expect(value.spent.candidates).toBeLessThanOrEqual(AcfUserActivity.walkLimit)
          expect(found.slice(0, 5).map((value) => value.entries.length)).toEqual([10, 10, 10, 10, 10])
          expect(found.flatMap((value) => value.entries).map(label)).toEqual(all)
          expect(found.slice(0, 5).every((value) => value.through === time)).toBe(true)
        }),
      ),
  )

  enabled.live(
    "matches sparser than the cap: one read stops at the walk limit and the next continues in that millisecond",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, config())
          const s = yield* party(where, "principal")
          const time = Date.now() + 100_000
          // The walk covers n = 38 and up, with 20 matches; the 37 records below it hold none.
          const every = AcfUserActivity.walkLimit / 20
          yield* tie({ session: s.session.id, prefix: "sparse", time, count: AcfUserActivity.walkLimit + 37, every })
          const one = page(yield* timed("a full walk with 20 matches", read()))
          expect(one.entries.length).toBe(20)
          expect(one.spent.candidates).toBe(AcfUserActivity.walkLimit)
          expect(one.spent.revisits).toBeGreaterThan(0)
          expect(one.more).toBe(true)
          expect(one.through).toBe(time)
          console.log(`CP-ocp-125 T5 spent, a full walk: ${JSON.stringify(one.spent)}`)
          const boundary = yield* InterlinkUserActivity.decode(one.cursor!)
          expect(boundary).toMatchObject({ kind: "message", time, id: "msg_sparse_000038" })
          const two = page(yield* read({ cursor: one.cursor }))
          expect(two.entries).toEqual([])
          expect(two.more).toBe(false)
          expect(two.spent.candidates).toBeLessThan(every)

          // No match at all in the walk: an empty page that still moves on.
          yield* tie({
            session: s.session.id,
            prefix: "none",
            time: time + 1,
            count: AcfUserActivity.walkLimit + 100,
            every: 1_000_000,
            seq: 2_000_000,
          })
          const empty = page(yield* timed("a full walk with no match", read()))
          expect(empty.entries).toEqual([])
          expect(empty.more).toBe(true)
          expect(empty.spent.candidates).toBe(AcfUserActivity.walkLimit)
          const next = page(yield* read({ cursor: empty.cursor }))
          expect(next.entries.length).toBeGreaterThan(0)
        }),
      ),
  )

  enabled.live("large rejected bodies are read and refused within the limit, and counted", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const s = yield* party(where, "principal")
        yield* typed(s.session.id, "the only match")
        const time = Date.now() + 100_000
        const body = "x".repeat(100_000)
        for (let index = 0; index < 30; index++)
          yield* record({
            id: `msg_big_${String(index).padStart(3, "0")}`,
            session: s.session.id,
            seq: 4_000_000 + index,
            time: time + index,
            data: {
              text: body,
              metadata: { acf: { origin: { kind: "agent", channel: "interlink-cli", at: time } } },
              time: { created: time + index },
            },
          })
        const value = page(yield* timed("30 rejected bodies of 100 KB", read()))
        expect(value.entries.map(label)).toEqual(["the only match"])
        expect(value.spent.bodies).toBeGreaterThanOrEqual(31)
        expect(value.spent.candidates).toBeLessThanOrEqual(AcfUserActivity.walkLimit)
      }),
    ),
  )

  enabled.live("each lookup family stays within its bound on a page where every join applies", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p, where, message } = yield* ready(dir)
        const sessions = yield* Session.Service
        const linked = yield* typed(p.session.id, "p one")
        yield* typed(p.session.id, "p two")
        const fork = yield* sessions.fork({ sessionID: p.session.id })
        yield* typed(fork.id, "in the fork")
        const q = yield* party(where, "principal")
        yield* typed(q.session.id, "q one")
        const hidden = yield* typed(q.session.id, "q two")
        yield* run(
          sql`UPDATE session_v2 SET revert = ${JSON.stringify({ messageID: hidden })} WHERE id = ${q.session.id}`,
        )
        // Forked and staged at once: one session costs one read in each family. Its marker names its own copy.
        const fq = yield* sessions.fork({ sessionID: q.session.id })
        yield* typed(fq.id, "in the second fork")
        const [copy] = yield* all<{ id: string }>(
          sql`SELECT id FROM session_message WHERE session_id = ${fq.id} AND seq = ${(yield* rowOf(hidden)).seq}`,
        )
        yield* run(sql`UPDATE session_v2 SET revert = ${JSON.stringify({ messageID: copy!.id })} WHERE id = ${fq.id}`)
        yield* forms({ prefix: "pf", session: p.session.id, message, count: 2, closed: Date.now() + 10_000 })
        yield* run(sql`INSERT INTO _acf_user_task (id, schema_version, sender_session, sender_message, sender_call, subject, state, answered_by, time_created, time_closed)
          VALUES ('msg_v08', 1, ${p.session.id}, 'msg_call', 'call_v08', 'Which?', 'answered', ${linked}, 1, 2)`)
        const value = page(yield* read())
        // q's undo hides "q two"; the second fork's hides its own later message; the forks' copies appear as originals.
        expect(value.entries.map(label)).toEqual(["form: pf 2", "form: pf 1", "q one", "in the fork", "p two", "p one"])
        expect(value.entries.find((entry) => entry.kind === "message" && entry.text === "p one")).toMatchObject({
          answers: { task: "msg_v08", subject: "Which?" },
        })
        console.log(`CP-ocp-125 T5 spent, every join: ${JSON.stringify(value.spent)}`)
        // Four sessions (p, its fork, q, q's fork), two forked, two staged, two form answers' calls, one link read.
        expect(value.spent).toMatchObject({ sessions: 4, forks: 2, boundaries: 2, calls: 2, links: 1 })
      }),
    ),
  )
})

const pause = {
  entered: undefined as Deferred.Deferred<void> | undefined,
  release: undefined as Deferred.Deferred<void> | undefined,
}
const paused = withSettings({
  userActivityHooks: {
    walked: () =>
      Effect.gen(function* () {
        if (pause.entered === undefined || pause.release === undefined) return
        const release = pause.release
        yield* Deferred.succeed(pause.entered, undefined)
        pause.entered = undefined
        yield* Deferred.await(release)
      }),
  },
})

describe("CP-ocp-125 T7: the merged stream", () => {
  const at = Date.now() + 1_000_000

  enabled.live("form answers alone, newer than messages, and in a message's millisecond on both sides of a cut", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p, message } = yield* ready(dir)
        // Only form answers, on calls in one assistant message: each is its own entry, by task ID.
        yield* forms({ prefix: "f", session: p.session.id, message, count: 3, closed: at })
        expect((yield* entries()).map(label)).toEqual(["form: f 3", "form: f 2", "form: f 1"])
        // A message older than every form answer, and one in the millisecond of two of them.
        const older = yield* typed(p.session.id, "older")
        yield* setTime(older, at)
        const tied = yield* typed(p.session.id, "tied")
        yield* setTime(tied, at + 2)
        const order = ["form: f 3", "tied", "form: f 2", "form: f 1", "older"]
        for (const limit of [1, 2, 3, 4, 50]) expect((yield* entries(limit)).map(label)).toEqual(order)
        // A second form answer in the tied millisecond, on the same call message: the boundary is the task ID.
        yield* forms({ prefix: "g", session: p.session.id, message, count: 1, closed: at + 1 })
        const tiedOrder = ["form: f 3", "tied", "form: g 1", "form: f 2", "form: f 1", "older"]
        for (const limit of [1, 2, 3]) expect((yield* entries(limit)).map(label)).toEqual(tiedOrder)
      }),
    ),
  )

  enabled.live("more than 50 form answers: pages of 50, `more` while only form answers remain", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p, message } = yield* ready(dir)
        yield* forms({ prefix: "many", session: p.session.id, message, count: 60, closed: at })
        const newest = yield* typed(p.session.id, "newest")
        yield* setTime(newest, at + 100)
        const found = yield* pages()
        expect(found.map((value) => value.entries.length)).toEqual([50, 11])
        expect(found[0]!.entries[0]).toMatchObject({ kind: "message", text: "newest" })
        expect(found[0]!.more).toBe(true)
        expect(found[1]!.entries.every((entry) => entry.kind === "form")).toBe(true)
        expect(found[1]!.more).toBe(false)
        // Asking for 500 is clamped to 50 before any SQL (audit S2): the same cut, cursor and continuation.
        const asked = yield* pages(500)
        expect(asked.map((value) => value.entries.length)).toEqual([50, 11])
        expect(asked[0]!.cursor).toBe(found[0]!.cursor)
        expect(asked.flatMap((value) => value.entries)).toEqual(found.flatMap((value) => value.entries))
      }),
    ),
  )

  enabled.live("the form frontier: 500 newer ended tasks that are not form answers end a page short", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { p, message } = yield* ready(dir)
        yield* forms({
          prefix: "closed",
          session: p.session.id,
          message,
          count: 600,
          closed: at,
          state: "closed",
          by: "",
        })
        yield* run(sql`UPDATE _acf_user_task SET answered_by = NULL WHERE id LIKE 'msg_closed_%'`)
        yield* forms({ prefix: "form", session: p.session.id, message, count: 1, closed: at - 10 })
        const oldest = yield* typed(p.session.id, "oldest")
        yield* setTime(oldest, at - 20)
        const found = yield* pages()
        expect(found[0]!.entries).toEqual([])
        expect(found[0]!.more).toBe(true)
        expect(found[0]!.spent.tasks).toBe(AcfUserActivity.formLimit)
        expect(found.flatMap((value) => value.entries).map(label)).toEqual(["form: form 1", "oldest"])
      }),
    ),
  )

  enabled.live("a capped page with no entries, then a page with one", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const s = yield* party(where, "principal")
        const only = yield* typed(s.session.id, "the one")
        yield* setTime(only, at)
        yield* tie({
          session: s.session.id,
          prefix: "skip",
          time: at + 1,
          count: AcfUserActivity.walkLimit + 50,
          every: 1_000_000,
        })
        const found = yield* pages()
        expect(found.map((value) => value.entries.length)).toEqual([0, 1])
        expect(found[0]!.more).toBe(true)
        expect(found[1]!.entries.map(label)).toEqual(["the one"])
      }),
    ),
  )

  enabled.live("the checked cursor (R1): a reused rowid, another ID at the rowid, and an unchanged boundary", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const s = yield* party(where, "principal")
        yield* typed(s.session.id, "older")
        const boundary = yield* typed(s.session.id, "newer")
        const first = page(yield* read({ limit: 1 }))
        expect(first.entries.map(label)).toEqual(["newer"])
        const row = yield* rowOf(boundary)
        const [stored] = yield* all<{ data: string }>(sql`SELECT data FROM session_message WHERE id = ${boundary}`)
        const data = JSON.parse(stored!.data) as Record<string, unknown>

        // Unchanged: the next page continues with no repeat or gap.
        expect(page(yield* read({ cursor: first.cursor, limit: 1 })).entries.map(label)).toEqual(["older"])

        // The boundary deleted and its ID admitted again at the same rowid, at another time.
        yield* run(sql`DELETE FROM session_message WHERE id = ${boundary}`)
        yield* record({ id: boundary, session: s.session.id, seq: row.seq, time: row.t + 7, data, rowid: row.r })
        expect(yield* read({ cursor: first.cursor })).toEqual({ status: "reload" })

        // The rowid now holds another ID, at the boundary's own time.
        yield* run(sql`DELETE FROM session_message WHERE id = ${boundary}`)
        yield* record({ id: "msg_other", session: s.session.id, seq: row.seq, time: row.t, data, rowid: row.r })
        expect(yield* read({ cursor: first.cursor })).toEqual({ status: "reload" })

        // Shapes that are not a key, and bytes that are not a cursor.
        const encoded = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url")
        for (const cursor of [
          "not a cursor",
          encoded({ t: 1, k: "m", r: -1, i: "msg_a" }),
          encoded({ t: 1, k: "m", r: 1.5, i: "msg_a" }),
          encoded({ t: 1, k: "x", i: "msg_a" }),
          encoded({ t: 1, k: "f", i: "ses_a" }),
          encoded([1, 2]),
          // A key whose ID holds a byte that is not UTF-8 (a lenient decoder would read it as a form key), and base64
          // that is not base64url.
          Buffer.concat([Buffer.from('{"t":1,"k":"f","i":"msg_'), Buffer.from([0xff]), Buffer.from('"}')]).toString(
            "base64url",
          ),
          Buffer.from(JSON.stringify({ t: 1, k: "f", i: "msg_a?" }), "utf8").toString("base64"),
        ])
          expect(yield* read({ cursor })).toEqual({ status: "reload" })
      }),
    ),
  )

  enabled.live("a non-ASCII message ID at a page's boundary pages on (audit M2)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const sessions = yield* Session.Service
        const s = yield* party(where, "principal")
        yield* typed(s.session.id, "older")
        // A message ID is any text after `msg_`; the prompt route admits it as given.
        const id = SessionMessage.ID.make("msg_返事_ünïcode")
        yield* sessions.prompt({ sessionID: s.session.id, id, text: "non-ASCII ID", metadata: tui, resume: false })
        yield* deliver(s.session.id)
        yield* typed(s.session.id, "newest")
        // Its cursor carries the ID whole, as UTF-8, and the next page continues below it.
        const one = page(yield* read({ limit: 2 }))
        expect(one.entries.map(label)).toEqual(["newest", "non-ASCII ID"])
        expect(yield* InterlinkUserActivity.decode(one.cursor!)).toMatchObject({ kind: "message", id })
        expect(page(yield* read({ cursor: one.cursor, limit: 2 })).entries.map(label)).toEqual(["older"])
        expect((yield* entries(1)).map(label)).toEqual(["newest", "non-ASCII ID", "older"])
      }),
    ),
  )

  paused.live("one snapshot (R1): an undo started during the read commits after it", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const sessions = yield* Session.Service
        const s = yield* party(where, "principal")
        yield* typed(s.session.id, "kept")
        const undone = yield* typed(s.session.id, "undone")
        pause.entered = yield* Deferred.make<void>()
        pause.release = yield* Deferred.make<void>()
        const entered = pause.entered
        const reading = yield* read().pipe(Effect.forkChild)
        yield* Deferred.await(entered)
        // The undo starts while the read is paused between its walks and its joins; it is not awaited here.
        const undo = yield* Effect.gen(function* () {
          yield* sessions.revert.stage({
            sessionID: s.session.id,
            messageID: SessionMessage.ID.make(undone),
            files: false,
          })
          yield* sessions.revert.commit(s.session.id)
        }).pipe(Effect.forkChild)
        yield* Effect.sleep("100 millis")
        yield* Deferred.succeed(pause.release, undefined)
        const value = page(yield* Fiber.join(reading))
        expect(value.entries.map(label)).toEqual(["undone", "kept"])
        yield* Fiber.join(undo)
        pause.release = undefined
        expect(page(yield* read()).entries.map(label)).toEqual(["kept"])
      }),
    ),
  )
})
