// ACF: CP-ocp-113 slice 8 (CP-ocp-115's H cases), tranche 2: K's verdicts at D level, each with a positive and a
// confusable negative over K's real outputs. Texts are K's producers'. Rows come from K's real end handler and sweep
// where one call makes the state, and otherwise, standing for the other home's or a later step's outcome, through K's
// own table declarations (native's own rows through native's declaration); all are read back through `h/read.ts`
// from a snapshot of the database. Synthetic IDs only.
import { expect } from "bun:test"
import path from "node:path"
import { eq, inArray, sql } from "drizzle-orm"
import { Effect, Exit } from "effect"
import { peerDefaults } from "@opencode/core/acf/interlink/contract"
import type { EndEvidence, EnrollmentFact, Validity } from "@opencode/core/acf/interlink/network/contract"
import { InterlinkNetworkText } from "@opencode/core/acf/interlink/network/text"
import { InterlinkPeerStatus } from "@opencode/core/acf/interlink/peer/status"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionInboxTable, SessionMessageTable } from "@opencode/core/session/sql"
import { tmpdir } from "../../../fixture/tmpdir"
import {
  CONTEXT,
  HOST,
  InterlinkPeerScope,
  InterlinkPeerTables,
  PEER,
  inboxEntry,
  parts,
  peerRow,
  receipt,
  routes,
  sampled,
  scope,
  session,
  valid,
  validityDouble,
} from "./harness"
import {
  COPY_CLOSED,
  H2D_CHECK_MS,
  H2D_CLOCK_STEP_TOLERANCE_MS,
  H2D_FINAL_SCAN_MARGIN_MS,
  plans,
  type Args,
  type Step,
} from "./h/plans"
import { offline, type KRows } from "./h/read"
import { closeReservedStart } from "./h/seeds"
import { RESTORE_CYCLE_MS, downgradeAllowed, meets, verdicts, type CaseName, type Observation } from "./h/verdicts"

type Made = Effect.Success<ReturnType<typeof parts>>
const words = InterlinkText.peer.status
const Out = InterlinkPeerTables.OutboxTable
const Rows = InterlinkPeerTables.PeerInterlinkTable
const NOW = Date.now()
const A = "service-fixture-a"
const id = (name: string) => `msg_000000000000FixtureH${name.padEnd(6, "0")}`
const [T, U, S, M, Q, C, N] = ["T2", "U2", "S2", "M2", "Q2", "C2", "N2"].map(id) as [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
]
const LOCAL = "ses_000000000000FixtureHLocal1" as Parameters<typeof peerRow>[1]["recipient"]
const LOCAL2 = "ses_000000000000FixtureHLocal2" as Parameters<typeof peerRow>[1]["recipient"]

const observe = (part: Partial<Observation>): Observation => ({
  status: {},
  rows: {},
  metadata: {},
  facts: {},
  seeded: [],
  ...part,
})
const expectPass = (name: CaseName, observation: Observation) => {
  const verdict = verdicts[name](observation)
  expect(verdict.reason).toBeUndefined()
  expect(verdict.pass).toBe(true)
  return verdict
}
const expectFail = (name: CaseName, observation: Observation, at: string) => {
  const verdict = verdicts[name](observation)
  expect(verdict.pass).toBe(false)
  expect(verdict.inconclusive).toBeUndefined()
  expect(verdict.reason).toContain(at)
}
const expectInconclusive = (name: CaseName, observation: Observation, why: string) => {
  const verdict = verdicts[name](observation)
  expect(verdict.pass).toBe(false)
  expect(verdict.reason).toBeUndefined()
  expect(verdict.inconclusive).toContain(why)
}
const swap = (o: Observation, part: Partial<Observation>) => observe({ ...o, ...part })
const withFacts = (o: Observation, facts: Observation["facts"]) => swap(o, { facts: { ...o.facts, ...facts } })
const withRows = (o: Observation, rows: Record<string, KRows>) => swap(o, { rows: { ...o.rows, ...rows } })
const withStatus = (o: Observation, status: Record<string, string>) => swap(o, { status: { ...o.status, ...status } })

let taken = 0
const snapshot = (made: Made) =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (made) => Effect.promise(() => made[Symbol.asyncDispose]()),
    )
    const file = path.join(dir.path, `k2-${++taken}.db`)
    yield* made.base.db.run(sql`VACUUM INTO ${file}`).pipe(Effect.orDie)
    return { rows: offline(file), file }
  })
const rowsNow = (made: Made) => snapshot(made).pipe(Effect.map((taken) => taken.rows))
const reset = (made: Made) =>
  Effect.gen(function* () {
    for (const table of [InterlinkPeerTables.ScopeTable, InterlinkPeerTables.ReceiptTable, Out, Rows])
      yield* made.base.db.delete(table).run().pipe(Effect.orDie)
  })
const outItem = (
  made: Made,
  value: { readonly id: string; readonly kind: string } & Readonly<Record<string, unknown>>,
) =>
  made.base.db
    .insert(Out)
    .values({
      schema_version: 1,
      context: CONTEXT,
      epoch: 1,
      peer_service: PEER,
      local_session: LOCAL,
      delivery: "accepted",
      attempts: 1,
      expires_at: NOW + 3_600_000,
      time_created: NOW,
      ...value,
    } as typeof Out.$inferInsert)
    .run()
    .pipe(Effect.orDie)
/** A native row of this home's own (no peer party), through native's declaration of the table. */
const local = (
  made: Made,
  value: { readonly id: string; readonly kind: "task" | "message" | "notice" } & Readonly<Record<string, unknown>>,
) =>
  made.base.db
    .insert(Rows)
    .values({
      schema_version: 1,
      sender_session: LOCAL,
      recipient_session: LOCAL2,
      created: false,
      payload: {
        type: "synthetic",
        text: "local (fixture)",
        description: "Interlink: fixture",
        metadata: {},
        delivery: "steer",
        wake: true,
      },
      admitted: "read",
      followups: 0,
      time_created: NOW,
      ...value,
    } as typeof Rows.$inferInsert)
    .run()
    .pipe(Effect.orDie)
const setRow = (made: Made, row: string, value: Partial<typeof Rows.$inferInsert>) =>
  made.base.db
    .update(Rows)
    .set(value)
    .where(eq(Rows.id, row as never))
    .run()
    .pipe(Effect.orDie)
const setOut = (made: Made, row: string, value: Partial<typeof Out.$inferInsert>) =>
  made.base.db
    .update(Out)
    .set(value)
    .where(eq(Out.id, row as never))
    .run()
    .pipe(Effect.orDie)
const setReceipt = (made: Made, row: string, value: Partial<typeof InterlinkPeerTables.ReceiptTable.$inferInsert>) =>
  made.base.db
    .update(InterlinkPeerTables.ReceiptTable)
    .set(value)
    .where(eq(InterlinkPeerTables.ReceiptTable.id, row as never))
    .run()
    .pipe(Effect.orDie)
const setScope = (made: Made, value: Partial<typeof InterlinkPeerTables.ScopeTable.$inferInsert>) =>
  made.base.db.update(InterlinkPeerTables.ScopeTable).set(value).run().pipe(Effect.orDie)

const evidence = {
  contextID: CONTEXT,
  affectedAdmissionIDs: ["admission-peer-fixture"],
  endRecordIDs: ["record-fixture-end"],
  decidedBy: { hostID: HOST, keyRole: "enroll", operation: "revoke" },
  peerDecided: false,
  observedAt: new Date(0).toISOString(),
} as unknown as EndEvidence
const ENDED: Validity = { type: "ended", stable: true, evidence }
/** K's real end handler on this home: N's 1a end (`other`), its fence and sweep. */
const endNow = (made: Made) =>
  Effect.gen(function* () {
    expect(yield* made.lifetime.apply(PEER, CONTEXT, ENDED)).toBe("ended")
  })
/**
 * Native's real admission of an Interlink row, then native's real promotion, as the recipient's next turn does: the
 * row reads `read` with its `payload` cleared (`il/projectors.ts:58-65`), and only native's record keeps the input.
 */
const delivered = (made: Made, recipient: string, id: string) =>
  Effect.gen(function* () {
    yield* made.rowPart.admitUnder(recipient as never, id as never)
    const { db } = yield* Database.Service
    const bus = yield* Bus.Service
    yield* SessionInbox.promote(db, bus, recipient as never, "steer")
    const row = yield* made.base.db
      .select()
      .from(Rows)
      .where(eq(Rows.id, id as never))
      .get()
      .pipe(Effect.orDie)
    expect([row?.admitted, row?.payload]).toEqual(["read", null])
  })
const home = parts("linked", { validity: validityDouble(() => valid).read })
const ZERO = { scopes: 1, unswept: 0, receipts: 0, pending: 0, open: 0, due: 0, copies: 0 }
/** N's retired fact on this home; K's status reads only its kind and `revokedAt`. */
const RETIRED = {
  type: "retired",
  own: { serviceID: "service-fixture-a", hostID: "host-fixture-a", admission: "admission-own-fixture" },
  endRecordID: "record-fixture-end",
  revokedAt: NOW,
} as unknown as EnrollmentFact

routes.live("tranche 2's plans: every killed, reached or released cut was armed, counts name marks, guards pair", () =>
  Effect.sync(() => {
    for (const plan of Object.values(plans)) {
      const armed = new Map<string, string[]>()
      const marks = new Set<string>()
      const guards: string[] = []
      const arm = (cut: string, action: string) => armed.set(cut, [...(armed.get(cut) ?? []), action])
      for (const step of plan.steps as readonly Step[]) {
        if (step.step === "start") for (const cut of step.boot?.cuts ?? []) arm(cut.cut, cut.action)
        if (step.step === "arm") arm(step.cut.cut, step.cut.action)
        if (step.step === "killed") expect(armed.get(step.cut)).toContain("kill")
        if (step.step === "reached" || step.step === "release") expect(armed.has(step.cut)).toBe(true)
        if (step.step === "mark") marks.add(step.as)
        if (step.step === "count" && step.since !== undefined) expect(marks.has(step.since)).toBe(true)
        if (step.step === "store-hold") guards.push(step.as)
        if (step.step === "store-release") expect(guards.pop()).toBe(step.as)
      }
      expect(guards).toEqual([])
    }
    // The held wait: every listed scope held (no sweep asked of it); a valid one is not.
    expect(meets({ scopes: "held" }, `- laptop:daily (${CONTEXT}): held`)).toBe(true)
    expect(meets({ scopes: "held" }, `- laptop:daily (${CONTEXT}): valid`)).toBe(false)
    expect(meets({ scopes: "ended" }, `- laptop:daily (${CONTEXT}): held`)).toBe(false)
  }),
)

routes.live(
  "K-H-RETRY and its control: the pending cancel claimed after the release within one step; inline otherwise",
  () =>
    Effect.gen(function* () {
      const made = yield* home
      const released = NOW - 30_000
      const atA = (attempts: number, claimed: number, delivery = "accepted") =>
        Effect.gen(function* () {
          yield* reset(made)
          yield* outItem(made, { id: Q, kind: "task", task_state: "cancelled" })
          yield* outItem(made, { id: C, kind: "cancel", task: Q, delivery, attempts, last_attempt_at: claimed })
          return yield* rowsNow(made)
        })
      const landed = yield* atA(1, released + 7_000)
      const late = yield* atA(1, released + peerDefaults.rereadEveryMs + 5_000)
      const twice = yield* atA(2, released + 7_000)
      const owed = yield* atA(0, 0, "owed")
      yield* reset(made)
      yield* receipt(made.base, { id: C, kind: "cancel", decision: "accepted", target: Q })
      yield* setReceipt(made, C, { result: { kind: "cancelled", input: { kind: "withdrawn-before-read" } } })
      yield* peerRow(made.base, { id: Q, kind: "task", recipient: LOCAL2, state: "cancelled" })
      const atB = yield* rowsNow(made)
      const outcome = { kind: "cancelled", at: new Date(NOW).toISOString(), input: { kind: "withdrawn-before-read" } }
      const notice = InterlinkText.peer.outcome.cancelled(Q, "laptop:daily", outcome as never)
      const pending = observe({
        status: { cancel: InterlinkText.peer.withdrawn.requested(Q, "laptop:daily"), "cancel.notice": notice },
        rows: { a: landed, b: atB },
        metadata: { queued: { id: Q, kind: "task", task: Q, service: PEER, delivery: "accepted" } },
        facts: { "guard.held.at": released - 10_000, "guard.released.at": released },
      })
      expectPass("K-H-RETRY", pending)
      expectFail("K-H-RETRY", withRows(pending, { a: late }), "within one reread step")
      expectFail("K-H-RETRY", withRows(pending, { a: twice }), "one attempt")
      // The worker's busy backoff dropped (mutant RW4's shape): the cancel never claimed again, still owed.
      expectFail("K-H-RETRY", withRows(pending, { a: owed }), "the cancel accepted")
      expectFail("K-H-RETRY", withStatus(pending, { cancel: notice }), "pending acknowledgement")
      expectFail(
        "K-H-RETRY",
        withRows(pending, { a: yield* atA(1, released - 5_000) }),
        "claimed only after the guard was released",
      )
      const inline = withStatus(pending, { cancel: notice })
      expectPass("K-H-RETRY control", inline)
      expectFail("K-H-RETRY control", pending, "its outcome (inline)")
    }),
)

routes.live("K-H-PASSIVE and its control: one passive delivery notice after a retry, none after a first success", () =>
  Effect.gen(function* () {
    const made = yield* home
    const holder = yield* session
    // The notice through K's own producer, native's real admission and native's real promotion (as A's caller's
    // next turn would): the row's `payload` is gone, so passiveness is read from native's record by the notice's ID.
    const atA = (attempts: number, wake: boolean | undefined) =>
      Effect.gen(function* () {
        yield* reset(made)
        const id =
          wake === undefined
            ? undefined
            : yield* made.rowPart.notice({
                kind: "delivery",
                recipient: holder,
                task: M as never,
                text: "Interlink message was delivered (fixture)",
                passive: !wake,
              })
        yield* outItem(made, {
          id: M,
          kind: "message",
          attempts,
          local_session: holder,
          ...(id === undefined ? {} : { told: id }),
        })
        if (id !== undefined) yield* delivered(made, holder, id)
        return yield* rowsNow(made)
      })
    yield* reset(made)
    yield* receipt(made.base, { id: M, kind: "message", decision: "accepted" })
    const atB = yield* rowsNow(made)
    const retried = observe({
      rows: { a: yield* atA(2, false), b: atB },
      metadata: { note: { id: M, kind: "message", service: PEER, delivery: "owed" } },
      facts: { "delivered.count": 1 },
    })
    expectPass("K-H-PASSIVE", retried)
    expectFail("K-H-PASSIVE", withRows(retried, { a: yield* atA(2, true) }), "passive (no wake)")
    expectFail("K-H-PASSIVE", withRows(retried, { a: yield* atA(1, false) }), "second attempt")
    const first = observe({ ...retried, rows: { a: yield* atA(1, undefined) }, facts: { "delivered.count": 0 } })
    expectPass("K-H-PASSIVE control", first)
    expectFail("K-H-PASSIVE control", withRows(first, { a: yield* atA(1, false) }), "no delivery notice")
  }),
)

