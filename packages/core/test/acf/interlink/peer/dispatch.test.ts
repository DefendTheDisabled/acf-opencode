// ACF: CP-ocp-113 slice 5 (K 2.5, 3.1 steps 7-8, 3.6 at A, 4.1, 4.2, 5.2). A's outbox dispatch with N's `deliver`
// as a scripted double: the claim and its binding, the pre-I/O re-read, K 2.5's transition table (decisions,
// `reserved`, expiry, a withdrawal during a claim, recovery after a crash), the restart grace, the schedule, the causal
// hold and the final notices. Each condition is one discriminating pair, with mutants where it is subtle (the lead's
// test discipline for slices 5-7). Synthetic IDs only.
import { expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import type { SessionID } from "@opencode/core/acf/interlink/contract"
import type {
  CancelResult,
  Ended,
  FinalDecision,
  TransportObservation,
  Validity,
} from "@opencode/core/acf/interlink/network/contract"
import { retire } from "@opencode/core/acf/interlink/network/local"
import { InterlinkNetworkText } from "@opencode/core/acf/interlink/network/text"
import type { InterlinkPeerDispatch } from "@opencode/core/acf/interlink/peer/dispatch"
import { SessionMessage } from "@opencode/core/session/message"
import { tmpdir } from "../../../fixture/tmpdir"
import { actualValidity } from "../network/identity.fixtures"
import { attach, storeFixture } from "../network/store.fixtures"
import {
  CONTEXT,
  HOST,
  InterlinkPeerScope,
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
const HOLDER = "ses_000000000000FixtureHold001" as SessionID
const identity = { agentID: "principal" } as unknown as AcfAgentIdentity.Info

type Deliver = (call: {
  readonly kind: string
  readonly id: string
  readonly claim: string
}) => Effect.Effect<TransportObservation>

/** N's `deliver` as a script, every call recorded. */
const script = (answer: Deliver) => {
  const calls: { kind: string; id: string; claim: string; reason?: unknown }[] = []
  const deliver = ((_context, _target, frozen, _binding, claim) =>
    Effect.suspend(() => {
      const item = frozen.item as { kind: string; id: string; payload: { reason?: unknown } }
      calls.push({ kind: item.kind, id: item.id, claim, reason: item.payload.reason })
      return answer({ kind: item.kind, id: item.id, claim })
    })) as NonNullable<Parameters<typeof parts>[1]>["deliver"]
  return { deliver, calls }
}

const decided = (decision: FinalDecision): TransportObservation => ({ type: "decided", decision })
const acceptedTask = (sessionID: string = HOLDER): TransportObservation =>
  decided({
    type: "accepted",
    result: {
      kind: "task-input",
      sessionID,
      started: false,
      inputState: "admitted",
      activity: null,
      observedAt: new Date().toISOString(),
      taskState: { state: "open" },
    } as never,
  })
const cancelled = (outcome: CancelResult): TransportObservation => decided({ type: "accepted", result: outcome })
const unknown: TransportObservation = { type: "unknown", observation: "no answer (fixture)" }
const decider = { serviceID: PEER, component: "interlink" }

const setup = (answer: Deliver, extra: Omit<NonNullable<Parameters<typeof parts>[1]>, "deliver" | "validity"> = {}) =>
  Effect.gen(function* () {
    const network = script(answer)
    const made = yield* parts("linked", {
      validity: validityDouble(() => valid).read,
      deliver: network.deliver,
      ...extra,
    })
    return { ...made, calls: network.calls }
  })

let calls = 0
const intent = (
  caller: SessionID,
  input: { kind?: "task" | "message"; cites?: InterlinkPeerDispatch.OutRow } = {},
): InterlinkPeerDispatch.Intent => ({
  kind: input.cites !== undefined ? "message" : (input.kind ?? "task"),
  caller,
  call: { message: SessionMessage.ID.create(), call: `call_dispatch_${++calls}` },
  service: PEER,
  host: HOST,
  context: CONTEXT as never,
  session: HOLDER,
  body:
    input.cites !== undefined
      ? {
          kind: "message",
          payload: { type: "caller-citation", taskID: input.cites.id, text: "and also", delivery: "steer" },
        }
      : input.kind === "message"
        ? { kind: "message", payload: { type: "plain", text: "hello", delivery: "steer" } }
        : { kind: "task", payload: { text: "please do it", delivery: "queue" } },
  attestation: { sessionID: caller, projectID: "project-fixture", scope: "authorship" },
  identity,
  resources: ["principal"],
  ...(input.cites === undefined ? {} : { cites: input.cites }),
})

type Made = Effect.Success<ReturnType<typeof setup>>

const write = (made: Made, caller: SessionID, input: Parameters<typeof intent>[1] = {}) =>
  Effect.gen(function* () {
    const written = yield* made.dispatch.enqueue(intent(caller, input))
    expect(written.type).toBe("written")
    return (written as { row: InterlinkPeerDispatch.OutRow }).row
  })

const read = (made: Made, id: string) => made.dispatch.outRow(id).pipe(Effect.map((row) => row!))
const set = (made: Made, id: string, values: Partial<typeof Out.$inferInsert>) =>
  made.base.db
    .update(Out)
    .set(values)
    .where(eq(Out.id, id as never))
    .run()
    .pipe(Effect.orDie)
const cancels = (made: Made, task: string) =>
  made.base.db
    .select()
    .from(Out)
    .where(eq(Out.task, task as never))
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) => rows.filter((row) => row.kind === "cancel")),
    )
