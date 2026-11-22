// ACF: CP-ocp-113 slice 8 (K 2.4a, 2.8.0, 3.8). What a guard left waiting on a peer scope, driven through the worker's
// own passes. K-T-RETRIGGER: a restore the worker's reread reads re-drives what waited on the hold in the next scan
// (the re-trigger's key is kept, not cleared by the reread that set it). Synthetic IDs only.
import { expect } from "bun:test"
import { Effect } from "effect"
import type { Validity } from "@opencode/core/acf/interlink/network/contract"
import {
  CONTEXT,
  PEER,
  InterlinkPeerScope,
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
