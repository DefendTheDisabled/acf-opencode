// ACF: CP-ocp-113 slice 5 (K 2.8.8, 2.8.3, 2.5, 4.2). K's worker: its work set in each state, the latch's wait
// (register, then recheck), the bounded retry of notice admission, expiry deadlines, the backstop, the final notice
// across a crash, expiry wording that names what held an item back, and the rollback inventory. One discriminating
// pair per condition, with mutants where it is subtle (the lead's test discipline). Synthetic IDs only.
import { expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import type { NetworkInput, SessionID } from "@opencode/core/acf/interlink/contract"
import type { TransportObservation } from "@opencode/core/acf/interlink/network/contract"
import { InterlinkPeerDispatch } from "@opencode/core/acf/interlink/peer/dispatch"
import { InterlinkPeerWorker } from "@opencode/core/acf/interlink/peer/worker"
import { SessionMessage } from "@opencode/core/session/message"
import {
  CONTEXT,
  HOST,
  InterlinkPeerScope,
  InterlinkPeerTables,
  PEER,
  notices,
  outbox,
  parts,
  peerRow,
  receipt,
  receiptOf,
  routes,
  rowOf,
  sampled,
  scope,
  session,
  valid,
  validityDouble,
} from "./harness"

const Out = InterlinkPeerTables.OutboxTable
const KEY = InterlinkPeerScope.scopeKey(PEER, CONTEXT)
const HOLDER = "ses_000000000000FixtureHold001" as SessionID
const identity = { agentID: "principal" } as unknown as AcfAgentIdentity.Info
const report = { type: "report" } as const
/** Real time for a forked fiber to reach its next wait; the worker's own clock may be a test clock. */
const tick = Effect.promise(() => Bun.sleep(30))
const unavailable = {
  type: "unavailable",
  failure: { cause: "identity", observation: "identity mismatch (fixture)", since: 1 },
} as unknown as NetworkInput["fact"]

type Made = Effect.Success<ReturnType<typeof parts>>

/** A stopped peer task (or an undeliverable peer message) owing its close report, with its accepted receipt. */
const owing = (made: Made, holder: SessionID, value: string, kind: "task" | "message" = "task") =>
  Effect.gen(function* () {
    yield* peerRow(made.base, {
      id: value,
      kind,
      recipient: holder,
      admitted: kind === "task" ? "read" : "undeliverable",
      state: kind === "task" ? "stopped" : null,
      owed: report,
    })
    yield* receipt(made.base, { id: value, kind, decision: "accepted", sessionID: holder })
  })

const closeReport = (made: Made, task: string) =>
  outbox(made.base).pipe(Effect.map((rows) => rows.filter((row) => row.task === task && row.notice_key === "close")))

let calls = 0
const write = (made: Made, caller: SessionID, kind: "task" | "message" = "task") =>
  Effect.gen(function* () {
    const written = yield* made.dispatch.enqueue({
      kind,
      caller,
      call: { message: SessionMessage.ID.create(), call: `call_worker_${++calls}` },
      service: PEER,
      host: HOST,
      context: CONTEXT as never,
      session: HOLDER,
      body:
        kind === "message"
          ? { kind: "message", payload: { type: "plain", text: "hello", delivery: "steer" } }
          : { kind: "task", payload: { text: "please do it", delivery: "queue" } },
      attestation: { sessionID: caller, projectID: "project-fixture", scope: "authorship" },
      identity,
      resources: ["principal"],
    })
    expect(written.type).toBe("written")
    return (written as { row: InterlinkPeerDispatch.OutRow }).row
  })
const set = (made: Made, id: string, values: Partial<typeof Out.$inferInsert>) =>
  made.base.db
    .update(Out)
    .set(values)
    .where(eq(Out.id, id as never))
    .run()
    .pipe(Effect.orDie)
const texts = (made: Made, caller: SessionID) =>
  notices(made.base, caller).pipe(
    Effect.map((rows) => rows.map((row) => (row.payload as { text: string } | null)?.text ?? "")),
  )

routes.live(
  "K-FI-NH8 pair (t2): links off, unproven identity parks every peer duty and the worker idles; with an active fact, its committed work runs in one pass and nothing is claimed",
  () =>
    Effect.gen(function* () {
      const holder = yield* session
      for (const side of ["unavailable", "active"] as const) {
        let delivered = 0
        const network = validityDouble(() => valid)
        const made = yield* parts("links-off", {
          validity: network.read,
          ...(side === "unavailable" ? { fact: unavailable } : {}),
          deliver: () =>
            Effect.sync((): TransportObservation => {
              delivered++
              return { type: "unknown", observation: "never expected (fixture)" }
            }),
        })
        // One database for both sides: the relationship's scope row is written once.
        if (side === "unavailable") yield* scope(made.base)
        yield* owing(made, holder, `msg_fixture_t2_report_${side}`)
        yield* peerRow(made.base, { id: `msg_fixture_t2_input_${side}`, kind: "message", recipient: holder })
        yield* peerRow(made.base, {
          id: `msg_fixture_t2_target_${side}`,
          kind: "task",
          recipient: holder,
          admitted: "pending",
        })
        yield* made.base.db
          .insert(InterlinkPeerTables.ReceiptTable)
          .values({
            peer_service: PEER,
            id: `msg_fixture_t2_cancel_${side}` as never,
            context: CONTEXT,
            kind: "cancel",
            digest: "sha-fixture-cancel",
            decision: "pending",
            target: `msg_fixture_t2_target_${side}` as never,
            epoch: 1,
            time_created: 1,
          })
          .run()
          .pipe(Effect.orDie)
        made.base.peer.rereads.add(KEY)
        const first = yield* made.worker.pass
        for (let i = 0; i < 20 && side === "active"; i++) {
          if ((yield* receiptOf(made.base, `msg_fixture_t2_cancel_${side}`))?.decision !== "pending") break
          yield* tick
        }
        const second = yield* made.worker.pass
        const input = yield* rowOf(made.base, `msg_fixture_t2_input_${side}`)
        const recorded = yield* closeReport(made, `msg_fixture_t2_report_${side}`)
        const cancel = yield* receiptOf(made.base, `msg_fixture_t2_cancel_${side}`)
        if (side === "unavailable") {
          // Parked work is not found work: no pass repeats, no N read, nothing written or admitted.
          expect(first).toEqual({ found: false })
          expect(second).toEqual({ found: false })
          expect(network.calls.reads).toBe(0)
          expect(input?.admitted).toBe("pending")
          expect(recorded).toEqual([])
          expect(cancel?.decision).toBe("pending")
        } else {
          expect(first.found).toBe(true)
          expect(second.found).toBe(false)
          expect(input?.admitted).toBe("admitted")
          expect(recorded.map((row) => row.delivery)).toEqual(["owed"])
          expect(cancel?.decision).toBe("accepted")
          expect((yield* rowOf(made.base, `msg_fixture_t2_target_${side}`))?.state).toBe("cancelled")
          expect(network.calls.released).toBe(network.calls.reads)
        }
        expect(delivered).toBe(0)
      }
    }),
)

routes.live(
  "K-FI-NH8 (q), (s), (s2): one pass per marked commit, then sleep; a commit and bump between the scan and the waiter's registration is never lost",
  () =>
    Effect.gen(function* () {
      const holder = yield* session
      let scans = 0
      let between: Effect.Effect<void> | undefined
      const made = yield* parts("classified", {
        validity: validityDouble(() => valid).read,
        cut: (name) =>
          name !== "k.worker.after-scan"
            ? Effect.void
            : Effect.suspend(() => {
                scans++
                const run = between
                between = undefined
                return run ?? Effect.void
              }),
      })
      yield* scope(made.base)
      yield* sampled(made.base)
      for (const value of ["msg_fixture_q_message", "msg_fixture_s2_message"]) {
        yield* peerRow(made.base, { id: value, kind: "message", recipient: holder, admitted: "admitted" })
        yield* receipt(made.base, { id: value, kind: "message", decision: "accepted", sessionID: holder })
      }
      const fiber = yield* made.worker.start
      yield* tick
      expect(scans).toBe(1)
      // (q): a marker-only commit (a message made undeliverable) wakes it once; it writes the report and sleeps.
      yield* made.rowPart.undeliverable("msg_fixture_q_message" as never, "deleted")
      yield* tick
      expect((yield* closeReport(made, "msg_fixture_q_message")).length).toBe(1)
      const settled = scans
      yield* tick
      expect(scans).toBe(settled)
      // (s), (s2): the next commit lands after a scan and before the waiter registers; only the recheck sees it.
      between = made.rowPart.undeliverable("msg_fixture_s2_message" as never, "deleted").pipe(Effect.asVoid)
      made.base.peer.latch.bump()
      yield* tick
      yield* tick
      expect((yield* closeReport(made, "msg_fixture_s2_message")).length).toBe(1)
      yield* Fiber.interrupt(fiber)
    }),
)

routes.live(
  "K-FI-NH8 (q2) worker half and (q5): Stop's real closure wakes the sleeping worker, whose pass finds the row; a bump from an interrupted transaction finds a mark that had no signal of its own",
  () =>
    Effect.gen(function* () {
      const holder = yield* session
      const made = yield* parts("classified", { validity: validityDouble(() => valid).read })
      yield* scope(made.base)
      yield* sampled(made.base)
      yield* peerRow(made.base, { id: "msg_fixture_q2_task", kind: "task", recipient: holder, admitted: "read" })
      yield* receipt(made.base, { id: "msg_fixture_q2_task", kind: "task", decision: "accepted", sessionID: holder })
      const fiber = yield* made.worker.start
      yield* tick
      const closure = yield* made.life.captureStop(holder)
      yield* closure!.commit
      yield* tick
      expect((yield* closeReport(made, "msg_fixture_q2_task")).map((row) => row.delivery)).toEqual(["owed"])
      // (q5): a mark committed with no signal (written outside `atomically`), then an interrupted marked transaction.
      yield* owing(made, holder, "msg_fixture_q5_task")
      yield* tick
      expect(yield* closeReport(made, "msg_fixture_q5_task")).toEqual([])
      const interrupted = yield* made.base
        .atomically(InterlinkPeerScope.mark.pipe(Effect.andThen(Effect.interrupt)))
        .pipe(Effect.exit)
      expect(interrupted._tag).toBe("Failure")
      yield* tick
      expect((yield* closeReport(made, "msg_fixture_q5_task")).length).toBe(1)
      yield* Fiber.interrupt(fiber)
    }),
)

routes.live(
  "K-FI-NH8 (r) and (r2): a notice whose admission failed is retried at 1, 5 and 30 seconds, then every 5 minutes, never each pass, and admitted once",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.now())
      const caller = yield* session
      const made = yield* parts("links-off", { validity: validityDouble(() => valid).read })
      for (const side of ["recovers", "keeps failing"] as const) {
        let attempts = 0
        const failing = {
          ...made.rowPart,
          admitAll: ((decided: Parameters<typeof made.rowPart.admitAll>[0]) =>
            Effect.suspend(() => {
              attempts++
              return side === "recovers" && attempts > 1
                ? made.rowPart.admitAll(decided)
                : Effect.die(new Error("admission failed (fixture)"))
            })) as typeof made.rowPart.admitAll,
        }
        const worker = yield* InterlinkPeerWorker.make(
          made.base,
          failing,
          made.dispatch,
          made.sendPart.outbox,
          made.reconcile,
          made.receivePart,
          made.lifetime,
        )
        const told = yield* made.base.atomically(
          made.rowPart.tellOnce({
            kind: "delivery",
            recipient: caller,
            task: `msg_fixture_r_${side.replace(" ", "_")}` as never,
            text: "fixture notice",
            passive: true,
          }),
        )
        made.base.peer.noticeRetry.set(told!.id, caller)
        const at = (seconds: number) =>
          Effect.gen(function* () {
            yield* TestClock.adjust(`${seconds} seconds`)
            yield* worker.pass
            return attempts
          })
        expect(yield* at(0)).toBe(1)
        expect(yield* at(0.9)).toBe(1)
        expect(yield* at(0.1)).toBe(2)
        if (side === "recovers") {
          expect(made.base.peer.noticeRetry.size).toBe(0)
          const row = (yield* notices(made.base, caller)).find((item) => item.id === told!.id)
          expect(row?.admitted).not.toBe("pending")
          expect(yield* at(600)).toBe(2)
          continue
        }
        expect(yield* at(4.9)).toBe(2)
        expect(yield* at(0.1)).toBe(3)
        expect(yield* at(29.9)).toBe(3)
        expect(yield* at(0.1)).toBe(4)
        expect(yield* at(299)).toBe(4)
        expect(yield* at(1)).toBe(5)
        expect(yield* at(300)).toBe(6)
        made.base.peer.noticeRetry.clear()
      }
    }).pipe(Effect.provide(TestClock.layer())),
)

