// CP-ocp-104 B5 field item 1: the contact map's membership and header reads through the real graph, real sends and
// real native session rows. Edge states the harness cannot drive (undo, a user's withdrawal, a pending refusal, a
// child's own-parent message) are seeded with exactly the columns their source writers leave, each named below.
import { beforeEach, expect } from "bun:test"
import { and, eq, inArray, sql } from "drizzle-orm"
import { SQLiteDialect } from "drizzle-orm/sqlite-core"
import { DateTime, Effect } from "effect"
import { InterlinkContacts } from "@opencode/core/acf/interlink/contacts"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkSql } from "@opencode/core/acf/interlink/sql"
import { InterlinkWindow } from "@opencode/core/acf/interlink/window"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionTable } from "@opencode/core/session/sql"
import {
  call,
  configuration,
  disabled,
  enabled,
  eventually,
  gotten,
  listed,
  location,
  metadata,
  party,
  spied,
  withDir,
} from "./harness"

const Table = InterlinkSql.InterlinkTable
beforeEach(() => {
  gotten.length = 0
  listed.length = 0
})

const principal = Agent.ID.make("principal")

/** A journal row as a source writer leaves it; the caller names the writer and supplies what it set. */
const seed = (
  values: Omit<typeof Table.$inferInsert, "id" | "schema_version" | "created" | "followups" | "time_created">,
) =>
  Database.Service.use(({ db }) =>
    db
      .insert(Table)
      .values({
        id: SessionMessage.ID.create(),
        schema_version: InterlinkSql.SCHEMA_VERSION,
        created: false,
        followups: 0,
        time_created: 0,
        ...values,
      })
      .run()
      .pipe(Effect.orDie),
  )

const touch = (id: Session.ID, updated: number) =>
  Database.Service.use(({ db }) =>
    db.update(SessionTable).set({ time_updated: updated }).where(eq(SessionTable.id, id)).run().pipe(Effect.orDie),
  )

