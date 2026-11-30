// ACF: CP-ocp-113 slice 5 (K 4.4, 5.3). Reconciliation on contact at A, with N's `query` as a scripted double: the
// triggers (resume, a changed address, contact after a gap), the merge of B's per-task answers with one notice per
// caller session, `no record` as an observation that closes nothing, and progress kept until every candidate is
// answered. One discriminating pair per condition (the lead's test discipline). Synthetic IDs only.
import { expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import type { SessionID } from "@opencode/core/acf/interlink/contract"
import type {
  PerTaskAnswer,
  QueryObservation,
  QueryRequest,
  TaskState,
} from "@opencode/core/acf/interlink/network/contract"
import type { InterlinkPeerDispatch } from "@opencode/core/acf/interlink/peer/dispatch"
import { SessionMessage } from "@opencode/core/session/message"
import {
  CONTEXT,
  HOST,
  InterlinkPeerTables,
  PEER,
  notices,
  parts,
  routes,
  session,
  valid,
  validityDouble,
} from "./harness"

const Out = InterlinkPeerTables.OutboxTable
const Scopes = InterlinkPeerTables.ScopeTable
const HOLDER = "ses_000000000000FixtureHold001" as SessionID
const identity = { agentID: "principal" } as unknown as AcfAgentIdentity.Info
const iso = (ms: number) => new Date(ms).toISOString()

type Answer = (ids: readonly string[]) => QueryObservation

/** N's `query` as a script: every reconcile page recorded, each answered by `answer`. */
const setup = (answer: { current: Answer }) =>
  Effect.gen(function* () {
    const pages: string[][] = []
    const made = yield* parts("linked", {
      validity: validityDouble(() => valid).read,
      query: (_context, _target, request: QueryRequest) =>
        Effect.sync(() => {
          const ids = request.kind === "reconcile" ? [...request.ids] : []
          pages.push(ids)
          return answer.current(ids)
        }),
    })
    return { ...made, pages }
  })
type Made = Effect.Success<ReturnType<typeof setup>>

let calls = 0
/** An accepted task at B, open in A's view (or as `values` set it). */
const sent = (made: Made, caller: SessionID, values: Partial<typeof Out.$inferInsert> = {}) =>
  Effect.gen(function* () {
    const written = yield* made.dispatch.enqueue({
      kind: "task",
      caller,
      call: { message: SessionMessage.ID.create(), call: `call_reconcile_${++calls}` },
      service: PEER,
      host: HOST,
      context: CONTEXT as never,
      session: HOLDER,
      body: { kind: "task", payload: { text: "please do it", delivery: "queue" } },
      attestation: { sessionID: caller, projectID: "project-fixture", scope: "authorship" },
      identity,
      resources: ["principal"],
    })
    const row = (written as { row: InterlinkPeerDispatch.OutRow }).row
    yield* made.base.db
      .update(Out)
      .set({ delivery: "accepted", admission: "accepted", task_state: "open", ...values })
      .where(eq(Out.id, row.id))
      .run()
      .pipe(Effect.orDie)
    return row.id
  })

const accepted = (id: string, state: TaskState, extra: Partial<PerTaskAnswer & { type: "decided" }> = {}) =>
  ({
    type: "decided",
    id,
    observedAt: iso(Date.now()),
    receipt: {
      itemID: id,
      kind: "task",
      digest: "sha-fixture",
      decision: { type: "accepted", result: { kind: "task-input", sessionID: HOLDER, taskState: { state: "open" } } },
    },
    task: {
      holderSessionID: HOLDER,
      state,
      inputState: "read",
      activity: null,
      outcomeDelivery: null,
      returnText: { type: "not-requested" },
      measurement: null,
    },
    ...extra,
  }) as unknown as PerTaskAnswer
const page = (tasks: readonly PerTaskAnswer[]): QueryObservation => ({
  type: "answer",
  answer: { kind: "reconcile", at: iso(Date.now()), tasks: [...tasks], remaining: [] },
})
const view = (made: Made, id: string) => made.dispatch.outRow(id).pipe(Effect.map((row) => row!))
const due = (made: Made) =>
  made.base.db
    .select({ due: Scopes.reconcile_due })
    .from(Scopes)
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((row) => row?.due ?? null),
    )
