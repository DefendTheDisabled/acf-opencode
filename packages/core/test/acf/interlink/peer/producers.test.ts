// ACF: CP-ocp-113 slice 1, K-FI-NH8 (q2) on the latch (C22; K 2.8.3, 2.8.8): native's four real close routes, each
// closing a peer row through `atomically`, mark its report and bump K's latch exactly once, after the commit. A second
// connection reads the file at each bump, so a bump inside the transaction would see the row unmarked. The worker that
// wakes on the latch, and (q5)'s pass that finds the row, are slice 5's.
import { describe, expect } from "bun:test"
import Sqlite from "bun:sqlite"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import type { SessionMessage } from "@opencode/schema/session-message"
import { InterlinkBase } from "@opencode/core/acf/interlink/base"
import { defaults } from "@opencode/core/acf/interlink/contract"
import { InterlinkGates } from "@opencode/core/acf/interlink/gates"
import { InterlinkLifecycle } from "@opencode/core/acf/interlink/lifecycle"
import { InterlinkPeerScope } from "@opencode/core/acf/interlink/peer/scope"
import { InterlinkPeerTables } from "@opencode/core/acf/interlink/peer/tables"
import { InterlinkReads } from "@opencode/core/acf/interlink/reads"
import { InterlinkRows } from "@opencode/core/acf/interlink/rows"
import { InterlinkSend } from "@opencode/core/acf/interlink/send"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Instance } from "@opencode/core/instance/service"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionStore } from "@opencode/core/session/store"
import { tempGlobalLayer } from "../../../fixture/global"
import { offlineModels } from "../../../fixture/models"
import { tmpdir } from "../../../fixture/tmpdir"
import { testEffect } from "../../../lib/effect"

/** The services native's parts take, over a file database so a second connection can read what has committed. */
const routes = testEffect(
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
    [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Database.node.replace(Database.configured({ path: "interlink-producers.db" })),
    ],
  ),
)

const id = (value: string) => value as SessionMessage.ID
const holder = "ses_fixture_holder" as Session.ID
const report = JSON.stringify({ type: "report" } satisfies InterlinkSql.Owed)

/** Native's service parts, composed as `service.ts` composes them, with K's readiness set by the test. */
const parts = (readiness: InterlinkPeerScope.Readiness) =>
  Effect.gen(function* () {
    const base = yield* InterlinkBase.make(defaults)
    yield* base.ensure
    yield* InterlinkPeerTables.baseStep(base.db)
    const rowPart = yield* InterlinkRows.make(base)
    const readPart = yield* InterlinkReads.make(base, rowPart)
    const sendPart = yield* InterlinkSend.make(base, rowPart)
    const gatePart = yield* InterlinkGates.make(base, readPart)
    const life = yield* InterlinkLifecycle.make(base, rowPart, readPart, sendPart, gatePart)
    base.peer.readiness = readiness
    const [main] = yield* base.db.all<{ file: string }>(sql.raw("PRAGMA database_list")).pipe(Effect.orDie)
    const reader = yield* Effect.acquireRelease(
      Effect.sync(() => new Sqlite(main.file)),
      (open) => Effect.sync(() => open.close()),
    )
    /** At each bump, what another connection reads of these rows' `owed`: only committed state is visible to it. */
    const watch = (ids: readonly string[]) => {
      const bumps: (string | null)[][] = []
      const real = base.peer.latch
      base.peer.latch = {
        ...real,
        bump: () => {
          bumps.push(
            ids.map(
              (row) =>
                reader.query<{ owed: string | null }, [string]>("SELECT owed FROM _acf_interlink WHERE id = ?").get(row)
                  ?.owed ?? null,
            ),
          )
          real.bump()
        },
      }
      return bumps
    }
    return { base, rowPart, life, watch }
  })

/** A peer row: no sender, with `peer_service`. */
const peerRow = (
  base: InterlinkBase.Part,
  value: { id: string; kind: "task" | "message"; recipient?: Session.ID; admitted?: InterlinkSql.Admitted },
) =>
  base.db
    .insert(InterlinkPeerTables.PeerInterlinkTable)
    .values({
      id: id(value.id),
      schema_version: 1,
      kind: value.kind,
      sender_session: null,
      recipient_session: value.recipient ?? holder,
      created: false,
      admitted: value.admitted ?? "admitted",
      followups: 0,
      time_created: 1,
      ...(value.kind === "task" ? { state: "open" as const } : {}),
      peer_service: "service-fixture-b",
      peer_context: "host:fixture",
    })
    .run()
    .pipe(Effect.orDie)

const owed = (base: InterlinkBase.Part, value: string) =>
  base.db
    .select({ owed: InterlinkSql.InterlinkTable.owed })
    .from(InterlinkSql.InterlinkTable)
    .where(sql`${InterlinkSql.InterlinkTable.id} = ${value}`)
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((row) => (row?.owed === null || row?.owed === undefined ? null : JSON.stringify(row.owed))),
    )

/** A real session for the undo close, which reads its recipient from the store. */
const recipient = Effect.gen(function* () {
  const dir = yield* Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (made) => Effect.promise(() => made[Symbol.asyncDispose]()),
  )
  const sessions = yield* Session.Service
  const made = yield* sessions.create({
    location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
    agent: Agent.ID.make("principal"),
    model: Model.Ref.parse("test/parent"),
  })
  return made.id
})