const texts = (made: Made, caller: SessionID) =>
  notices(made.base, caller).pipe(
    Effect.map((rows) => rows.map((row) => (row.payload as { text: string } | null)?.text ?? "")),
  )

routes.live(
  "K-FI-S16 pair: a claim cut off by a crash is uncertain, and its cancel goes to B; with no claim, withdrawn locally with nothing sent",
  () =>
    Effect.gen(function* () {
      const caller = yield* session
      const made = yield* setup(({ kind }) =>
        Effect.succeed(
          kind === "cancel"
            ? cancelled({ kind: "cancelled", at: new Date().toISOString(), input: { kind: "withdrawn-before-read" } })
            : acceptedTask(),
        ),
      )
      // Exposed side: the claim commits, the bytes may leave, the process stops before the observation.
      const exposed = yield* write(made, caller)
      expect((yield* made.dispatch.claim(PEER, CONTEXT)).map((row) => row.id)).toEqual([exposed.id])
      expect(yield* made.dispatch.recover()).toBe(1)
      expect((yield* read(made, exposed.id)).delivery).toBe("uncertain")
      expect((yield* made.dispatch.withdraw(exposed.id, "changed my mind")).type).toBe("requested")
      const after = yield* read(made, exposed.id)
      expect(after.task_local).not.toBe("before-it-was-sent")
      expect(after.delivery).toBe("withdrawn")
      expect((yield* cancels(made, exposed.id)).length).toBe(1)
      // B cancels it: the cancel's outcome is merged as what it reports.
      expect(after.task_state).toBe("cancelled")
      expect(made.calls.filter((call) => call.kind === "cancel").length).toBe(1)
      // Pair side: no claim committed before the stop.
      const owed = yield* write(made, caller)
      expect(yield* made.dispatch.recover()).toBe(0)
      expect((yield* made.dispatch.withdraw(owed.id, undefined)).type).toBe("withdrawn")
      const local = yield* read(made, owed.id)
      expect([local.delivery, local.task_state, local.task_local]).toEqual([
        "withdrawn",
        "cancelled",
        "before-it-was-sent",
      ])
      expect((yield* cancels(made, owed.id)).length).toBe(0)
      expect(made.calls.some((call) => call.id === owed.id)).toBe(false)
    }),
)