spied.live(
  "contacts: each admitted counterpart once, either direction; never-admitted, notices, children, deleted, unrelated and the root are not contacts",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const sessions = yield* Session.Service
        const top = () => sessions.create({ location: where, agent: principal })
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const c = yield* party(where, "principal")
        const d = yield* party(where, "principal")
        const e = yield* party(where, "principal")
        const child = yield* sessions.create({ parentID: a.session.id, agent: principal })

        // Real sends: an outgoing task and message (b), an incoming message (c), a task its holder returns (d) and a
        // task whose holder is then deleted (e).
        const real = [
          yield* call(a, "interlink", { sessionID: b.session.id, kind: "task", prompt: "task to b" }),
          yield* call(a, "interlink", { sessionID: b.session.id, kind: "message", prompt: "message to b" }),
          yield* call(c, "interlink", { sessionID: a.session.id, kind: "message", prompt: "message to a" }),
        ].map((result) => metadata(result).id)
        const toD = metadata(yield* call(a, "interlink", { sessionID: d.session.id, kind: "task", prompt: "for d" })).id
        const returned = metadata(yield* call(d, "interlink", { kind: "return", task: toD, prompt: "done" })).id
        const toE = metadata(yield* call(a, "interlink", { sessionID: e.session.id, kind: "task", prompt: "for e" })).id
        const db = (yield* Database.Service).db
        const rows = (ids: readonly string[]) =>
          db
            .select()
            .from(Table)
            .where(inArray(Table.id, ids as SessionMessage.ID[]))
            .all()
            .pipe(Effect.orDie)
        // The real admission path leaves the position the predicate reads.
        const sent = yield* rows([...real, toD, returned, toE])
        expect(sent).toHaveLength(6)
        expect(sent.every((row) => row.enqueued_seq !== null || row.read_seq !== null)).toBe(true)
        expect(sent.find((row) => row.id === returned)?.kind).toBe("return")

        yield* sessions.remove(e.session.id)
        // The deletion closes the task and tells the root by a notice, which names no sender.
        const told = () =>
          db
            .select()
            .from(Table)
            .where(and(eq(Table.kind, "notice"), eq(Table.task, toE as SessionMessage.ID)))
            .all()
            .pipe(Effect.orDie)
        yield* eventually(Effect.map(told(), (found) => found.some((row) => row.admitted !== "pending")))
        expect((yield* told())[0]?.sender_session).toBeNull()
        expect((yield* told())[0]?.recipient_session).toBe(a.session.id)

        // Admitted and later changed: kept.
        const undone = yield* top()
        // lifecycle.ts reconcile: a read task whose input an undo removed closes `closed (undo)`; `read_seq` remains.
        yield* seed({
          kind: "task",
          sender_session: a.session.id,
          recipient_session: undone.id,
          admitted: "read",
          read_seq: 7,
          state: "closed",
          reason: "undo",
        })
        const withdrawn = yield* top()
        // projectors.ts InboxCancelled: a user withdrawal of an enqueued input keeps its `enqueued_seq`.
        yield* seed({
          kind: "task",
          sender_session: withdrawn.id,
          recipient_session: a.session.id,
          admitted: "withdrawn",
          enqueued_seq: 8,
          state: "cancelled",
          reason: "withdrawn by user",
        })
        const answered = yield* top()
        // send.ts answer, then settle: a return that was read. Its counterpart has no other row.
        yield* seed({
          kind: "return",
          sender_session: answered.id,
          recipient_session: a.session.id,
          admitted: "read",
          read_seq: 9,
        })

        // Never admitted: not contacts, though each session exists and is top-level.
        const cancelled = yield* top()
        // send.ts finishOnce / cancel of a pending input: withdrawn with no position.
        yield* seed({
          kind: "task",
          sender_session: a.session.id,
          recipient_session: cancelled.id,
          admitted: "withdrawn",
          state: "cancelled",
        })
        const refused = yield* top()
        // rows.ts undeliverable from pending: no position.
        yield* seed({
          kind: "message",
          sender_session: refused.id,
          recipient_session: a.session.id,
          admitted: "undeliverable",
          admitted_reason: "conflicting input",
        })
        const pending = yield* top()
        // Still in flight.
        yield* seed({ kind: "task", sender_session: a.session.id, recipient_session: pending.id, admitted: "pending" })
        // rows.ts notice, admitted and read: no sender.
        yield* seed({
          kind: "notice",
          notice: "closed",
          task: toD as SessionMessage.ID,
          recipient_session: a.session.id,
          admitted: "read",
          read_seq: 10,
        })
        // CP-ocp-111: a subagent's message to its own parent stays in the native family.
        yield* seed({
          kind: "message",
          sender_session: child.id,
          recipient_session: a.session.id,
          admitted: "read",
          read_seq: 11,
        })
        const x = yield* top()
        const y = yield* top()
        // Another family's exchange.
        yield* seed({ kind: "message", sender_session: x.id, recipient_session: y.id, admitted: "read", read_seq: 12 })
        // The root itself.
        yield* seed({
          kind: "message",
          sender_session: a.session.id,
          recipient_session: a.session.id,
          admitted: "read",
          read_seq: 13,
        })

        // Archived sessions remain, as in the native list.
        yield* sessions.archive(c.session.id)
        const order = [
          [b.session.id, 5000],
          [c.session.id, 4000],
          [d.session.id, 3000],
          [undone.id, 2000],
          [withdrawn.id, 2000],
          [answered.id, 1000],
        ] as const
        for (const [id, updated] of order) yield* touch(id, updated)

        gotten.length = 0
        listed.length = 0
        const map = yield* InterlinkWindow.contacts(child.id)
        expect(map.root).toBe(a.session.id)
        const tied = [undone.id, withdrawn.id].toSorted()
        expect(map.contacts).toEqual(
          [b.session.id, c.session.id, d.session.id, ...tied, answered.id].map((id) => ({
            sessionID: id,
            projectID: a.session.projectID,
            updated: order.find((item) => item[0] === id)![1],
          })),
        )
        // Root normalization only: no session read or list per contact.
        expect(new Set(gotten)).toEqual(new Set([child.id, a.session.id]))
        expect(listed).toEqual([])
        // The same read from a contact's side names the root.
        expect((yield* InterlinkWindow.contacts(withdrawn.id)).contacts.map((item) => item.sessionID)).toEqual([
          a.session.id,
        ])
      }),
    ),
)

