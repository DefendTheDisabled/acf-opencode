// ACF: CP-ocp-113 slice 8 (K 3.8; the co-owner's note on the idle scan). K-T-IDLEREADS: the open-relationship check's
// three reads run on every worker scan with no check armed, so each must read a partial index's live rows, never a
// table's history, whether or not the database was analysed: the sent read K's open-outbox index, the held and waiting
// reads native's live index. Confusables: each read with its steering term removed reads another index or the table.
// A home whose outbox an earlier build created gains the index from K's storage step. Synthetic IDs only.
import { expect } from "bun:test"
import { and, eq, inArray, sql, type SQLWrapper } from "drizzle-orm"
import { Effect } from "effect"
import { InterlinkPeerInputs } from "@opencode/core/acf/interlink/peer/inputs"
import { InterlinkPeerWorker } from "@opencode/core/acf/interlink/peer/worker"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { CONTEXT, PEER, InterlinkPeerTables, parts, peerRow, routes, session } from "./harness"

const Out = InterlinkPeerTables.OutboxTable
const Rows = InterlinkPeerTables.PeerInterlinkTable
const OPEN_IDX = "_acf_interlink_out_open_idx"
const LIVE_IDX = "_acf_interlink_live_idx"
const HISTORY = "ctx_fixture_history"
const HELD = "ctx_fixture_held"

/** A home with history in both tables: one scope with an open accepted task, one with only closed or settled items. */
const home = Effect.gen(function* () {
  const made = yield* parts("classified")
  const db = made.base.db
  const local = yield* session
  const kinds = ["task", "message", "start", "return", "notice", "cancel"] as const
  for (let i = 0; i < 40; i++)
    yield* db
      .insert(Out)
      .values({
        id: `msg_fixture_idle_out_${i}` as never,
        schema_version: 1,
        kind: kinds[i % kinds.length]!,
        context: i === 0 ? CONTEXT : HISTORY,
        epoch: 1,
        peer_service: PEER,
        local_session: local,
        delivery: i % 4 === 1 ? "uncertain" : "accepted",
        attempts: 1,
        expires_at: 0,
        task_state: i === 0 ? "open" : i % 2 === 0 ? "closed" : null,
        time_created: i,
      })
      .run()
      .pipe(Effect.orDie)
  for (let i = 0; i < 12; i++)
    yield* peerRow(made.base, {
      id: `msg_fixture_idle_in_${i}`,
      kind: i % 2 === 0 ? "message" : "task",
      recipient: local,
      admitted: "read",
      state: i % 2 === 0 ? null : i === 1 ? "open" : "returned",
      context: i === 1 ? HELD : HISTORY,
    })
  const plan = (query: SQLWrapper) =>
    db.all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${query.getSQL()}`).pipe(
      Effect.orDie,
      Effect.map((rows) => rows.map((row) => row.detail).join(" | ")),
    )
  return { made, db, plan }
})

routes.live("K-T-IDLEREADS: the check's three reads read live rows through a partial index, analysed or not", () =>
  Effect.gen(function* () {
    const { db, plan } = yield* home
    // The confusables: each read without the term that steers it.
    const sentFree = db
      .selectDistinct({ service: Out.peer_service, context: Out.context })
      .from(Out)
      .where(
        and(
          sql.raw(InterlinkPeerTables.OPEN_OUT),
          inArray(Out.kind, ["task", "start"]),
          inArray(Out.delivery, ["uncertain", "accepted"]),
        ),
      )
    const heldBare = db
      .selectDistinct({ service: Rows.peer_service, context: Rows.peer_context })
      .from(Rows)
      .where(and(sql`${Rows.sender_session} IS NULL`, eq(Rows.kind, "task"), eq(Rows.state, "open")))
    for (const analysed of [false, true]) {
      if (analysed) yield* db.run(sql`ANALYZE`).pipe(Effect.orDie)
      expect(yield* plan(InterlinkPeerWorker.sentScopes(db))).toContain(OPEN_IDX)
      expect(yield* plan(InterlinkPeerWorker.heldScopes(db))).toContain(LIVE_IDX)
      expect(yield* plan(InterlinkPeerInputs.waitingScopes(db))).toContain(LIVE_IDX)
      // Left free, the delivery term takes the schedule index, whose accepted rows are the outbox's whole history.
      expect(yield* plan(sentFree)).toContain("_acf_interlink_out_schedule_idx (delivery=?)")
      expect(yield* plan(heldBare)).not.toContain(LIVE_IDX)
    }
  }),
)

routes.live("K-T-IDLEREADS: the reads find the open relationships and nothing of the history", () =>
  Effect.gen(function* () {
    const { db } = yield* home
    expect(yield* InterlinkPeerWorker.sentScopes(db).all().pipe(Effect.orDie)).toEqual([
      { service: PEER, context: CONTEXT },
    ])
    expect(yield* InterlinkPeerWorker.heldScopes(db).all().pipe(Effect.orDie)).toEqual([
      { service: PEER, context: HELD },
    ])
    expect(yield* InterlinkPeerInputs.waitingScopes(db).all().pipe(Effect.orDie)).toEqual([])
    // An open sent item still owed was never exposed: it opens no relationship.
    yield* db.update(Out).set({ delivery: "owed" }).where(eq(Out.context, CONTEXT)).run().pipe(Effect.orDie)
    expect(yield* InterlinkPeerWorker.sentScopes(db).all().pipe(Effect.orDie)).toEqual([])
  }),
)

routes.live("K-T-IDLEREADS: an outbox an earlier build created gains the open index from K's storage step", () =>
  Effect.gen(function* () {
    const { db, plan } = yield* home
    const indexed = db
      .all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'index' AND name = ${OPEN_IDX}`)
      .pipe(Effect.orDie)
    yield* db.run(sql.raw(`DROP INDEX ${OPEN_IDX}`)).pipe(Effect.orDie)
    expect(yield* indexed).toEqual([])
    // Without the index the read takes the table: the confusable state a migrated home would boot into.
    expect(yield* plan(InterlinkPeerWorker.sentScopes(db))).not.toContain(OPEN_IDX)
    yield* InterlinkPeerTables.peerTables(db)
    expect(yield* indexed).toEqual([{ name: OPEN_IDX }])
    expect(yield* plan(InterlinkPeerWorker.sentScopes(db))).toContain(OPEN_IDX)
    // Native's live index is native's own, created with its table (`InterlinkSql.ensure`).
    expect(InterlinkSql.LIVE).toContain("kind = 'task' AND state = 'open'")
  }),
)