/** B's waiting message and reserved start (R-PENDING-START's state), through K's declarations. */
const waitingAndReserved = (made: Made) =>
  Effect.gen(function* () {
    yield* scope(made.base)
    yield* peerRow(made.base, { id: M, kind: "message", recipient: LOCAL2, admitted: "pending" })
    yield* receipt(made.base, { id: M, kind: "message", decision: "accepted" })
    yield* peerRow(made.base, { id: S, kind: "task", recipient: LOCAL, created: true, admitted: "pending" })
    yield* receipt(made.base, { id: S, kind: "start", decision: "pending" })
  })

routes.live("K-FI-S72 over K's real end and sweep; its fenced variant and its control; each fails the others", () =>
  Effect.gen(function* () {
    const made = yield* parts("classified", { validity: validityDouble(() => valid).read })
    yield* waitingAndReserved(made)
    const before = yield* rowsNow(made)
    // A run whose start was created before the crash is not R-PENDING-START's state: invalid, not passed.
    yield* setRow(made, S, { created_at: NOW })
    const createdBefore = yield* rowsNow(made)
    yield* setRow(made, S, { created_at: null })
    yield* endNow(made)
    const after = yield* rowsNow(made)
    const meta = {
      m: { id: M, kind: "message", service: PEER, delivery: "accepted" },
      s: { id: S, kind: "task", task: S, service: PEER, delivery: "uncertain" },
    }
    const run = observe({
      rows: { "b.before": before, b: after },
      metadata: meta,
      facts: { "a.service": PEER, "retirement.result": "retired" },
    })
    expectPass("K-FI-S72", run)
    // The state before the end, read again: nothing withdrawn, nothing settled.
    expectFail("K-FI-S72", withRows(run, { b: before }), '"relationship ended"')
    expectFail("K-FI-S72", withRows(run, { "b.before": createdBefore }), "no session, its input pending")
    // The control: no end; the message admitted and the start prepared (declaration rows for the later boot).
    yield* reset(made)
    yield* waitingAndReserved(made)
    yield* setRow(made, M, { admitted: "read" })
    yield* setRow(made, S, { created_at: NOW })
    yield* setReceipt(made, S, { decision: "accepted" })
    const kept = observe({ ...run, rows: { "b.before": before, b: yield* rowsNow(made) } })
    expectPass("K-FI-S72 control", kept)
    expectFail("K-FI-S72 control", run, "the message admitted")
    expectFail("K-FI-S72", kept, '"relationship ended"')
  }),
)

routes.live("K-FI-S72 fenced over K's real fence, a crash after it, then the sweep; each other state fails", () =>
  Effect.gen(function* () {
    // B dies once at `k.end.after-fence`, as the plan's kill: the fence has committed, the sweep has not run.
    let crash = true
    const made = yield* parts("classified", {
      validity: validityDouble(() => valid).read,
      cut: (name) =>
        name === "k.end.after-fence" && crash
          ? Effect.sync(() => {
              crash = false
            }).pipe(Effect.andThen(Effect.die(new Error("Fixture: B dies after the fence"))))
          : Effect.void,
    })
    yield* scope(made.base)
    const holder = yield* session
    yield* peerRow(made.base, { id: M, kind: "message", recipient: LOCAL2, admitted: "pending" })
    yield* receipt(made.base, { id: M, kind: "message", decision: "accepted" })
    yield* peerRow(made.base, { id: T, kind: "task", recipient: holder, admitted: "pending" })
    yield* receipt(made.base, { id: T, kind: "task", decision: "accepted", sessionID: holder })
    const live = yield* rowsNow(made)
    expect(Exit.isFailure(yield* Effect.exit(endNow(made)))).toBe(true)
    const fenced = yield* rowsNow(made)
    // The next boot's sweep of the ended scope (`classify`'s `sweepEnded`): the same end, resumed.
    yield* endNow(made)
    const after = yield* rowsNow(made)
    const meta = {
      m: { id: M, kind: "message", service: PEER, delivery: "accepted" },
      t: { id: T, kind: "task", task: T, service: PEER, delivery: "accepted" },
    }
    const run = observe({ rows: { "b.fenced": fenced, b: after }, metadata: meta, facts: { "a.service": PEER } })
    expectPass("K-FI-S72 fenced", run)
    expectFail("K-FI-S72 fenced", withRows(run, { "b.fenced": after }), "the message waits, pending")
    expectFail("K-FI-S72 fenced", withRows(run, { "b.fenced": live }), "its scope ended, not swept")
    expectFail("K-FI-S72 fenced", withRows(run, { b: fenced }), '"relationship ended"')
    // T itself: open and waiting at the kill, then withdrawn and cancelled by the sweep.
    const taskAs = (rows: KRows, state: KRows["peerRows"][number]["state"]) => ({
      ...rows,
      peerRows: rows.peerRows.map((row) => (row.id === T ? { ...row, state } : row)),
    })
    expectFail(
      "K-FI-S72 fenced",
      withRows(run, { "b.fenced": taskAs(fenced, "cancelled") }),
      "T open, its input pending",
    )
    expectFail("K-FI-S72 fenced", withRows(run, { b: taskAs(after, "open") }), "is cancelled")
    // A run with only the message (no open task in the scope) has nothing that arms B's check.
    expectFail("K-FI-S72 fenced", swap(run, { metadata: { m: meta.m } }), 'metadata "t"')
    // The plan: an open task to B in the same scope before the kill is armed, and B's check at a short period.
    const plan = plans["K-FI-S72 fenced"]
    expect(plan.setup.b?.boot?.settings?.peer?.openCheckMs).toBeLessThanOrEqual(5_000)
    const sent = plan.steps.findIndex(
      (step) => step.step === "call" && step.as === "t" && (step.args as { kind?: string }).kind === "task",
    )
    const armed = plan.steps.findIndex((step) => step.step === "arm")
    expect(sent >= 0 && sent < armed).toBe(true)
  }),
)

routes.live(
  "K-FI-S74: the native start held, the peer start prepared beside it after the release; the stage holding the peer start instead, a prompt landed by then, or a late peer session, fails",
  () =>
    Effect.gen(function* () {
      const made = yield* parts("classified", { validity: validityDouble(() => valid).read })
      yield* scope(made.base)
      yield* peerRow(made.base, { id: S, kind: "task", recipient: LOCAL, created: true, admitted: "pending" })
      yield* receipt(made.base, { id: S, kind: "start", decision: "pending" })
      yield* local(made, { id: T, kind: "task", created: true, admitted: "pending", state: "open" })
      const before = yield* rowsNow(made)
      // The second boot: the native start's prompt enters the hook at +1 s, K's branch is released at +4 s, the peer
      // start's session is made at +5 s, and the native prompt lands at +21 s.
      yield* setRow(made, S, { created_at: NOW + 5_000, admitted: "read" })
      yield* setReceipt(made, S, { decision: "accepted" })
      yield* setRow(made, T, { admitted: "read", created_at: NOW - 60_000, time_admitted: NOW + 21_000 })
      const after = yield* rowsNow(made)
      const run = observe({
        status: { "linked.own": words.links(undefined) },
        rows: { "a.before": before, a: after },
        metadata: { peer: { id: S, kind: "task", task: S, service: A, delivery: "uncertain" } },
        facts: {
          "local.held.hooked": true,
          "local.held.prompted": false,
          "local.held.entered": NOW + 1_000,
          "peer.held.exists": false,
          release: NOW + 4_000,
          "peer.linked.exists": true,
          "local.linked.hooked": true,
          "local.linked.prompted": false,
          "local.after.prompted": true,
          "peer.after.exists": true,
          "peer.after.prompted": true,
        },
      })
      expectPass("K-FI-S74", run)
      // The harness's first run, an unheld branch that won the race: the stage held the peer start, the native start
      // not yet in the hook.
      expectFail(
        "K-FI-S74",
        withFacts(run, { "local.held.hooked": false, "local.held.entered": null, "peer.held.exists": true }),
        "the native start's first prompt held in the hook",
      )
      expectFail("K-FI-S74", withFacts(run, { "peer.held.exists": true }), "the peer start not prepared")
      expectFail(
        "K-FI-S74",
        withFacts(run, { "local.held.entered": NOW + 4_500 }),
        "held in the hook before K's branch went on",
      )
      expectFail("K-FI-S74", withFacts(run, { "local.linked.prompted": true }), "still held")
      expectFail("K-FI-S74", withFacts(run, { "local.linked.hooked": false }), "still held in the hook")
      yield* setRow(made, S, { created_at: NOW + 3_000 })
      expectFail("K-FI-S74", withRows(run, { a: yield* rowsNow(made) }), "prepared after K's branch went on")
      // The case the old timestamp check passed: the native prompt landed at +21 s but its settler stamped
      // `time_admitted` at +40 s, and the peer session was made only at +30 s, after the landing. The held reading saw
      // no session.
      yield* setRow(made, S, { created_at: NOW + 30_000 })
      yield* setRow(made, T, { time_admitted: NOW + 40_000 })
      const late = withFacts(withRows(run, { a: yield* rowsNow(made) }), { "peer.linked.exists": false })
      expectFail("K-FI-S74", late, "made while the native start's first prompt was still held")
      // The session seen, but the native prompt read as already landed after it: not the claim either.
      expectFail(
        "K-FI-S74",
        withFacts(run, { "local.linked.hooked": false, "local.linked.prompted": true }),
        "still held in the hook",
      )
      // The plan: A's second boot holds K's branch at the prepass's cut, the held probes come before the release, and
      // the release before the linked reading.
      const steps = plans["K-FI-S74"].steps
      const second = steps.flatMap((step, i) => (step.step === "start" && step.home === "a" ? [i] : [])).at(-1)!
      const boot = steps[second]!
      expect(
        boot.step === "start" &&
          (boot.boot?.cuts ?? []).some((cut) => cut.cut === "k.branch.after-prepass" && cut.action === "hold"),
      ).toBe(true)
      const index = (as: string) => steps.findIndex((step: Step) => "as" in step && step.as === as)
      const release = steps.findIndex((step) => step.step === "release" && step.cut === "k.branch.after-prepass")
      expect(second < release && index("local.held") < release && index("peer.held") < release).toBe(true)
      expect(index("local.held") > second && release < index("linked.own")).toBe(true)
      // The witness: the peer start's session read after linking, then the native prompt read, both before the wait
      // in which the prompts land.
      const landing = steps.findIndex((step) => step.step === "elapse" && step.ms > 20_000)
      expect(index("linked.own") < index("peer.linked") && index("peer.linked") < index("local.linked")).toBe(true)
      expect(index("local.linked") < landing && landing < index("local.after")).toBe(true)
    }),
)

routes.live(
  "K-FI-S75: report committed before linked (witnessed by B's own peers while held), sent after; a refused send that wrote a row, an unwitnessed or late-listed report, or no receipt at A, fails",
  () =>
    Effect.gen(function* () {
      const made = yield* home
      const holder = yield* session
      const release = NOW + 10_000
      const atB = (created: number, extra: boolean) =>
        Effect.gen(function* () {
          yield* reset(made)
          yield* peerRow(made.base, { id: T, kind: "task", recipient: holder, state: "stopped", admitted: "read" })
          yield* outItem(made, {
            id: N,
            kind: "notice",
            notice_key: "close",
            task: T,
            peer_service: A,
            time_created: created,
          })
          yield* outItem(made, { id: M, kind: "message", peer_service: A })
          if (extra) yield* outItem(made, { id: U, kind: "message", peer_service: A, delivery: "owed", attempts: 0 })
          return yield* rowsNow(made)
        })
      // B's own `peers` while its resume gate holds (K `classified`, links starting), or after it linked: K's real
      // status over the owed items committed at that read.
      const peersAt = (readiness: InterlinkPeerScope.Readiness, owed: readonly (readonly [string, string])[]) =>
        Effect.gen(function* () {
          const at = yield* parts(readiness, { validity: validityDouble(() => valid).read })
          yield* reset(at)
          for (const [item, kind] of owed)
            yield* outItem(at, {
              id: item,
              kind,
              ...(kind === "notice" ? { notice_key: "close", task: T } : {}),
              peer_service: A,
              delivery: "owed",
              attempts: 0,
            })
          const status = yield* InterlinkPeerStatus.make(at.base, at.sendPart.outbox)
          return (yield* status.peers()).join("\n")
        })
      const witnessed = yield* peersAt("classified", [[N, "notice"]])
      yield* reset(made)
      yield* outItem(made, { id: T, kind: "task", task_state: "stopped" })
      // A's receipt for B's report carries the item's kind, `notice` (`peer/receive.ts` `keyOf`); the harness helper's
      // type names only the decided kinds.
      yield* receipt(made.base, { id: N, kind: "notice" as never, decision: "accepted" })
      const atA = yield* rowsNow(made)
      yield* reset(made)
      yield* outItem(made, { id: T, kind: "task", task_state: "stopped" })
      const noReceipt = yield* rowsNow(made)
      const run = observe({
        status: { pre: InterlinkText.peer.unready({ type: "starting", since: NOW }, false), "b.held.peers": witnessed },
        rows: { a: atA, b: yield* atB(NOW, false) },
        metadata: {
          t: { id: T, kind: "task", task: T, service: PEER, delivery: "accepted" },
          post: { id: M, kind: "message", service: A, delivery: "accepted" },
        },
        facts: { "a.service": A, "b.release.at": release },
      })
      expectPass("K-FI-S75", run)
      // The witness decides, not the sample: a report whose `time_created` is after the release, witnessed while held,
      // passes; one sampled before the release but not yet committed at the held read fails.
      expectPass("K-FI-S75", withRows(run, { b: yield* atB(release + 1, false) }))
      expectFail(
        "K-FI-S75",
        withStatus(run, { "b.held.peers": yield* peersAt("classified", []) }),
        "its peers listed T's one close report owed",
      )
      expectFail(
        "K-FI-S75",
        withStatus(run, { "b.held.peers": yield* peersAt("classified", [[U, "message"]]) }),
        "its peers listed T's one close report owed",
      )
      expectFail(
        "K-FI-S75",
        withStatus(run, { "b.held.peers": yield* peersAt("linked", [[N, "notice"]]) }),
        "links starting",
      )
      expectFail("K-FI-S75", withRows(run, { a: noReceipt }), "A: its receipt for that report accepted")
      // A's acceptance names its row by the report's ID (`receive.ts` `putReceipt`, `rowID: item.id`); another fails.
      expectFail(
        "K-FI-S75",
        withRows(run, { a: { ...atA, receipts: atA.receipts.map((row) => ({ ...row, row_id: Q as never })) } }),
        "its row the report's",
      )
      expectFail("K-FI-S75", withRows(run, { b: yield* atB(NOW, true) }), "the refused send wrote nothing")
      expectFail(
        "K-FI-S75",
        withStatus(run, { pre: InterlinkText.peer.unready({ type: "links-off", since: NOW, cause: "x" }, false) }),
        "still starting",
      )
    }),
)