const texts = (made: Made, caller: SessionID) =>
  notices(made.base, caller).pipe(Effect.map((rows) => rows.map((row) => (row.payload as { text: string }).text)))

routes.live(
  "K-FI-H4a pair with K-FI-S46: after a weekend, the caller's resume asks B; a return that expired there is told once, with how to read it; with no candidates nothing is asked; a changed address starts a round",
  () =>
    Effect.gen(function* () {
      const caller = yield* session
      const answer = {
        current: ((ids) =>
          page(
            ids.map((id) =>
              accepted(id, { state: "returned", closedAt: iso(Date.now() - 3_600_000) }, {
                task: {
                  holderSessionID: HOLDER,
                  state: { state: "returned", closedAt: iso(Date.now() - 3_600_000) },
                  inputState: "read",
                  activity: null,
                  outcomeDelivery: {
                    itemID: "msg_fixture_return",
                    kind: "return",
                    state: "expired",
                    updatedAt: iso(Date.now()),
                    expiresAt: iso(Date.now()),
                  },
                  returnText: { type: "not-requested" },
                  measurement: null,
                },
              } as never),
            ),
          )) as Answer,
      }
      const made = yield* setup(answer)
      // Control: a scope whose only task already returned holds no candidate, so resume asks nothing.
      yield* sent(made, caller, { task_state: "returned" })
      yield* made.reconcile.resume()
      yield* made.worker.pass
      expect(made.pages).toEqual([])
      const task = yield* sent(made, caller)
      yield* made.reconcile.resume()
      expect(yield* due(made)).not.toBeNull()
      yield* made.worker.pass
      expect(made.pages).toEqual([[task]])
      const after = yield* view(made, task)
      expect([after.task_state, after.task_local]).toEqual(["returned", "return-not-delivered"])
      const told = (yield* texts(made, caller)).filter((text) => text.includes(task))
      expect(told.length).toBe(1)
      expect(told[0]).toContain("its return was not delivered")
      expect(told[0]).toContain(`session_status task:${task} return`)
      expect(yield* due(made)).toBeNull()
      yield* made.worker.pass
      expect(made.pages.length).toBe(1)
      // Variant: N's addressChanged for the peer starts a round for an open candidate.
      const open = yield* sent(made, caller)
      yield* made.reconcile.addressChanged(PEER)
      yield* made.worker.pass
      expect(made.pages.at(-1)).toEqual([open])
    }),
)

routes.live(
  "K 4.4 contact pair: N's reachable after a silence past the gap, or with a new boot identity, marks a round; within the gap with settled candidates it marks none, and it brings due attempts forward",
  () =>
    Effect.gen(function* () {
      const caller = yield* session
      const made = yield* setup({ current: (ids) => page(ids.map((id) => accepted(id, { state: "open" }))) })
      yield* sent(made, caller, { reconciled_at: 1 })
      const owed = yield* sent(made, caller, { delivery: "owed", admission: "unknown", task_state: "open" })
      const at = yield* made.base.now
      yield* made.base.db
        .update(Out)
        .set({ next_attempt_at: at + 600_000 })
        .where(eq(Out.id, owed as never))
        .run()
        .pipe(Effect.orDie)
      const contact = (value: number) =>
        made.base.db.update(Scopes).set({ last_contact: value, reconcile_due: null }).run().pipe(Effect.orDie)
      // Within the gap, the same boot, every candidate settled: no round; the owed attempt comes forward.
      yield* contact(at - 60_000)
      expect(yield* made.reconcile.reachable(PEER, CONTEXT, "boot-1")).toBe(false)
      expect((yield* view(made, owed)).next_attempt_at).toBeLessThan(at + 60_000)
      expect(yield* made.reconcile.reachable(PEER, CONTEXT, "boot-1")).toBe(false)
      // A new boot identity marks one.
      expect(yield* made.reconcile.reachable(PEER, CONTEXT, "boot-2")).toBe(true)
      // Silent past the gap (10 minutes) marks one; `last_contact` is read before this contact writes it.
      yield* contact(at - 11 * 60_000)
      expect(yield* made.reconcile.reachable(PEER, CONTEXT, "boot-2")).toBe(true)
      expect((yield* made.base.db.select().from(Scopes).get().pipe(Effect.orDie))?.last_contact).toBeGreaterThanOrEqual(
        at,
      )
    }),
)

