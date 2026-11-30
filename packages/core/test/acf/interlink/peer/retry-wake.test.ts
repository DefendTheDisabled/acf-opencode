// ACF: CP-ocp-113 slice 8 (K 2.5, 2.8.8, 4.1): K-T-RETRYWAKE. An inline attempt that leaves its item claimable again
// wakes the worker, so the retry is made at its due time even when it was set after the worker's last scan: N's
// `notSent`, `unknown` (uncertain) and `deferred` on a message, and a cancel's `notSent` while the worker sleeps
// toward the minute check (K-H-SMOKE's case). A busy claim of a named row, which commits nothing, bumps the latch
// directly. Each has a control whose due time existed before the worker's first scan. The worker's own claim that
// reads busy is retried on K's reread steps (1, 2, then 5 s): once, three times in a row, and once with an earlier
// wake that must not shorten the step. Retries every 300 ms here. Synthetic IDs only.
import { expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import type { SessionID } from "@opencode/core/acf/interlink/contract"
import type { TransportObservation, Validity } from "@opencode/core/acf/interlink/network/contract"
import { InterlinkNetworkText } from "@opencode/core/acf/interlink/network/text"
import type { InterlinkPeerDispatch } from "@opencode/core/acf/interlink/peer/dispatch"
import { SessionMessage } from "@opencode/core/session/message"
import { CONTEXT, HOST, InterlinkPeerTables, PEER, parts, routes, session, valid, validityDouble } from "./harness"

const HOLDER = "ses_000000000000FixtureHold001" as SessionID
const identity = { agentID: "principal" } as unknown as AcfAgentIdentity.Info
const decider = { serviceID: PEER, component: "interlink" }

const notSent: TransportObservation = {
  type: "notSent",
  cause: "transport",
  observation: InterlinkNetworkText.transport,
}
const unknown: TransportObservation = { type: "unknown", observation: InterlinkNetworkText.unknown }
const deferred: TransportObservation = { type: "deferred", observation: "busy here (fixture)", decidedBy: decider }
const accepted = (result: unknown): TransportObservation => ({
  type: "decided",
  decision: { type: "accepted", result: result as never },
})
const messageAccepted = accepted({ kind: "message-input", inputState: "admitted" })
const taskAccepted = accepted({
  kind: "task-input",
  sessionID: HOLDER,
  started: false,
  inputState: "admitted",
  activity: null,
  observedAt: new Date().toISOString(),
  taskState: { state: "open" },
})
const cancelAccepted = accepted({
  kind: "cancelled",
  at: new Date().toISOString(),
  input: { kind: "withdrawn-before-read" },
})

let calls = 0
const intent = (caller: SessionID, kind: "task" | "message"): InterlinkPeerDispatch.Intent => ({
  kind,
  caller,
  call: { message: SessionMessage.ID.create(), call: `call_retry_wake_${++calls}` },
  service: PEER,
  host: HOST,
  context: CONTEXT as never,
  session: HOLDER,
  body:
    kind === "task"
      ? { kind: "task", payload: { text: "please do it", delivery: "queue" } }
      : { kind: "message", payload: { type: "plain", text: "hello", delivery: "steer" } },
  attestation: { sessionID: caller, projectID: "project-fixture", scope: "authorship" },
  identity,
  resources: ["principal"],
})

/**
 * A live A, its worker's idle scans counted. `answer(kind, n)` is N's answer to the n-th attempt of an item of that
 * kind; `view(n)` is N's n-th validity read. The ordinary minute check is kept (60 s).
 */
const home = (
  answer: (kind: string, n: number) => TransportObservation,
  view: (n: number) => Validity | "busy" = () => valid,
) =>
  Effect.gen(function* () {
    const sent = new Map<string, number>()
    const scans = { count: 0 }
    let reads = 0
    const made = yield* parts("linked", {
      validity: validityDouble(() => view(++reads)).read,
      deliver: (_context, _target, frozen) =>
        Effect.sync(() => {
          const n = (sent.get(frozen.item.id) ?? 0) + 1
          sent.set(frozen.item.id, n)
          return answer(frozen.item.kind, n)
        }),
      peer: { retrySteps: [300], retryEveryMs: 300 },
      cut: (name) => (name === "k.worker.after-scan" ? Effect.sync(() => void scans.count++) : Effect.void),
    })
    const write = (kind: "task" | "message") =>
      Effect.gen(function* () {
        const written = yield* made.dispatch.enqueue(intent(yield* session, kind))
        expect(written.type).toBe("written")
        return (written as { readonly row: InterlinkPeerDispatch.OutRow }).row.id
      })
    const idle = Effect.gen(function* () {
      yield* made.worker.start
      expect(yield* until(() => scans.count >= 1)).toBe(true)
    })
    const row = (id: string) => Effect.map(made.dispatch.outRow(id), (found) => found!)
    return { made, sent, write, idle, row }
  })

const until = (ready: () => boolean, ms = 3_000) =>
  Effect.gen(function* () {
    const end = Date.now() + ms
    while (!ready() && Date.now() < end) yield* Effect.sleep("25 millis")
    return ready()
  })

/** Waits up to 3 s (ten retry intervals) for the row to be accepted. */
const accepting = (row: Effect.Effect<InterlinkPeerDispatch.OutRow>, ms = 3_000) =>
  Effect.gen(function* () {
    const end = Date.now() + ms
    while ((yield* row).delivery !== "accepted" && Date.now() < end) yield* Effect.sleep("25 millis")
  })

/** An item's first answer, then acceptance: the retry, made at its due time, is accepted. */
const retried = (first: TransportObservation, delivery: string, before: boolean) =>
  Effect.gen(function* () {
    const a = yield* home((_kind, n) => (n === 1 ? first : messageAccepted))
    if (!before) yield* a.idle
    const id = yield* a.write("message")
    yield* a.made.dispatch.attempt(PEER, CONTEXT, [id])
    expect([(yield* a.row(id)).delivery, (yield* a.row(id)).attempts]).toEqual([delivery, 1])
    if (before) yield* a.idle
    yield* accepting(a.row(id))
    expect([(yield* a.row(id)).delivery, (yield* a.row(id)).attempts, a.sent.get(id)]).toEqual(["accepted", 2, 2])
  })

routes.live("K-T-RETRYWAKE: a message's `notSent` after the worker's idle scan is retried at its due time", () =>
  retried(notSent, "owed", false),
)
routes.live("K-T-RETRYWAKE, the control: the same `notSent` before the worker's first scan", () =>
  retried(notSent, "owed", true),
)
routes.live("K-T-RETRYWAKE: a message left uncertain (`unknown`) is retried at its due time", () =>
  retried(unknown, "uncertain", false),
)
routes.live("K-T-RETRYWAKE: a message `deferred` is retried at its due time", () => retried(deferred, "owed", false))

routes.live(
  "K-T-RETRYWAKE: a cancel's `notSent` is retried at its due time while the worker sleeps toward the minute check",
  () =>
    Effect.gen(function* () {
      const a = yield* home((kind, n) =>
        kind === "task" ? taskAccepted : kind === "cancel" && n === 1 ? notSent : cancelAccepted,
      )
      yield* a.idle
      // T accepted inline: an open relationship, so the worker sleeps toward its minute check.
      const task = yield* a.write("task")
      yield* a.made.dispatch.attempt(PEER, CONTEXT, [task])
      expect((yield* a.row(task)).delivery).toBe("accepted")
      const withdrawn = yield* a.made.dispatch.withdraw(task, undefined)
      expect(withdrawn.type).toBe("requested")
      const cancel = (withdrawn as { readonly cancel: string }).cancel
      expect([(yield* a.row(cancel)).delivery, (yield* a.row(cancel)).attempts]).toEqual(["owed", 1])
      yield* accepting(a.row(cancel))
      expect([(yield* a.row(cancel)).delivery, a.sent.get(cancel)]).toEqual(["accepted", 2])
      expect((yield* a.row(task)).task_state).toBe("cancelled")
    }),
)

/** The inline claim's read of N is busy: nothing claimed, nothing committed; the worker claims the row in its pass. */
const busyClaim = (before: boolean) =>
  Effect.gen(function* () {
    // Read 1 is `enqueue`'s, read 2 the inline claim's; every later read is valid.
    const a = yield* home(
      () => messageAccepted,
      (n) => (n === 2 ? "busy" : valid),
    )
    if (!before) yield* a.idle
    const id = yield* a.write("message")
    // The inline attempt claims nothing; on the idle side the woken worker may claim the row at once.
    expect(yield* a.made.dispatch.attempt(PEER, CONTEXT, [id])).toEqual([])
    if (before) {
      expect([(yield* a.row(id)).delivery, (yield* a.row(id)).attempts]).toEqual(["owed", 0])
      yield* a.idle
    }
    yield* accepting(a.row(id))
    expect([(yield* a.row(id)).delivery, a.sent.get(id)]).toEqual(["accepted", 1])
  })

routes.live("K-T-RETRYWAKE: a named row whose inline claim read busy is claimed by the worker", () => busyClaim(false))
routes.live("K-T-RETRYWAKE, the busy claim's control: the row is due before the worker's first scan", () =>
  busyClaim(true),
)

/**
 * The worker's own claim reads busy `times` times in a row, on an idle home with no open relationship: a message's
 * inline attempt gets `notSent`, and the worker's claims from its due time on are the busy reads. Each retry waits
 * K's reread step (`rereadSteps`: 1, 2, then 5 s), so the gaps between the reads, and from the last one to the claim,
 * are those steps. `later`: a task in the same group already owed and due after the first busy read, so the worker
 * wakes before the step; the group still waits for its step, and both rows are claimed then.
 */
const workerBusy = (times: number, later: boolean) =>
  Effect.gen(function* () {
    const busy = { left: 0, at: [] as number[] }
    const a = yield* home(
      (kind, n) => (kind === "message" && n === 1 ? notSent : kind === "task" ? taskAccepted : messageAccepted),
      () => {
        if (busy.left === 0) return valid
        busy.left--
        busy.at.push(Date.now())
        return "busy"
      },
    )
    yield* a.idle
    const due = Date.now() + 800
    const task = later ? yield* a.write("task") : undefined
    if (task !== undefined)
      yield* a.made.base.db
        .update(InterlinkPeerTables.OutboxTable)
        .set({ next_attempt_at: due })
        .where(eq(InterlinkPeerTables.OutboxTable.id, task as never))
        .run()
        .pipe(Effect.orDie)
    const id = yield* a.write("message")
    yield* a.made.dispatch.attempt(PEER, CONTEXT, [id])
    expect([(yield* a.row(id)).delivery, (yield* a.row(id)).attempts]).toEqual(["owed", 1])
    // The next reads of N are the worker's claims from the row's due time, 300 ms on.
    busy.left = times
    const steps = [1_000, 2_000, 5_000].slice(0, times)
    yield* accepting(
      a.row(id),
      steps.reduce((sum, step) => sum + step, 2_000),
    )
    const row = yield* a.row(id)
    expect([busy.left, busy.at.length, row.delivery, row.attempts, a.sent.get(id)]).toEqual([
      0,
      times,
      "accepted",
      2,
      2,
    ])
    // Each gap is its reread step, never shorter and not much longer: from each busy read to the next, and from the
    // last one to the claim.
    const gaps = steps.map((_, i) => (busy.at[i + 1] ?? row.last_attempt_at!) - busy.at[i]!)
    for (const [i, gap] of gaps.entries()) {
      expect(gap).toBeGreaterThanOrEqual(steps[i]! - 100)
      expect(gap).toBeLessThan(steps[i]! + 700)
    }
    // The worker woke at the task's earlier due time, yet the group waited for its step; both rows were claimed then.
    if (task !== undefined) {
      expect(row.last_attempt_at!).toBeGreaterThan(due)
      expect([(yield* a.row(task)).delivery, (yield* a.row(task)).last_attempt_at]).toEqual([
        "accepted",
        row.last_attempt_at,
      ])
    }
  })

routes.live("K-T-RETRYWAKE: the worker's own claim that reads busy on an idle home retries after the backoff", () =>
  workerBusy(1, false),
)
routes.live("K-T-RETRYWAKE, the worker's busy claim's control: an earlier wake does not shorten the step", () =>
  workerBusy(1, true),
)
routes.live(
  "K-T-RETRYWAKE: the worker's claim reads busy three times in a row; the retries wait 1, 2 and 5 s",
  () => workerBusy(3, false),
  15_000,
)