routes.live(
  "K-FI-RK2c: the wake runs whatever K's branch does; an unread wake, or the wrong failure count, fails",
  () =>
    Effect.gen(function* () {
      const made = yield* home
      yield* local(made, { id: M, kind: "message", admitted: "read" })
      const read = yield* rowsNow(made)
      yield* setRow(made, M, { admitted: "pending" })
      const unread = yield* rowsNow(made)
      const once = observe({
        status: { "linked.own": words.links(undefined) },
        rows: { a: read },
        facts: { "a.k.branch.after-prepass.fail": 1 },
      })
      expectPass("K-FI-RK2c", once)
      expectFail("K-FI-RK2c", withRows(once, { a: unread }), "its wake ran")
      expectFail("K-FI-RK2c", withFacts(once, { "a.k.branch.after-prepass.fail": 2 }), "failed once")
      const every = observe({
        status: { "failed.own": words.links({ type: "failed", cause: "fixture" }) },
        rows: { a: read },
        facts: { "a.k.branch.after-prepass.fail": 2 },
      })
      expectPass("K-FI-RK2c every", every)
      expectFail("K-FI-RK2c every", withStatus(every, { "failed.own": words.links(undefined) }), "did not start")
      const cause = InterlinkText.peer.resumeFailed
      const resume = observe({
        status: {
          "off.own": words.links({ type: "links-off", since: NOW, cause }),
          send: InterlinkText.peer.unready({ type: "links-off", since: NOW, cause }, false),
        },
        rows: { a: read },
        facts: { "a.k.resume.before-gate.fail": 1 },
      })
      expectPass("K-FI-RK2c resume step", resume)
      // Today's build before slice 8's fix: the resume failure left K `starting` for good.
      expectFail(
        "K-FI-RK2c resume step",
        withStatus(resume, { "off.own": words.links({ type: "starting", since: NOW }) }),
        "the links line reads off",
      )
      // Links off for another cause (N's listener) is not the resume step's safe cause.
      expectFail(
        "K-FI-RK2c resume step",
        withStatus(resume, {
          "off.own": words.links({ type: "links-off", since: NOW, cause: "the listener (fixture)" }),
        }),
        "the links line reads off",
      )
      const shutdown = observe({ rows: { a: read }, facts: { "a.stop": "graceful" } })
      expectPass("K-FI-RK2c shutdown", shutdown)
      expectFail("K-FI-RK2c shutdown", withFacts(shutdown, { "a.stop": "forced" }), "graceful bound")
    }),
)

routes.live(
  "K-FI-R1M1: a new contact told once, nothing re-sent; controls mark no round; an unchanged contact fails",
  () =>
    Effect.gen(function* () {
      const [first, second] = ["https://127.0.0.1:41001/peer/v1", "https://127.0.0.1:41002/peer/v1"]
      const moved = { "b.endpoint.before": first, "b.endpoint.after": second }
      const kept = { "b.endpoint.before": first, "b.endpoint.after": first }
      const made = yield* home
      yield* scope(made.base)
      yield* outItem(made, { id: T, kind: "task", task_state: "returned", reconciled_at: NOW })
      const atA = yield* rowsNow(made)
      yield* setOut(made, T, { task_state: "open", reconciled_at: null })
      const open = yield* rowsNow(made)
      yield* setScope(made, { reconcile_due: NOW })
      const due = yield* rowsNow(made)
      yield* reset(made)
      yield* outItem(made, { id: U, kind: "return", task: T, peer_service: A, delivery: "expired", attempts: 0 })
      const atB = yield* rowsNow(made)
      const told = InterlinkText.peer.reconcile.returnNotDelivered(T, "laptop:daily", NOW)
      const run = observe({
        status: { told },
        rows: { a: atA, b: atB },
        metadata: { t: { id: T, kind: "task", task: T, service: PEER, delivery: "accepted" }, back: { id: U } },
        facts: { "b.off": true, "told.count": 1, "b.service": PEER, ...moved },
      })
      expectPass("K-FI-R1M1 restart", run)
      expectFail("K-FI-R1M1 restart", withFacts(run, { "told.count": 2 }), "told exactly once")
      expectFail("K-FI-R1M1 restart", withRows(run, { a: open }), "by one reconcile")
      // The contact did not change (a chance port reuse, or no restart): the positive does not credit it.
      expectFail("K-FI-R1M1 restart", withFacts(run, kept), "took a new endpoint")
      expectFail("K-FI-R1M1 restart", withFacts(run, { "b.endpoint.after": null }), "witnessed before and after")
      const base = { rows: { a: open }, metadata: run.metadata }
      const changed = observe({ ...base, facts: { rounds: 0, "b.service": PEER, ...moved } })
      const unchanged = observe({ ...base, facts: { rounds: 0, "b.service": PEER, ...kept } })
      expectPass("K-FI-R1M1 no candidate", changed)
      expectPass("K-FI-R1M1 no change", unchanged)
      expectFail("K-FI-R1M1 no change", withRows(unchanged, { a: due }), "no round due")
      expectFail("K-FI-R1M1 no candidate", withFacts(changed, { rounds: 1 }), "no reconcile notice")
      // Each control's own contact precondition: no candidate needs the change, no change needs none.
      expectFail("K-FI-R1M1 no candidate", unchanged, "took a new endpoint")
      expectFail("K-FI-R1M1 no change", changed, "kept its contact")
      // The witnesses bracket B's restart in the two restart plans, and B is never restarted in the no-change plan.
      for (const name of ["K-FI-R1M1 restart", "K-FI-R1M1 no candidate", "K-FI-R1M1 no change"] as const) {
        const steps = plans[name].steps
        const at = (find: (step: Step) => boolean) => steps.findIndex(find)
        const before = at((step) => step.step === "endpoint" && step.as === "b.endpoint.before")
        const after = at((step) => step.step === "endpoint" && step.as === "b.endpoint.after")
        const restart = at((step) => step.step === "start" && step.home === "b")
        expect(before).toBeGreaterThanOrEqual(0)
        expect(after).toBeGreaterThan(before)
        if (name === "K-FI-R1M1 no change") expect(restart).toBe(-1)
        else expect(before < restart && restart < after).toBe(true)
      }
    }),
)

routes.live("K-FI-END-RESTART-GRACE over K's real end at A: U ended unclaimed, T closed; a grace attempt fails", () =>
  Effect.gen(function* () {
    const made = yield* home
    yield* scope(made.base)
    yield* outItem(made, { id: T, kind: "task", task_state: "open", delivery: "accepted" })
    yield* outItem(made, { id: U, kind: "message", delivery: "owed", attempts: 1, expires_at: NOW - 60_000 })
    const before = yield* rowsNow(made)
    yield* endNow(made)
    const after = yield* rowsNow(made)
    const run = observe({
      rows: { "a.before": before, a: after },
      metadata: {
        t: { id: T, kind: "task", task: T, service: PEER, delivery: "accepted" },
        u: { id: U, kind: "message", service: PEER, delivery: "owed" },
      },
      facts: { "b.service": PEER, "a.restart.at": NOW },
    })
    expectPass("K-FI-END-RESTART-GRACE", run)
    yield* setOut(made, U, { grace_attempt: 1 })
    expectFail("K-FI-END-RESTART-GRACE", withRows(run, { a: yield* rowsNow(made) }), "never claimed again")
    expectFail(
      "K-FI-END-RESTART-GRACE",
      withFacts(run, { "a.restart.at": NOW + peerDefaults.restartGraceMs }),
      "inside the grace",
    )
    expectFail("K-FI-END-RESTART-GRACE", withRows(run, { a: before }), "U ended")
  }),
)

routes.live("K-FI-NH11 (h), (i) and (i)'s control: nothing written at the lost cut; a decision written fails", () =>
  Effect.gen(function* () {
    const made = yield* home
    const empty = yield* rowsNow(made)
    yield* outItem(made, { id: T, kind: "task", delivery: "owed", attempts: 1 })
    const owed = yield* rowsNow(made)
    const h = observe({
      status: {
        "held.own": words.links({ type: "starting", since: NOW }),
        "off.own": words.links({ type: "links-off", since: NOW, cause: "the listener closed (fixture)" }),
        send: InterlinkText.peer.unready({ type: "links-off", since: NOW, cause: "x" }, false),
      },
      rows: { a: empty },
      facts: { "a.off": true },
    })
    expectPass("K-FI-NH11 (h)", h)
    expectFail("K-FI-NH11 (h)", withStatus(h, { "held.own": words.links(undefined) }), "starting, not on")
    expectFail("K-FI-NH11 (h)", withRows(h, { a: owed }), "nothing written")
    yield* reset(made)
    yield* peerRow(made.base, { id: T, kind: "task", recipient: LOCAL2 })
    yield* receipt(made.base, { id: T, kind: "task", decision: "accepted" })
    const decided = yield* rowsNow(made)
    const i = observe({
      rows: { a: owed, b: empty },
      metadata: { t: { id: T, kind: "task", task: T, service: PEER, delivery: "owed" } },
      facts: { "b.off": true },
    })
    expectPass("K-FI-NH11 (i)", i)
    expectFail("K-FI-NH11 (i)", withRows(i, { b: decided }), "wrote nothing")
    yield* reset(made)
    yield* outItem(made, { id: T, kind: "task" })
    const kept = withRows(i, { a: yield* rowsNow(made), b: decided })
    expectPass("K-FI-NH11 (i) control", kept)
    expectFail("K-FI-NH11 (i) control", i, "stands")
  }),
)

routes.live("K-FI-H2b over K's real end; the closed side through the labelled seed; a created session fails", () =>
  Effect.gen(function* () {
    const made = yield* parts("classified", { validity: validityDouble(() => valid).read })
    yield* waitingAndReserved(made)
    const before = yield* snapshot(made)
    yield* endNow(made)
    const run = observe({
      rows: { "b.before": before.rows, b: yield* rowsNow(made) },
      metadata: { s: { id: S, kind: "task", task: S, service: PEER, delivery: "uncertain" } },
      facts: {
        "a.service": PEER,
        "retirement.result": "retired",
        "guard.held.at": NOW,
        "guard.released.at": NOW + 5_000,
        "s.held.exists": false,
      },
    })
    expectPass("K-FI-H2b open", run)
    expectFail("K-FI-H2b open", withFacts(run, { "s.held.exists": true }), "no session for the start")
    expectFail("K-FI-H2b open", withRows(run, { b: before.rows }), "settled tombstone")
    // The seed refuses anything but the reservation, then closes it; a native settle withdraws its input.
    expect(closeReservedStart(before.file, S, NOW)).toEqual([S])
    expect(() => closeReservedStart(before.file, S, NOW)).toThrow("not an uncreated reserved start")
    const seeded = offline(before.file)
    expect(seeded.peerRows.find((row) => row.id === S)).toMatchObject({ state: "stopped", created_at: null })
    yield* reset(made)
    yield* waitingAndReserved(made)
    yield* setRow(made, S, { state: "stopped", admitted: "withdrawn", time_closed: NOW })
    const closed = observe({ ...run, rows: { "b.before": before.rows, b: yield* rowsNow(made) }, seeded: [S] })
    const verdict = expectPass("K-FI-H2b closed", closed)
    expect(verdict.seeded).toEqual([S])
    expectFail("K-FI-H2b closed", withRows(closed, { b: before.rows }), "settled natively")
  }),
)

