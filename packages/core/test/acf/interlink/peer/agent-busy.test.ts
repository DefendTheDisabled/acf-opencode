// ACF: CP-ocp-113 slice 8 (the guard-fitness standard): K-T-AGENTBUSY. An agent's own call that writes an outbox item
// (a holder's return or citation, a send) reads N's validity once under its transaction. In 1a every home on this
// computer shares N's registry guard, and its one try reads busy while another home's ordinary peer work holds it for
// milliseconds; that is no failure the agent should see. Contention is now waited out for about 0.8 s before the
// agent is refused; a busy read that names a failure, and a home whose links are genuinely not ready, are refused at
// once. No transaction is open while it waits. Synthetic IDs only.
import { expect } from "bun:test"
import { Cause, Effect, Exit, Fiber } from "effect"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import type { NetworkSurface, SessionID } from "@opencode/core/acf/interlink/contract"
import { InterlinkNetworkCodec } from "@opencode/core/acf/interlink/network/codec"
import type { Busy } from "@opencode/core/acf/interlink/network/contract"
import type { InterlinkPeerDispatch } from "@opencode/core/acf/interlink/peer/dispatch"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import type { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import {
  CONTEXT,
  HOST,
  InterlinkPeerScope,
  PEER,
  id,
  outbox,
  parts,
  peerRow,
  receipt,
  routes,
  rowOf,
  sampled,
  scope,
  session,
  valid,
  validityDouble,
} from "./harness"

const WAITED = InterlinkPeerScope.AGENT_GUARD_WAITS_MS.reduce((sum, wait) => sum + wait, 0)
const TRIES = 1 + InterlinkPeerScope.AGENT_GUARD_WAITS_MS.length
const identity = { agentID: "principal" } as unknown as AcfAgentIdentity.Info

/** N's guard busy for the first `busy` reads, then valid; or busy for good. */
const contended = (busy: number) => {
  let left = busy
  return validityDouble(() => (left-- > 0 ? "busy" : valid))
}
/** A busy read that names a failure (N's `Busy.failure`, absent for contention). */
const failing = () => {
  const calls = { reads: 0 }
  const read: NetworkSurface["validity"] = () =>
    Effect.sync((): Busy => {
      calls.reads++
      return {
        type: "busy",
        observation: "The current local admission could not be verified",
        failure: { cause: "vault", observation: "The current local admission could not be verified" },
      }
    })
  return { read, calls }
}

const TASK = "msg_fixture_agent_busy_task"
const sender = (holder: Session.ID) => ({
  sessionID: holder,
  messageID: id("msg_fixture_agent_busy_call"),
  callID: "call_fixture_agent_busy",
  identity: {} as never,
})
/** B's holder of A's accepted task, returning it, with N's validity as given. */
const holding = (read: NetworkSurface["validity"], readiness: InterlinkPeerScope.Readiness = "linked") =>
  Effect.gen(function* () {
    const made = yield* parts(readiness, { validity: read })
    const holder = yield* session
    yield* scope(made.base)
    yield* sampled(made.base)
    yield* peerRow(made.base, { id: TASK, kind: "task", recipient: holder, admitted: "read" })
    yield* receipt(made.base, { id: TASK, kind: "task", decision: "accepted", sessionID: holder })
    const answer = made.sendPart.answer({ task: id(TASK), sender: sender(holder), prompt: "the answer (fixture)" })
    return { made, answer }
  })
const refusal = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "")

let calls = 0
const intent = (caller: SessionID): InterlinkPeerDispatch.Intent => ({
  kind: "task",
  caller,
  call: { message: SessionMessage.ID.create(), call: `call_agent_busy_${++calls}` },
  service: PEER,
  host: HOST,
  context: CONTEXT as never,
  session: "ses_000000000000FixtureHold001" as SessionID,
  body: { kind: "task", payload: { text: "please do it", delivery: "queue" } },
  attestation: { sessionID: caller, projectID: "project-fixture", scope: "authorship" },
  identity,
  resources: ["principal"],
})

routes.live("K-T-AGENTBUSY: the waits are bounded to about a second", () =>
  Effect.sync(() => {
    expect(WAITED).toBeLessThanOrEqual(1_000)
    expect(TRIES).toBeGreaterThan(2)
  }),
)