spied.live("headers: primary-key reads of requested top-level sessions only, with no journal table or read", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const where = yield* location(dir)
      const sessions = yield* Session.Service
      const a = yield* party(where, "principal")
      const titled = yield* sessions.create({ location: where, agent: principal, title: "Titled peer" })
      const bare = yield* sessions.create({ location: where })
      const child = yield* sessions.create({ parentID: a.session.id, agent: principal })
      const removed = yield* sessions.create({ location: where, agent: principal })
      yield* sessions.remove(removed.id)
      const db = (yield* Database.Service).db
      expect(yield* InterlinkSql.exists(db)).toBe(false)

      gotten.length = 0
      const read = yield* InterlinkWindow.headers(child.id, [
        titled.id,
        titled.id,
        bare.id,
        child.id,
        removed.id,
        Session.ID.create(),
      ])
      // Root normalization only: the requested sessions are not read through the native session service.
      expect(new Set(gotten)).toEqual(new Set([child.id, a.session.id]))
      expect(read.root).toBe(a.session.id)
      const native = (session: Session.Info) => ({
        sessionID: session.id,
        projectID: session.projectID,
        ...(session.title === undefined ? {} : { title: session.title }),
        ...(session.agent === undefined ? {} : { agent: session.agent }),
        time: {
          created: DateTime.toEpochMillis(session.time.created),
          updated: DateTime.toEpochMillis(session.time.updated),
        },
      })
      const expected = [yield* sessions.get(titled.id), yield* sessions.get(bare.id)].map(native)
      expect(read.headers.toSorted((p, q) => p.sessionID.localeCompare(q.sessionID))).toEqual(
        expected.toSorted((p, q) => p.sessionID.localeCompare(q.sessionID)),
      )
      expect(read.headers.find((item) => item.sessionID === titled.id)?.title).toBe("Titled peer")
      expect((yield* InterlinkWindow.headers(a.session.id, [])).headers).toEqual([])
      // Before the first send there is no journal: the membership read is empty and neither read creates the table.
      expect(yield* InterlinkWindow.contacts(a.session.id)).toEqual({ root: a.session.id, contacts: [] })
      expect(yield* InterlinkSql.exists(db)).toBe(false)
    }),
  ),
)

enabled.live(
  "a cold or off root reads nothing and stays cold; a peer in a cold project is listed without booting it",
  () =>
    withDir((dir) =>
      withDir((other) =>
        Effect.gen(function* () {
          const where = yield* location(dir)
          const elsewhere = yield* location(other)
          const a = yield* party(where, "principal")
          const b = yield* party(elsewhere, "principal")
          yield* call(a, "interlink", { sessionID: b.session.id, kind: "message", prompt: "hello" })
          const locations = yield* LocationServiceMap.Service
          const interlink = yield* AcfInterlink.Service
          yield* locations.invalidate(elsewhere)
          expect(yield* interlink.live(b.session)).toBe(false)
          const map = yield* InterlinkWindow.contacts(a.session.id)
          expect(map.contacts.map((item) => item.sessionID)).toEqual([b.session.id])
          expect(map.contacts[0]?.projectID).toBe(b.session.projectID)
          expect((yield* InterlinkWindow.headers(a.session.id, [b.session.id])).headers[0]?.sessionID).toBe(
            b.session.id,
          )
          expect(yield* interlink.live(b.session)).toBe(false)

          yield* locations.invalidate(where)
          expect(yield* interlink.live(a.session)).toBe(false)
          expect(yield* InterlinkWindow.contacts(a.session.id)).toEqual({ root: a.session.id, contacts: [] })
          expect(yield* InterlinkWindow.headers(a.session.id, [b.session.id])).toEqual({
            root: a.session.id,
            headers: [],
          })
          expect(yield* interlink.live(a.session)).toBe(false)
        }),
      ),
    ),
)