routes.live("K-FI-S18: a cancel before the claim, between the claim and the I/O, and during the I/O", () =>
  Effect.gen(function* () {
    const caller = yield* session
    let during: (() => Effect.Effect<unknown>) | undefined
    let atCut: (() => Effect.Effect<unknown>) | undefined
    const made = yield* setup(
      () =>
        Effect.gen(function* () {
          if (during !== undefined) yield* during()
          return unknown
        }),
      {
        cut: (name) => (name === "k.claim.after-commit" && atCut !== undefined ? Effect.asVoid(atCut()) : Effect.void),
      },
    )
    // (a) Before the claim: withdrawn locally; the attempt claims nothing.
    const a = yield* write(made, caller)
    expect((yield* made.dispatch.withdraw(a.id, undefined)).type).toBe("withdrawn")
    expect(yield* made.dispatch.attempt(PEER, CONTEXT, [a.id])).toEqual([])
    // (b) After the claim's commit, before the bytes: the re-read aborts it as `notSent`; withdrawn locally.
    const b = yield* write(made, caller)
    atCut = () => made.dispatch.withdraw(b.id, undefined)
    yield* made.dispatch.attempt(PEER, CONTEXT, [b.id])
    atCut = undefined
    const rowB = yield* read(made, b.id)
    expect([rowB.delivery, rowB.task_local, rowB.in_flight]).toEqual(["withdrawn", "before-it-was-sent", null])
    expect(made.calls.some((call) => call.id === b.id)).toBe(false)
    expect((yield* texts(made, caller)).some((text) => text.includes(`${b.id} was cancelled before it was sent`))).toBe(
      true,
    )
    // (c) During the I/O: `withdraw: requested`, then `unknown`, then a cancel item; the view stays open.
    const c = yield* write(made, caller)
    during = () => made.dispatch.withdraw(c.id, "stop")
    yield* made.dispatch.attempt(PEER, CONTEXT, [c.id])
    during = undefined
    const rowC = yield* read(made, c.id)
    expect([rowC.delivery, rowC.task_state, rowC.task_local]).toEqual(["withdrawn", "open", null])
    expect((yield* cancels(made, c.id)).length).toBe(1)
  }),
)

routes.live(
  "K-FI-RK1a pair: a claim in flight at the period's end resolves it (accepted, or uncertain with the view open); with no claim, closed not delivered",
  () =>
    Effect.gen(function* () {
      const caller = yield* session
      let answer: TransportObservation = acceptedTask()
      const made = yield* setup(() => Effect.as(Effect.sleep("400 millis"), answer), {
        peer: { ordinaryPeriodMs: 200 },
      })
      // Exposed side: the observation lands after the period.
      const accepted = yield* write(made, caller)
      yield* made.dispatch.attempt(PEER, CONTEXT, [accepted.id])
      const rowA = yield* read(made, accepted.id)
      expect([rowA.delivery, rowA.admission, rowA.task_local]).toEqual(["accepted", "accepted", null])
      // Its decision lost: expired while uncertain, the view open, admission unknown; no new claim after the period.
      answer = unknown
      const lost = yield* write(made, caller)
      yield* made.dispatch.attempt(PEER, CONTEXT, [lost.id])
      const rowL = yield* read(made, lost.id)
      expect([rowL.delivery, rowL.task_state, rowL.admission]).toEqual(["expired", "open", "unknown"])
      expect(yield* made.dispatch.claim(PEER, CONTEXT)).toEqual([])
      // Other side: no claim in flight at the period's end.
      const owed = yield* write(made, caller)
      yield* Effect.sleep("300 millis")
      yield* made.dispatch.expire()
      const rowO = yield* read(made, owed.id)
      expect([rowO.delivery, rowO.task_state, rowO.task_local]).toEqual(["expired", "closed", "not-delivered"])
      const told = yield* texts(made, caller)
      expect(told.some((text) => text.includes(`${owed.id} was not delivered`))).toBe(true)
      expect(told.some((text) => text.includes(`${lost.id}: delivery unknown`))).toBe(true)
      expect(told.some((text) => text.includes(`${accepted.id}`))).toBe(false)
    }),
)

