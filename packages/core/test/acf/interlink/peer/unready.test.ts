// ACF: CP-ocp-113 (the co-owner's C1 amendment and SHOULD, on the plugin sites at slice 5). Below `stored` K reads
// none of its own tables. A tool call on a task that came from another service (a NULL-sender row in native's table)
// is then refused with K's state and never takes a native path, which would answer `recipientGone` or `notHolder`;
// and a task native does not know, while K's own records may hold it, is refused with K's state rather than
// `unknownTask`. Nothing is written either way. Synthetic IDs in N's shapes only.
import { describe, expect } from "bun:test"
import { eq, sql } from "drizzle-orm"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkPeerScope } from "@opencode/core/acf/interlink/peer/scope"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import type { NetworkInput } from "@opencode/core/acf/interlink/contract"
import { Database } from "@opencode/core/database/database"
import { Instance } from "@opencode/core/instance/service"
import { Session } from "@opencode/core/session"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionStore } from "@opencode/core/session/store"
import { testEffect } from "../../../lib/effect"
import { call, eventually, location, nodeList, party, replacements, text, withDir } from "../harness"
import { CONTEXT, OWN, id, partial, parts, peerRow, routes, session } from "./harness"

const Table = InterlinkSql.InterlinkTable
const TASK = "msg_fixture_peer_task_open"
const CLOSED = "msg_fixture_peer_task_closed"

const active = {
  type: "active",
  own: {
    serviceID: OWN.serviceID,
    hostID: OWN.hostID,
    homeGrantID: "grant-fixture",
    context: CONTEXT,
    admission: "admission-own-fixture",
    profile: "local-1a-v1",
  },
} as NetworkInput["fact"]

/** The native enabled graph, with N's fact `active`: its boot forks K's branch. */
const enrolled = testEffect(
  AppNodeBuilder.build(LayerNode.group([...nodeList, SessionStore.node, SessionInbox.node, Instance.node]), [
    ...replacements({ enabled: true, network: partial({ fact: active }) }),
  ]),
)
/**
 * The same graph with no fact: K stays `off`. A NULL-sender row with no K footprint, or one a failed detection read
 * left unread. (A database-only copy carrying K's tables is found by its footprint and reaches `stored`.)
 */
const plain = testEffect(
  AppNodeBuilder.build(LayerNode.group([...nodeList, SessionStore.node, SessionInbox.node, Instance.node]), [
    ...replacements({ enabled: true }),
  ]),
)

/**
 * Two sessions in one project, native's table made by an ordinary send between them, then two tasks from another
 * service held by the second: one open, one already cancelled (the converted return's case). Native's declaration
 * only: below `stored` the peer columns may not exist.
 */
const holding = (dir: string) =>
  Effect.gen(function* () {
    const where = yield* location(dir)
    const caller = yield* party(where, "principal")
    const holder = yield* party(where, "principal")
    yield* call(caller, "interlink", { kind: "message", sessionID: holder.session.id, prompt: "make the table" })
    const { db } = yield* Database.Service
    for (const [task, state] of [
      [TASK, "open"],
      [CLOSED, "cancelled"],
    ] as const)
      yield* db
        .insert(Table)
        .values({
          id: id(task),
          schema_version: 1,
          kind: "task",
          sender_session: null,
          recipient_session: holder.session.id,
          created: false,
          admitted: "read",
          state,
          followups: 0,
          time_created: 1,
          ...(state === "open" ? {} : { time_closed: 2 }),
        })
        .run()
        .pipe(Effect.orDie)
    return { holder, db }
  })

/** What native's table holds, so a refusal is shown to have written nothing. */
const census = (db: Database.Interface["db"]) =>
  db
    .select({ count: sql<number>`count(*)` })
    .from(Table)
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((row) => row?.count ?? 0),
    )

