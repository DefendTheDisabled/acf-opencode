// ACF: CP-ocp-113 slice 6 (K 2.4a, 3.8, 2.8.5's input step). A relationship's lifetime: a validity read applied
// through the fence, the end handler (the fence, then the durable sweep, at both roles), and revival as a new
// lifetime. One discriminating pair per condition, with mutants where it is subtle (the lead's test discipline).
// Synthetic IDs only.
import { expect } from "bun:test"
import { eq, sql } from "drizzle-orm"
import { Effect, Exit } from "effect"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import type { SessionID } from "@opencode/core/acf/interlink/contract"
import type { EndEvidence, TransportObservation, Validity } from "@opencode/core/acf/interlink/network/contract"
import type { InterlinkPeerDispatch } from "@opencode/core/acf/interlink/peer/dispatch"
import { InterlinkPeerMerge } from "@opencode/core/acf/interlink/peer/merge"
import { InterlinkPeerRecords } from "@opencode/core/acf/interlink/peer/records"
import { SessionMessage } from "@opencode/core/session/message"
import {
  CONTEXT,
  HOST,
  InterlinkPeerScope,
  InterlinkPeerTables,
  PEER,
  nativeInput,
  notices,
  outbox,
  parts,
  peerMetadata,
  peerRow,
  receipt,
  routes,
  rowOf,
  scope,
  session,
  valid,
  validityDouble,
} from "./harness"

const Out = InterlinkPeerTables.OutboxTable
const Scopes = InterlinkPeerTables.ScopeTable
const KEY = InterlinkPeerScope.scopeKey(PEER, CONTEXT)
const identity = { agentID: "principal" } as unknown as AcfAgentIdentity.Info
const NEXT: Validity = { type: "valid", admission: "admission-peer-fixture-2", ownAdmission: "admission-own-fixture" }

type Made = Effect.Success<ReturnType<typeof parts>>

const evidence = (admissions: readonly string[], peerDecided: boolean) =>
  ({
    contextID: CONTEXT,
    affectedAdmissionIDs: admissions,
    endRecordIDs: ["record-fixture-end"],
    decidedBy: { hostID: HOST, keyRole: "enroll", operation: "revoke" },
    peerDecided,
    observedAt: new Date(0).toISOString(),
  }) as unknown as EndEvidence
const ended = (admissions: readonly string[], peerDecided = false): Validity => ({
  type: "ended",
  stable: true,
  evidence: evidence(admissions, peerDecided),
})

const scopeRow = (made: Made) => InterlinkPeerScope.scopeOf(made.base.db, PEER, CONTEXT)
const texts = (made: Made, recipient: SessionID) =>
  notices(made.base, recipient).pipe(
    Effect.map((rows) => rows.map((row) => (row.payload as { text: string } | null)?.text ?? "")),
  )

/** At B: an open read task, an accepted message whose admission never began, and one admitted with its own entry. */
const holding = (made: Made, holder: SessionID, tag: string) =>
  Effect.gen(function* () {
    const ids = { task: `msg_fixture_${tag}_task`, idle: `msg_fixture_${tag}_idle`, kept: `msg_fixture_${tag}_kept` }
    yield* peerRow(made.base, { id: ids.task, kind: "task", recipient: holder, admitted: "read" })
    yield* peerRow(made.base, { id: ids.idle, kind: "message", recipient: holder, admitted: "pending" })
    yield* nativeInput(holder, ids.kept, "synthetic", peerMetadata("message", undefined))
    yield* peerRow(made.base, { id: ids.kept, kind: "message", recipient: holder, admitted: "admitted" })
    for (const [value, kind] of [
      [ids.task, "task"],
      [ids.idle, "message"],
      [ids.kept, "message"],
    ] as const)
      yield* receipt(made.base, { id: value, kind, decision: "accepted", sessionID: holder })
    return ids
  })