routes.live(
  "K-FI-H2c: the native outcome unchanged under a held guard; the peer task deferred, then delivered and returned once at its due time; each input in its session; a new send inside the window refused; each departure fails",
  () =>
    Effect.gen(function* () {
      const made = yield* home
      // The six sessions the plan names, one per role and phase.
      const named: Record<string, string> = {}
      for (const name of ["a.free.c", "a.free.d", "b.free.h", "a.held.c", "a.held.d", "b.held.h"])
        named[name] = yield* session
      const sessionOf = (name: string) => named[name]! as Parameters<typeof peerRow>[1]["recipient"]
      // The two phases' clocks: the free one first, then the held one, its window about 3 s.
      const at = {
        "free.begin": NOW,
        "free.window": NOW + 100,
        "free.start": NOW + 200,
        "free.end": NOW + 1_200,
        "free.done": NOW + 3_000,
        "held.begin": NOW + 10_000,
        "guard.held.at": NOW + 10_050,
        "held.window": NOW + 10_100,
        "held.start": NOW + 10_200,
        "held.end": NOW + 11_500,
        "guard.released.at": NOW + 13_500,
        "held.done": NOW + 25_000,
      }
      const step = peerDefaults.retrySteps[0]!
      const [FT, FR, FM, HT, HR, HM] = ["FT", "FR", "FM", "HT", "HR", "HM"].map(id) as [
        string,
        string,
        string,
        string,
        string,
        string,
      ]
      // Each recorded call, as the harness saw it end: its state and the native call it was.
      const callOf = (name: string, where: string, state: "completed" | "error" = "completed") => ({
        state,
        session: named[where]!,
        message: id(`C${name}`),
        call: `FixtureCall${name}`,
      })
      const tools = {
        "free.peer": callOf("FP", "a.free.c"),
        "free.late": callOf("FL", "a.free.d"),
        "held.peer": callOf("HP", "a.held.c"),
        "held.late": callOf("HL", "a.held.d", "error"),
        "held.late.again": callOf("HA", "a.held.d"),
      }
      // The refused attempt's observation, 10 ms after the window's clock, and its retry due one step later.
      const refusedAt = at["held.window"] + 10
      const sample = {
        "held.sample.at": NOW + 13_000,
        "held.sample.task": HT,
        "held.sample.local_session": tools["held.peer"].session,
        "held.sample.local_message": tools["held.peer"].message,
        "held.sample.local_call": tools["held.peer"].call,
        "held.sample.attempts": 1,
        "held.sample.delivery": "owed",
        "held.sample.in_flight": null,
        "held.sample.first_sent_at": NOW + 10_040,
        "held.sample.last_attempt_at": NOW + 10_040,
        "held.sample.next_attempt_at": refusedAt + step,
        "held.sample.observation.type": "notSent",
        "held.sample.observation.text": InterlinkNetworkText.transport,
        "held.sample.observation.at": refusedAt,
      }
      const decided = (itemID: string, kind: "task" | "message" | "return", time: number, row = itemID) =>
        made.base.db
          .insert(InterlinkPeerTables.ReceiptTable)
          .values({
            peer_service: PEER,
            id: itemID as never,
            context: CONTEXT,
            kind: kind as never,
            digest: `sha-fixture-${itemID}`,
            decision: "accepted",
            result: { kind: `${kind}-recorded`, itemID },
            row_id: row as never,
            epoch: 1,
            time_created: time,
          })
          .run()
          .pipe(Effect.orDie)
      // A peer input landing: K's row, native's real admission under K's guard and its promotion, so native's own
      // record holds the input, in the recipient's session.
      const landed = (
        itemID: string,
        kind: "task" | "message" | "return",
        time: number,
        to: string,
        text?: string,
        task?: string,
      ) =>
        Effect.gen(function* () {
          const recipient = sessionOf(to)
          yield* peerRow(made.base, {
            id: itemID,
            kind: kind as "task",
            recipient,
            ...(task === undefined ? {} : { task }),
            payload: {
              type: "synthetic",
              text: text ?? `peer ${kind} (fixture)`,
              description: "Interlink: fixture",
              metadata: {},
              delivery: "steer",
              wake: true,
            },
            ...(kind === "task" ? { state: "returned" as const } : {}),
          })
          yield* delivered(made, recipient, itemID)
          yield* setRow(made, itemID, { time_created: time })
        })
      // Native's records of an earlier fixture's inputs, so each landing is native's real admission afresh.
      const forget = (ids: readonly string[]) =>
        Effect.gen(function* () {
          for (const table of [SessionMessageTable, SessionInboxTable])
            yield* made.base.db
              .delete(table)
              .where(inArray(table.id, ids as never))
              .run()
              .pipe(Effect.orDie)
        })
      const fresh = (ids: readonly string[]) =>
        Effect.gen(function* () {
          yield* reset(made)
          yield* forget(ids)
          yield* scope(made.base)
          yield* sampled(made.base)
        })
      // A: each phase's task and later message, each the call its session made, and the return it took from B.
      const atA = (
        held: {
          readonly attempts?: number
          readonly decidedAt?: number
          readonly claimedAt?: number
          readonly dueAt?: number | null
          readonly messages?: number
          readonly returnTo?: string
          readonly taskCall?: (typeof tools)[keyof typeof tools]
          readonly refusedRow?: boolean
        } = {},
      ) =>
        Effect.gen(function* () {
          yield* fresh([FR, HR])
          const by = (call: (typeof tools)[keyof typeof tools]) => ({
            local_session: call.session,
            local_message: call.message,
            local_call: call.call,
          })
          yield* outItem(made, {
            id: FT,
            kind: "task",
            task_state: "returned",
            ...by(tools["free.peer"]),
            first_sent_at: NOW + 60,
            last_attempt_at: NOW + 60,
            decided_at: NOW + 140,
            time_created: NOW + 50,
          })
          yield* outItem(made, { id: FM, kind: "message", ...by(tools["free.late"]), time_created: NOW + 1_300 })
          const dueAt = held.dueAt === undefined ? refusedAt + step : held.dueAt
          const claimedAt = held.claimedAt ?? (dueAt ?? NOW + 20_110) + 5
          const decidedAt = held.decidedAt ?? claimedAt + 35
          yield* outItem(made, {
            id: HT,
            kind: "task",
            task_state: "returned",
            ...by(held.taskCall ?? tools["held.peer"]),
            attempts: held.attempts ?? 2,
            first_sent_at: NOW + 10_040,
            last_attempt_at: claimedAt,
            next_attempt_at: dueAt,
            decided_at: decidedAt,
            time_created: NOW + 10_020,
          })
          for (let index = 0; index < (held.messages ?? 1); index++)
            yield* outItem(made, {
              id: index === 0 ? HM : id(`HM${index}`),
              kind: "message",
              ...by(index === 0 ? tools["held.late.again"] : callOf(`HX${index}`, "a.held.d")),
              time_created: index === 0 ? NOW + 13_600 : NOW + 11_800,
            })
          // A row recorded for the refused call itself, after the phase (a departure only the call's own check sees).
          if (held.refusedRow === true)
            yield* outItem(made, {
              id: id("HLR"),
              kind: "message",
              ...by(tools["held.late"]),
              time_created: NOW + 30_000,
            })
          yield* landed(FR, "return", NOW + 520, "a.free.c", undefined, FT)
          yield* decided(FR, "return", NOW + 520)
          yield* landed(HR, "return", decidedAt + 400, held.returnTo ?? "a.held.c", undefined, HT)
          yield* decided(HR, "return", decidedAt + 400)
          return yield* rowsNow(made)
        })
      // B: the native exchange in each phase, A's items taken once in their sessions, and its returns.
      const atB = (
        options: {
          readonly twice?: boolean
          readonly differ?: boolean
          readonly stray?: boolean
          readonly receiptAfterEnd?: boolean
          readonly taskTo?: string
          readonly noteTo?: string
          readonly noteRow?: string
          readonly echo?: boolean
          readonly taskAt?: number
        } = {},
      ) =>
        Effect.gen(function* () {
          yield* fresh([FT, FM, HT, HM, id("HT2"), id("HE")])
          for (const [phase, from] of [
            ["F", at["free.start"]],
            ["H", at["held.start"]],
          ] as const) {
            yield* local(made, { id: id(`${phase}N1`), kind: "task", state: "returned", time_created: from + 10 })
            yield* local(made, {
              id: id(`${phase}N2`),
              kind: "return",
              task: id(`${phase}N1`),
              time_created: from + 20,
            } as never)
            yield* local(made, {
              id: id(`${phase}N3`),
              kind: "message",
              admitted: phase === "H" && options.differ === true ? "pending" : "read",
              time_created: from + 30,
            })
          }
          yield* landed(FT, "task", NOW + 130, "b.free.h")
          yield* decided(FT, "task", NOW + 130)
          yield* outItem(made, { id: FR, kind: "return", task: FT, peer_service: A, time_created: NOW + 500 })
          yield* landed(FM, "message", NOW + 1_350, "b.free.h", "Fixture H2c free late note")
          yield* decided(FM, "message", NOW + 1_350)
          yield* landed(HT, "task", NOW + 20_120, options.taskTo ?? "b.held.h")
          yield* decided(HT, "task", options.taskAt ?? NOW + 20_120)
          if (options.twice === true) yield* landed(id("HT2"), "task", NOW + 20_130, "b.held.h")
          yield* outItem(made, { id: HR, kind: "return", task: HT, peer_service: A, time_created: NOW + 20_500 })
          yield* landed(HM, "message", NOW + 13_650, options.noteTo ?? "b.held.h", "Fixture H2c held late note")
          yield* decided(HM, "message", NOW + 13_650, options.noteRow ?? HM)
          if (options.stray === true)
            yield* outItem(made, { id: id("K1"), kind: "message", time_created: NOW + 10_215 })
          // A receipt between the exchange's end and the release: outside the exchange, inside the held phase.
          if (options.receiptAfterEnd === true) yield* decided(id("K2"), "message", NOW + 12_000)
          // A native input of B's own carrying the later message's text, outside the exchange window.
          if (options.echo === true) {
            yield* local(made, {
              id: id("HE"),
              kind: "message",
              recipient_session: sessionOf("b.held.h"),
              admitted: "pending",
              payload: {
                type: "synthetic",
                text: "Fixture H2c held late note (echo)",
                description: "Interlink: fixture",
                metadata: {},
                delivery: "steer",
                wake: true,
              },
              time_created: NOW + 12_500,
            })
            yield* delivered(made, sessionOf("b.held.h"), id("HE"))
            yield* setRow(made, id("HE"), { time_created: NOW + 12_500 })
          }
          return yield* rowsNow(made)
        })
      const on = words.links(undefined)
      const linkedEverywhere = Object.fromEntries(
        ["free", "held"].flatMap((phase) =>
          ["a", "b"].flatMap((name) => [
            [`${phase}.${name}.linked`, on],
            [`${phase}.${name}.after`, on],
          ]),
        ),
      )
      const run = observe({
        status: {
          ...linkedEverywhere,
          "held.task": "Interlink task sent.",
          "held.return": "Returned.",
          "held.message": "Delivered.",
          "free.late": "Interlink message sent.",
          "held.late": InterlinkText.peer.reach("busy"),
          "held.late.again": "Interlink message sent.",
        },
        rows: { a: yield* atA(), b: yield* atB() },
        metadata: {
          "free.peer": { id: FT, kind: "task", task: FT, service: PEER },
          "held.peer": { id: HT, kind: "task", task: HT, service: PEER },
          "free.late": { id: FM, kind: "message", service: PEER },
          "held.late.again": { id: HM, kind: "message", service: PEER },
        },
        facts: { ...at, ...sample },
        sessions: named,
        tools,
      })
      const withTools = (o: Observation, change: Record<string, unknown>) =>
        swap(o, { tools: { ...o.tools, ...change } as Observation["tools"] })
      const passed = expectPass("K-FI-H2c", run)
      const due = refusedAt + step
      const floor = at["held.window"] + step
      expect(passed.checks.join("\n")).toContain(
        `delivered at the first retry due after the release, 40 ms after its due time (within +1500 ms); that due time 10 ms after the window's floor; accepted ${due + 40 - at["guard.released.at"]} ms after the release`,
      )
      // The native part, as before.
      expectFail("K-FI-H2c", withRows(run, { b: yield* atB({ differ: true }) }), "the same native rows")
      expectFail("K-FI-H2c", withStatus(run, { "held.message": "deferred: the store is busy" }), "no deferred or busy")
      expectFail(
        "K-FI-H2c",
        withFacts(run, { "held.end": NOW + 10_200 + 3_500, "guard.released.at": NOW + 13_800 }),
        "within the free one's range",
      )
      // The window: taken after the links read on, and bounded.
      expectFail(
        "K-FI-H2c",
        withFacts(run, { "guard.held.at": NOW + 9_000 }),
        "the guard taken after both homes read links on",
      )
      expectFail("K-FI-H2c", withFacts(run, { "guard.released.at": NOW + 11_600 }), "the held window at least")
      expectFail(
        "K-FI-H2c",
        withStatus(run, { "held.b.after": words.links({ type: "links-off", since: NOW, cause: "fixture" }) }),
        "held: B's links still on",
      )
      // The whole phase's K rows (MUST 2): a stray outbox row in the exchange, and a receipt after it but before the
      // release, each fail; the old check covered only the exchange's own interval.
      for (const option of [{ stray: true }, { receiptAfterEnd: true }])
        expectFail(
          "K-FI-H2c",
          withRows(run, { b: yield* atB(option) }),
          "held: across the whole phase, K's rows on both homes are exactly",
        )
      // Each input in its session (MUST 2): the task, its return, the later message; and the message's receipt bound
      // to its row.
      expectFail(
        "K-FI-H2c",
        withRows(run, { b: yield* atB({ taskTo: "b.free.h" }) }),
        "held: the task landed in B's b.held.h",
      )
      expectFail(
        "K-FI-H2c",
        withRows(run, { a: yield* atA({ returnTo: "a.held.d" }) }),
        "held: the return landed in A's a.held.c",
      )
      expectFail(
        "K-FI-H2c",
        withRows(run, { b: yield* atB({ noteTo: "b.free.h" }) }),
        "held: B took the later message once, under A's item ID, and it landed in b.held.h",
      )
      expectFail(
        "K-FI-H2c",
        withRows(run, { b: yield* atB({ noteRow: id("HZ") }) }),
        "held: B took the later message once, under A's item ID",
      )
      expectFail(
        "K-FI-H2c",
        withRows(run, { b: yield* atB({ echo: true }) }),
        "held: B's native record holds one input with the later message's text",
      )
      expectFail(
        "K-FI-H2c",
        withRows(run, { a: yield* atA({ taskCall: callOf("HQ", "a.held.d") }) }),
        "held: A's task row is the call a.held.c made",
      )
      // The deferral against its actual due time D (MUST 1). The sample: of the held task's own call, read before the
      // release, one attempt cleared with N's transport text.
      expectFail(
        "K-FI-H2c",
        withFacts(run, { "held.sample.local_call": "FixtureCallHL" }),
        "held: the sample is of A's row for the held task's own call",
      )
      expectFail(
        "K-FI-H2c",
        withFacts(run, { "held.sample.at": at["guard.released.at"] + 10 }),
        "held: the sample read after the first attempt's refusal and before the release",
      )
      expectFail(
        "K-FI-H2c",
        withFacts(run, { "held.sample.observation.text": InterlinkNetworkText.changed }),
        "cleared as notSent with N's transport text",
      )
      // An on-time acceptance judged against D, not the floor F: the refusal 700 ms after the window's clock, the
      // acceptance 930 ms after D (1,630 ms after F) passes.
      const late = at["held.window"] + 700
      const onTime = withFacts(
        withRows(run, {
          a: yield* atA({ dueAt: late + step, claimedAt: late + step + 6, decidedAt: late + step + 930 }),
        }),
        { "held.sample.observation.at": late, "held.sample.next_attempt_at": late + step },
      )
      expect(expectPass("K-FI-H2c", onTime).checks.join("\n")).toContain("930 ms after its due time")
      // Claimed after F but before D: not the retry the refusal scheduled.
      expectFail(
        "K-FI-H2c",
        withFacts(
          withRows(run, {
            a: yield* atA({ dueAt: late + step, claimedAt: floor + 100, decidedAt: floor + 150 }),
          }),
          { "held.sample.observation.at": late, "held.sample.next_attempt_at": late + step },
        ),
        "held: the retry claimed at or after its due time",
      )
      // A due time brought forward after the refusal, as a contact with B does: inconclusive, at the live read or only
      // in the stopped row. One later than D has no cause and fails.
      expectInconclusive(
        "K-FI-H2c",
        withRows(run, { a: yield* atA({ dueAt: NOW + 14_000, claimedAt: NOW + 14_000, decidedAt: NOW + 14_050 }) }),
        "brought forward after the refusal",
      )
      expectInconclusive(
        "K-FI-H2c",
        withFacts(run, { "held.sample.next_attempt_at": NOW + 14_000 }),
        "brought forward after the refusal",
      )
      expectFail(
        "K-FI-H2c",
        withRows(run, { a: yield* atA({ dueAt: due + 500, claimedAt: due + 505, decidedAt: due + 540 }) }),
        "held: A's retry due no later than the refusal plus",
      )
      expectFail(
        "K-FI-H2c",
        withRows(run, { a: yield* atA({ dueAt: null, claimedAt: due + 5 }) }),
        "held: A's retry due no later than the refusal plus",
      )
      expectFail(
        "K-FI-H2c",
        withRows(run, { a: yield* atA({ attempts: 1 }) }),
        "held: A's one peer task accepted on attempt 2",
      )
      expectFail(
        "K-FI-H2c",
        withRows(run, { a: yield* atA({ claimedAt: NOW + 11_900, decidedAt: NOW + 12_000 }) }),
        "held: the retry claimed at or after its due time",
      )
      // Late against its due time, though within one retry step of the release: the bound is the due time's.
      expect(due + 1_900 <= at["guard.released.at"] + step + 1_500).toBe(true)
      expectFail(
        "K-FI-H2c",
        withRows(run, { a: yield* atA({ decidedAt: due + 1_900 }) }),
        "held: delivered at the first retry due after the release",
      )
      // The hold outlasted the first retry's due time, so that retry met the held guard too.
      expectFail("K-FI-H2c", withFacts(run, { "guard.released.at": due + 100 }), "held: the guard released")
      // B took the task only after the release.
      expectFail(
        "K-FI-H2c",
        withRows(run, { b: yield* atB({ taskAt: NOW + 11_000 }) }),
        "held: B received the task only after the release",
      )
      // Exactly once at B.
      expectFail("K-FI-H2c", withRows(run, { b: yield* atB({ twice: true }) }), "held: B took A's task once")
      // The new send inside the window: the tool's refusal, exactly the store-busy text, and no row for that call.
      for (const status of ["Interlink message sent.", `${InterlinkText.peer.reach("busy")} (fixture)`])
        expectFail(
          "K-FI-H2c",
          withStatus(run, { "held.late": status }),
          "ended in the tool's refusal, exactly the store-busy text",
        )
      expectFail(
        "K-FI-H2c",
        withTools(run, { "held.late": { ...tools["held.late"], state: "completed" } }),
        "ended in the tool's refusal, exactly the store-busy text",
      )
      expectFail(
        "K-FI-H2c",
        withRows(run, { a: yield* atA({ refusedRow: true }) }),
        "held: A holds no outbox row for that refused call",
      )
      expectFail("K-FI-H2c", withRows(run, { a: yield* atA({ messages: 2 }) }), "held: A holds one later message")
      // The run must record what this verdict reads.
      expectFail("K-FI-H2c", swap(run, { sessions: undefined }), 'session "')
      expectFail("K-FI-H2c", swap(run, { tools: undefined }), 'tool call "')
    }),
)