routes.live(
  "K-FI-RK1b pair: at restart a claim's saved withdrawal writes its cancel in the same transaction; without one, uncertain and retried with the same ID",
  () =>
    Effect.gen(function* () {
      const caller = yield* session
      const made = yield* setup(() => Effect.succeed(unknown))
      const saved = yield* write(made, caller)
      yield* made.dispatch.claim(PEER, CONTEXT)
      expect((yield* made.dispatch.withdraw(saved.id, "no longer needed")).type).toBe("cancelling")
      const plain = yield* write(made, caller)
      yield* made.dispatch.claim(PEER, CONTEXT)
      yield* made.dispatch.recover()
      const rowS = yield* read(made, saved.id)
      expect([rowS.delivery, rowS.in_flight]).toEqual(["withdrawn", null])
      const cancel = yield* cancels(made, saved.id)
      expect(cancel.length).toBe(1)
      expect((cancel[0].payload as { payload: { reason: string } }).payload.reason).toBe("no longer needed")
      const rowP = yield* read(made, plain.id)
      expect([rowP.delivery, rowP.in_flight]).toEqual(["uncertain", null])
      expect((yield* cancels(made, plain.id)).length).toBe(0)
      // Retried with the same ID and digest.
      yield* set(made, plain.id, { next_attempt_at: null })
      const again = (yield* made.dispatch.claim(PEER, CONTEXT)).filter((row) => row.kind === "task")
      expect(again.map((row) => [row.id, row.digest, row.in_flight])).toEqual([[plain.id, plain.digest, 2]])
    }),
)

routes.live(
  "K-FI-S81 and K-CTL-4: past its period plus the grace at restart, an item is not sent, owed and uncertain worded apart; within the grace, exactly one attempt",
  () =>
    Effect.gen(function* () {
      const caller = yield* session
      const made = yield* setup(() =>
        Effect.succeed({
          type: "deferred",
          observation: "restarting (fixture)",
          decidedBy: decider,
        } as TransportObservation),
      )
      const start = Date.now()
      made.base.peer.startedAt = start
      const old = start - 30 * 60_000
      const owed = yield* write(made, caller)
      const uncertain = yield* write(made, caller)
      const graced = yield* write(made, caller)
      yield* set(made, owed.id, { expires_at: old })
      yield* set(made, uncertain.id, { expires_at: old, delivery: "uncertain", first_sent_at: old - 60_000 })
      yield* set(made, graced.id, { expires_at: start - 5 * 60_000 })
      // Past the grace: never claimed; expired with the restart wording.
      const claimed = yield* made.dispatch.claim(PEER, CONTEXT)
      expect(claimed.map((row) => row.id)).toEqual([graced.id])
      yield* made.dispatch.expire()
      const rowO = yield* read(made, owed.id)
      const rowU = yield* read(made, uncertain.id)
      expect([rowO.delivery, rowO.task_state]).toEqual(["expired", "closed"])
      expect([rowU.delivery, rowU.task_state, rowU.admission]).toEqual(["expired", "open", "unknown"])
      const told = yield* texts(made, caller)
      expect(told.find((text) => text.includes(owed.id))).toContain("was not delivered: its retry period ended")
      expect(told.find((text) => text.includes(uncertain.id))).toContain("was not retried")
      expect(told.find((text) => text.includes(uncertain.id))).toContain("Its earlier delivery is unknown")
      // Within the grace: its one attempt is the claim above; it then expires with no second attempt.
      yield* made.dispatch.recover()
      const rowG = yield* read(made, graced.id)
      expect(rowG.grace_attempt).toBe(1)
      yield* made.dispatch.expire()
      expect((yield* read(made, graced.id)).delivery).toBe("expired")
      expect(yield* made.dispatch.claim(PEER, CONTEXT)).toEqual([])
    }),
)