enabled.live("the root's own switch decides: an off root reads nothing even when the service has contacts", () =>
  withDir((dir) =>
    withDir((other) =>
      Effect.gen(function* () {
        const a = yield* party(yield* location(dir), "principal")
        const b = yield* party(yield* location(dir), "principal")
        yield* call(a, "interlink", { sessionID: b.session.id, kind: "message", prompt: "on" })
        const off = yield* party(
          yield* location(other, { ...configuration, experimental: { interlink: { enabled: false } } }),
          "principal",
        )
        expect((yield* InterlinkWindow.contacts(a.session.id).pipe(Effect.provide(off.scoped))).contacts).toHaveLength(
          1,
        )
        expect(yield* InterlinkWindow.contacts(off.session.id)).toEqual({ root: off.session.id, contacts: [] })
        expect(yield* InterlinkWindow.headers(off.session.id, [a.session.id])).toEqual({
          root: off.session.id,
          headers: [],
        })
      }),
    ),
  ),
)

disabled.live("disabled: both reads are empty and an unknown ID keeps the native not-found error", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const a = yield* party(yield* location(dir), "principal")
      expect(yield* InterlinkWindow.contacts(a.session.id)).toEqual({ root: a.session.id, contacts: [] })
      expect(yield* InterlinkWindow.headers(a.session.id, [a.session.id])).toEqual({ root: a.session.id, headers: [] })
      expect((yield* Effect.flip(InterlinkWindow.contacts(Session.ID.create())))._tag).toBe("Session.NotFoundError")
      expect((yield* Effect.flip(InterlinkWindow.headers(Session.ID.create(), [])))._tag).toBe("Session.NotFoundError")
    }),
  ),
)