let calls = 0
/** At A: an outbox item to the peer, written through the dispatch. */
const write = (made: Made, caller: SessionID, kind: "task" | "message" = "task") =>
  Effect.gen(function* () {
    const written = yield* made.dispatch.enqueue({
      kind,
      caller,
      call: { message: SessionMessage.ID.create(), call: `call_life_${++calls}` },
      service: PEER,
      host: HOST,
      context: CONTEXT as never,
      session: "ses_000000000000FixtureHold001" as SessionID,
      body:
        kind === "message"
          ? { kind: "message", payload: { type: "plain", text: "hello", delivery: "steer" } }
          : { kind: "task", payload: { text: "please do it", delivery: "queue" } },
      attestation: { sessionID: caller, projectID: "project-fixture", scope: "authorship" },
      identity,
      resources: ["principal"],
    })
    return (written as { row: InterlinkPeerDispatch.OutRow }).row
  })
const set = (made: Made, id: string, values: Partial<typeof Out.$inferInsert>) =>
  made.base.db
    .update(Out)
    .set(values)
    .where(eq(Out.id, id as never))
    .run()
    .pipe(Effect.orDie)
const outRow = (made: Made, id: string) => made.dispatch.outRow(id)

/** K 3.8 at B, by the end's cause: the sweep's dispositions are the same; the report and the notice follow it. */
const sweptAtB = (cause: "other" | "peer") =>
  Effect.gen(function* () {
    const holder = yield* session
    const made = yield* parts("classified", { validity: validityDouble(() => valid).read })
    yield* scope(made.base)
    const ids = yield* holding(made, holder, cause)
    // An end N reports, naming the current pair; the evidence decides the cause.
    expect(yield* made.lifetime.apply(PEER, CONTEXT, ended(["admission-peer-fixture"], cause === "peer"))).toBe("ended")
    const fence = (yield* scopeRow(made))!
    expect({ state: fence.state, cause: fence.end_cause, swept: fence.swept }).toEqual({
      state: "ended",
      cause,
      swept: true,
    })
    const task = (yield* rowOf(made.base, ids.task))!
    expect({ state: task.state, reason: task.reason }).toEqual({
      state: "cancelled",
      reason: InterlinkPeerScope.RELATIONSHIP_ENDED,
    })
    expect((yield* rowOf(made.base, ids.idle))?.admitted).toBe("withdrawn")
    const kept = (yield* rowOf(made.base, ids.kept))!
    expect({ admitted: kept.admitted, payload: kept.payload }).toEqual({ admitted: "admitted", payload: null })
    const told = yield* texts(made, holder)
    const reports = (yield* outbox(made.base)).filter((row) => row.task === ids.task && row.notice_key === "close")
    return { told, reports }
  })

routes.live(
  "K-FI-END-SENDER-OPEN pair at B (K 3.8, 2.8.5): an `other` end cancels the open task, withdraws an input whose admission never began, keeps an admitted own input with its copy cleared, and records one never-sent report",
  () =>
    Effect.gen(function* () {
      const { told, reports } = yield* sweptAtB("other")
      expect(reports.map((row) => row.delivery)).toEqual(["ended"])
      expect(told.some((text) => text.includes("could not be told from here"))).toBe(true)
    }),
)

routes.live(
  "K-FI-END-SENDER-OPEN pair, the confusable side: the peer's own end records no report and says it left",
  () =>
    Effect.gen(function* () {
      const { told, reports } = yield* sweptAtB("peer")
      expect(reports).toEqual([])
      expect(told.some((text) => text.includes("left at"))).toBe(true)
      expect(told.some((text) => text.includes("could not be told"))).toBe(false)
    }),
)

