// ACF: CP-ocp-113 slice 8 (K 2.4a, 2.8.0, 3.8). What a guard left waiting on a peer scope, driven through the worker's
// own passes. K-T-RETRIGGER: a restore the worker's reread reads re-drives what waited on the hold in the next scan
// (the re-trigger's key is kept, not cleared by the reread that set it). K-T-WAITARM (the co-owner's held message-only
// finding): a peer input waiting arms the open-relationship check, which reads a resolved hold or the peer's end
// within one period and disarms once nothing waits; the predicate reads native's live partial index. The peer's end
// is N's own, read from N's real store after the enrolment helper's retirement. Synthetic IDs only.
import { expect } from "bun:test"
import { and, eq, inArray, sql, type SQLWrapper } from "drizzle-orm"
import { Effect } from "effect"
import type { Ended, Validity } from "@opencode/core/acf/interlink/network/contract"
import { retire } from "@opencode/core/acf/interlink/network/local"
import { InterlinkPeerInputs } from "@opencode/core/acf/interlink/peer/inputs"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { tmpdir } from "../../../fixture/tmpdir"
import { actualValidity } from "../network/identity.fixtures"
import { attach, storeFixture } from "../network/store.fixtures"
import {
  CONTEXT,
  PEER,
  InterlinkPeerScope,
  InterlinkPeerTables,
  parts,
  peerRow,
  routes,
  scope,
  session,
  valid,
  validityDouble,
} from "./harness"
import { rowOf, scopes } from "./receive.fixtures"

const KEY = InterlinkPeerScope.scopeKey(PEER, CONTEXT)
const MINUTES_10 = 10 * 60_000
const Rows = InterlinkPeerTables.PeerInterlinkTable
type Made = Effect.Success<ReturnType<typeof parts>>

const held: Validity = {
  type: "held",
  evidence: {
    contextID: CONTEXT,
    affectedAdmissionIDs: ["admission-peer-fixture"],
    recordIDs: ["record-fixture-hold"],
    viewRevision: "2",
    observedAt: new Date(0).toISOString(),
    reason: "key-conflict",
  } as never,
}

routes.live(
  "K-T-RETRIGGER (K 2.4a): a restore read by the worker's reread re-drives the waiting task in the next scan",
  () =>
    Effect.gen(function* () {
      const recipient = yield* session
      const view: { value: Validity } = { value: held }
      const reads = validityDouble(() => view.value)
      // The check is armed by the open task, and not due again within the test.
      const made = yield* parts("classified", { validity: reads.read, peer: { openCheckMs: MINUTES_10 } })
      yield* scope(made.base, { state: "held" })
      yield* peerRow(made.base, { id: "msg_fixture_retrigger_task", kind: "task", recipient })
      const input = Effect.map(rowOf(made.base.db, "msg_fixture_retrigger_task"), (row) => row?.admitted)
      const state = Effect.map(scopes(made.base.db), (rows) => rows[0]?.state)

      // The check's reread reads the hold: the task waits on it.
      yield* made.worker.pass
      expect([yield* state, yield* input, reads.calls.reads]).toEqual(["held", "pending", 1])

      // The hold resolves; a reread is asked for (as N's membership event or a guard asks), and applies the restore.
      view.value = valid
      made.base.peer.rereads.add(KEY)
      expect((yield* made.worker.pass).found).toBe(true)
      expect([yield* state, yield* input, reads.calls.reads]).toEqual(["valid", "pending", 2])
      expect(made.base.peer.rereads.has(KEY)).toBe(true)

      // The re-trigger: the next scan rereads the scope, now `valid`, and re-drives the task with a fresh sample.
      yield* made.worker.pass
      expect([yield* input, reads.calls.reads]).toEqual(["admitted", 3])
      expect(made.base.peer.rereads.has(KEY)).toBe(false)
    }),
)

// ---- K-T-WAITARM ----------------------------------------------------------------------------------------------------