routes.live(
  "K-FI-NH8 (t): an owed item's period ends with no producer active: the sleeping worker expires it at its deadline, not before",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.now())
      const caller = yield* session
      // Linked with no transport: the item is never claimed, so only its expiry deadline can wake the worker.
      const made = yield* parts("linked", { validity: validityDouble(() => valid).read })
      const item = yield* write(made, caller)
      const fiber = yield* made.worker.start
      yield* tick
      yield* TestClock.adjust("59 minutes")
      yield* tick
      expect((yield* made.dispatch.outRow(item.id))?.delivery).toBe("owed")
      yield* TestClock.adjust("1 minute")
      yield* tick
      expect((yield* made.dispatch.outRow(item.id))?.delivery).toBe("expired")
      expect((yield* texts(made, caller)).some((text) => text.includes("was not delivered"))).toBe(true)
      yield* Fiber.interrupt(fiber)
    }).pipe(Effect.provide(TestClock.layer())),
)

routes.live(
  "K-CTL-7 pair: the backstop marks an accepted start stopped before its notice, and never a start whose receipt was refused",
  () =>
    Effect.gen(function* () {
      const holder = yield* session
      const made = yield* parts("classified", { validity: validityDouble(() => valid).read })
      yield* scope(made.base)
      yield* sampled(made.base)
      for (const [value, decision] of [
        ["msg_fixture_ctl7_refused", "refused"],
        ["msg_fixture_ctl7_accepted", "accepted"],
      ] as const) {
        yield* peerRow(made.base, {
          id: value,
          kind: "task",
          recipient: holder,
          created: true,
          created_at: 1,
          admitted: decision === "accepted" ? "read" : "undeliverable",
          state: decision === "accepted" ? "stopped" : "closed",
          reason: decision === "accepted" ? null : "undeliverable",
        })
        yield* receipt(made.base, { id: value, kind: "start", decision, sessionID: holder })
      }
      expect(yield* made.sendPart.outbox.backstop()).toBe(1)
      expect((yield* rowOf(made.base, "msg_fixture_ctl7_refused"))?.owed).toBeNull()
      expect((yield* made.worker.pass).found).toBe(true)
      expect((yield* closeReport(made, "msg_fixture_ctl7_accepted")).length).toBe(1)
      expect(yield* closeReport(made, "msg_fixture_ctl7_refused")).toEqual([])
      expect(yield* made.sendPart.outbox.backstop()).toBe(0)
    }),
)