/**
 * N's own `ended` answer for B, read from N's real store after the enrolment helper's retirement of B (CP-ocp-114's
 * `retire`): the evidence a peer's `ended` answer carries, never shaped by K.
 */
const retiredB = Effect.promise(async (): Promise<Ended> => {
  await using root = await tmpdir("peer-grace-retired-")
  const f = await storeFixture(root.path, {}, { validity: actualValidity(), clock: Date.now })
  try {
    const retired = retire(f.vault, f.leaseB, f.pathsB, f.referenceB.profileID, f.b.data.grantID)
    const snapshot = await Effect.runPromise(attach(f).validity(f.b.serviceID, f.context))
    if ("type" in snapshot) throw new Error(snapshot.observation)
    snapshot.release()
    if (snapshot.value.type !== "ended") throw new Error(`N's read after the retirement: ${snapshot.value.type}`)
    expect(snapshot.value.evidence.endRecordIDs).toEqual([retired.endRecordID])
    return snapshot.value
  } finally {
    f.vault.close()
  }
})

routes.live(
  "K-FI-END-RESTART-GRACE pair at unit level (a 1a limit): the missed side's one grace attempt, answered `ended`, blocked or not sent, is only an observation and T stays open; the known side's claim reads the end and takes nothing",
  () =>
    Effect.gen(function* () {
      const ended = yield* retiredB
      const caller = yield* session
      let view: Validity = valid
      let answer: TransportObservation = acceptedTask()
      const network = script(() => Effect.succeed(answer))
      const made: Made = {
        ...(yield* parts("linked", { validity: validityDouble(() => view).read, deliver: network.deliver })),
        calls: network.calls,
      }
      const start = Date.now()
      made.base.peer.startedAt = start
      // T: an accepted, open task in the scope, accepted by a real attempt.
      const task = yield* write(made, caller)
      yield* made.dispatch.attempt(PEER, CONTEXT, [task.id])
      const open = (row: InterlinkPeerDispatch.OutRow) => [row.delivery, row.task_state, row.task_local]
      expect(open(yield* read(made, task.id))).toEqual(["accepted", "open", null])
      const scopeNow = () => InterlinkPeerScope.scopeOf(made.base.db, PEER, CONTEXT)
      const before = yield* scopeNow()
      expect(before?.state).toBe("valid")
      // Missed side: A's own N still reads the scope `valid`; U's period ended while A was down, inside the grace.
      const answers: readonly (readonly [string, TransportObservation, string])[] = [
        ["ended", ended, "ended"],
        [
          "blocked",
          {
            type: "blocked",
            stable: false,
            observation: "blocked (fixture)",
            decidedBy: decider,
            revisit: "when the fixture allows",
          },
          "blocked (fixture)",
        ],
        [
          "notSent",
          { type: "notSent", cause: "admission-changed", observation: InterlinkNetworkText.changed },
          InterlinkNetworkText.changed,
        ],
      ]
      for (const [type, observation, last] of answers) {
        const item = yield* write(made, caller, { kind: "message" })
        yield* set(made, item.id, { expires_at: start - 5 * 60_000 })
        answer = observation
        const sent = made.calls.length
        yield* made.dispatch.attempt(PEER, CONTEXT)
        // Exactly its one grace attempt, then expiry in the same transaction, recorded with B's answer.
        expect(made.calls.slice(sent).map((call) => call.id)).toEqual([item.id])
        const row = yield* read(made, item.id)
        expect([row.attempts, row.grace_attempt, row.in_flight, row.delivery]).toEqual([1, 1, null, "expired"])
        expect((row.last_observation as { readonly type: string }).type).toBe(type)
        const told = (yield* texts(made, caller)).find((text) => text.includes(item.id))
        expect(told).toContain("was not delivered")
        expect(told).toContain(`(last: ${last})`)
        // Only an observation: T stays open, the scope is unchanged, nothing is claimed again.
        expect(open(yield* read(made, task.id))).toEqual(["accepted", "open", null])
        expect(yield* scopeNow()).toEqual(before)
        expect(yield* made.dispatch.claim(PEER, CONTEXT)).toEqual([])
        expect(made.calls.length).toBe(sent + 1)
      }
      // No period closes T either; no end handler ran.
      yield* made.dispatch.expire()
      expect(open(yield* read(made, task.id))).toEqual(["accepted", "open", null])
      expect((yield* texts(made, caller)).some((text) => text.includes(task.id))).toBe(false)
      // Known side: A's own read now finds the end. The claim takes nothing, so the grace is never spent.
      const known = yield* write(made, caller, { kind: "message" })
      yield* set(made, known.id, { expires_at: start - 5 * 60_000 })
      view = ended
      const sent = made.calls.length
      expect(yield* made.dispatch.attempt(PEER, CONTEXT)).toEqual([])
      expect(made.calls.length).toBe(sent)
      const kept = yield* read(made, known.id)
      expect([kept.attempts, kept.grace_attempt, kept.in_flight, kept.delivery]).toEqual([0, null, null, "owed"])
    }),
)