routes.live(
  "K 3.8 at A: owed and uncertain items end with their notices, an accepted open task's view closes, and a claim in flight keeps the scope unswept until its own observation",
  () =>
    Effect.gen(function* () {
      const caller = yield* session
      const made = yield* parts("linked", { validity: validityDouble(() => valid).read })
      const owed = yield* write(made, caller)
      const uncertain = yield* write(made, caller, "message")
      yield* set(made, uncertain.id, { delivery: "uncertain" })
      const running = yield* write(made, caller)
      yield* set(made, running.id, { delivery: "accepted", admission: "accepted" })
      const claimed = yield* write(made, caller)
      yield* set(made, claimed.id, { in_flight: 1, in_flight_at: 1 })
      expect(yield* made.lifetime.end(PEER, CONTEXT, "other", { what: "fixture" })).toBe(false)
      expect((yield* outRow(made, owed.id))?.delivery).toBe("ended")
      expect((yield* outRow(made, uncertain.id))?.delivery).toBe("ended")
      const view = (yield* outRow(made, running.id))!
      expect({ delivery: view.delivery, local: view.task_local }).toEqual({
        delivery: "accepted",
        local: "relationship-ended",
      })
      expect((yield* outRow(made, claimed.id))?.delivery).toBe("owed")
      const told = yield* texts(made, caller)
      expect(told.find((text) => text.includes(owed.id))).toContain("is closed here")
      expect(told.find((text) => text.includes(uncertain.id))).toContain("may have reached")
      expect((yield* scopeRow(made))?.swept).toBe(false)
      // The claim resolves by its own observation; the sweep then finishes.
      yield* set(made, claimed.id, { in_flight: null, in_flight_at: null, delivery: "uncertain" })
      expect(yield* made.lifetime.sweep(PEER, CONTEXT)).toBe(true)
      expect((yield* outRow(made, claimed.id))?.delivery).toBe("ended")
    }),
)

routes.live(
  "K-FI-OLD-END and K-FI-M5b pair: an end naming an earlier admission changes nothing current, one naming the current pair ends it, and one without admission IDs only asks for a reread",
  () =>
    Effect.gen(function* () {
      const holder = yield* session
      const made = yield* parts("classified", { validity: validityDouble(() => valid).read })
      yield* scope(made.base)
      yield* peerRow(made.base, { id: "msg_fixture_old_end_task", kind: "task", recipient: holder, admitted: "read" })
      expect(yield* made.lifetime.apply(PEER, CONTEXT, ended(["admission-peer-fixture-0"]))).toBe("earlier")
      expect(yield* made.lifetime.apply(PEER, CONTEXT, ended([]))).toBe("reread")
      expect(made.base.peer.rereads.has(KEY)).toBe(true)
      expect((yield* scopeRow(made))?.state).toBe("valid")
      expect((yield* rowOf(made.base, "msg_fixture_old_end_task"))?.state).toBe("open")
      expect(yield* made.lifetime.apply(PEER, CONTEXT, ended(["admission-own-fixture"]))).toBe("ended")
      expect((yield* rowOf(made.base, "msg_fixture_old_end_task"))?.state).toBe("cancelled")
    }),
)

/** Clears K's tables and native's rows, so one test can run both orders on one database. */
const reset = (made: Made) =>
  Effect.gen(function* () {
    for (const table of [Scopes, InterlinkPeerTables.ReceiptTable, Out, InterlinkPeerTables.PeerInterlinkTable])
      yield* made.base.db.delete(table).run().pipe(Effect.orDie)
    made.base.peer.samples.clear()
    made.base.peer.rereads.clear()
  })

/**
 * The changed pair in one order: the replaced grant (a validity read) or the end evidence first. Every end N makes
 * in 1a reports `peerDecided: false` (N-02 `ended()`; N 16.3, "same-host signing alone does not prove it"), so the
 * evidence here is N's 1a form.
 */