routes.live(
  "K-FI-RK4 pair: 'no record' before B's decision changes neither view nor admission and advises a cancel; after it, the task is running and accepted; neither closes it",
  () =>
    Effect.gen(function* () {
      const caller = yield* session
      const answer = {
        current: ((ids) => page(ids.map((id) => ({ type: "no-record", id, observedAt: iso(Date.now()) })))) as Answer,
      }
      const made = yield* setup(answer)
      const task = yield* sent(made, caller, { delivery: "expired", admission: "unknown" })
      expect(yield* made.reconcile.mark(PEER, CONTEXT, Date.now())).toBe(true)
      yield* made.worker.pass
      const before = yield* view(made, task)
      expect([before.task_state, before.admission, before.task_local]).toEqual(["open", "unknown", null])
      const told = (yield* notices(made.base, caller)).filter((row) =>
        (row.payload as { text: string }).text.includes(task),
      )
      expect(told.length).toBe(1)
      expect((told[0]!.payload as { text: string }).text).toContain("To make sure it never runs, cancel it")
      expect((told[0]!.payload as { wake: boolean }).wake).toBe(false)
      // After B's commit: running, accepted, still open. The next round is due after the first one's answer (so the
      // task is a candidate again) and not after the pass (a round marked in the future is not yet asked).
      answer.current = (ids) => page(ids.map((id) => accepted(id, { state: "open" })))
      yield* Effect.sleep("2 millis")
      expect(yield* made.reconcile.mark(PEER, CONTEXT, Date.now())).toBe(true)
      yield* made.worker.pass
      const after = yield* view(made, task)
      expect([after.task_state, after.admission]).toEqual(["open", "accepted"])
      expect((yield* texts(made, caller)).some((text) => text.includes("still running"))).toBe(true)
    }),
)

routes.live(
  "K-FI-RK5 pair: a lost or deferred answer leaves the round due and it is asked again on the schedule, hourly after a day; an applied answer ends it; a long round is paged to the end",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.now())
      const caller = yield* session
      const lost: QueryObservation = { type: "unknown", observation: "no answer (fixture)" }
      const answer = { current: ((): QueryObservation => lost) as Answer }
      const made = yield* setup(answer)
      const task = yield* sent(made, caller, { admission: "unknown" })
      const at = yield* made.base.now
      yield* made.reconcile.mark(PEER, CONTEXT, at)
      yield* made.worker.pass
      expect(made.pages.length).toBe(1)
      expect(yield* due(made)).toBe(at)
      // Not asked again before its step (10 s), then asked: deferred with a retry-after it honours.
      yield* made.worker.pass
      expect(made.pages.length).toBe(1)
      answer.current = () =>
        ({
          type: "deferred",
          observation: "busy (fixture)",
          decidedBy: { serviceID: PEER, component: "interlink" },
          retryAfter: iso(Date.now() + 120_000),
        }) as never
      yield* TestClock.adjust("10 seconds")
      yield* made.worker.pass
      expect(made.pages.length).toBe(2)
      yield* TestClock.adjust("60 seconds")
      yield* made.worker.pass
      expect(made.pages.length).toBe(2)
      answer.current = (ids) => page(ids.map((id) => accepted(id, { state: "open" })))
      yield* TestClock.adjust("60 seconds")
      yield* made.worker.pass
      expect(made.pages.length).toBe(3)
      expect(yield* due(made)).toBeNull()
      yield* TestClock.adjust("1 hour")
      yield* made.worker.pass
      expect(made.pages.length).toBe(3)
      expect((yield* texts(made, caller)).filter((text) => text.includes(task)).length).toBe(1)
      // Hourly once a round has been due for a day (a round begun 25 hours ago, its candidate not yet answered).
      answer.current = () => lost
      yield* made.base.db.update(Out).set({ reconciled_at: null }).run().pipe(Effect.orDie)
      yield* made.reconcile.mark(PEER, CONTEXT, (yield* made.base.now) - 25 * 3_600_000)
      yield* made.worker.pass
      const asked = made.pages.length
      yield* TestClock.adjust("59 minutes")
      yield* made.worker.pass
      expect(made.pages.length).toBe(asked)
      yield* TestClock.adjust("1 minute")
      yield* made.worker.pass
      expect(made.pages.length).toBe(asked + 1)
      // A round of 150 candidates: the first page of 100 is applied, then the rest, and the round ends.
      answer.current = (ids) => page(ids.map((id) => accepted(id, { state: "open" })))
      yield* made.base.db.update(Scopes).set({ reconcile_due: null }).run().pipe(Effect.orDie)
      for (let i = 0; i < 149; i++) yield* sent(made, caller, { admission: "unknown" })
      yield* made.reconcile.mark(PEER, CONTEXT, yield* made.base.now)
      yield* made.worker.pass
      yield* made.worker.pass
      expect(made.pages.slice(-2).map((ids) => ids.length)).toEqual([100, 50])
      expect(yield* due(made)).toBeNull()
    }).pipe(Effect.provide(TestClock.layer())),
)

