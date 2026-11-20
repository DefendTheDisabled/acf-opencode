// ACF: CP-ocp-113 slice 1 (K 2.8.3, 2.8.8; C14, C22): the marker native closes write on a peer row, and the
// post-commit signal `atomically` gives K's latch. Native's own service and statements, with K's readiness set by
// the test; nothing here reaches another service.
import { describe, expect } from "bun:test"
import { and, eq } from "drizzle-orm"
import { Deferred, Effect, Exit } from "effect"
import type { SessionMessage } from "@opencode/schema/session-message"
import { InterlinkBase } from "@opencode/core/acf/interlink/base"
import { defaults } from "@opencode/core/acf/interlink/contract"
import { InterlinkPeerScope } from "@opencode/core/acf/interlink/peer/scope"
import { InterlinkPeerTables } from "@opencode/core/acf/interlink/peer/tables"
import { InterlinkRows } from "@opencode/core/acf/interlink/rows"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Instance } from "@opencode/core/instance/service"
import { Job } from "@opencode/core/job"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Project } from "@opencode/core/project"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionStore } from "@opencode/core/session/store"
import { tempGlobalLayer } from "../../../fixture/global"
import { offlineModels } from "../../../fixture/models"
import { testEffect } from "../../../lib/effect"

/** Exactly the services native's `InterlinkBase.make` takes, from the real graph. */
const disabled = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionStore.node,
      SessionExecution.node,
      SessionInbox.node,
      Instance.node,
      Project.node,
      Job.node,
      Session.node,
      LocationServiceMap.node,
    ]),
    [Global.node.replace(tempGlobalLayer), offlineModels],
  ),
)

const Table = InterlinkSql.InterlinkTable
const Peer = InterlinkPeerTables.PeerInterlinkTable
const id = (value: string) => value as SessionMessage.ID
const session = (value: string) => value as Session.ID
const holder = session("ses_fixture_holder")
const caller = session("ses_fixture_caller")

/** Native's parts over a fresh table, migrated to K's columns when `migrated`. */
const parts = (migrated = true) =>
  Effect.gen(function* () {
    const base = yield* InterlinkBase.make(defaults)
    yield* base.ensure
    if (migrated) yield* InterlinkPeerTables.baseStep(base.db)
    const rows = yield* InterlinkRows.make(base)
    return { base, rows }
  })

/** A row as native or K would hold it: a peer row has no sender and carries `peer_service`. */
const row = (
  base: InterlinkBase.Part,
  value: { id: string; kind: "task" | "message"; peer?: boolean; owed?: InterlinkSql.Owed; state?: "open" },
) =>
  base.db
    .insert(value.peer === false ? Table : Peer)
    .values({
      id: id(value.id),
      schema_version: 1,
      kind: value.kind,
      sender_session: value.peer === false ? caller : null,
      recipient_session: holder,
      created: false,
      admitted: "admitted",
      followups: 0,
      time_created: 1,
      ...(value.kind === "task" ? { state: value.state ?? "open" } : {}),
      ...(value.owed === undefined ? {} : { owed: value.owed }),
      ...(value.peer === false ? {} : { peer_service: "service-fixture-b", peer_context: "host:fixture" }),
    })
    .run()
    .pipe(Effect.orDie)

const owed = (base: InterlinkBase.Part, value: string) =>
  base.db
    .select({ owed: Table.owed, state: Table.state, admitted: Table.admitted })
    .from(Table)
    .where(eq(Table.id, id(value)))
    .get()
    .pipe(Effect.orDie)

const report: InterlinkSql.Owed = { type: "report" }