/** A holder's citation, its closing return and its converted return, each refused with `expected`. */
const refusedAll = (holder: Effect.Success<ReturnType<typeof party>>, expected: (task: string) => string) =>
  Effect.gen(function* () {
    const cited = yield* call(holder, "interlink", { kind: "message", task: TASK, prompt: "about the task" })
    expect(text(cited)).toBe(expected(TASK))
    const returned = yield* call(holder, "interlink", { kind: "return", task: TASK, prompt: "done" })
    expect(text(returned)).toBe(expected(TASK))
    const converted = yield* call(holder, "interlink", { kind: "return", task: CLOSED, prompt: "late answer" })
    expect(text(converted)).toBe(expected(CLOSED))
  })

describe("a task from another service, met while K is below `stored` (the C1 amendment)", () => {
  plain.live("K `off`: the holder's citation, return and converted return are refused as not joined", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { holder, db } = yield* holding(dir)
        expect((yield* (yield* AcfInterlink.Service).peerState).readiness).toBe("off")
        const before = yield* census(db)
        yield* refusedAll(holder, (task) => InterlinkText.refusal.peerUnready(task, { type: "not-joined" }))
        expect(yield* census(db)).toBe(before)
        const open = yield* db
          .select()
          .from(Table)
          .where(eq(Table.id, id(TASK)))
          .get()
          .pipe(Effect.orDie)
        expect(open?.state).toBe("open")
      }),
    ),
  )

  enrolled.live("K `storing` with its storage failed: each is refused with the failure, nothing written", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { holder, db } = yield* holding(dir)
        // A peer column of the wrong type: K's base step refuses it and stays `storing`, flagged failed.
        yield* db.run(sql.raw("ALTER TABLE _acf_interlink ADD COLUMN peer_epoch TEXT")).pipe(Effect.orDie)
        const interlink = yield* AcfInterlink.Service
        yield* interlink.boot
        yield* eventually(interlink.peerState.pipe(Effect.map((value) => value.failed !== undefined)))
        const state = yield* interlink.peerState
        expect(state.readiness).toBe("storing")
        const before = yield* census(db)
        const failure = { type: "failed", cause: state.failed!.cause.split("\n")[0] ?? "" } as const
        yield* refusedAll(holder, (task) => InterlinkText.refusal.peerUnready(task, failure))
        expect(yield* census(db)).toBe(before)
      }),
    ),
  )
})

describe("a task native does not know, while K's records cannot be read (the C1 SHOULD)", () => {
  routes.live("starting: a caller's citation or cancel of an unknown ID is told so; `off` leaves it to native", () =>
    Effect.gen(function* () {
      const made = yield* parts("storing")
      const sessionID = yield* session
      const unknown = id("msg_fixture_maybe_remote")
      const starting = InterlinkPeerScope.unready(made.base.peer)!
      expect(starting.type).toBe("starting")
      const cited = yield* made.tool.party(sessionID, unknown).pipe(Effect.flip)
      expect(cited.message).toBe(InterlinkText.refusal.unknownYet(unknown, starting))
      const cancelled = yield* made.tool.cancel(sessionID, unknown, undefined).pipe(Effect.flip)
      expect(cancelled.message).toBe(InterlinkText.refusal.unknownYet(unknown, starting))
      // A held peer task is refused with the state; a native task, and a peer task the session does not hold, go native.
      yield* peerRow(made.base, { id: "msg_fixture_held", kind: "task", recipient: sessionID, admitted: "read" })
      const held = yield* made.tool.party(sessionID, id("msg_fixture_held")).pipe(Effect.flip)
      expect(held.message).toBe(InterlinkText.refusal.peerUnready("msg_fixture_held", starting))
      expect(yield* made.tool.cancel(sessionID, id("msg_fixture_held"), undefined)).toBeUndefined()
      const other = yield* session
      expect(yield* made.tool.party(other, id("msg_fixture_held"))).toBeUndefined()
      // `off`: K holds no records it could read, and native answers.
      made.base.peer.readiness = "off"
      expect(yield* made.tool.party(sessionID, unknown)).toBeUndefined()
      expect(yield* made.tool.cancel(sessionID, unknown, undefined)).toBeUndefined()
      expect(yield* Session.Service.use((sessions) => sessions.get(sessionID))).toBeDefined()
    }),
  )
})