routes.live("K-T-AGENTBUSY: a holder's return while N's guard is busy for a moment is recorded, not refused", () =>
  Effect.gen(function* () {
    const read = contended(2)
    const { made, answer } = yield* holding(read.read)
    const exit = yield* Effect.exit(answer)
    expect(exit._tag).toBe("Success")
    expect((yield* rowOf(made.base, TASK))?.state).toBe("returned")
    expect((yield* outbox(made.base)).map((row) => row.kind)).toEqual(["return"])
    expect(read.calls).toEqual({ reads: 3, released: 1 })
  }),
)

routes.live("K-T-AGENTBUSY: a guard busy past the waits refuses as before, nothing written", () =>
  Effect.gen(function* () {
    const busy = contended(Number.POSITIVE_INFINITY)
    const held = yield* holding(busy.read)
    const started = Date.now()
    const exit = yield* Effect.exit(held.answer)
    const took = Date.now() - started
    expect(refusal(exit)).toContain(InterlinkText.refusal.remoteReturn(TASK, "busy"))
    expect(busy.calls.reads).toBe(TRIES)
    expect(took).toBeGreaterThanOrEqual(WAITED)
    expect((yield* rowOf(held.made.base, TASK))?.state).toBe("open")
    expect(yield* outbox(held.made.base)).toEqual([])
  }),
)

routes.live(
  "K-T-AGENTBUSY: the refusal names a busy shared store, not the links; a home with no active link surface still says its links are not ready",
  () =>
    Effect.gen(function* () {
      const store =
        "cannot be recorded yet: the shared Interlink store on this computer is busy. Nothing was sent. Send it again in a moment."
      const links =
        "cannot be recorded yet: this service's links to other services are not ready. Nothing was sent. Send it again in a moment."
      // The texts, each from its producer, never the other's.
      for (const what of ["return", "message"] as const) {
        expect(InterlinkText.refusal.remoteReturn(TASK, "busy", what)).toContain(store)
        expect(InterlinkText.refusal.remoteReturn(TASK, "busy", what)).not.toContain("links to other services")
        expect(InterlinkText.refusal.remoteReturn(TASK, "not-ready", what)).toContain(links)
      }
      expect(InterlinkText.refusal.remoteCitation(TASK, "busy")).toContain(store)
      expect(InterlinkText.peer.reach("busy")).toBe(
        "The shared Interlink store on this computer is busy. Nothing was sent. Send it again in a moment.",
      )
      // A home whose fact is not active has no N surface: K's own state refuses, "not ready", with no read of N.
      const made = yield* parts("classified", {
        fact: { type: "unavailable", failure: { cause: "vault", observation: "fixture", since: 0 } } as never,
      })
      const holder = yield* session
      yield* scope(made.base)
      yield* sampled(made.base)
      yield* peerRow(made.base, { id: TASK, kind: "task", recipient: holder, admitted: "read" })
      yield* receipt(made.base, { id: TASK, kind: "task", decision: "accepted", sessionID: holder })
      const exit = yield* Effect.exit(
        made.sendPart.answer({ task: id(TASK), sender: sender(holder), prompt: "the answer (fixture)" }),
      )
      expect(refusal(exit)).toContain(InterlinkText.refusal.remoteReturn(TASK, "not-ready"))
      expect(yield* outbox(made.base)).toEqual([])
    }),
)

routes.live(
  "K-T-AGENTBUSY: a return too large for the wire is refused as too large, not busy and not links; a shortened resend is recorded",
  () =>
    Effect.gen(function* () {
      const read = contended(0)
      const made = yield* parts("linked", { validity: read.read })
      const holder = yield* session
      yield* scope(made.base)
      yield* sampled(made.base)
      yield* peerRow(made.base, { id: TASK, kind: "task", recipient: holder, admitted: "read" })
      yield* receipt(made.base, { id: TASK, kind: "task", decision: "accepted", sessionID: holder })
      const huge = "x".repeat(InterlinkNetworkCodec.MAX_ITEM_BYTES + 1)
      const exit = yield* Effect.exit(made.sendPart.answer({ task: id(TASK), sender: sender(holder), prompt: huge }))
      const text = refusal(exit)
      expect(text).toContain(InterlinkText.refusal.remoteReturn(TASK, "too-large"))
      expect(text).not.toContain("store on this computer is busy")
      expect(text).not.toContain("links to other services are not ready")
      expect((yield* rowOf(made.base, TASK))?.state).toBe("open")
      expect(yield* outbox(made.base)).toEqual([])
      // Shortened, the same call goes through: the refusal wrote nothing the resend could meet.
      const again = yield* Effect.exit(
        made.sendPart.answer({ task: id(TASK), sender: sender(holder), prompt: "the answer, shortened (fixture)" }),
      )
      expect(again._tag).toBe("Success")
      expect((yield* rowOf(made.base, TASK))?.state).toBe("returned")
      expect((yield* outbox(made.base)).map((row) => row.kind)).toEqual(["return"])
    }),
)