describe("K-FI-NH8 (q2): the four real close routes signal once, after their commit", () => {
  for (const state of ["stored", "off"] as const) {
    const marked = state === "stored"
    const expected = (count: number) => (marked ? [Array<string>(count).fill(report)] : [])

    routes.live(`reply-tool loss (K ${state})`, () =>
      Effect.gen(function* () {
        const { base, life, watch } = yield* parts(state)
        yield* peerRow(base, { id: "msg_fixture_reply_task", kind: "task" })
        const bumps = watch(["msg_fixture_reply_task"])
        yield* life.replyTool(holder, false)
        expect(yield* owed(base, "msg_fixture_reply_task")).toBe(marked ? report : null)
        expect(bumps).toEqual(expected(1))
      }),
    )

    routes.live(`the undo close (K ${state})`, () =>
      Effect.gen(function* () {
        const { base, life, watch } = yield* parts(state)
        const session = yield* recipient
        yield* peerRow(base, { id: "msg_fixture_undone_task", kind: "task", recipient: session, admitted: "read" })
        const bumps = watch(["msg_fixture_undone_task"])
        yield* life.reconcile(session)
        expect(yield* owed(base, "msg_fixture_undone_task")).toBe(marked ? report : null)
        expect(bumps).toEqual(expected(1))
      }),
    )

    routes.live(`recipient deletion closing a task and a message in one transaction (K ${state})`, () =>
      Effect.gen(function* () {
        const { base, life, watch } = yield* parts(state)
        yield* peerRow(base, { id: "msg_fixture_deleted_task", kind: "task" })
        yield* peerRow(base, { id: "msg_fixture_deleted_message", kind: "message" })
        const bumps = watch(["msg_fixture_deleted_task", "msg_fixture_deleted_message"])
        yield* life.deleted(holder)
        expect(yield* owed(base, "msg_fixture_deleted_task")).toBe(marked ? report : null)
        expect(yield* owed(base, "msg_fixture_deleted_message")).toBe(marked ? report : null)
        expect(bumps).toEqual(expected(2))
      }),
    )

    routes.live(`recipient deletion holding only an unread peer message (K ${state})`, () =>
      Effect.gen(function* () {
        const { base, life, watch } = yield* parts(state)
        yield* peerRow(base, { id: "msg_fixture_only_message", kind: "message" })
        const bumps = watch(["msg_fixture_only_message"])
        yield* life.deleted(holder)
        expect(yield* owed(base, "msg_fixture_only_message")).toBe(marked ? report : null)
        expect(bumps).toEqual(expected(1))
      }),
    )

    routes.live(`Stop's closure (K ${state})`, () =>
      Effect.gen(function* () {
        const { base, life, watch } = yield* parts(state)
        yield* peerRow(base, { id: "msg_fixture_stopped_task", kind: "task" })
        const bumps = watch(["msg_fixture_stopped_task"])
        const closure = yield* life.captureStop(holder)
        expect(closure).toBeDefined()
        yield* closure!.commit
        expect(yield* owed(base, "msg_fixture_stopped_task")).toBe(marked ? report : null)
        expect(bumps).toEqual(expected(1))
      }),
    )
  }
})

describe("the backstop for a transaction that read `off` at entry", () => {
  routes.live("it commits a mark made once K is stored: exactly one bump, after the commit", () =>
    Effect.gen(function* () {
      const { base, rowPart, watch } = yield* parts("off")
      yield* peerRow(base, { id: "msg_fixture_straddling", kind: "task" })
      const bumps = watch(["msg_fixture_straddling"])
      yield* base.atomically(
        Effect.gen(function* () {
          // K reaches `stored` while this transaction, which read `off`, waits for or holds the permit.
          base.peer.readiness = "stored"
          yield* rowPart.closeTasks(
            { state: "stopped", time_closed: 2 },
            sql`${InterlinkSql.InterlinkTable.recipient_session} = ${holder}`,
          )
        }),
      )
      expect(yield* owed(base, "msg_fixture_straddling")).toBe(report)
      expect(bumps).toEqual([[report]])
    }),
  )

  routes.live("K stays `off`: no mark and no bump", () =>
    Effect.gen(function* () {
      const { base, rowPart, watch } = yield* parts("off")
      yield* peerRow(base, { id: "msg_fixture_never_joined", kind: "task" })
      const bumps = watch(["msg_fixture_never_joined"])
      yield* base.atomically(
        rowPart.closeTasks(
          { state: "stopped", time_closed: 2 },
          sql`${InterlinkSql.InterlinkTable.recipient_session} = ${holder}`,
        ),
      )
      expect(yield* owed(base, "msg_fixture_never_joined")).toBeNull()
      expect(bumps).toEqual([])
    }),
  )

  routes.live("a rolled-back straddling transaction does not bump", () =>
    Effect.gen(function* () {
      const { base, rowPart, watch } = yield* parts("off")
      yield* peerRow(base, { id: "msg_fixture_rolled_back", kind: "task" })
      const bumps = watch(["msg_fixture_rolled_back"])
      yield* Effect.exit(
        base.atomically(
          Effect.gen(function* () {
            base.peer.readiness = "stored"
            yield* rowPart.closeTasks(
              { state: "stopped", time_closed: 2 },
              sql`${InterlinkSql.InterlinkTable.recipient_session} = ${holder}`,
            )
            return yield* Effect.die(new Error("forced rollback"))
          }),
        ),
      )
      expect(yield* owed(base, "msg_fixture_rolled_back")).toBeNull()
      expect(bumps).toEqual([])
    }),
  )
})