const changed = (order: "pointer-first" | "evidence-first") =>
  Effect.gen(function* () {
    const holder = yield* session
    const made = yield* parts("classified", { validity: validityDouble(() => valid).read })
    yield* reset(made)
    yield* scope(made.base)
    const task = `msg_fixture_${order}`
    yield* peerRow(made.base, { id: task, kind: "task", recipient: holder, admitted: "read" })
    yield* receipt(made.base, { id: task, kind: "task", decision: "accepted", sessionID: holder })
    if (order === "pointer-first") {
      expect(yield* made.lifetime.apply(PEER, CONTEXT, NEXT)).toBe("revived")
      expect(yield* made.lifetime.apply(PEER, CONTEXT, ended(["admission-peer-fixture"]))).toBe("earlier")
    } else {
      expect(yield* made.lifetime.apply(PEER, CONTEXT, ended(["admission-peer-fixture"]))).toBe("ended")
      expect(yield* made.lifetime.apply(PEER, CONTEXT, NEXT)).toBe("revived")
    }
    const now = (yield* scopeRow(made))!
    const row = (yield* rowOf(made.base, task))!
    const told = yield* texts(made, holder)
    return {
      scope: { state: now.state, epoch: now.epoch, admission: now.admission, own: now.own_admission },
      row: { state: row.state, reason: row.reason, epoch: row.peer_epoch },
      sampled: made.base.peer.samples.get(KEY)?.epoch,
      // The end's cause, as its records show it: `other` records one never-sent report and says "could not be told".
      reports: (yield* outbox(made.base))
        .filter((item) => item.task === task && item.notice_key === "close")
        .map((item) => item.delivery),
      notice: told.filter((text) => text.includes(task)).map((text) => text.replaceAll(task, "<task>")),
    }
  })

routes.live(
  "K-FI-END-OLD-VS-NEW pair (the changed pair): lifetimes, epochs, closed rows, revival, the end's cause and the holder's notice converge whichever arrives first",
  () =>
    Effect.gen(function* () {
      const pointer = yield* changed("pointer-first")
      const evidence = yield* changed("evidence-first")
      for (const side of [pointer, evidence]) {
        expect(side.scope).toEqual({
          state: "valid",
          epoch: 2,
          admission: "admission-peer-fixture-2",
          own: "admission-own-fixture",
        })
        expect(side.row).toEqual({ state: "cancelled", reason: InterlinkPeerScope.RELATIONSHIP_ENDED, epoch: 1 })
        expect(side.sampled).toBe(2)
        expect(side.reports).toEqual(["ended"])
        expect(side.notice.some((text) => text.includes("could not be told from here"))).toBe(true)
      }
      expect(pointer.notice).toEqual(evidence.notice)
    }),
)

