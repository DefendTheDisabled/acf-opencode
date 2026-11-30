// ACF: CP-ocp-113 slice 8 (K 2.8.8, 3.8): K-T-OPENWAKE. A commit that opens a relationship wakes the worker, so the
// open-relationship minute check runs for a scope that opened only after the worker's last scan: at A, the tool's
// inline first attempt accepted or left uncertain outside the worker; at B, a task or a start decided by `receive`.
// The peer's end is N's own, read from N's real store after the enrolment helper's retirement (CP-ocp-114 `retire`),
// and the scope's pair is N's own read before it. Each live home's check runs every 300 ms. Synthetic IDs only.
import { expect } from "bun:test"
import { Effect } from "effect"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import type { SessionID } from "@opencode/core/acf/interlink/contract"
import type { Ended, TransportObservation, Validity } from "@opencode/core/acf/interlink/network/contract"
import { retire } from "@opencode/core/acf/interlink/network/local"
import type { InterlinkPeerDispatch } from "@opencode/core/acf/interlink/peer/dispatch"
import { SessionMessage } from "@opencode/core/session/message"
import { tmpdir } from "../../../fixture/tmpdir"
import { withDir } from "../harness"
import { actualValidity } from "../network/identity.fixtures"
import { attach, storeFixture } from "../network/store.fixtures"
import { CONTEXT, HOST, InterlinkPeerScope, PEER, located, parts, routes, session, validityDouble } from "./harness"
import { decision, fact, holder, member, offer, rowOf, scopes, setup, task } from "./receive.fixtures"

const HOLDER = "ses_000000000000FixtureHold001" as SessionID
const identity = { agentID: "principal" } as unknown as AcfAgentIdentity.Info
const CHECK_MS = 300

/** N's own pair for one side's view of the other, and N's end of it after the helper retires the other side. */
const ending = (viewer: "a" | "b") =>
  Effect.promise(async (): Promise<{ valid: Extract<Validity, { type: "valid" }>; ended: Ended }> => {
    await using root = await tmpdir("peer-open-wake-")
    const f = await storeFixture(root.path, {}, { validity: actualValidity(), clock: Date.now })
    try {
      const other = viewer === "a" ? f.b : f.a
      const read = async () => {
        const taken = await Effect.runPromise(attach(f, viewer).validity(other.serviceID, f.context))
        if ("type" in taken) throw new Error(taken.observation)
        taken.release()
        return taken.value
      }
      const before = await read()
      if (before.type !== "valid") throw new Error(`N's read before the retirement: ${before.type}`)
      if (viewer === "a") retire(f.vault, f.leaseB, f.pathsB, f.referenceB.profileID, f.b.data.grantID)
      else retire(f.vault, f.leaseA, f.pathsA, f.referenceA.profileID, f.a.data.grantID)
      const after = await read()
      if (after.type !== "ended") throw new Error(`N's read after the retirement: ${after.type}`)
      return { valid: before, ended: after }
    } finally {
      f.vault.close()
    }
  })

/** The worker's idle scans and N's validity reads, counted; N's view switchable. */
const live = (view: { value: Validity }) => {
  const scans = { count: 0 }
  const reads = validityDouble(() => view.value)
  const cut = (name: string) => (name === "k.worker.after-scan" ? Effect.sync(() => void scans.count++) : Effect.void)
  return { scans, reads, cut }
}

const until = (ready: Effect.Effect<boolean>, ms = 3_000) =>
  Effect.gen(function* () {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (yield* ready) return true
      yield* Effect.sleep("25 millis")
    }
    return yield* ready
  })

// ---- At A: the tool's inline first attempt ------------------------------------------------------------------------

const accepted: TransportObservation = {
  type: "decided",
  decision: {
    type: "accepted",
    result: {
      kind: "task-input",
      sessionID: HOLDER,
      started: false,
      inputState: "admitted",
      activity: null,
      observedAt: new Date().toISOString(),
      taskState: { state: "open" },
    } as never,
  },
}
const unknown: TransportObservation = { type: "unknown", observation: "no answer (fixture)" }