const CHECK_MS = 100
/** Past the check's period, so the next scan finds it due. */
const due = Effect.sleep(`${CHECK_MS + 60} millis`)

/** One scan as the worker's loop runs it: again at once while a pass found work. */
const scan = (made: Made) =>
  Effect.gen(function* () {
    let last = yield* made.worker.pass
    for (let i = 0; i < 5 && last.found; i++) last = yield* made.worker.pass
    return last
  })

/** N's own pair for A's view of B, and N's end of it after the helper retires B. */
const ending = Effect.promise(async (): Promise<{ valid: Extract<Validity, { type: "valid" }>; ended: Ended }> => {
  await using root = await tmpdir("peer-waiting-")
  const f = await storeFixture(root.path, {}, { validity: actualValidity(), clock: Date.now })
  try {
    const read = async () => {
      const taken = await Effect.runPromise(attach(f, "a").validity(f.b.serviceID, f.context))
      if ("type" in taken) throw new Error(taken.observation)
      taken.release()
      return taken.value
    }
    const before = await read()
    if (before.type !== "valid") throw new Error(`N's read before the retirement: ${before.type}`)
    retire(f.vault, f.leaseB, f.pathsB, f.referenceB.profileID, f.b.data.grantID)
    const after = await read()
    if (after.type !== "ended") throw new Error(`N's read after the retirement: ${after.type}`)
    return { valid: before, ended: after }
  } finally {
    f.vault.close()
  }
})

/** A held scope, its pair given, with one peer message waiting on the hold; the check every `CHECK_MS`. */
const heldMessage = (pair = { admission: "admission-peer-fixture", ownAdmission: "admission-own-fixture" }) =>
  Effect.gen(function* () {
    const recipient = yield* session
    const view: { value: Validity } = { value: held }
    const reads = validityDouble(() => view.value)
    const made = yield* parts("classified", { validity: reads.read, peer: { openCheckMs: CHECK_MS } })
    yield* scope(made.base, { state: "held", admission: pair.admission, own_admission: pair.ownAdmission })
    yield* peerRow(made.base, { id: "msg_fixture_waiting_message", kind: "message", recipient })
    const input = Effect.map(rowOf(made.base.db, "msg_fixture_waiting_message"), (row) => [
      row?.admitted,
      row?.admitted_reason ?? null,
    ])
    const state = Effect.map(scopes(made.base.db), (rows) => [rows[0]?.state, rows[0]?.swept ?? null])
    return { made, view, reads, input, state }
  })

routes.live(
  "K-T-WAITARM (a, c): a waiting message arms the check; the hold resolves, the first due check admits it, and the next disarms",
  () =>
    Effect.gen(function* () {
      const h = yield* heldMessage()
      // No relationship is open: only the waiting message arms the check, whose reread reads the hold.
      const armed = yield* scan(h.made)
      expect(armed.deadline).toBeDefined()
      expect([yield* h.input, yield* h.state, h.reads.calls.reads]).toEqual([["pending", null], ["held", null], 1])

      h.view.value = valid
      yield* due
      yield* scan(h.made)
      // The check's reread applies the restore; its re-trigger rereads, and the message is admitted.
      expect([(yield* h.input)[0], (yield* h.state)[0], h.reads.calls.reads]).toEqual(["admitted", "valid", 3])

      // Nothing waits: the next check finds no scope and disarms; no timer, no read after it.
      yield* due
      expect((yield* scan(h.made)).deadline).toBeUndefined()
      yield* due
      expect((yield* scan(h.made)).deadline).toBeUndefined()
      expect(h.reads.calls.reads).toBe(3)
    }),
)