routes.live(
  "K-FI-H2d over K's real ends at A and B: closed by the check, quiet after; a wake or a valid scope fails",
  () =>
    Effect.gen(function* () {
      const made = yield* home
      yield* scope(made.base)
      yield* outItem(made, { id: T, kind: "task", task_state: "open", delivery: "accepted" })
      const open = yield* rowsNow(made)
      yield* endNow(made)
      const atA = yield* rowsNow(made)
      yield* reset(made)
      // B's side: its K-aware boot's real end and sweep of the open inbound task.
      const holder = yield* session
      yield* scope(made.base)
      yield* peerRow(made.base, { id: T, kind: "task", recipient: holder, admitted: "read" })
      yield* receipt(made.base, { id: T, kind: "task", decision: "accepted", sessionID: holder })
      yield* endNow(made)
      const atB = yield* rowsNow(made)
      // A's real close time; the run's one final scan lands just inside the check period after it, as observed.
      const closed = atA.outbox.find((row) => row.id === T)!.time_closed!
      const bound = closed + H2D_CHECK_MS + H2D_FINAL_SCAN_MARGIN_MS
      // The window on each process's two clocks: no step by default (wall and monotonic both 15 s). The child's beacons
      // come a few ms after the controller's, and its monotonic clock counts from its own origin (process-relative).
      type Pair = { readonly wall?: number; readonly mono?: number }
      const clocks = (mark: string, at: number, controller: Pair = {}, child: Pair = {}, childOrigin = 10_680) => ({
        [`${mark}.at`]: at,
        [`${mark}.mono`]: 1_000_000,
        [`${mark}.end`]: at + (controller.wall ?? 15_000),
        [`${mark}.end.mono`]: 1_000_000 + (controller.mono ?? 15_000),
        [`${mark}.child.at`]: at + 3,
        [`${mark}.child.mono`]: childOrigin,
        [`${mark}.child.end`]: at + 3 + (child.wall ?? 15_000),
        [`${mark}.child.end.mono`]: childOrigin + (child.mono ?? 15_000),
      })
      const base = {
        rows: { a: atA, b: atB },
        metadata: { t: { id: T, kind: "task", task: T, service: PEER, delivery: "accepted" } },
        facts: {
          "b.service": PEER,
          "after.wakes": 1,
          "after.wakes.last": closed + H2D_CHECK_MS - 40,
          "after.reads": 0,
          ...clocks("after", closed + 126),
        },
      }
      const on = words.links(undefined)
      const offLine = words.links({ type: "links-off", since: NOW, cause: "x" })
      const off = observe({ ...base, status: { "off.own": offLine, "after.own": offLine } })
      expectPass("K-FI-H2d off", off)
      expectPass("K-FI-H2d off", withFacts(off, { "after.wakes": 0, "after.wakes.last": null }))
      // A worker that never stops: a second scan inside the window, or its one counted scan after the bound.
      expectFail(
        "K-FI-H2d off",
        withFacts(off, { "after.wakes": 2, "after.wakes.last": closed + 2 * H2D_CHECK_MS }),
        "at most one worker scan",
      )
      expectFail("K-FI-H2d off", withFacts(off, { "after.wakes.last": bound + 1 }), "no scan after that bound")
      expectFail(
        "K-FI-H2d off",
        withFacts(off, { "after.reads": 1, "after.reads.last": bound + 1 }),
        "no validity read after that bound",
      )
      expectFail("K-FI-H2d off", withFacts(off, { "after.wakes.last": undefined as never }), 'fact "after.wakes.last"')
      // Each window is long enough to show a re-armed worker's second scan (by the close plus two periods) after the
      // bound, and A's check runs at the period the bound assumes.
      for (const name of ["K-FI-H2d off", "K-FI-H2d linked", "K-FI-H2d control", "K-FI-H2d held"] as const) {
        const steps = plans[name].steps
        const mark = steps.findIndex((step) => step.step === "mark")
        const window = steps[mark + 1]
        expect(window?.step === "elapse" && window.ms >= 2 * H2D_CHECK_MS + H2D_FINAL_SCAN_MARGIN_MS).toBe(true)
        // The window's end is read on both clocks right after it, for the step guard.
        const marked = steps[mark]
        const end = steps[mark + 2]
        expect(marked?.step === "mark" && end?.step === "clock" && end.as === `${marked.as}.end`).toBe(true)
        const boots = [
          plans[name].setup.a?.boot,
          ...steps.flatMap((step) => (step.step === "start" && step.home === "a" ? [step.boot] : [])),
        ]
        expect(boots.at(-1)?.settings?.peer?.openCheckMs).toBe(H2D_CHECK_MS)
        // A's own links line is read at the window's end, after its counts and before A stops.
        const own = steps.findIndex(
          (step) => step.step === "call" && step.as.endsWith(".own") && step.as !== "linked.own",
        )
        const counts = steps.findLastIndex((step) => step.step === "count")
        const stop = steps.findIndex((step, at) => at > mark && step.step === "stop" && step.home === "a")
        expect(counts < own && own < stop).toBe(true)
      }
      expectFail("K-FI-H2d off", withRows(off, { a: open }), "T closed")
      // The off variant's links stay off for the cause they started with.
      expectFail("K-FI-H2d off", withStatus(off, { "after.own": on }), "still off at the window's end")
      expectFail(
        "K-FI-H2d off",
        withStatus(off, { "after.own": words.links({ type: "links-off", since: NOW, cause: "y" }) }),
        "for the same cause",
      )
      const linked = observe({ ...base, status: { "linked.own": on, "after.own": on } })
      expectPass("K-FI-H2d linked", linked)
      expectFail("K-FI-H2d linked", withRows(linked, { b: open }), "is cancelled")
      expectFail("K-FI-H2d linked", withStatus(linked, { "after.own": offLine }), "links went off during the window")
      const held = observe({
        ...base,
        status: { "a.held": `- ${"laptop:daily"} (${CONTEXT}): held`, "after.own": on },
      })
      expectPass("K-FI-H2d held", held)
      expectFail("K-FI-H2d held", withStatus(held, { "a.held": `- laptop:daily (${CONTEXT}): valid` }), "read held")
      // The discriminator for the held run's extra scan: N's dispatch went off during the window.
      expectFail("K-FI-H2d held", withStatus(held, { "after.own": offLine }), "A's links went off during the window")
      expectFail("K-FI-H2d held", withStatus(held, { "after.own": undefined as never }), 'status "after.own"')
      // The ELF held run's shape: two scans, at the close plus 3,519 and 4,998 ms. With the wall clock stepped back
      // about 1.47 s in the window it cannot be judged; the same counts with no step fail the one-scan rule, and so
      // does a disagreement inside the tolerance.
      const twoScans = { "after.wakes": 2, "after.wakes.last": closed + 4_998 }
      expectInconclusive(
        "K-FI-H2d held",
        withFacts(held, { ...twoScans, ...clocks("after", closed + 126, { wall: 13_531 }) }),
        "wall clock stepped in the window, in the controller",
      )
      // The same step in the child alone (the child stamps the scans) is inconclusive too.
      expectInconclusive(
        "K-FI-H2d held",
        withFacts(held, { ...twoScans, ...clocks("after", closed + 126, {}, { wall: 13_531 }) }),
        "wall clock stepped in the window, in the child",
      )
      expectFail("K-FI-H2d held", withFacts(held, twoScans), "at most one worker scan")
      expectFail(
        "K-FI-H2d held",
        withFacts(held, {
          ...twoScans,
          ...clocks("after", closed + 126, { wall: 15_000 - H2D_CLOCK_STEP_TOLERANCE_MS }),
        }),
        "at most one worker scan",
      )
      // A forward step is caught the same way, in either process, and both pairs must be recorded at all.
      expectInconclusive(
        "K-FI-H2d linked",
        withFacts(linked, clocks("after", closed + 126, { wall: 16_500 })),
        "wall clock stepped in the window, in the controller",
      )
      expectInconclusive(
        "K-FI-H2d linked",
        withFacts(linked, clocks("after", closed + 126, {}, { wall: 16_500 })),
        "wall clock stepped in the window, in the child",
      )
      // Monotonic clocks of the two processes from unrelated origins, with no step, are never compared: still judged.
      for (const origin of [0, 10_680, 5_000_000])
        expectPass("K-FI-H2d linked", withFacts(linked, clocks("after", closed + 126, {}, {}, origin)))
      expectFail(
        "K-FI-H2d linked",
        withFacts(linked, { "after.end.mono": undefined as never }),
        'fact "after.end.mono"',
      )
      expectFail(
        "K-FI-H2d linked",
        withFacts(linked, { "after.child.end.mono": undefined as never }),
        'fact "after.child.end.mono"',
      )
      // The confusable side and the idle-valid control: valid, T returned, then quiet.
      yield* reset(made)
      yield* scope(made.base)
      yield* outItem(made, { id: T, kind: "task", task_state: "returned", return_id: U, time_closed: NOW })
      const returned = yield* rowsNow(made)
      const kept = observe({
        ...base,
        rows: { a: returned },
        status: { "idle.own": on },
        facts: {
          "b.service": PEER,
          "idle.wakes": 1,
          "idle.wakes.last": NOW + H2D_CHECK_MS - 40,
          "idle.reads": 0,
          ...clocks("idle", NOW + 194),
        },
      })
      expectPass("K-FI-H2d control", kept)
      expectFail("K-FI-H2d control", withStatus(kept, { "idle.own": offLine }), "links went off during the window")
      expectFail(
        "K-FI-H2d control",
        withFacts(kept, { "idle.wakes": 2, "idle.wakes.last": NOW + 2 * H2D_CHECK_MS }),
        "at most one worker scan",
      )
      // A read inside the bound still fails the idle-valid control: no read at all in its window.
      expectFail(
        "K-FI-H2d control",
        withFacts(kept, { "idle.reads": 1, "idle.reads.last": NOW + 100 }),
        "no validity read in that window",
      )
      expectFail("K-FI-H2d control", withRows(kept, { a: atA }), "still valid")
      expectFail("K-FI-H2d off", withRows(off, { a: returned }), "T closed")
    }),
)