routes.live(
  "K-T-SCHEDULE pair: a `deferred` retry-after later than the step is honoured; an earlier one never undercuts the step",
  () =>
    Effect.gen(function* () {
      const caller = yield* session
      let after = 0
      const made = yield* setup(() =>
        Effect.succeed({
          type: "deferred",
          observation: "limiting (fixture)",
          decidedBy: decider,
          retryAfter: new Date(after).toISOString(),
        } as TransportObservation),
      )
      const late = yield* write(made, caller)
      after = Date.now() + 120_000
      yield* made.dispatch.attempt(PEER, CONTEXT, [late.id])
      expect((yield* read(made, late.id)).next_attempt_at).toBe(after)
      const early = yield* write(made, caller)
      after = Date.now() + 1_000
      const before = Date.now()
      yield* made.dispatch.attempt(PEER, CONTEXT, [early.id])
      expect((yield* read(made, early.id)).next_attempt_at!).toBeGreaterThanOrEqual(before + 10_000)
      // K-CTL-5: an observation with no final change decides no notice.
      expect(yield* texts(made, caller)).toEqual([])
    }),
)

routes.live(
  "the transition table at A: `reserved` is possibly admitted (7-H1); B's decisions close the view by kind (S67, R1H1c); a stale binding changes nothing (7-M2); a late acceptance is told passively",
  () =>
    Effect.gen(function* () {
      const caller = yield* session
      const answers = new Map<string, TransportObservation>()
      const made = yield* setup(({ id }) => Effect.succeed(answers.get(id) ?? unknown), {
        peer: { ordinaryPeriodMs: 200 },
      })
      const at = new Date().toISOString()
      const cases = {
        reserved: { type: "reserved", observation: "being prepared", decidedBy: decider } as TransportObservation,
        tombstone: decided({ type: "tombstone", at, cause: "cancelled-before-arrival", causedByItemID: null }),
        before: decided({
          type: "closed-before-input",
          result: { sessionID: HOLDER, createdAt: at, taskState: { state: "stopped", closedAt: at } },
        }),
        stale: {
          type: "deferred",
          observation: "sent under an earlier admission",
          decidedBy: decider,
        } as TransportObservation,
        refused: decided({
          type: "refused",
          reason: "No such session.",
          decidedBy: decider,
          revisit: "Ask its owner.",
        }),
      }
      const rows: Record<string, string> = {}
      for (const [name, answer] of Object.entries(cases)) {
        const row = yield* write(made, caller)
        rows[name] = row.id
        answers.set(row.id, answer)
        yield* made.dispatch.attempt(PEER, CONTEXT, [row.id])
      }
      const view = (name: string) =>
        read(made, rows[name]).pipe(
          Effect.map((row) => [row.delivery, row.admission, row.task_state, row.task_local, row.peer_session]),
        )
      expect(yield* view("reserved")).toEqual(["uncertain", "reserved", "open", null, HOLDER])
      expect(yield* view("tombstone")).toEqual(["refused", "tombstoned", "closed", "not-delivered", HOLDER])
      expect(yield* view("before")).toEqual(["accepted", "closed-before-input", "closed", "before-first-input", HOLDER])
      expect(yield* view("stale")).toEqual(["owed", "unknown", "open", null, HOLDER])
      expect(yield* view("refused")).toEqual(["refused", "refused", "closed", "not-delivered", HOLDER])
      const told = yield* texts(made, caller)
      expect(told.find((text) => text.includes(rows.before))).toContain("before its first prompt reached the session")
      expect(told.find((text) => text.includes(rows.refused))).toContain("To revisit: Ask its owner.")
      expect(told.some((text) => text.includes(rows.stale))).toBe(false)
      // A `reserved` item past its period expires with the reserved wording, never "not delivered".
      yield* Effect.sleep("300 millis")
      yield* made.dispatch.expire()
      const reservedText = (yield* texts(made, caller)).find((text) => text.includes(rows.reserved)) ?? ""
      expect(reservedText).toContain("reserved it")
      expect(reservedText).not.toContain("not delivered")
      // Accepted on a later attempt: a passive "delivered after" notice; on the inline attempt, none.
      const late = yield* write(made, caller)
      answers.set(late.id, { type: "notSent", cause: "transport", observation: "no route (fixture)" })
      yield* made.dispatch.attempt(PEER, CONTEXT, [late.id])
      answers.set(late.id, acceptedTask())
      yield* set(made, late.id, { next_attempt_at: null, expires_at: Date.now() + 60_000 })
      yield* made.dispatch.attempt(PEER, CONTEXT, [late.id])
      const passive = (yield* notices(made.base, caller)).find((row) =>
        ((row.payload as { text: string }).text ?? "").includes(`${late.id} was delivered`),
      )
      expect((passive?.payload as { wake: boolean } | undefined)?.wake).toBe(false)
    }),
)