routes.live(
  "K-T-WAITARM (d, c): the peer retires while a message waits on the hold; the first due check withdraws it as ended, then disarms",
  () =>
    Effect.gen(function* () {
      const { valid: pair, ended } = yield* ending
      const h = yield* heldMessage(pair)
      expect((yield* scan(h.made)).deadline).toBeDefined()
      expect((yield* h.input)[0]).toBe("pending")

      h.view.value = ended
      yield* due
      yield* scan(h.made)
      expect(yield* h.input).toEqual(["withdrawn", "relationship ended"])
      expect(yield* h.state).toEqual(["ended", true])

      yield* due
      expect((yield* scan(h.made)).deadline).toBeUndefined()
      const reads = h.reads.calls.reads
      yield* due
      expect((yield* scan(h.made)).deadline).toBeUndefined()
      expect(h.reads.calls.reads).toBe(reads)
    }),
)

routes.live("K-T-WAITARM (b), the control: inputs admitted or read wait for nothing; no timer, no read", () =>
  Effect.gen(function* () {
    const recipient = yield* session
    const reads = validityDouble(() => valid)
    const made = yield* parts("classified", { validity: reads.read, peer: { openCheckMs: CHECK_MS } })
    yield* scope(made.base)
    yield* peerRow(made.base, { id: "msg_fixture_admitted_message", kind: "message", recipient, admitted: "admitted" })
    yield* peerRow(made.base, { id: "msg_fixture_read_message", kind: "message", recipient, admitted: "read" })
    expect((yield* scan(made)).deadline).toBeUndefined()
    yield* due
    expect((yield* scan(made)).deadline).toBeUndefined()
    expect(reads.calls.reads).toBe(0)
  }),
)

routes.live(
  "K-T-WAITARM's read: the waiting predicate reads native's live partial index, analysed or not; without the live term it does not",
  () =>
    Effect.gen(function* () {
      const made = yield* parts("classified")
      const db = made.base.db
      const recipient = yield* session
      // Live and closed rows of each shape, so the planner has a table to weigh.
      for (let i = 0; i < 12; i++)
        yield* peerRow(made.base, {
          id: `msg_fixture_plan_${i}`,
          kind: i % 2 === 0 ? "message" : "task",
          recipient,
          admitted: i < 2 ? "pending" : "read",
          state: i % 2 === 0 ? null : i < 2 ? "open" : "returned",
        })
      const plan = (query: SQLWrapper) =>
        db.all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${query.getSQL()}`).pipe(
          Effect.orDie,
          Effect.map((rows) => rows.map((row) => row.detail).join(" | ")),
        )
      const rest = [inArray(Rows.kind, ["task", "message"]), eq(Rows.admitted, "pending"), eq(Rows.created, false)]
      // The confusables: without native's live term, and with the sender term left free to pick its index.
      const bare = and(sql`+${Rows.sender_session} IS NULL`, ...rest)
      const steered = and(sql.raw(InterlinkSql.LIVE), sql`${Rows.sender_session} IS NULL`, ...rest)
      for (const analysed of [false, true]) {
        if (analysed) yield* db.run(sql`ANALYZE`).pipe(Effect.orDie)
        expect(yield* plan(InterlinkPeerInputs.waitingScopes(db))).toContain("_acf_interlink_live_idx")
        const scoped = db
          .select({ id: Rows.id })
          .from(Rows)
          .where(and(eq(Rows.peer_service, PEER), eq(Rows.peer_context, CONTEXT), InterlinkPeerInputs.waiting))
        expect(yield* plan(scoped)).toMatch(/USING (COVERING )?INDEX/)
        const scopesWhere = (where: ReturnType<typeof and>) =>
          db.selectDistinct({ service: Rows.peer_service, context: Rows.peer_context }).from(Rows).where(where)
        expect(yield* plan(scopesWhere(bare))).not.toContain("_acf_interlink_live_idx")
        // Left free, the sender term searches a sender index for every row with no sender.
        expect(yield* plan(scopesWhere(steered))).toMatch(/_acf_interlink_sender_\w+_idx \(sender_session=\?\)/)
        expect(yield* plan(scopesWhere(steered))).not.toContain("_acf_interlink_live_idx")
      }
    }),
)