routes.live(
  "a hold, then a restore (K 2.4a, 3.8; the worker's reread applies it): held never ends anything, and the restore re-drives through the reread",
  () =>
    Effect.gen(function* () {
      const holder = yield* session
      let answer: Validity = {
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
      const made = yield* parts("classified", { validity: validityDouble(() => answer).read })
      yield* scope(made.base)
      yield* peerRow(made.base, { id: "msg_fixture_hold_task", kind: "task", recipient: holder, admitted: "read" })
      made.base.peer.rereads.add(KEY)
      yield* made.worker.pass
      expect((yield* scopeRow(made))?.state).toBe("held")
      expect((yield* rowOf(made.base, "msg_fixture_hold_task"))?.state).toBe("open")
      answer = valid
      expect(yield* made.lifetime.apply(PEER, CONTEXT, valid)).toBe("restored")
      expect((yield* scopeRow(made))?.state).toBe("valid")
      expect(made.base.peer.rereads.has(KEY)).toBe(true)
    }),
)

routes.live("revival waits for the sweep, and the pair that ended never revives (K 2.4a)", () =>
  Effect.gen(function* () {
    const made = yield* parts("linked", { validity: validityDouble(() => valid).read })
    // Unswept: an outbox item with a claim in flight keeps the sweep from finishing.
    const caller = yield* session
    const item = yield* write(made, caller)
    made.base.peer.readiness = "classified"
    yield* set(made, item.id, { in_flight: 1, in_flight_at: 1 })
    yield* made.base.db
      .update(Scopes)
      .set({ state: "ended", end_cause: "other", swept: false })
      .run()
      .pipe(Effect.orDie)
    expect(yield* made.lifetime.apply(PEER, CONTEXT, NEXT)).toBe("ended")
    expect((yield* scopeRow(made))?.epoch).toBe(1)
    yield* set(made, item.id, { in_flight: null, in_flight_at: null })
    expect(yield* made.lifetime.apply(PEER, CONTEXT, valid)).toBe("ended")
    expect((yield* scopeRow(made))?.swept).toBe(true)
    expect((yield* scopeRow(made))?.state).toBe("ended")
    expect(yield* made.lifetime.apply(PEER, CONTEXT, NEXT)).toBe("revived")
  }),
)

/**
 * K-T-ENDNOTICE (slice 8, F10; CP-ocp-115 run `win-h-nh10-exposed-03`): an uncertain task expired, its view still
 * open, and its caller told its return "can still reach you while the relationship lasts" (K 4.2). The relationship's
 * end then owes that caller a notice of its own, whatever notice the row already had.
 */
const expiredOpen = (cause: "copy" | "other") =>
  Effect.gen(function* () {
    const caller = yield* session
    const made = yield* parts("linked", { validity: validityDouble(() => valid).read })
    const row = yield* write(made, caller)
    yield* set(made, row.id, { delivery: "uncertain", attempts: 1, first_sent_at: 1, expires_at: 1 })
    expect(yield* made.dispatch.expire()).toBe(1)
    const before = yield* texts(made, caller)
    expect(before).toHaveLength(1)
    expect(before[0]).toContain("can still reach you while the relationship lasts")
    expect((yield* outRow(made, row.id))?.task_state).toBe("open")
    // A second item of the same caller, still owed: a copy's one notice lists both.
    const owed = yield* write(made, caller)
    const done = yield* made.lifetime.end(PEER, CONTEXT, cause, { what: cause })
    expect(done).toBe(true)
    expect((yield* outRow(made, row.id))?.task_state).toBe("closed")
    expect((yield* outRow(made, owed.id))?.delivery).toBe("ended")
    const after = yield* texts(made, caller)
    // The sweep's dispositions run again, as a resumed sweep runs them: every row is final, so nothing is told again.
    yield* made.dispatch.endItems(PEER, CONTEXT, Date.now(), cause)
    return { row, owed, after, again: yield* texts(made, caller) }
  })

routes.live(
  "K-T-ENDNOTICE pair: a copy's one notice reaches the caller of a task whose expiry already told it, listing every item it closed; a resumed sweep tells nothing again",
  () =>
    Effect.gen(function* () {
      const { row, owed, after, again } = yield* expiredOpen("copy")
      expect(after).toHaveLength(2)
      expect(after[1]).toContain("This home is a copy of another")
      expect(after[1]).toContain(row.id)
      expect(after[1]).toContain(owed.id)
      expect(again).toEqual(after)
    }),
)

routes.live(
  "K-T-ENDNOTICE pair, another end: each item's end is told, the expired one's after its expiry's notice too; a resumed sweep tells nothing again",
  () =>
    Effect.gen(function* () {
      const { row, owed, after, again } = yield* expiredOpen("other")
      // The expiry's notice, then one end notice per item, the expired one's included.
      expect(after).toHaveLength(3)
      expect(after.slice(1).some((text) => text.includes(row.id))).toBe(true)
      expect(after.slice(1).some((text) => text.includes(owed.id))).toBe(true)
      expect(again).toEqual(after)
    }),
)

routes.live(
  "K-T-ENDNOTICE, a copy's one transaction (the re-review's finding 5): a failure writing the copy's notice rolls its dispositions back; the replay ends the rows and tells one notice listing them",
  () =>
    Effect.gen(function* () {
      const caller = yield* session
      const made = yield* parts("linked", { validity: validityDouble(() => valid).read })
      const first = yield* write(made, caller)
      const second = yield* write(made, caller)
      const db = made.base.db
      yield* db
        .run(
          sql.raw(
            "CREATE TEMP TRIGGER fixture_notice_fails BEFORE INSERT ON _acf_interlink WHEN NEW.kind = 'notice' BEGIN SELECT RAISE(ABORT, 'fixture: the notice cannot be written'); END",
          ),
        )
        .pipe(Effect.orDie)
      const failed = yield* Effect.exit(made.lifetime.end(PEER, CONTEXT, "copy", { what: "copy" }))
      expect(Exit.isFailure(failed)).toBe(true)
      // Rolled back with the notice: both rows still live and untold.
      for (const id of [first.id, second.id]) expect((yield* outRow(made, id))?.delivery).toBe("owed")
      expect(yield* texts(made, caller)).toHaveLength(0)
      yield* db.run(sql.raw("DROP TRIGGER fixture_notice_fails")).pipe(Effect.orDie)
      // The replay resumes the sweep: the rows end with the one notice listing them.
      expect(yield* made.lifetime.end(PEER, CONTEXT, "copy", { what: "copy" })).toBe(true)
      for (const id of [first.id, second.id]) expect((yield* outRow(made, id))?.delivery).toBe("ended")
      const told = yield* texts(made, caller)
      expect(told).toHaveLength(1)
      expect(told[0]).toContain(first.id)
      expect(told[0]).toContain(second.id)
    }),
)

/**
 * K-T-SWEEPCLAIM (slice 8, the cross-family re-review's item 3): the sweep's dispositions skip a row whose claim is in
 * flight. When that claim's answer commits after them, before the sweep's completion test, an accepted answer leaves
 * an open view. The completion test is the disposition's own predicate, so the scope stays unswept; the observation
 * asks for the scope's reread, which resumes the sweep, and the view closes with its notice. Here the answer commits
 * at `k.report.before-write`: the sweep's report for an inbound task it cancelled, between its dispositions and its test.
 */
const sweptWithClaim = (claim: boolean) =>
  Effect.gen(function* () {
    const caller = yield* session
    const holder = yield* session
    let during: Effect.Effect<void> | undefined
    const made = yield* parts("linked", {
      validity: validityDouble(() => valid).read,
      cut: (name) => {
        if (name !== "k.report.before-write" || during === undefined) return Effect.void
        const once = during
        during = undefined
        return once
      },
    })
    const inbound = `msg_fixture_sweep_${claim ? "claim" : "plain"}`
    yield* peerRow(made.base, { id: inbound, kind: "task", recipient: holder, admitted: "read" })
    yield* receipt(made.base, { id: inbound, kind: "task", decision: "accepted", sessionID: holder })
    const row = yield* write(made, caller)
    const accepted: TransportObservation = {
      type: "decided",
      decision: {
        type: "accepted",
        result: {
          kind: "task-input",
          sessionID: "ses_000000000000FixtureHold001",
          started: false,
          inputState: "admitted",
          activity: null,
          observedAt: new Date().toISOString(),
          taskState: { state: "open" },
        } as never,
      },
    }
    if (claim) {
      yield* set(made, row.id, { in_flight: 1, in_flight_at: Date.now(), attempts: 1, first_sent_at: Date.now() })
      during = made.dispatch.observe(row.id, 1, accepted).pipe(Effect.asVoid)
    }
    const done = yield* made.lifetime.end(PEER, CONTEXT, "other", { what: "other" })
    const about = () => texts(made, caller).pipe(Effect.map((all) => all.filter((text) => text.includes(row.id))))
    return { made, row, done, about }
  })

routes.live(
  "K-T-SWEEPCLAIM pair: a claim in flight across the sweep, answered accepted before its completion test, keeps the scope unswept; its observation resumes the sweep, which closes the view with its notice; with no claim the sweep is as before",
  () =>
    Effect.gen(function* () {
      const { made, row, done, about } = yield* sweptWithClaim(true)
      expect(done).toBe(false)
      expect((yield* scopeRow(made))?.swept).not.toBe(true)
      const open = (yield* outRow(made, row.id))!
      expect([open.delivery, open.task_state, open.in_flight]).toEqual(["accepted", "open", null])
      expect(yield* about()).toHaveLength(0)
      expect(made.base.peer.rereads.has(KEY)).toBe(true)
      // The worker's reread of the ended scope resumes its sweep.
      yield* made.worker.pass
      const closed = (yield* outRow(made, row.id))!
      expect([closed.task_state, closed.task_local]).toEqual(["closed", "relationship-ended"])
      expect(yield* about()).toHaveLength(1)
      expect((yield* scopeRow(made))?.swept).toBe(true)
    }),
)

/** A home with a task in flight to the peer and a one-shot action at `k.report.before-write` (K-T-SWEEPCLAIM). */
const claimInFlight = (read: () => Validity = () => valid) =>
  Effect.gen(function* () {
    const caller = yield* session
    const action: { during?: Effect.Effect<void> } = {}
    const made = yield* parts("linked", {
      validity: validityDouble(read).read,
      cut: (name) => {
        const once = action.during
        if (name !== "k.report.before-write" || once === undefined) return Effect.void
        action.during = undefined
        return once
      },
    })
    const row = yield* write(made, caller)
    yield* set(made, row.id, { in_flight: 1, in_flight_at: Date.now(), attempts: 1, first_sent_at: Date.now() })
    const about = () => texts(made, caller).pipe(Effect.map((all) => all.filter((text) => text.includes(row.id))))
    return { made, row, action, about }
  })
const observed = (type: "accepted" | "unknown"): TransportObservation =>
  type === "unknown"
    ? { type: "unknown", observation: "no answer (fixture)" }
    : {
        type: "decided",
        decision: {
          type: "accepted",
          result: {
            kind: "task-input",
            sessionID: "ses_000000000000FixtureHold001",
            started: false,
            inputState: "admitted",
            activity: null,
            observedAt: new Date().toISOString(),
            taskState: { state: "open" },
          } as never,
        },
      }

routes.live(
  "K-T-SWEEPCLAIM, the resumed sweep (the re-review's finding 1): a claim answered while the resumed sweep runs asks again, and that request is kept, not cleared after the sweep; the next scan closes the view",
  () =>
    Effect.gen(function* () {
      const { made, row, action, about } = yield* claimInFlight()
      // The end: the claim in flight keeps the scope unswept.
      expect(yield* made.lifetime.end(PEER, CONTEXT, "other", { what: "other" })).toBe(false)
      // An inbound task arrives in the ended lifetime's rows, so the resumed sweep writes a report: the claim's answer
      // lands there, after the resumed sweep's dispositions and before its completion test.
      const holder = yield* session
      yield* peerRow(made.base, { id: "msg_fixture_resumed_task", kind: "task", recipient: holder, admitted: "read" })
      yield* receipt(made.base, {
        id: "msg_fixture_resumed_task",
        kind: "task",
        decision: "accepted",
        sessionID: holder,
      })
      action.during = made.dispatch.observe(row.id, 1, observed("accepted")).pipe(Effect.asVoid)
      // A reread request, as the minute check makes for a scope with an open relationship.
      yield* InterlinkPeerScope.reread(made.base.peer, KEY)
      yield* made.worker.pass
      expect(action.during).toBeUndefined()
      const open = (yield* outRow(made, row.id))!
      expect([open.delivery, open.task_state, open.in_flight]).toEqual(["accepted", "open", null])
      expect((yield* scopeRow(made))?.swept).not.toBe(true)
      expect(made.base.peer.rereads.has(KEY)).toBe(true)
      yield* made.worker.pass
      expect((yield* outRow(made, row.id))?.task_state).toBe("closed")
      expect(yield* about()).toHaveLength(1)
      expect((yield* scopeRow(made))?.swept).toBe(true)
    }),
)

routes.live(
  "K-T-SWEEPCLAIM, an end the reread finds (the re-read's finding): a claim answered during the sweep the reread's own end starts asks again, and that request is kept; the next scan closes the view",
  () =>
    Effect.gen(function* () {
      let value: Validity = valid
      const { made, row, action, about } = yield* claimInFlight(() => value)
      // An open inbound task, so the end's sweep writes a report: the claim's answer lands there.
      const holder = yield* session
      yield* peerRow(made.base, { id: "msg_fixture_found_task", kind: "task", recipient: holder, admitted: "read" })
      yield* receipt(made.base, {
        id: "msg_fixture_found_task",
        kind: "task",
        decision: "accepted",
        sessionID: holder,
      })
      action.during = made.dispatch.observe(row.id, 1, observed("accepted")).pipe(Effect.asVoid)
      // N now reads the relationship ended; the minute check's reread finds it and ends the scope at once.
      value = ended(["admission-peer-fixture"])
      yield* InterlinkPeerScope.reread(made.base.peer, KEY)
      yield* made.worker.pass
      expect(action.during).toBeUndefined()
      expect((yield* scopeRow(made))?.state).toBe("ended")
      expect((yield* scopeRow(made))?.swept).not.toBe(true)
      const open = (yield* outRow(made, row.id))!
      expect([open.delivery, open.task_state, open.in_flight]).toEqual(["accepted", "open", null])
      expect(made.base.peer.rereads.has(KEY)).toBe(true)
      yield* made.worker.pass
      expect((yield* outRow(made, row.id))?.task_state).toBe("closed")
      expect(yield* about()).toHaveLength(1)
      expect((yield* scopeRow(made))?.swept).toBe(true)
    }),
)

routes.live(
  "K-T-SWEEPCLAIM, a return during the claim (the re-review's finding 3): a claim still in flight keeps the scope unswept though its view is settled; its later `unknown` keeps the acceptance the return proved, and the resumed sweep completes",
  () =>
    Effect.gen(function* () {
      const { made, row } = yield* claimInFlight()
      // The peer's return lands while the claim is in flight, as `receive` writes it: the merge's view, and the
      // acceptance it proves, the claim left to resolve by its own reply.
      const fresh = (yield* outRow(made, row.id))!
      const merged = InterlinkPeerMerge.merge(InterlinkPeerMerge.viewOf(fresh, made.dispatch.stamp), {
        kind: "return",
        at: made.dispatch.stamp(Date.now()),
        sessionID: "ses_000000000000FixtureHold001" as SessionID,
      })
      yield* InterlinkPeerRecords.setOut(made.base.db, row.id, {
        ...InterlinkPeerMerge.setOf(merged.view, fresh, Date.now()),
        delivery: "accepted",
      })
      const returned = (yield* outRow(made, row.id))!
      expect([returned.delivery, returned.task_state, returned.in_flight]).toEqual(["accepted", "returned", 1])
      // The end: nothing to dispose, but the claim in flight keeps the scope unswept.
      expect(yield* made.lifetime.end(PEER, CONTEXT, "other", { what: "other" })).toBe(false)
      expect((yield* scopeRow(made))?.swept).not.toBe(true)
      // The claim answers `unknown`: the acceptance stands, the request is made, and the resumed sweep completes.
      yield* made.dispatch.observe(row.id, 1, observed("unknown"))
      const after = (yield* outRow(made, row.id))!
      expect([after.delivery, after.task_state, after.in_flight]).toEqual(["accepted", "returned", null])
      expect(made.base.peer.rereads.has(KEY)).toBe(true)
      yield* made.worker.pass
      expect((yield* scopeRow(made))?.swept).toBe(true)
      expect((yield* outRow(made, row.id))?.delivery).toBe("accepted")
    }),
)

routes.live(
  "K-T-SWEEPCLAIM, a stray request (the re-review's finding 2's control): a request a rolled-back observation leaves resumes a sweep that changes nothing while the claim is still in flight, and is not repeated",
  () =>
    Effect.gen(function* () {
      const { made, row, about } = yield* claimInFlight()
      expect(yield* made.lifetime.end(PEER, CONTEXT, "other", { what: "other" })).toBe(false)
      // The observation's request is recorded inside its transaction; a rollback leaves it without the outcome.
      made.base.peer.rereads.add(KEY)
      yield* made.worker.pass
      const kept = (yield* outRow(made, row.id))!
      expect([kept.delivery, kept.in_flight]).toEqual(["owed", 1])
      expect((yield* scopeRow(made))?.swept).not.toBe(true)
      expect(made.base.peer.rereads.has(KEY)).toBe(false)
      expect(yield* about()).toHaveLength(0)
    }),
)

routes.live("K-T-SWEEPCLAIM control: with no claim in flight, the sweep disposes the row and sweeps at once", () =>
  Effect.gen(function* () {
    const { made, row, done, about } = yield* sweptWithClaim(false)
    expect(done).toBe(true)
    expect((yield* outRow(made, row.id))?.delivery).toBe("ended")
    expect(yield* about()).toHaveLength(1)
    expect((yield* scopeRow(made))?.swept).toBe(true)
    expect(made.base.peer.rereads.has(KEY)).toBe(false)
  }),
)