let calls = 0
const intent = (caller: SessionID): InterlinkPeerDispatch.Intent => ({
  kind: "task",
  caller,
  call: { message: SessionMessage.ID.create(), call: `call_open_wake_${++calls}` },
  service: PEER,
  host: HOST,
  context: CONTEXT as never,
  session: HOLDER,
  body: { kind: "task", payload: { text: "please do it", delivery: "queue" } },
  attestation: { sessionID: caller, projectID: "project-fixture", scope: "authorship" },
  identity,
  resources: ["principal"],
})

const atA = (answer: TransportObservation) =>
  Effect.gen(function* () {
    const { valid, ended } = yield* ending("a")
    const view: { value: Validity } = { value: valid }
    const counts = live(view)
    const made = yield* parts("linked", {
      validity: counts.reads.read,
      deliver: () => Effect.succeed(answer),
      peer: { openCheckMs: CHECK_MS },
      cut: counts.cut,
    })
    /** A's caller sends T; the tool's inline attempt (`sendNow`) runs it outside the worker. */
    const send = Effect.gen(function* () {
      const written = yield* made.dispatch.enqueue(intent(yield* session))
      expect(written.type).toBe("written")
      const row = (written as { readonly row: InterlinkPeerDispatch.OutRow }).row
      yield* made.dispatch.attempt(PEER, CONTEXT, [row.id])
      return row.id
    })
    const state = (id: string) =>
      Effect.gen(function* () {
        const scope = yield* InterlinkPeerScope.scopeOf(made.base.db, PEER, CONTEXT)
        const row = (yield* made.dispatch.outRow(id))!
        return { scope: scope?.state, swept: scope?.swept, view: [row.task_state, row.task_local], row }
      })
    return { made, counts, view, ended, send, state }
  })

const closesAtA = (answer: TransportObservation, delivery: string) =>
  Effect.gen(function* () {
    const a = yield* atA(answer)
    yield* a.made.worker.start
    expect(yield* until(Effect.sync(() => a.counts.scans.count >= 1))).toBe(true)
    // The worker is idle with nothing open; T opens only through the inline attempt's commit.
    const id = yield* a.send
    const opened = yield* a.state(id)
    expect([opened.row.delivery, ...opened.view]).toEqual([delivery, "open", null])
    const reads = a.counts.reads.calls.reads
    a.view.value = a.ended
    expect(yield* until(Effect.map(a.state(id), (now) => now.scope === "ended"))).toBe(true)
    const closed = yield* a.state(id)
    expect([closed.scope, closed.swept, ...closed.view]).toEqual(["ended", true, "closed", "relationship-ended"])
    expect(a.counts.reads.calls.reads).toBeGreaterThan(reads)
  })

routes.live(
  "K-T-OPENWAKE at A: an inline acceptance after the worker's idle scan arms the minute check; N's end closes T",
  () => closesAtA(accepted, "accepted"),
)

routes.live("K-T-OPENWAKE at A: an inline attempt left uncertain arms it too", () => closesAtA(unknown, "uncertain"))

routes.live("K-T-OPENWAKE at A, the control: T open before the worker's first scan; N's end closes it", () =>
  Effect.gen(function* () {
    const a = yield* atA(accepted)
    const id = yield* a.send
    yield* a.made.worker.start
    expect(yield* until(Effect.sync(() => a.counts.scans.count >= 1))).toBe(true)
    a.view.value = a.ended
    expect(yield* until(Effect.map(a.state(id), (now) => now.scope === "ended"))).toBe(true)
    expect((yield* a.state(id)).view).toEqual(["closed", "relationship-ended"])
  }),
)

// ---- At B: `receive`'s decision ----------------------------------------------------------------------------------

const startBody = (dir: string) => ({
  kind: "start" as const,
  payload: { targetProject: { kind: "directory" as const, value: dir }, agentID: "principal", text: "start here" },
})

/** B with N's own pair for A, its worker started and idle with nothing open. */
const atB = Effect.gen(function* () {
  const { valid, ended } = yield* ending("b")
  const view: { value: Validity } = { value: valid }
  const counts = live(view)
  const made = yield* setup("linked", {
    fact: { ...fact, own: { ...fact.own, admission: valid.ownAdmission } },
    validity: counts.reads.read,
    peer: { openCheckMs: CHECK_MS },
    cut: counts.cut,
  })
  yield* made.worker.start
  expect(yield* until(Effect.sync(() => counts.scans.count >= 1))).toBe(true)
  const from = { ...member, admission: valid.admission, ownAdmission: valid.ownAdmission }
  const binding = { origin: valid.admission, destination: valid.ownAdmission }
  const ended$ = Effect.map(scopes(made.base.db), (rows) => rows.length === 1 && rows[0].state === "ended")
  return { made, counts, view, ended, from, binding, ended$ }
})