routes.live(
  "K-FI-S19: a final state committed with its notice row, then a stop before the admission (a) or after it (b): exactly one notice after restart",
  () =>
    Effect.gen(function* () {
      const caller = yield* session
      const made = yield* parts("linked", {
        validity: validityDouble(() => valid).read,
        deliver: () =>
          Effect.succeed<TransportObservation>({
            type: "decided",
            decision: {
              type: "refused",
              reason: "not here (fixture)",
              decidedBy: { serviceID: PEER, component: "interlink" },
              revisit: "ask again (fixture)",
            } as never,
          }),
      })
      // The admission after the commit dies, as a crash between them would leave it.
      const crashing = yield* InterlinkPeerDispatch.make(
        made.base,
        { ...made.rowPart, admitAll: (() => Effect.die(new Error("stopped (fixture)"))) as never },
        made.gatePart.limits,
      )
      const item = yield* write(made, caller)
      yield* crashing.attempt(PEER, CONTEXT)
      expect((yield* made.dispatch.outRow(item.id))?.delivery).toBe("refused")
      const pending = (yield* notices(made.base, caller)).filter((row) => row.task === item.id)
      expect(pending.map((row) => row.admitted)).toEqual(["pending"])
      // (a): the restarted service's stage admits the pending row; (b): a second stage admits nothing more.
      yield* made.life.stage(new Set(), Date.now() + 1)
      yield* made.life.stage(new Set(), Date.now() + 1)
      const after = (yield* notices(made.base, caller)).filter((row) => row.task === item.id)
      expect(after.length).toBe(1)
      expect(after[0]!.admitted).not.toBe("pending")
    }),
)