routes.live(
  "K-FI-R1H2, its hazard and done side, NH4 (p) and K-CTL-6 over K's real end; each fails the other's state",
  () =>
    Effect.gen(function* () {
      const made = yield* parts("classified", { validity: validityDouble(() => valid).read })
      yield* waitingAndReserved(made)
      const before = yield* rowsNow(made)
      yield* endNow(made)
      const swept = yield* rowsNow(made)
      yield* reset(made)
      yield* waitingAndReserved(made)
      yield* setRow(made, S, { created_at: NOW, admitted: "read" })
      const created = yield* rowsNow(made)
      yield* made.base.db
        .delete(Rows)
        .where(eq(Rows.id, S as never))
        .run()
        .pipe(Effect.orDie)
      const missing = yield* rowsNow(made)
      // K §16 step 3's readings from K's own `peers`, with the retired fact: while the retired boot's sweep is held
      // after its fence, in the prepass below `classified` (the scope ended, not swept, the start pending), and after
      // the sweep, `retired`.
      const reading = (readiness: InterlinkPeerScope.Readiness, swept: boolean) =>
        Effect.gen(function* () {
          const at = yield* parts(readiness, { validity: validityDouble(() => valid).read, fact: RETIRED })
          yield* reset(at)
          if (swept) yield* scope(at.base)
          else yield* waitingAndReserved(at)
          yield* setScope(at, { state: "ended", end_cause: "other", swept })
          const status = yield* InterlinkPeerStatus.make(at.base, at.sendPart.outbox)
          return (yield* status.peers()).join("\n")
        })
      const held = yield* reading("stored", false)
      const done = yield* reading("retired", true)
      expect(held).toContain(words.links({ type: "starting", since: 0 }).split(" (")[0]!)
      const crash = observe({
        status: { "b.proof.held": held, "b.done": done },
        rows: { "b.before": before, "b.k": swept, "b.prek": swept },
        metadata: { s: { id: S, kind: "task", task: S, service: PEER, delivery: "uncertain" } },
      })
      expectPass("K-FI-R1H2", crash)
      expect([downgradeAllowed(held), downgradeAllowed(done), downgradeAllowed(undefined)]).toEqual([
        false,
        true,
        false,
      ])
      expectFail("K-FI-R1H2", withRows(crash, { "b.prek": created }), "no session created for the start")
      // The vacuous form: no reading at all is not a refusal by the predicate.
      expectFail("K-FI-R1H2", swap(crash, { status: { "b.done": done } }), 'status "b.proof.held"')
      expectFail("K-FI-R1H2", withStatus(crash, { "b.proof.held": done }), "the downgrade check refused")
      expectFail("K-FI-R1H2", withStatus(crash, { "b.done": held }), "allows it")
      // The links line `retired` cannot be read at the hold: a reading claiming it fails.
      const retiredHeld = [
        words.links({ type: "retired", at: NOW }),
        words.completion(NOW, false, { ...ZERO, unswept: 1, pending: 1 }),
      ].join("\n")
      expectFail("K-FI-R1H2", withStatus(crash, { "b.proof.held": retiredHeld }), "links starting")
      const hazard = withRows(crash, { "b.prek": created })
      expectPass("K-FI-R1H2 hazard", hazard)
      expectFail("K-FI-R1H2 hazard", crash, "created the start's session")
      // The stopped row missing is not a creation (`undefined !== null` passed before).
      expectFail("K-FI-R1H2 hazard", withRows(crash, { "b.prek": missing }), "created the start's session")
      // Done: an accepted, prepared start swept by the real end.
      yield* reset(made)
      const holder = yield* session
      yield* scope(made.base)
      yield* peerRow(made.base, {
        id: S,
        kind: "task",
        recipient: holder,
        created: true,
        created_at: NOW,
        admitted: "read",
      })
      yield* receipt(made.base, { id: S, kind: "start", decision: "accepted", sessionID: holder })
      yield* endNow(made)
      const doneRun = observe({ ...crash, rows: { b: yield* rowsNow(made) }, facts: { "a.service": PEER } })
      expectPass("K-FI-R1H2 done", doneRun)
      expectFail(
        "K-FI-R1H2 done",
        withStatus(doneRun, { "b.done": words.completion(NOW, false, { ...ZERO, unswept: 1 }) }),
        "completion line reads done",
      )
      // NH4 (p): an admitted message, swept by the real end; the pre-K boot leaves it withdrawn.
      yield* reset(made)
      yield* scope(made.base)
      yield* peerRow(made.base, { id: M, kind: "message", recipient: holder, admitted: "admitted" })
      yield* receipt(made.base, { id: M, kind: "message", decision: "accepted" })
      const admitted = yield* rowsNow(made)
      yield* endNow(made)
      const k = yield* rowsNow(made)
      const p = observe({
        status: { "b.done": done },
        rows: { "b.before": admitted, "b.k": k, "b.prek": k },
        metadata: { m: { id: M, kind: "message", service: PEER, delivery: "accepted" } },
      })
      expectPass("K-FI-NH4 (p)", p)
      expectFail("K-FI-NH4 (p)", withRows(p, { "b.prek": admitted }), "after the pre-K boot")
      // K-CTL-6: T stopped natively on pre-K with no report; the re-upgraded backstop's one report sent.
      yield* reset(made)
      yield* peerRow(made.base, { id: T, kind: "task", recipient: holder, state: "stopped", admitted: "read" })
      const prek = yield* rowsNow(made)
      yield* outItem(made, { id: N, kind: "notice", notice_key: "close", task: T, peer_service: A })
      const reported = yield* rowsNow(made)
      // A in each designed order, every input through K's producers and native's real admission and promotion (A's
      // caller ran a turn, so each row's `payload` is cleared): B's report under its own ID N, its text in K's words
      // (`InterlinkText.peer.closed`, with the merge's history label when passive), and in the reconcile-first order
      // the round's notice from K's own producer (`rowPart.notice`, waking).
      const caller = yield* session
      const report = (id: string, passive: boolean, at: number) =>
        Effect.gen(function* () {
          const text = InterlinkText.peer.closed(T, "FixtureB", "stopped")
          const history = passive ? ` ${InterlinkText.peer.history.earlier}` : ""
          yield* local(made, {
            id,
            kind: "notice",
            notice: "stopped",
            task: T,
            sender_session: null,
            recipient_session: caller,
            admitted: "pending",
            time_created: at,
            peer_service: PEER,
            peer_context: CONTEXT,
            payload: {
              type: "synthetic",
              text: `[Interlink notice · from FixtureB · task ${T}]${history}\n${text}`,
              description: "Interlink: notice FixtureB",
              metadata: {},
              delivery: "steer",
              wake: !passive,
            },
          })
          yield* delivered(made, caller, id)
        })
      const round = (at: number, passive = false) =>
        Effect.gen(function* () {
          const id = yield* made.rowPart.notice({
            kind: "delivery",
            recipient: caller,
            task: T as never,
            text: InterlinkText.peer.reconciled("FixtureB", NOW, [
              InterlinkText.peer.reconcile.closed(T, "stopped", NOW),
            ]),
            passive,
            bare: true,
          })
          yield* setRow(made, id, { time_created: at })
          yield* delivered(made, caller, id)
        })
      const atA = (
        order:
          | "report"
          | "reconcile"
          | "both"
          | "late-round"
          | "elsewhere"
          | "woke-twice"
          | "quiet-round"
          | "passive-only",
      ) =>
        Effect.gen(function* () {
          yield* reset(made)
          // Each order is its own home: native's record of an earlier order's report under the same ID goes too, or its
          // first admission would win by ID.
          for (const table of [SessionInboxTable, SessionMessageTable])
            yield* made.base.db
              .delete(table)
              .where(inArray(table.id, [N, Q] as never))
              .run()
              .pipe(Effect.orDie)
          yield* outItem(made, { id: T, kind: "task", task_state: "stopped", local_session: caller })
          if (order === "report" || order === "both") yield* report(N, false, NOW + 1_000)
          if (order === "elsewhere") yield* report(Q, false, NOW + 1_000)
          if (order === "passive-only") yield* report(N, true, NOW + 1_000)
          if (order === "reconcile" || order === "late-round" || order === "woke-twice" || order === "quiet-round") {
            yield* round(order === "late-round" ? NOW + 2_000 : NOW, order === "quiet-round")
            yield* report(N, order !== "woke-twice", NOW + 1_000)
          }
          if (order === "both") yield* round(NOW + 2_000)
          return yield* rowsNow(made)
        })
      const ctl = observe({
        rows: { "b.prek": prek, b: reported, a: yield* atA("report") },
        metadata: { t: { id: T, kind: "task", task: T, service: PEER, delivery: "accepted" } },
      })
      expect(expectPass("K-CTL-6", ctl).checks.at(-1)).toContain("A, report first")
      const reconciledFirst = withRows(ctl, { a: yield* atA("reconcile") })
      expect(expectPass("K-CTL-6", reconciledFirst).checks.at(-1)).toContain("A, reconcile first")
      expectFail("K-CTL-6", withRows(ctl, { b: prek }), "the one missing report")
      expectFail("K-CTL-6", withRows(ctl, { "b.prek": reported }), "no report written")
      expectFail("K-CTL-6", withRows(ctl, { a: yield* atA("both") }), "A, reconcile first")
      expectFail("K-CTL-6", withRows(ctl, { a: yield* atA("late-round") }), "A, reconcile first")
      expectFail("K-CTL-6", withRows(ctl, { a: yield* atA("woke-twice") }), "A, reconcile first")
      expectFail("K-CTL-6", withRows(ctl, { a: yield* atA("quiet-round") }), "A, reconcile first")
      expectFail("K-CTL-6", withRows(ctl, { a: yield* atA("passive-only") }), "A, report first")
      expectFail("K-CTL-6", withRows(ctl, { a: yield* atA("elsewhere") }), "recorded under its own ID")
      // Every A input above is promoted: no row keeps its payload, so nothing read it from there.
      const promoted = yield* atA("reconcile")
      expect([...promoted.peerRows, ...promoted.localRows].every((row) => row.payload === null)).toBe(true)
      expect(Object.values(promoted.native).map((entry) => entry.where)).toEqual(["transcript", "transcript"])
    }),
)

routes.live(
  "K-FI-NH12 (f): owed while off and taken once after (one item, one acceptance, any attempts); t2's close reaches B's caller in either designed order; a receipt written while off, a report missing at B, or two closes that woke, fails",
  () =>
    Effect.gen(function* () {
      const made = yield* home
      const caller = yield* session
      const [t1, t2, t3, r1, n2] = [T, U, S, id("R1"), N]
      const N2B = id("N2B")
      // A while off, and after relinking: its return for t1 and its Stop's report for t2, owed, then each accepted by
      // its last attempt. The report may take a second attempt: its first answered with no decision (B's read of the
      // shared store busy), then N's `reachable` brought it forward (`reconcile.ts` `forward`), as in the run.
      const atA = (
        delivery: "owed" | "accepted",
        attempts: number,
        options: {
          readonly decidedWhileOff?: boolean
          readonly reportAttempts?: number
          readonly attemptAfterDecision?: boolean
        } = {},
      ) =>
        Effect.gen(function* () {
          yield* reset(made)
          const sent = (tries: number) =>
            delivery === "accepted"
              ? {
                  attempts: tries,
                  first_sent_at: NOW + 100,
                  last_attempt_at: NOW + 100 + (tries - 1) * 98,
                  decided_at: NOW + 173 + (tries - 1) * 98,
                }
              : { attempts: tries }
          yield* outItem(made, { id: r1, kind: "return", task: t1, delivery, ...sent(attempts) })
          yield* outItem(made, {
            id: n2,
            kind: "notice",
            task: t2,
            notice_key: "close",
            delivery,
            ...sent(options.reportAttempts ?? attempts),
            ...(options.attemptAfterDecision === true ? { last_attempt_at: NOW + 5_000 } : {}),
          })

          if (options.decidedWhileOff === true)
            yield* receipt(made.base, { id: t3, kind: "task", decision: "accepted" })
          return yield* rowsNow(made)
        })
      const off = yield* atA("owed", 0)
      const after = yield* atA("accepted", 1)
      // B in each order, every input through K's producers and native's real admission and promotion (B's caller ran
      // a turn, so each row's `payload` is cleared): A's report under its own ID, its text in K's words
      // (`InterlinkText.peer.closed`, with the merge's history label when passive), and in the reconcile-first order
      // the round's notice from K's own producer (`rowPart.notice`), filed under the page's first task, t1.
      const report = (passive: boolean, at: number, reportID = n2) =>
        Effect.gen(function* () {
          const text = InterlinkText.peer.closed(t2, "FixtureA", "stopped")
          const history = passive ? ` ${InterlinkText.peer.history.earlier}` : ""
          yield* local(made, {
            id: reportID,
            kind: "notice",
            notice: "stopped",
            task: t2,
            sender_session: null,
            recipient_session: caller,
            admitted: "pending",
            time_created: at,
            peer_service: PEER,
            peer_context: CONTEXT,
            payload: {
              type: "synthetic",
              text: `[Interlink notice · from FixtureA · task ${t2}]${history}\n${text}`,
              description: "Interlink: notice FixtureA",
              metadata: {},
              delivery: "steer",
              wake: !passive,
            },
          })
          yield* delivered(made, caller, reportID)
          yield* taken(made, reportID, "notice")
        })
      // B's decision on A's item, once by its ID (`receive.ts` `putReceipt`, keyed by the sender's service and the ID).
      const taken = (made: Made, itemID: string, kind: "return" | "notice") =>
        made.base.db
          .insert(InterlinkPeerTables.ReceiptTable)
          .values({
            peer_service: PEER,
            id: itemID as never,
            context: CONTEXT,
            kind,
            digest: `sha-fixture-${itemID}`,
            decision: "accepted",
            result: { kind: `${kind}-recorded`, itemID },
            row_id: itemID as never,
            epoch: 1,
            time_created: NOW,
          })
          .run()
          .pipe(Effect.orDie)
      // B's row for A's return of t1, through native's declaration with its peer party.
      const returnAtB = Effect.gen(function* () {
        yield* local(made, {
          id: r1,
          kind: "return" as never,
          task: t1,
          sender_session: null,
          recipient_session: caller,
          admitted: "read",
          peer_service: PEER,
          peer_context: CONTEXT,
        })
        yield* taken(made, r1, "return")
      })
      const round = (at: number, passive = false) =>
        Effect.gen(function* () {
          const notice = yield* made.rowPart.notice({
            kind: "delivery",
            recipient: caller,
            task: t1 as never,
            text: InterlinkText.peer.reconciled("FixtureA", NOW, [
              InterlinkText.peer.reconcile.closed(t2, "stopped", NOW),
            ]),
            passive,
            bare: true,
          })
          yield* setRow(made, notice, { time_created: at })
          yield* delivered(made, caller, notice)
        })
      const atB = (
        order:
          | "report"
          | "reconcile"
          | "both"
          | "late-round"
          | "quiet-round"
          | "passive-only"
          | "missing"
          | "elsewhere"
          | "twice",
      ) =>
        Effect.gen(function* () {
          yield* reset(made)
          // Each order is its own home: native's record of an earlier order's report under the same ID goes too.
          for (const table of [SessionInboxTable, SessionMessageTable])
            yield* made.base.db
              .delete(table)
              .where(inArray(table.id, [n2, Q, N2B, r1] as never))
              .run()
              .pipe(Effect.orDie)
          yield* outItem(made, { id: t1, kind: "task", task_state: "returned", local_session: caller })
          yield* outItem(made, { id: t2, kind: "task", task_state: "stopped", local_session: caller })
          yield* outItem(made, { id: t3, kind: "task", local_session: caller })
          yield* returnAtB
          // A second close of t2 from A, under another ID: a duplicate notice B would hold beside the first.
          if (order === "twice") yield* report(true, NOW + 1_500, N2B)
          if (order === "report" || order === "both") yield* report(false, NOW + 1_000)
          if (order === "passive-only") yield* report(true, NOW + 1_000)
          if (order === "elsewhere") yield* report(false, NOW + 1_000, Q)
          if (order === "reconcile" || order === "late-round" || order === "quiet-round" || order === "twice") {
            yield* round(order === "late-round" ? NOW + 2_000 : NOW, order === "quiet-round")
            yield* report(true, NOW + 1_000)
          }
          if (order === "both") yield* round(NOW + 2_000)
          return yield* rowsNow(made)
        })
      const run = observe({
        status: { "off.own": words.links({ type: "links-off", since: NOW, cause: "" }) },
        rows: { "a.off": off, a: after, b: yield* atB("report") },
        metadata: Object.fromEntries(
          [
            ["t1", t1],
            ["t2", t2],
            ["t3", t3],
          ].map(([name, task]) => [name!, { id: task, kind: "task", task, service: A, delivery: "accepted" }]),
        ),
      })
      expect(expectPass("K-FI-NH12 (f)", run).checks.join("\n")).toContain("B, report first")
      const reconciledFirst = withRows(run, { b: yield* atB("reconcile") })
      expect(expectPass("K-FI-NH12 (f)", reconciledFirst).checks.join("\n")).toContain("B, reconcile first")
      // The run's shape (`win-h-nh12f-01`): reconcile first, A's report taken by its second attempt, B's first answer no
      // decision. One item, one acceptance at B: it passes, and its check names the attempts.
      const retried = withRows(reconciledFirst, { a: yield* atA("accepted", 1, { reportAttempts: 2 }) })
      expect(expectPass("K-FI-NH12 (f)", retried).checks.join("\n")).toContain(
        `A's notice for ${t2} one item, its acceptance recorded at or after the last attempt (2 attempts)`,
      )
      // A second item about the same close at B (a duplicate notice) fails; so do an attempt after the decision, an item
      // B holds no acceptance for, and B's one row or its acceptance under another ID than A's item. A cannot hold a
      // second close report for t2: its outbox keys a task's report by (`task`, `notice_key`), unique.
      const settled = yield* atB("reconcile")
      const renamed = (rows: KRows, from: string, to: string): KRows => ({
        ...rows,
        peerRows: rows.peerRows.map((row) => (row.id === from ? { ...row, id: to as never } : row)),
      })
      const rowOther = (rows: KRows, of: string): KRows => ({
        ...rows,
        receipts: rows.receipts.map((row) => (row.id === of ? { ...row, row_id: Q as never } : row)),
      })
      for (const [task, item, kind] of [
        [t1, r1, "return"],
        [t2, n2, "notice"],
      ] as const) {
        expectFail(
          "K-FI-NH12 (f)",
          withRows(retried, { b: renamed(settled, item, Q) }),
          kind === "return" ? `B: A's return for ${task} taken once` : "A's report recorded under its own ID",
        )
        expectFail(
          "K-FI-NH12 (f)",
          withRows(retried, { b: rowOther(settled, item) }),
          `B: A's ${kind} for ${task} taken once: one acceptance and one row, both under A's item ID`,
        )
        expectFail(
          "K-FI-NH12 (f)",
          withRows(retried, {
            b: {
              ...settled,
              receipts: settled.receipts.map((row) =>
                row.id === item ? { ...row, decision: "refused" as const } : row,
              ),
            },
          }),
          `B: A's ${kind} for ${task} taken once`,
        )
      }
      expectFail(
        "K-FI-NH12 (f)",
        withRows(retried, { b: yield* atB("twice") }),
        `B: A's notice for ${t2} taken once: one acceptance and one row`,
      )
      expectFail(
        "K-FI-NH12 (f)",
        withRows(retried, { a: yield* atA("accepted", 1, { reportAttempts: 2, attemptAfterDecision: true }) }),
        `A's notice for ${t2} one item, its acceptance recorded at or after the last attempt`,
      )
      const unrecorded = yield* atB("reconcile")
      expectFail(
        "K-FI-NH12 (f)",
        withRows(retried, {
          b: { ...unrecorded, receipts: unrecorded.receipts.filter((row) => row.id !== r1) },
        }),
        `B: A's return for ${t1} taken once`,
      )
      expectFail(
        "K-FI-NH12 (f)",
        withRows(run, { "a.off": yield* atA("owed", 0, { decidedWhileOff: true }) }),
        "no receipt at A for B's new task",
      )
      expectFail("K-FI-NH12 (f)", withRows(run, { b: yield* atB("missing") }), "A's report recorded under its own ID")
      expectFail("K-FI-NH12 (f)", withRows(run, { b: yield* atB("elsewhere") }), "A's report recorded under its own ID")
      expectFail("K-FI-NH12 (f)", withRows(run, { b: yield* atB("both") }), "B, reconcile first")
      expectFail("K-FI-NH12 (f)", withRows(run, { b: yield* atB("late-round") }), "B, reconcile first")
      expectFail("K-FI-NH12 (f)", withRows(run, { b: yield* atB("quiet-round") }), "B, reconcile first")
      expectFail("K-FI-NH12 (f)", withRows(run, { b: yield* atB("passive-only") }), "B, report first")
    }),
)