located.live(
  "K-T-OPENWAKE at B: a task accepted while the worker is idle arms the check; A's retirement cancels it",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const b = yield* atB
        const target = yield* holder(dir)
        const { item, frozen, attempt } = offer(task(), { to: target.id, binding: b.binding })
        expect(decision(yield* b.made.receivePart.receive(b.from, attempt, frozen))?.type).toBe("accepted")
        expect((yield* rowOf(b.made.base.db, item.id))?.state).toBe("open")
        const reads = b.counts.reads.calls.reads
        b.view.value = b.ended
        expect(yield* until(b.ended$)).toBe(true)
        const row = yield* rowOf(b.made.base.db, item.id)
        expect([row?.state, row?.reason]).toEqual(["cancelled", "relationship ended"])
        expect(b.counts.reads.calls.reads).toBeGreaterThan(reads)
      }),
    ),
)

located.live(
  "K-T-OPENWAKE at B: a start reserved while the worker is idle arms the check; A's retirement cancels it",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const b = yield* atB
        yield* holder(dir)
        const { item, frozen, attempt } = offer(startBody(dir), { binding: b.binding })
        expect(decision(yield* b.made.receivePart.receive(b.from, attempt, frozen))?.type).toBe("accepted")
        expect((yield* rowOf(b.made.base.db, item.id))?.state).toBe("open")
        b.view.value = b.ended
        expect(yield* until(b.ended$)).toBe(true)
        const row = yield* rowOf(b.made.base.db, item.id)
        expect([row?.state, row?.reason]).toEqual(["cancelled", "relationship ended"])
      }),
    ),
)

located.live("K-T-OPENWAKE at B: a start reserved, its preparation failing, still arms the check", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const { valid, ended } = yield* ending("b")
      const view: { value: Validity } = { value: valid }
      const counts = live(view)
      // The reservation is the first `peerTx` to commit; every later one, the finisher's authorization, fails.
      let commits = 0
      const made = yield* setup("linked", {
        fact: { ...fact, own: { ...fact.own, admission: valid.ownAdmission } },
        validity: counts.reads.read,
        peer: { openCheckMs: CHECK_MS },
        cut: (name) =>
          name === "k.tx.before-commit" && ++commits >= 2
            ? Effect.die(new Error("preparation held back (fixture)"))
            : counts.cut(name),
      })
      yield* made.worker.start
      expect(yield* until(Effect.sync(() => counts.scans.count >= 1))).toBe(true)
      yield* holder(dir)
      const { item, frozen, attempt } = offer(startBody(dir), {
        binding: { origin: valid.admission, destination: valid.ownAdmission },
      })
      yield* Effect.exit(
        made.receivePart.receive(
          { ...member, admission: valid.admission, ownAdmission: valid.ownAdmission },
          attempt,
          frozen,
        ),
      )
      const reserved = yield* rowOf(made.base.db, item.id)
      expect([reserved?.state, reserved?.created_at]).toEqual(["open", null])
      view.value = ended
      expect(yield* until(Effect.map(scopes(made.base.db), (rows) => rows[0]?.state === "ended"))).toBe(true)
      expect((yield* rowOf(made.base.db, item.id))?.state).not.toBe("open")
    }),
  ),
)

located.live("K-T-OPENWAKE at B, the confusable: the check runs and reads `valid`; nothing ended, nothing closes", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const b = yield* atB
      const target = yield* holder(dir)
      const { item, frozen, attempt } = offer(task(), { to: target.id, binding: b.binding })
      expect(decision(yield* b.made.receivePart.receive(b.from, attempt, frozen))?.type).toBe("accepted")
      const reads = b.counts.reads.calls.reads
      expect(yield* until(Effect.sync(() => b.counts.reads.calls.reads > reads))).toBe(true)
      yield* Effect.sleep(`${3 * CHECK_MS} millis`)
      expect((yield* scopes(b.made.base.db)).map((scope) => scope.state)).toEqual(["valid"])
      expect((yield* rowOf(b.made.base.db, item.id))?.state).toBe("open")
    }),
  ),
)