describe("C22: the post-commit signal of `atomically`", () => {
  disabled.live("K off: no cell exists and nothing signals, today's transaction", () =>
    Effect.gen(function* () {
      const { base } = yield* parts(false)
      const before = base.peer.latch.generation()
      const seen = yield* base.atomically(
        Effect.gen(function* () {
          return yield* InterlinkPeerScope.SignalCell
        }),
      )
      yield* base.atomically(InterlinkPeerScope.mark)
      expect(seen).toBeUndefined()
      expect(base.peer.latch.generation()).toBe(before)
    }),
  )

  disabled.live("a marked transaction signals once, after it returns, never inside it", () =>
    Effect.gen(function* () {
      const { base } = yield* parts()
      base.peer.readiness = "stored"
      const before = base.peer.latch.generation()
      const signal = base.peer.latch.register()
      const inside = yield* base.atomically(
        Effect.gen(function* () {
          yield* InterlinkPeerScope.mark
          return base.peer.latch.generation()
        }),
      )
      expect(inside).toBe(before)
      expect(base.peer.latch.generation()).toBe(before + 1)
      yield* Deferred.await(signal).pipe(Effect.timeout("1 second"))
    }),
  )

  disabled.live("an unmarked transaction does not signal", () =>
    Effect.gen(function* () {
      const { base } = yield* parts()
      base.peer.readiness = "stored"
      const before = base.peer.latch.generation()
      yield* base.atomically(Effect.void)
      expect(base.peer.latch.generation()).toBe(before)
    }),
  )

  disabled.live("a nested call joins the outermost cell: one signal, at the outer exit", () =>
    Effect.gen(function* () {
      const { base } = yield* parts()
      base.peer.readiness = "stored"
      const before = base.peer.latch.generation()
      const afterInner = yield* base.atomically(
        Effect.gen(function* () {
          const outer = yield* InterlinkPeerScope.SignalCell
          const inner = yield* base.atomically(
            Effect.gen(function* () {
              yield* InterlinkPeerScope.mark
              return yield* InterlinkPeerScope.SignalCell
            }),
          )
          expect(inner).toBe(outer)
          return base.peer.latch.generation()
        }),
      )
      expect(afterInner).toBe(before)
      expect(base.peer.latch.generation()).toBe(before + 1)
    }),
  )

  disabled.live("a rollback drops the cell: no signal, nothing written", () =>
    Effect.gen(function* () {
      const { base } = yield* parts()
      base.peer.readiness = "stored"
      const before = base.peer.latch.generation()
      const result = yield* Effect.exit(
        base.atomically(
          Effect.gen(function* () {
            yield* row(base, { id: "msg_fixture_rolled_back", kind: "message" })
            yield* InterlinkPeerScope.mark
            return yield* Effect.die(new Error("forced rollback"))
          }),
        ),
      )
      expect(Exit.isFailure(result)).toBe(true)
      expect(yield* owed(base, "msg_fixture_rolled_back")).toBeUndefined()
      expect(base.peer.latch.generation()).toBe(before)
    }),
  )

  disabled.live("an interruption after the mark signals, since the commit may have happened", () =>
    Effect.gen(function* () {
      const { base } = yield* parts()
      base.peer.readiness = "stored"
      const before = base.peer.latch.generation()
      const result = yield* Effect.exit(
        base.atomically(
          Effect.gen(function* () {
            yield* InterlinkPeerScope.mark
            return yield* Effect.interrupt
          }),
        ),
      )
      expect(Exit.hasInterrupts(result)).toBe(true)
      expect(base.peer.latch.generation()).toBe(before + 1)
    }),
  )

  disabled.live("while K is storing a transaction already owns a cell, so a mark made once K is stored signals", () =>
    Effect.gen(function* () {
      const { base } = yield* parts()
      base.peer.readiness = "storing"
      const before = base.peer.latch.generation()
      yield* base.atomically(
        Effect.gen(function* () {
          base.peer.readiness = "stored"
          yield* InterlinkPeerScope.mark
        }),
      )
      expect(base.peer.latch.generation()).toBe(before + 1)
    }),
  )
})