routes.live(
  "K-FI-NH10 exposed over K's real expiry: may-have-reached, never not-delivered; an unexposed item, two notices, or B holding the task fails",
  () =>
    Effect.gen(function* () {
      const made = yield* home
      const holder = yield* session
      // The copy, links off: the reserved start and the task found in flight, both uncertain, expired by K's expiry.
      // Each was claimed at A, so each carries a counted attempt and its claim time whatever reached B.
      type Delivery = "uncertain" | "owed"
      const inherited = (start: Delivery, task: Delivery) =>
        Effect.gen(function* () {
          yield* reset(made)
          yield* scope(made.base)
          const at = {
            task_state: "open",
            expires_at: 1,
            attempts: 1,
            first_sent_at: NOW - 5_000,
            local_session: holder,
          }
          yield* outItem(made, { id: S, kind: "start", delivery: start, admission: "reserved", ...at })
          yield* outItem(made, { id: T, kind: "task", delivery: task, ...at })
          expect(yield* made.dispatch.expire()).toBe(2)
        })
      yield* inherited("uncertain", "uncertain")
      const off = yield* rowsNow(made)
      yield* setScope(made, { state: "ended", end_cause: "copy", swept: true })
      const enrolled = yield* rowsNow(made)
      // Never exposed (owed at its expiry): K closes the view "not delivered", whatever its claim time says.
      yield* inherited("uncertain", "owed")
      const never = yield* rowsNow(made)
      expect(never.outbox.find((row) => row.id === T)?.task_local).toBe("not-delivered")
      yield* inherited("owed", "uncertain")
      const startNever = yield* rowsNow(made)
      // B, stopped at the end: nothing of the task; its confusable, B holding it.
      yield* reset(made)
      yield* scope(made.base)
      const atB = yield* rowsNow(made)
      yield* peerRow(made.base, { id: T, kind: "task", recipient: holder })
      yield* receipt(made.base, { id: T, kind: "task", decision: "accepted" })
      const held = yield* rowsNow(made)
      const run = observe({
        status: { "copy.off.own": words.links({ type: "links-off", since: NOW, cause: "home-mismatch (fixture)" }) },
        rows: { "copy.off": off, copy: enrolled, b: atB },
        metadata: { r: { id: S, kind: "task", task: S, service: PEER, delivery: "accepted" } },
        facts: { unknown: 1, reserved: 1, not: 0, copied: 1 },
      })
      expectPass("K-FI-NH10 exposed", run)
      expectFail("K-FI-NH10 exposed", withRows(run, { "copy.off": never }), "the task found in flight expired, exposed")
      expectFail("K-FI-NH10 exposed", withRows(run, { "copy.off": startNever }), "the reserved start expired, exposed")
      expectFail("K-FI-NH10 exposed", withFacts(run, { not: 1 }), 'never "not delivered"')
      expectFail("K-FI-NH10 exposed", withFacts(run, { copied: 2 }), "one notice for the session")
      expectFail("K-FI-NH10 exposed", withRows(run, { b: held }), "B: the task never arrived")
      // The plan: no reply is armed at B for the task, and B is stopped and read after the copy.
      const steps = plans["K-FI-NH10 exposed"].steps
      expect(steps.some((step) => step.step === "reply" && step.home === "b" && step.to === "Fixture NH10 task")).toBe(
        false,
      )
      const index = (find: (step: Step) => boolean) => steps.findIndex(find)
      expect(
        index((step) => step.step === "read" && step.home === "b" && step.as === "b") >
          index((step) => step.step === "read" && step.home === "copy" && step.as === "copy"),
      ).toBe(true)
    }),
)

routes.live(
  "every task or message a plan sends to a session on a stopped home targets one the sender has looked up since its own start",
  () =>
    Effect.sync(() => {
      // A sender authorizes a send to a session on another service from its in-memory descriptor cache, filled only by
      // its own lookup answered there (`peer/tool.ts:382-412`), an accepted answer naming the session
      // (`peer/dispatch.ts:604-609`) or its `session_status` of that session (`peer/status.ts:155-163`); a send with
      // neither, to a stopped home, is refused before any row (`InterlinkText.peer.lookup.unanswered`). An inbound item
      // from that session fills nothing, and a restart empties the cache.
      type Arg = Args[string]
      const ref = (value: Arg | undefined) => value as { fact?: string; session?: string } | undefined
      const homeOf = (value: Arg | undefined) => ref(value)?.fact?.replace(/\.service$/, "")
      const unprimed: string[] = []
      for (const [name, plan] of Object.entries(plans)) {
        const running = new Set(Object.keys(plan.setup))
        const known = new Map<string, Set<string>>()
        const knows = (home: string) => known.get(home) ?? known.set(home, new Set()).get(home)!
        const reach = (home: string, args: Args, tool: string) => {
          const target = homeOf(args["service"])
          if (target === undefined || target === home) return
          if (tool === "session_status" && args["mode"] === "session") {
            const ids = (args["sessionIDs"] ?? []) as readonly Arg[]
            if (running.has(target)) for (const id of ids) knows(home).add(`${target}/${ref(id)?.session}`)
            return
          }
          const session = ref(args["sessionID"])?.session
          if (tool !== "interlink" || session === undefined) return
          const key = `${target}/${session}`
          if (running.has(target)) knows(home).add(key)
          else if (!knows(home).has(key)) unprimed.push(`${name}: ${home} sends to ${key} while ${target} is stopped`)
        }
        for (const step of plan.steps) {
          if (step.step === "start") {
            running.add(step.home)
            known.delete(step.home)
          }
          if (step.step === "stop" || step.step === "killed") {
            running.delete(step.home)
            known.delete(step.home)
          }
          if (step.step === "call") reach(step.home, step.args, step.tool)
          if (step.step === "until") reach(step.home, step.args, "session_status")
          if (step.step === "reply" && "tool" in step.with) reach(step.home, step.with.args, step.with.tool)
        }
      }
      expect(unprimed).toEqual([])
      // K-FI-NH10's owed task: its sender looked the session up while B was up.
      const steps = plans["K-FI-NH10"].steps
      const owed = steps.findIndex((step) => step.step === "call" && step.as === "owed")
      const lookup = steps.findIndex(
        (step) => step.step === "call" && step.tool === "session_status" && step.args["mode"] === "session",
      )
      const down = steps.findIndex((step) => step.step === "stop" && step.home === "b")
      expect(lookup >= 0 && lookup < down && down < owed).toBe(true)
    }),
)

routes.live(
  "every reply cue for a K notice in the plans is in the text K's producer renders for that home and cause, and the copy's matches no other cause",
  () =>
    Effect.sync(() => {
      const peer = InterlinkText.peer
      const ended = (cause: "peer" | "copy" | "other") => InterlinkText.notice.endedBy(T, "FixtureA", NOW, cause)
      const item = { id: T, kind: "task", task: T, expires_at: NOW, first_sent_at: NOW, admission: null }
      // What each home is told, by case: the producer and the cause the run's state gives it.
      const told: Record<string, Partial<Record<"a" | "b" | "copy", readonly string[]>>> = {
        "K-FI-NH12 (c)": { a: [ended("other")] },
        // A Stop stores no reason, so B, t2's caller on another service, reads A's report with none; or, when a reconcile
        // round lands first, the round's notice wakes it. Both orders' texts are checked below.
        "K-FI-NH12 (f)": {
          b: [
            peer.closed(T, "FixtureA", "stopped"),
            peer.reconciled("FixtureA", NOW, [peer.reconcile.closed(T, "stopped", NOW)]),
          ],
        },
        "K-FI-NH7 / BARRIER / H2a: commit": { a: [ended("other")] },
        "K-FI-NH7 / BARRIER / H2a: interrupt": { a: [ended("other")] },
        "K-FI-S83": { a: [peer.outcome.ended(item, "FixtureB", NOW, true, "other")], b: [ended("other")] },
        "K-FI-END-COPY-OWNER": { copy: [ended("copy")] },
        "K-FI-NH10": {
          a: [peer.outcome.expired(item, "FixtureB", false, NOW, "the peer could not be reached (fixture)")],
          copy: [peer.outcome.expired(item, "FixtureB", false, NOW, peer.linksOffNote("home-mismatch")), ended("copy")],
        },
      }
      const cues = Object.entries(plans).flatMap(([name, plan]) =>
        plan.steps.flatMap((step) =>
          step.step === "reply" && !step.to.startsWith("Fixture") ? [{ name, home: step.home, to: step.to }] : [],
        ),
      )
      expect(cues.length).toBe(10)
      for (const cue of cues) {
        const texts = told[cue.name]?.[cue.home] ?? []
        expect({ ...cue, found: texts.some((text) => text.includes(cue.to)) }).toEqual({ ...cue, found: true })
      }
      // The copy's cue: in the `copy` cause's holder notice only, whatever the case of its letters.
      const lower = COPY_CLOSED.toLowerCase()
      expect(ended("copy").toLowerCase()).toContain(lower)
      for (const other of [ended("peer"), ended("other"), peer.outcome.copied([T])])
        expect(other.toLowerCase()).not.toContain(lower)
      expect(ended("copy")).not.toContain("was cancelled")
      // NH12 (f)'s cue at B is met in either designed order: in A's report and in a round's notice alike, never only in
      // native's notice to a local caller.
      const stop = cues.find((cue) => cue.name === "K-FI-NH12 (f)" && cue.home === "b")!
      for (const text of told["K-FI-NH12 (f)"]!.b!) expect(text).toContain(stop.to)
    }),
)

routes.live(
  "K-FI-NH7 / BARRIER / H2a's plans: the helper runs once under the held decision and once after its witnessed commit, never in the background; the interrupt side's B makes no early retry",
  () =>
    Effect.sync(() => {
      const steps = plans["K-FI-NH7 / BARRIER / H2a: commit"].steps
      const at = (match: (step: Step) => boolean) => steps.findIndex(match)
      const armed = (cut: string) =>
        at((step) => step.step === "arm" && step.home === "a" && step.cut.cut === cut && step.cut.action === "hold")
      const reached = (cut: string) => at((step) => step.step === "reached" && step.home === "a" && step.cut === cut)
      const released = (cut: string) => at((step) => step.step === "release" && step.home === "a" && step.cut === cut)
      const helper = (as: string) => at((step) => step.step === "helper" && step.as === as)
      const sent = at((step) => step.step === "call" && step.as === "t")
      const [tx, admit] = ["k.tx.before-commit", "il.admit.after-enqueue"]
      const order = [
        armed(tx),
        armed(admit),
        sent,
        reached(tx),
        helper("helper"),
        released(tx),
        reached(admit),
        helper("helper.retried"),
        released(admit),
      ]
      expect(order.every((index) => index >= 0)).toBe(true)
      expect(order).toEqual([...order].sort((x, y) => x - y))
      // One try each: no background run, no conditional retry, no wait for a helper.
      expect(
        steps.filter(
          (step) => step.step === "helper-done" || (step.step === "helper" && (step.background || step.when)),
        ),
      ).toEqual([])
      const b = plans["K-FI-NH7 / BARRIER / H2a: interrupt"].setup.b
      expect(b?.boot?.settings?.peer).toMatchObject({ retrySteps: [], retryEveryMs: 600_000 })
    }),
)

routes.live("K-FI-S75's plan reads B's own peers while its resume gate holds, before the release's clock", () =>
  Effect.sync(() => {
    const steps = plans["K-FI-S75"].steps
    const gate = "k.resume.before-gate"
    const reached = steps.findIndex((step) => step.step === "reached" && step.home === "b" && step.cut === gate)
    const witness = steps.findIndex(
      (step) =>
        step.step === "until" &&
        step.home === "b" &&
        step.as === "b.held.peers" &&
        step.args["mode"] === "peers" &&
        "items" in step.until &&
        step.until.items === 1,
    )
    const clock = steps.findIndex((step) => step.step === "clock" && step.as === "b.release.at")
    const released = steps.findIndex((step) => step.step === "release" && step.home === "b" && step.cut === gate)
    expect(reached >= 0 && reached < witness && witness < clock && clock < released).toBe(true)
  }),
)