routes.live(
  "K-FI-NH10 pair (D) and K-FI-RK8's expiry: links off, an owed item expires 'not delivered' with the cause; an uncertain one never says 'not delivered'; on a hold, the notice names the hold",
  () =>
    Effect.gen(function* () {
      const caller = yield* session
      const made = yield* parts("linked", { validity: validityDouble(() => valid).read })
      const owed = yield* write(made, caller)
      const uncertain = yield* write(made, caller, "message")
      yield* set(made, uncertain.id, { delivery: "uncertain", first_sent_at: Date.now() - 60_000 })
      made.base.peer.readiness = "links-off"
      made.base.peer.failed = { step: "publication", cause: "the address could not be published", since: 1 }
      // This process started long before: a period that ended a millisecond ago never gets the restart grace.
      made.base.peer.startedAt = 0
      for (const id of [owed.id, uncertain.id]) yield* set(made, id, { expires_at: Date.now() - 1 })
      expect(yield* made.dispatch.expire()).toBe(2)
      const told = yield* texts(made, caller)
      const of = (id: string) => told.find((text) => text.includes(id))!
      expect(of(owed.id)).toContain("was not delivered")
      expect(of(owed.id)).toContain("the address could not be published")
      expect(of(uncertain.id)).toContain("the address could not be published")
      expect(of(uncertain.id)).not.toContain("not delivered")
      // RK8: on a hold the expiring item's notice names the hold, and no relationship ends.
      const held = yield* parts("linked", { validity: validityDouble(() => valid).read })
      const item = yield* write(held, caller)
      yield* held.base.db.update(InterlinkPeerTables.ScopeTable).set({ state: "held" }).run().pipe(Effect.orDie)
      held.base.peer.startedAt = 0
      yield* set(held, item.id, { expires_at: Date.now() - 1 })
      expect(yield* held.dispatch.expire()).toBe(1)
      expect((yield* texts(held, caller)).find((text) => text.includes(item.id))).toContain("on hold since")
      expect((yield* held.base.db.select().from(InterlinkPeerTables.ScopeTable).get().pipe(Effect.orDie))?.state).toBe(
        "held",
      )
    }),
)