routes.live(
  "K-T-NOTICECLASS (slice 8): a round's interim notice never suppresses a final one on the same task; the same round applied again tells nothing more, a later round tells once more",
  () =>
    Effect.gen(function* () {
      const caller = yield* session
      const made = yield* setup({
        current: ((ids) => page(ids.map((id) => ({ type: "no-record", id, observedAt: iso(Date.now()) })))) as Answer,
      })
      const task = yield* sent(made, caller, {
        delivery: "uncertain",
        admission: "unknown",
        attempts: 1,
        first_sent_at: 1,
        expires_at: Date.now() + 3_600_000,
      })
      const about = () => texts(made, caller).pipe(Effect.map((all) => all.filter((text) => text.includes(task))))
      // A round: its interim notice about the task, written in no row's `told`.
      const round = Date.now()
      expect(yield* made.reconcile.mark(PEER, CONTEXT, round)).toBe(true)
      yield* made.worker.pass
      expect(made.pages).toEqual([[task]])
      expect(yield* about()).toHaveLength(1)
      expect((yield* view(made, task)).told).toBeNull()
      // The same round again: the task was applied in it, so it is neither asked nor told again.
      yield* made.reconcile.mark(PEER, CONTEXT, round)
      yield* made.worker.pass
      expect(made.pages).toEqual([[task]])
      expect(yield* about()).toHaveLength(1)
      // The expiry, a final notice on the same task: told, the round's notice no bar to it.
      yield* made.base.db
        .update(Out)
        .set({ expires_at: 1 })
        .where(eq(Out.id, task as never))
        .run()
        .pipe(Effect.orDie)
      expect(yield* made.dispatch.expire()).toBe(1)
      const told = yield* about()
      expect(told).toHaveLength(2)
      expect(told[1]).toContain("can still reach you while the relationship lasts")
      expect((yield* view(made, task)).told).not.toBeNull()
      // A later round tells its own interim notice, once.
      yield* Effect.sleep("2 millis")
      yield* made.reconcile.mark(PEER, CONTEXT, Date.now())
      yield* made.worker.pass
      expect(made.pages).toEqual([[task], [task]])
      expect(yield* about()).toHaveLength(3)
    }),
)

routes.live(
  "K-T-NOTICECLASS, a clock step (the re-review's finding 4): an answer read at a wall time before its round's stamp, as after a backward step, still ends the round; its notice is told once",
  () =>
    Effect.gen(function* () {
      const caller = yield* session
      const made = yield* setup({
        current: ((ids) => page(ids.map((id) => ({ type: "no-record", id, observedAt: iso(Date.now()) })))) as Answer,
      })
      const task = yield* sent(made, caller, { delivery: "uncertain", admission: "unknown" })
      expect(yield* made.reconcile.mark(PEER, CONTEXT, Date.now())).toBe(true)
      // The round's stamp ahead of the clock its answer is read by: the wall clock stepped back 5 s after the mark.
      yield* made.base.db
        .update(Scopes)
        .set({ reconcile_due: Date.now() + 5_000 })
        .run()
        .pipe(Effect.orDie)
      yield* made.worker.pass
      expect(made.pages).toEqual([[task]])
      expect(yield* due(made)).toBeNull()
      yield* made.worker.pass
      yield* made.worker.pass
      expect(made.pages).toEqual([[task]])
      expect((yield* texts(made, caller)).filter((text) => text.includes(task))).toHaveLength(1)
    }),
)