enabled.live(
  "query plans: membership searches both journal indexes with counterparts outermost; headers use the primary key only",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const sessions = yield* Session.Service
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        yield* call(a, "interlink", { sessionID: b.session.id, kind: "task", prompt: "work" })
        // Many top-level sessions and foreign rows, so `parent_id IS NULL` is a tempting outer loop once analyzed.
        const others = yield* Effect.forEach(Array.from({ length: 40 }), () =>
          sessions.create({ location: where, agent: principal }),
        )
        for (const [index, session] of others.entries())
          yield* seed({
            kind: "message",
            sender_session: session.id,
            recipient_session: others[(index + 1) % others.length]!.id,
            admitted: "read",
            read_seq: index,
          })
        const db = (yield* Database.Service).db
        const root = a.session.id
        const rendered = new SQLiteDialect().sqlToQuery(InterlinkContacts.query(root))
        expect(rendered.params).toEqual([root, root, root])
        const text = rendered.sql.replaceAll("?", `'${root}'`)
        const plan = (statement: string) =>
          db
            .all<{ detail: string }>(sql.raw(`EXPLAIN QUERY PLAN ${statement}`))
            .pipe(Effect.orDie)
            .pipe(Effect.map((rows) => rows.map((row) => row.detail).join("\n")))
        const indexed = (found: string) =>
          /SEARCH _acf_interlink USING (COVERING )?INDEX _acf_interlink_sender_\w+ \(sender_session=\?/.test(found) &&
          /SEARCH _acf_interlink USING (COVERING )?INDEX _acf_interlink_recipient_\w+ \(recipient_session=\?/.test(
            found,
          ) &&
          !/SCAN _acf_interlink\b/.test(found) &&
          /SEARCH session_v2 USING INDEX sqlite_autoindex_session_v2_1 \(id=\?\)/.test(found) &&
          found.indexOf("SCAN other") !== -1 &&
          found.indexOf("SCAN other") < found.indexOf("SEARCH session_v2")
        // Confusable controls built from the same statement: the journal without its indexes, and the join reversed
        // so the session table is the outer loop. Each must fail the same check.
        const unindexed = text.replaceAll('FROM "_acf_interlink"', 'FROM "_acf_interlink" NOT INDEXED')
        const reversed = text.replace('FROM other CROSS JOIN "session_v2" ON', 'FROM "session_v2" CROSS JOIN other ON')
        expect(unindexed).not.toBe(text)
        expect(reversed).not.toBe(text)
        // The header read: a page of IDs by primary key, never the top-level index or a scan. A `parent_id IS NULL`
        // term made the unanalyzed planner choose `session_v2_parent_idx` here; the control is the same statement
        // without its index.
        // A page small beside the table, as in use; when a request covers most of a tiny analyzed table, scanning it is
        // the cheaper plan and SQLite rightly takes it.
        const ids = others.slice(0, 8).map((session) => session.id)
        const lookup = InterlinkContacts.lookup(db, ids).toSQL()
        expect(lookup.params).toEqual(ids)
        const lookupText = lookup.params.reduce<string>(
          (statement, id) => statement.replace("?", `'${id}'`),
          lookup.sql,
        )
        const forced = lookupText.replace('from "session_v2"', 'from "session_v2" NOT INDEXED')
        expect(forced).not.toBe(lookupText)
        const primary = (found: string) =>
          /SEARCH session_v2 USING INDEX sqlite_autoindex_session_v2_1 \(id=\?\)/.test(found) &&
          !/session_v2_parent_idx|SCAN session_v2|_acf_interlink/.test(found)
        for (const analyzed of [false, true]) {
          if (analyzed) yield* db.run(sql`ANALYZE`).pipe(Effect.orDie)
          const actual = yield* db
            .all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${InterlinkContacts.query(root)}`)
            .pipe(
              Effect.orDie,
              Effect.map((rows) => rows.map((row) => row.detail).join("\n")),
            )
          expect(actual).toMatch(/SEARCH session_v2 USING INDEX sqlite_autoindex_session_v2_1 \(id=\?\)/)
          expect(indexed(actual)).toBe(true)
          expect(indexed(yield* plan(text))).toBe(true)
          const scan = yield* plan(unindexed)
          expect(scan).toMatch(/SCAN _acf_interlink\b/)
          expect(indexed(scan)).toBe(false)
          expect(indexed(yield* plan(reversed))).toBe(false)
          const header = yield* db
            .all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${InterlinkContacts.lookup(db, ids).getSQL()}`)
            .pipe(
              Effect.orDie,
              Effect.map((rows) => rows.map((row) => row.detail).join("\n")),
            )
          expect(header).toMatch(/SEARCH session_v2 USING INDEX sqlite_autoindex_session_v2_1 \(id=\?\)/)
          expect(primary(header)).toBe(true)
          expect(primary(yield* plan(lookupText))).toBe(true)
          const full = yield* plan(forced)
          expect(full).toContain("SCAN session_v2")
          expect(primary(full)).toBe(false)
        }
        // The rendered statement returns what the reader returns.
        expect((yield* db.all<{ id: string }>(sql.raw(text)).pipe(Effect.orDie)).map((row) => row.id)).toEqual(
          (yield* InterlinkContacts.list(db, root)).map((item) => item.sessionID),
        )
        expect((yield* InterlinkContacts.list(db, root)).map((item) => item.sessionID)).toEqual([b.session.id])
      }),
    ),
)