describe("K 2.8.3: the marker native closes write on a peer row", () => {
  disabled.live("below `stored` the statements are today's, on a table without the peer columns", () =>
    Effect.gen(function* () {
      const { base, rows } = yield* parts(false)
      base.peer.readiness = "storing"
      yield* row(base, { id: "msg_fixture_local_task", kind: "task", peer: false })
      const before = base.peer.latch.generation()
      const closed = yield* base.atomically(
        rows.closeTasks({ state: "stopped", time_closed: 2 }, eq(Table.recipient_session, holder)),
      )
      expect(closed.map((item) => item.id)).toEqual([id("msg_fixture_local_task")])
      expect((yield* owed(base, "msg_fixture_local_task"))?.owed).toBeNull()
      expect(base.peer.latch.generation()).toBe(before)
    }),
  )

  disabled.live("from `stored` a peer close is marked and signals; a local close and native debt are untouched", () =>
    Effect.gen(function* () {
      const { base, rows } = yield* parts()
      base.peer.readiness = "stored"
      yield* row(base, { id: "msg_fixture_peer_task", kind: "task" })
      yield* row(base, { id: "msg_fixture_local_task", kind: "task", peer: false })
      yield* row(base, { id: "msg_fixture_cancel_owed", kind: "task", owed: { type: "cancel", text: "x" } })
      yield* row(base, { id: "msg_fixture_withdrawal", kind: "task", owed: { type: "withdrawal", seq: 3 } })
      const before = base.peer.latch.generation()
      yield* base.atomically(rows.closeTasks({ state: "stopped", time_closed: 2 }, eq(Table.recipient_session, holder)))
      expect((yield* owed(base, "msg_fixture_peer_task"))?.owed).toEqual(report)
      expect((yield* owed(base, "msg_fixture_local_task"))?.owed).toBeNull()
      expect((yield* owed(base, "msg_fixture_cancel_owed"))?.owed).toEqual({ type: "cancel", text: "x" })
      expect((yield* owed(base, "msg_fixture_withdrawal"))?.owed).toEqual({ type: "withdrawal", seq: 3 })
      expect(base.peer.latch.generation()).toBe(before + 1)
    }),
  )

  disabled.live("only local rows closed: marked nothing and no signal", () =>
    Effect.gen(function* () {
      const { base, rows } = yield* parts()
      base.peer.readiness = "stored"
      yield* row(base, { id: "msg_fixture_local_task", kind: "task", peer: false })
      const before = base.peer.latch.generation()
      yield* base.atomically(rows.closeTasks({ state: "stopped", time_closed: 2 }, eq(Table.recipient_session, holder)))
      expect(base.peer.latch.generation()).toBe(before)
    }),
  )

  disabled.live("a cancel is marked only when it is K's relationship end; a close with its own debt keeps it", () =>
    Effect.gen(function* () {
      const { base, rows } = yield* parts()
      base.peer.readiness = "stored"
      for (const name of ["msg_fixture_peer_cancel", "msg_fixture_end_cancel", "msg_fixture_owing"])
        yield* row(base, { id: name, kind: "task" })
      const close = (name: string, set: Parameters<typeof rows.closeTasks>[0]) =>
        base.atomically(rows.closeTasks(set, and(eq(Table.recipient_session, holder), eq(Table.id, id(name)))))
      yield* close("msg_fixture_peer_cancel", { state: "cancelled", time_closed: 2 })
      yield* close("msg_fixture_end_cancel", {
        state: "cancelled",
        reason: InterlinkPeerScope.RELATIONSHIP_ENDED,
        time_closed: 2,
      })
      yield* close("msg_fixture_owing", { state: "cancelled", time_closed: 2, owed: { type: "cancel", text: "y" } })
      expect((yield* owed(base, "msg_fixture_peer_cancel"))?.owed).toBeNull()
      expect((yield* owed(base, "msg_fixture_end_cancel"))?.owed).toEqual(report)
      expect((yield* owed(base, "msg_fixture_owing"))?.owed).toEqual({ type: "cancel", text: "y" })
    }),
  )

  disabled.live("`undeliverable` marks a peer message, never a local one; a peer task through its close", () =>
    Effect.gen(function* () {
      const { base, rows } = yield* parts()
      base.peer.readiness = "stored"
      yield* row(base, { id: "msg_fixture_peer_message", kind: "message" })
      yield* row(base, { id: "msg_fixture_local_message", kind: "message", peer: false })
      yield* row(base, { id: "msg_fixture_peer_input", kind: "task" })
      const before = base.peer.latch.generation()
      for (const name of ["msg_fixture_peer_message", "msg_fixture_local_message", "msg_fixture_peer_input"])
        yield* rows.undeliverable(id(name), "input-missing")
      expect(yield* owed(base, "msg_fixture_peer_message")).toEqual({
        owed: report,
        state: null,
        admitted: "undeliverable",
      })
      expect((yield* owed(base, "msg_fixture_local_message"))?.owed).toBeNull()
      expect(yield* owed(base, "msg_fixture_peer_input")).toEqual({
        owed: report,
        state: "closed",
        admitted: "undeliverable",
      })
      expect(base.peer.latch.generation()).toBe(before + 3)
    }),
  )

  disabled.live("below `stored`, `undeliverable` writes today's statement", () =>
    Effect.gen(function* () {
      const { base, rows } = yield* parts(false)
      yield* row(base, { id: "msg_fixture_local_message", kind: "message", peer: false })
      yield* rows.undeliverable(id("msg_fixture_local_message"), "input-missing")
      expect(yield* owed(base, "msg_fixture_local_message")).toEqual({
        owed: null,
        state: null,
        admitted: "undeliverable",
      })
    }),
  )
})