routes.live(
  "K-FI-RK8 pair: during a hold a Stop's report commits at once and nothing is claimed; once the scope is valid again, the worker sends it",
  () =>
    Effect.gen(function* () {
      const holder = yield* session
      const sent: string[] = []
      const made = yield* parts("linked", {
        validity: validityDouble(() => valid).read,
        deliver: (_context, _target, frozen) =>
          Effect.sync((): TransportObservation => {
            sent.push((frozen.item as { kind: string }).kind)
            return { type: "decided", decision: { type: "accepted", result: {} } as never }
          }),
      })
      yield* scope(made.base, { state: "held" })
      yield* sampled(made.base)
      yield* peerRow(made.base, { id: "msg_fixture_rk8_task", kind: "task", recipient: holder, admitted: "read" })
      yield* receipt(made.base, { id: "msg_fixture_rk8_task", kind: "task", decision: "accepted", sessionID: holder })
      const closure = yield* made.life.captureStop(holder)
      yield* closure!.commit
      yield* made.worker.pass
      expect((yield* closeReport(made, "msg_fixture_rk8_task")).map((row) => row.delivery)).toEqual(["owed"])
      expect(sent).toEqual([])
      yield* made.base.db.update(InterlinkPeerTables.ScopeTable).set({ state: "valid" }).run().pipe(Effect.orDie)
      yield* made.worker.pass
      expect(sent).toEqual(["notice"])
      expect((yield* closeReport(made, "msg_fixture_rk8_task")).map((row) => row.delivery)).toEqual(["accepted"])
    }),
)