routes.live(
  "K 5.2 pair: a caller's citation waits for T's admission and goes once it is accepted; when T is refused it ends with its own notice",
  () =>
    Effect.gen(function* () {
      const caller = yield* session
      const made = yield* setup(() => Effect.succeed(unknown))
      const task = yield* write(made, caller)
      yield* set(made, task.id, { delivery: "uncertain", next_attempt_at: Date.now() + 600_000 })
      const citing = yield* write(made, caller, { cites: (yield* read(made, task.id))! })
      expect((yield* read(made, task.id)).followups).toBe(1)
      expect(yield* made.dispatch.claim(PEER, CONTEXT)).toEqual([])
      yield* set(made, task.id, { admission: "accepted", delivery: "accepted" })
      expect((yield* made.dispatch.claim(PEER, CONTEXT)).map((row) => row.id)).toEqual([citing.id])
      // RK7: a cancel of T expired while uncertain, once known admitted: sent; T itself is never claimed again.
      yield* set(made, task.id, { delivery: "expired" })
      expect((yield* made.dispatch.withdraw(task.id, "stop")).type).toBe("requested")
      expect(made.calls.some((call) => call.id === task.id)).toBe(false)
      // Other side: T refused, the held citation ends.
      const refused = yield* write(made, caller)
      yield* set(made, refused.id, { delivery: "refused", admission: "refused", task_state: "closed" })
      const orphan = yield* write(made, caller, { cites: (yield* read(made, refused.id))! })
      yield* made.dispatch.claim(PEER, CONTEXT)
      expect((yield* read(made, orphan.id)).delivery).toBe("withdrawn")
      expect(
        (yield* texts(made, caller)).some((text) =>
          text.includes(`${orphan.id} citing task ${refused.id} was not sent`),
        ),
      ).toBe(true)
    }),
)