routes.live(
  "K-T-AGENTBUSY: only peerTx's own busy read is taken for one: a body that returns the same shape ran once and is not tried again",
  () =>
    Effect.gen(function* () {
      const read = contended(0)
      const made = yield* parts("linked", { validity: read.read })
      const runs = { count: 0 }
      const result = yield* InterlinkPeerScope.peerTxPatient(
        made.base.atomically,
        read.read(PEER, CONTEXT as never),
        () =>
          Effect.sync(() => {
            runs.count++
            return { type: "busy" as const, observation: "a body's own result (fixture)" }
          }),
      )
      expect(runs.count).toBe(1)
      expect(read.calls.reads).toBe(1)
      expect(InterlinkPeerScope.busyRead(result)).toBe(false)
      // N's busy read, by contrast, is marked as `peerTx`'s own.
      const busy = contended(1)
      const taken = yield* InterlinkPeerScope.peerTx(
        made.base.atomically,
        busy.read(PEER, CONTEXT as never),
        () => Effect.void,
      )
      expect(InterlinkPeerScope.busyRead(taken)).toBe(true)
    }),
)

routes.live("K-T-AGENTBUSY: a busy read that names a failure is no contention: refused on the first read", () =>
  Effect.gen(function* () {
    const failure = failing()
    const failed = yield* holding(failure.read)
    expect(refusal(yield* Effect.exit(failed.answer))).toContain(InterlinkText.refusal.remoteReturn(TASK, "busy"))
    expect(failure.calls.reads).toBe(1)
    expect(yield* outbox(failed.made.base)).toEqual([])
  }),
)

routes.live("K-T-AGENTBUSY: links genuinely not ready (K below `stored`) refuse at once, with no read of N", () =>
  Effect.gen(function* () {
    const early = contended(0)
    const storing = yield* holding(early.read, "storing")
    expect(refusal(yield* Effect.exit(storing.answer))).toContain("links to other services are still starting")
    expect(early.calls.reads).toBe(0)
  }),
)

routes.live("K-T-AGENTBUSY: while the call waits, no transaction is open: other writers go on at once", () =>
  Effect.gen(function* () {
    const busy = contended(Number.POSITIVE_INFINITY)
    const { made, answer } = yield* holding(busy.read)
    const fiber = yield* Effect.forkChild(Effect.exit(answer), { startImmediately: true })
    let longest = 0
    const end = Date.now() + WAITED - 50
    while (Date.now() < end) {
      const before = Date.now()
      yield* made.base.atomically(Effect.void)
      longest = Math.max(longest, Date.now() - before)
      yield* Effect.sleep("20 millis")
    }
    yield* Fiber.await(fiber)
    expect(busy.calls.reads).toBe(TRIES)
    expect(longest).toBeLessThan(50)
  }),
)

routes.live("K-T-AGENTBUSY: an agent's send waits out a moment's contention", () =>
  Effect.gen(function* () {
    const moment = contended(2)
    const sending = yield* parts("linked", { validity: moment.read })
    const written = yield* sending.dispatch.enqueue(intent(yield* session))
    expect(written.type).toBe("written")
    expect(moment.calls.reads).toBe(3)
  }),
)

routes.live("K-T-AGENTBUSY: an agent's send past the waits is refused, nothing written", () =>
  Effect.gen(function* () {
    const busy = contended(Number.POSITIVE_INFINITY)
    const refused = yield* parts("linked", { validity: busy.read })
    const answer = yield* refused.dispatch.enqueue(intent(yield* session))
    expect(answer).toEqual({ type: "refused", why: "busy" })
    expect(busy.calls.reads).toBe(TRIES)
    expect(yield* outbox(refused.base)).toEqual([])
  }),
)