routes.live(
  "K-FI-NH4 (p) through the revert's undo site: no fresh sample leaves the message absent and the end withdraws it; a fresh one re-admits it, and the case fails",
  () =>
    Effect.gen(function* () {
      const made = yield* parts("classified", { validity: validityDouble(() => valid).read })
      const holder = yield* session
      const key = InterlinkPeerScope.scopeKey(PEER, CONTEXT)
      const done = [words.links({ type: "retired", at: NOW }), words.completion(NOW, true, ZERO)].join("\n")
      const reverted = (name: string, stale: boolean) =>
        Effect.gen(function* () {
          yield* reset(made)
          yield* scope(made.base)
          yield* sampled(made.base)
          const m = id(name)
          yield* peerRow(made.base, { id: m, kind: "message", recipient: holder })
          yield* receipt(made.base, { id: m, kind: "message", decision: "accepted" })
          // Native's real admission under K's guard: one inbox entry, unread.
          expect((yield* made.rowPart.admitUnder(holder, m as never))?.admitted).toBe("admitted")
          expect(yield* inboxEntry(m)).toBeDefined()
          // The revert commit's own delete of the inbox inputs enqueued since its boundary (`projector.ts:951-960`).
          yield* made.base.db
            .delete(SessionInboxTable)
            .where(eq(SessionInboxTable.id, m as never))
            .run()
            .pipe(Effect.orDie)
          // The sample B last took, aged past `sampleAgeMs` by the plan's elapse, or still fresh.
          if (stale)
            made.base.peer.samples.set(key, {
              epoch: 1,
              at: (yield* InterlinkPeerScope.monotonic) - (peerDefaults.sampleAgeMs + 1_000),
            })
          // The revert subscriber's real reconcile: the undo site asks K's guard (`il/lifecycle.ts:201-215`).
          const readmitted = yield* made.life.reconcile(holder)
          const before = yield* rowsNow(made)
          yield* endNow(made)
          const after = yield* rowsNow(made)
          return {
            readmitted,
            present: (yield* inboxEntry(m)) !== undefined,
            observation: observe({
              status: { "b.done": done },
              rows: { "b.before": before, "b.k": after, "b.prek": after },
              metadata: { m: { id: m, kind: "message", service: PEER, delivery: "accepted" } },
            }),
          }
        })
      const waited = yield* reverted("P1", true)
      expect([waited.readmitted, waited.present]).toEqual([[], false])
      expect(made.base.peer.rereads.has(key)).toBe(true)
      expectPass("K-FI-NH4 (p)", waited.observation)
      const fresh = yield* reverted("P2", false)
      expect([fresh.readmitted.length, fresh.present]).toEqual([1, true])
      expectFail("K-FI-NH4 (p)", fresh.observation, "the revert left the admitted message absent")
    }),
)

routes.live(
  "plans: no native act a running turn refuses; NH4 (p) stages before the message and commits after the sample ages",
  () =>
    Effect.gen(function* () {
      for (const plan of Object.values(plans)) {
        // A session is held from a prompt that a held reply answers until its unhold, its user Stop or its home's stop.
        const holds = new Map<string, string>()
        const held = new Map<string, string>()
        for (const step of plan.steps) {
          if (step.step === "reply" && step.hold) holds.set(`${step.home}\u0000${step.to}`, step.to)
          if (step.step === "prompt")
            for (const [hold, to] of holds)
              if (hold.startsWith(`${step.home}\u0000`) && step.text.includes(to))
                held.set(`${step.home}\u0000${step.session}`, to)
          if (step.step === "unhold")
            for (const [session, to] of held)
              if (session.startsWith(`${step.home}\u0000`) && to === step.to) held.delete(session)
          if (step.step === "stop-session") held.delete(`${step.home}\u0000${step.session}`)
          if (step.step === "stop")
            for (const session of held.keys()) if (session.startsWith(`${step.home}\u0000`)) held.delete(session)
          if (step.step === "revert")
            expect({ plan: plan.case, held: held.has(`${step.home}\u0000${step.session}`) }).toEqual({
              plan: plan.case,
              held: false,
            })
        }
      }
      const steps = plans["K-FI-NH4 (p)"].steps
      const at = (match: (step: Step) => boolean) => steps.findIndex(match)
      const stage = at((step) => step.step === "revert" && step.action === "stage")
      const message = at((step) => step.step === "call" && step.as === "m")
      const commit = at((step) => step.step === "revert" && step.action === "commit")
      const sampleAgeMs = plans["K-FI-NH4 (p)"].setup.b?.boot?.settings?.peer?.sampleAgeMs ?? Infinity
      const aged = at((step) => step.step === "elapse" && step.ms > sampleAgeMs)
      expect(stage >= 0 && stage < message && message < aged && aged < commit).toBe(true)
      // A prompt to the session between the stage and the commit would commit the staged revert itself.
      expect(
        steps
          .slice(stage + 1, commit)
          .some((step) => step.step === "prompt" && step.home === "b" && step.session === "b.r"),
      ).toBe(false)
    }),
)

routes.live(
  "co-owner checks 1 and 2: the reader ends the scope; without it nothing ends; storage waits for the lease",
  () =>
    Effect.gen(function* () {
      const made = yield* parts("classified", { validity: validityDouble(() => valid).read })
      yield* waitingAndReserved(made)
      const waitingRows = yield* rowsNow(made)
      yield* endNow(made)
      const endedRows = yield* rowsNow(made)
      const meta = { s: { id: S, kind: "task", task: S, service: PEER, delivery: "uncertain" } }
      const reader = observe({
        status: { "b.on": words.links(undefined) },
        rows: { b: endedRows },
        metadata: meta,
        facts: { "a.service": PEER },
      })
      expectPass("K-H-CHECK-1", reader)
      expectFail("K-H-CHECK-1", withRows(reader, { b: waitingRows }), "ended and swept")
      // The retired-own-fact shortcut would end it too: B must read active.
      expectFail(
        "K-H-CHECK-1",
        withStatus(reader, { "b.on": words.links({ type: "retired", at: NOW }) }),
        "fact active",
      )
      const without = withStatus(withRows(reader, { b: waitingRows }), {
        "b.off": words.links({ type: "links-off", since: NOW, cause: "x" }),
      })
      expectPass("K-H-CHECK-1 control", without)
      expectFail("K-H-CHECK-1 control", withRows(without, { b: endedRows }), "not ended")
      const lease = observe({
        status: { "linked.own": words.links(undefined) },
        rows: { a: waitingRows },
        facts: { "held.storage": 0, "after.storage": 1 },
      })
      expectPass("K-H-CHECK-2", lease)
      expectFail("K-H-CHECK-2", withFacts(lease, { "held.storage": 1 }), "did not store")
    }),
)

routes.live(
  "K-H-WAITING over K's real end and restore at B: withdrawn, then quiet; or restored and admitted at once; each confusable fails",
  () =>
    Effect.gen(function* () {
      const made = yield* home
      const waitingHere = Effect.gen(function* () {
        yield* reset(made)
        yield* scope(made.base)
        yield* peerRow(made.base, { id: M, kind: "message", recipient: LOCAL2, admitted: "pending" })
        yield* receipt(made.base, { id: M, kind: "message", decision: "accepted" })
      })
      const since = (rows: KRows) => rows.scopes.find((row) => row.peer_service === PEER)!.since!
      // One window on each process's two clocks, with no step unless the controller's wall says otherwise.
      const window = (mark: string, at: number, wall = 15_000) => ({
        [`${mark}.at`]: at,
        [`${mark}.mono`]: 1_000_000,
        [`${mark}.end`]: at + wall,
        [`${mark}.end.mono`]: 1_015_000,
        [`${mark}.child.at`]: at + 3,
        [`${mark}.child.mono`]: 10_680,
        [`${mark}.child.end`]: at + 15_003,
        [`${mark}.child.end.mono`]: 25_680,
      })
      const metadata = { m: { id: M, kind: "message", service: PEER, delivery: "accepted" } }
      const on = words.links(undefined)
      const offLine = words.links({ type: "links-off", since: NOW, cause: "x" })

      // The retirement side: K's real end of the scope while the message waits.
      yield* waitingHere
      const before = yield* rowsNow(made)
      yield* endNow(made)
      const ended = yield* rowsNow(made)
      const end = since(ended)
      const endedRun = observe({
        rows: { b: ended },
        metadata,
        status: { "after.own": on },
        facts: {
          "a.service": PEER,
          "armed.reads": 2,
          "retirement.result": "retired",
          retiring: end - 2_400,
          retired: end - 1_900,
          "after.wakes": 1,
          "after.wakes.last": end + H2D_CHECK_MS - 30,
          "after.reads": 0,
          ...window("after", end + 300),
        },
      })
      expectPass("K-H-WAITING", endedRun)
      // The check never armed by the waiting message (the defect's shape): no read while it waited, or only one.
      for (const reads of [0, 1])
        expectFail("K-H-WAITING", withFacts(endedRun, { "armed.reads": reads }), "reread the scope with A each period")
      // The end learned late (at a next boot, say), or before A's retirement began.
      expectFail(
        "K-H-WAITING",
        withFacts(endedRun, { retiring: end - 9_000, retired: end - 8_500 }),
        "within one check period of A's retirement",
      )
      expectFail(
        "K-H-WAITING",
        withFacts(endedRun, { retiring: end + 100, retired: end + 600 }),
        "within one check period of A's retirement",
      )
      expectFail("K-H-WAITING", withRows(endedRun, { b: before }), '"relationship ended"')
      expectFail(
        "K-H-WAITING",
        withFacts(endedRun, { "after.wakes": 2, "after.wakes.last": end + 2 * H2D_CHECK_MS }),
        "B: at most one worker scan",
      )
      expectFail("K-H-WAITING", withStatus(endedRun, { "after.own": offLine }), "B's links went off during the window")
      expectInconclusive(
        "K-H-WAITING",
        withFacts(endedRun, window("after", end + 300, 13_400)),
        "wall clock stepped in the window, in the controller",
      )

      // The control: the message admitted at once (written through native's declaration), nothing waiting or open.
      yield* waitingHere
      yield* setRow(made, M, { admitted: "read" })
      const kept = yield* rowsNow(made)
      const keptRun = observe({
        rows: { b: kept },
        metadata,
        status: { "idle.own": on },
        facts: {
          "a.service": PEER,
          "retirement.result": "retired",
          retired: NOW,
          "idle.wakes": 0,
          "idle.reads": 0,
          ...window("idle", NOW + 200),
        },
      })
      expectPass("K-H-WAITING control", keptRun)
      // Arming on an admitted message (the over-wide predicate's shape): B reads in its window, and may end the scope.
      expectFail(
        "K-H-WAITING control",
        withFacts(keptRun, { "idle.reads": 1, "idle.reads.last": NOW + 4_000 }),
        "no validity read in that window",
      )
      yield* endNow(made)
      expectFail("K-H-WAITING control", withRows(keptRun, { b: yield* rowsNow(made) }), "still valid")
      expectFail("K-H-WAITING control", withRows(keptRun, { b: before }), "admitted at once")

      // The restored side: K's real restore of the held scope, then the admission (native's declaration here; the
      // worker's in the run).
      yield* waitingHere
      yield* setScope(made, { state: "held", since: NOW - 60_000, reason: { what: "held", hold: "fixture" } })
      const held = yield* rowsNow(made)
      expect(yield* made.lifetime.apply(PEER, CONTEXT, valid)).toBe("restored")
      yield* setRow(made, M, { admitted: "read" })
      const restoredRows = yield* rowsNow(made)
      const restoredAt = since(restoredRows)
      const heldLine = `- laptop:daily (${CONTEXT}): held`
      const restored = observe({
        rows: { b: restoredRows },
        metadata,
        status: { "b.held": heldLine, "b.held.again": heldLine },
        facts: {
          "a.service": PEER,
          "valid.at": restoredAt - 2_600,
          admits: 1,
          "admits.last": restoredAt + 35,
          ...window("resolved", restoredAt - 2_700),
        },
      })
      expectPass("K-H-WAITING restored", restored)
      // The restore's key cleared (the defect's shape): the message admitted only at the next check, a period later.
      expectFail(
        "K-H-WAITING restored",
        withFacts(restored, { "admits.last": restoredAt + H2D_CHECK_MS }),
        "in the restore's own scan",
      )
      expectPass("K-H-WAITING restored", withFacts(restored, { "admits.last": restoredAt + RESTORE_CYCLE_MS }))
      expectFail("K-H-WAITING restored", withFacts(restored, { admits: 0, "admits.last": null }), "one admission")
      expectFail("K-H-WAITING restored", withRows(restored, { b: held }), "valid again")
      expectFail(
        "K-H-WAITING restored",
        withFacts(restored, { "valid.at": restoredAt - 9_000 }),
        "within one check period of the clean record",
      )
      expectFail(
        "K-H-WAITING restored",
        withStatus(restored, { "b.held.again": `- laptop:daily (${CONTEXT}): valid` }),
        "b.held.again",
      )
      expectInconclusive(
        "K-H-WAITING restored",
        withFacts(restored, window("resolved", restoredAt - 2_700, 13_400)),
        "wall clock stepped in the window, in the controller",
      )

      // The plans: B's check runs at the period the verdicts assume, in every boot; each window spans two periods;
      // the restored side keeps N4a's order (A stopped before the signed write and never restarted).
      for (const name of ["K-H-WAITING", "K-H-WAITING control", "K-H-WAITING restored"] as const) {
        const plan = plans[name]
        const boots = [
          plan.setup.b?.boot,
          ...plan.steps.flatMap((step) => (step.step === "start" && step.home === "b" ? [step.boot] : [])),
        ]
        for (const boot of boots) expect(boot?.settings?.peer?.openCheckMs).toBe(H2D_CHECK_MS)
        for (const [at, step] of plan.steps.entries())
          if (step.step === "mark" && plan.steps[at + 1]?.step === "elapse")
            expect((plan.steps[at + 1] as { ms: number }).ms).toBeGreaterThanOrEqual(2 * H2D_CHECK_MS)
      }
      const order = plans["K-H-WAITING restored"].steps
      const stopA = order.findIndex((step) => step.step === "stop" && step.home === "a")
      const conflicts = order.flatMap((step, at) => (step.step === "conflict" ? [at] : []))
      expect(conflicts.length).toBe(2)
      expect(stopA >= 0 && stopA < conflicts[0]!).toBe(true)
      expect(order.some((step) => step.step === "start" && step.home === "a")).toBe(false)
    }),
)