routes.live(
  "K-FI-S82: the rollback inventory lists every non-final item by kind with its delivery and claim, every pending receipt and every scope not plainly valid",
  () =>
    Effect.gen(function* () {
      const caller = yield* session
      const made = yield* parts("linked", { validity: validityDouble(() => valid).read })
      const task = yield* write(made, caller)
      const message = yield* write(made, caller, "message")
      yield* set(made, message.id, { delivery: "uncertain", in_flight: 3 })
      yield* receipt(made.base, { id: "msg_fixture_s82_start", kind: "start", decision: "pending" })
      yield* made.base.db.update(InterlinkPeerTables.ScopeTable).set({ state: "held" }).run().pipe(Effect.orDie)
      const listed = yield* made.worker.inventory
      expect(listed.items.map((row) => [row.id, row.kind, row.delivery, row.claim])).toEqual(
        expect.arrayContaining([
          [task.id, "task", "owed", null],
          [message.id, "message", "uncertain", 3],
        ]),
      )
      expect(listed.receipts.map((row) => [row.id, row.kind])).toEqual([["msg_fixture_s82_start", "start"]])
      expect(listed.scopes.map((row) => row.state)).toEqual(["held"])
    }),
)

routes.live(
  "local revision 8.4 pair: a read that fails verification marks its scope unverified from the first such read; plain contention does not; the next read that is not busy clears it",
  () =>
    Effect.gen(function* () {
      let answer: "contention" | "failure" | "valid" = "contention"
      const valids = validityDouble(() => valid)
      const read: NonNullable<NetworkInput["validity"]> = (service, context) =>
        answer === "valid"
          ? valids.read(service, context)
          : Effect.succeed({
              type: "busy",
              observation: "The current local admission could not be verified",
              ...(answer === "failure"
                ? {
                    failure: {
                      cause: "home-mismatch",
                      observation: "The actual home folders no longer match their binding",
                    },
                  }
                : {}),
            } as const)
      const made = yield* parts("linked", { validity: read, peer: { rereadSteps: [0], rereadEveryMs: 0 } })
      yield* scope(made.base)
      made.base.peer.rereads.add(KEY)
      // Contention: retried, and nothing recorded.
      yield* made.worker.pass
      expect(made.base.peer.unverified.has(KEY)).toBe(false)
      expect(made.base.peer.rereads.has(KEY)).toBe(true)
      // A failure: recorded from its first read, with N's safe observation; a later failure keeps the first time.
      answer = "failure"
      yield* made.worker.pass
      const first = made.base.peer.unverified.get(KEY)
      expect(first?.observation).toBe("The actual home folders no longer match their binding")
      yield* tick
      yield* made.worker.pass
      expect(made.base.peer.unverified.get(KEY)?.since).toBe(first?.since)
      // Contention after a failure leaves it; the next read that is not busy clears it.
      answer = "contention"
      yield* made.worker.pass
      expect(made.base.peer.unverified.get(KEY)?.since).toBe(first?.since)
      answer = "valid"
      yield* made.worker.pass
      expect(made.base.peer.unverified.has(KEY)).toBe(false)
    }),
)
