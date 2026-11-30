// ACF: CP-ocp-113 slice 8: the attempt's binding over N's real transport (a defect CP-ocp-115's first two-home exchange
// found). N-06's own two-home fixture (real sockets and certificates, distinct admissions), so K's orientation meets
// N's own code, never a double written from K's assumption. N fixes the orientation whoever dialed: `origin` is the
// sender's own admission, `destination` the recipient's. At A, K's real claim and attempt reach N's `deliver`, which
// refuses before any item byte unless the binding is so oriented; at B, N's real attempt and authenticated member
// reach K's `receive`, which defers a binding that does not match them. Synthetic IDs only.
import { expect } from "bun:test"
import { and, eq } from "drizzle-orm"
import { Effect } from "effect"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import type { SessionID } from "@opencode/core/acf/interlink/contract"
import { InterlinkNetworkCodec } from "@opencode/core/acf/interlink/network/codec"
import type { EnrollmentFact, Item } from "@opencode/core/acf/interlink/network/contract"
import type { InterlinkPeerDispatch } from "@opencode/core/acf/interlink/peer/dispatch"
import { SessionMessage } from "@opencode/core/session/message"
import { tmpdir } from "../../../fixture/tmpdir"
import { withDir } from "../harness"
import { homes, open, pair, reverse } from "../network/transport.fixtures"
import type { Home, Homes } from "../network/transport.fixtures"
import { InterlinkPeerTables, located, parts, routes, scope, session } from "./harness"
import { decision, holder, labels, task } from "./receive.fixtures"

const CALLER = "ses_000000000000FixtureCall001"
const identity = { agentID: "principal" } as unknown as AcfAgentIdentity.Info

/** N's two running homes, both dispatching, closed with the test's scope. */
const running = Effect.acquireRelease(
  Effect.promise(async () => {
    const root = await tmpdir("peer-binding-")
    const h = await homes(root.path)
    await open(h.a)
    await open(h.b)
    return { h, root }
  }),
  ({ h, root }) =>
    Effect.promise(async () => {
      await h.close()
      await root[Symbol.asyncDispose]()
    }),
).pipe(Effect.map(({ h }) => h))

/** A home's `active` fact, naming its own admission in N's context. */
const factOf = (h: Homes, home: Home, admission: string) =>
  ({
    type: "active",
    own: {
      serviceID: home.material.serviceID,
      hostID: h.f.a.hostID,
      homeGrantID: "grant-fixture",
      context: h.f.context,
      admission,
      profile: "local-1a-v1",
    },
  }) as EnrollmentFact

routes.live(
  "the attempt's binding at A: K's claim reaches N's real `deliver` oriented as N fixes it, with two distinct admissions",
  () =>
    Effect.gen(function* () {
      const h = yield* running
      const { origin: own, destination: peer } = pair(h)
      expect(own).not.toBe(peer)
      const service = h.b.material.serviceID
      const caller = yield* session
      const made = yield* parts("linked", {
        fact: factOf(h, h.a, own),
        validity: h.a.transport.validity,
        labels: h.a.transport.labelSnapshot,
        deliver: h.a.transport.deliver,
      })
      // A's stored pair, as N's validity reads it here: the peer's admission, then A's own.
      yield* scope(made.base, { service, context: h.f.context, admission: peer, own_admission: own })
      const written = yield* made.dispatch.enqueue({
        kind: "message",
        caller,
        call: { message: SessionMessage.ID.create(), call: "call_binding_1" },
        service,
        host: h.f.a.hostID,
        context: h.f.context as never,
        session: "ses_000000000000FixtureSess002" as SessionID,
        body: { kind: "message", payload: { type: "plain", text: "hello", delivery: "steer" } },
        attestation: { sessionID: caller, projectID: "project-fixture", scope: "authorship" },
        identity,
        resources: ["principal"],
      })
      const row = (written as { row: InterlinkPeerDispatch.OutRow }).row
      yield* made.dispatch.attempt(service, h.f.context, [row.id])
      // The item reached B: N's own check before any item byte passed, so the binding was N's orientation.
      expect(h.b.received).toHaveLength(1)
      expect(h.b.received[0]!.attempt.binding).toEqual(pair(h))
      // B's authenticated member names the same pair from its side.
      expect(h.b.received[0]!.member).toMatchObject({ admission: own, ownAdmission: peer })
      expect((yield* made.dispatch.outRow(row.id))?.attempts).toBe(1)
    }),
)

located.live(
  "the attempt's binding at B: N's real attempt and member reach K's `receive` and decide; the reversed binding defers with no receipt",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const h = yield* running
        const { origin: theirs, destination: own } = pair(h)
        const made = yield* parts("linked", {
          fact: factOf(h, h.b, own),
          validity: h.b.transport.validity,
          labels,
        })
        const target = yield* holder(dir)
        const offer = () => {
          const item = {
            format: 1,
            id: SessionMessage.ID.create(),
            context: h.f.context,
            from: { hostID: h.f.a.hostID, serviceID: h.a.material.serviceID, sessionID: CALLER },
            to: { hostID: h.f.a.hostID, serviceID: h.b.material.serviceID, sessionID: target.id },
            sentAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            resources: ["principal"],
            attestation: { sessionID: CALLER, projectID: "project-a", agentID: "principal", scope: "authorship" },
            ...task(),
          } as Item
          return { item, frozen: InterlinkNetworkCodec.freezeItem(item) }
        }
        const receiptOf = (id: string) =>
          made.base.db
            .select()
            .from(InterlinkPeerTables.ReceiptTable)
            .where(
              and(
                eq(InterlinkPeerTables.ReceiptTable.peer_service, h.a.material.serviceID),
                eq(InterlinkPeerTables.ReceiptTable.id, id as never),
              ),
            )
            .get()
            .pipe(Effect.orDie)
        h.b.behaviour.receive = (member, attempt, frozen) => made.receivePart.receive(member, attempt, frozen)
        const decided = offer()
        // A's side is N's own: its fixture's binding for A, sent by N's `deliver`.
        const answer = yield* h.a.transport.deliver(h.f.context, h.b.material.serviceID, decided.frozen, pair(h), "1")
        expect(h.b.received[0]!.member).toMatchObject({ admission: theirs, ownAdmission: own })
        expect(answer.type).toBe("decided")
        expect(decision(answer as never)?.type).toBe("accepted")
        expect((yield* receiptOf(decided.item.id))?.decision).toBe("accepted")
        // The confusable: the same real member and attempt, with the binding reversed (K's former orientation at A).
        h.b.behaviour.receive = (member, attempt, frozen) =>
          made.receivePart.receive(member, { ...attempt, binding: reverse(attempt.binding) }, frozen)
        const reversed = offer()
        const deferred = yield* h.a.transport.deliver(
          h.f.context,
          h.b.material.serviceID,
          reversed.frozen,
          pair(h),
          "2",
        )
        expect(deferred.type).toBe("deferred")
        expect(yield* receiptOf(reversed.item.id)).toBeUndefined()
      }),
    ),
)
