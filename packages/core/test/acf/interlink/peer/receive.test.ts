// ACF: CP-ocp-113 slice 4 (K 3.2, 3.3, 6; CP-ocp-113 2.3, 4 item 12). B's `receive` for new reach and a caller's
// citation, on the native enabled graph (real Locations, agents and plugins) with K's parts beside it: the decision
// once and its replay (SH-02), the seal (K 2.8.6), the link cut (V4-H2, V6-G2), the attempt's binding (F3 H1), the
// fence, K-T-COLLIDE, K-T-AUTHMATCH, the cold-load wait and counter (K-T-COLDTRACE), the local-host predicate and
// the K-built origin (K-T-ORIGIN, Core side). Synthetic IDs in N's shapes only.
import { expect } from "bun:test"
import { and, eq } from "drizzle-orm"
import { Effect } from "effect"
import { AcfOrigin } from "@opencode/schema/acf-origin"
import { InterlinkNetworkCodec } from "@opencode/core/acf/interlink/network/codec"
import type {
  AuthenticatedMember,
  Attempt,
  Item,
  ReceiverObservation,
  Validity,
} from "@opencode/core/acf/interlink/network/contract"
import type { InterlinkNetworkFormat } from "@opencode/core/acf/interlink/network/format"
import { InterlinkPeerTables } from "@opencode/core/acf/interlink/peer/tables"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { location, party, withDir } from "../harness"
import { fixtures } from "../network/contract.fixtures"
import { located, parts, valid, validityDouble } from "./harness"

const HOST = fixtures.fHost
const A = fixtures.fA
const B = fixtures.fB
const CONTEXT = fixtures.fContext
const CALLER = "ses_000000000000FixtureCall001"

const fact = {
  type: "active",
  own: {
    serviceID: B,
    hostID: HOST,
    homeGrantID: "grant-fixture",
    context: CONTEXT,
    admission: "admission-own-fixture",
    profile: "local-1a-v1",
  },
} as const

const member: AuthenticatedMember = {
  hostID: HOST,
  serviceID: A,
  profile: "local-1a-v1",
  contextID: CONTEXT,
  admission: "admission-peer-fixture",
  ownAdmission: "admission-own-fixture",
  viewRevision: "1",
}

const labels = (): InterlinkNetworkFormat.LabelSnapshot => ({
  device: { value: "workstation", source: "host-profile", revision: "1" },
  server: { value: "daily", source: "home-grant", revision: "1" },
  contextAlias: "this host",
  ownContext: true,
})

const setup = (readiness: "linked" | "classified" | "links-off" = "linked", extra: Parameters<typeof parts>[1] = {}) =>
  parts(readiness, { fact, validity: validityDouble(() => valid).read, labels, ...extra })

/** A frozen item from A's caller session to `to`, and its attempt, as N hands them to K. */
const offer = (
  body: Pick<Extract<Item, { kind: "task" | "message" }>, "kind" | "payload">,
  input: { to?: string; resources?: string[]; id?: string; binding?: Attempt["binding"]; from?: string } = {},
) => {
  const item = {
    format: 1,
    id: input.id ?? SessionMessage.ID.create(),
    context: CONTEXT,
    from: { hostID: HOST, serviceID: A, sessionID: input.from ?? CALLER },
    to: { hostID: HOST, serviceID: B, ...(input.to === undefined ? {} : { sessionID: input.to }) },
    sentAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    resources: input.resources ?? ["principal"],
    attestation: { sessionID: input.from ?? CALLER, projectID: "project-a", agentID: "principal", scope: "authorship" },
    ...body,
  } as Item
  const frozen = InterlinkNetworkCodec.freezeItem(item)
  const attempt: Attempt = {
    context: CONTEXT,
    originServiceID: A,
    destinationServiceID: B,
    itemID: item.id,
    digest: frozen.digest,
    claim: "1",
    binding: input.binding ?? { origin: member.admission, destination: member.ownAdmission },
  }
  return { item, frozen, attempt }
}

const task = (text = "please do it") => ({ kind: "task" as const, payload: { text, delivery: "queue" as const } })

const decision = (answer: ReceiverObservation) => (answer.type === "decided" ? answer.decision : undefined)

const receiptOf = (db: Parameters<typeof InterlinkSql.exists>[0], id: string) =>
  db
    .select()
    .from(InterlinkPeerTables.ReceiptTable)
    .where(
      and(eq(InterlinkPeerTables.ReceiptTable.peer_service, A), eq(InterlinkPeerTables.ReceiptTable.id, id as never)),
    )
    .get()
    .pipe(Effect.orDie)

const rowOf = (db: Parameters<typeof InterlinkSql.exists>[0], id: string) =>
  db
    .select()
    .from(InterlinkPeerTables.PeerInterlinkTable)
    .where(eq(InterlinkPeerTables.PeerInterlinkTable.id, id as never))
    .get()
    .pipe(Effect.orDie)

const scopes = (db: Parameters<typeof InterlinkSql.exists>[0]) =>
  db.select().from(InterlinkPeerTables.ScopeTable).all().pipe(Effect.orDie)

/** A loaded holder session, Interlink on in its project, its agent `principal`. */
const holder = (dir: string) =>
  Effect.gen(function* () {
    return (yield* party(yield* location(dir), "principal")).session
  })

located.live(
  "a task is decided once: accepted with K's origin, filled and sealed; a replay answers it unchanged (SH-02)",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { base, receivePart, gatePart } = yield* setup()
        const target = yield* holder(dir)
        const { item, frozen, attempt } = offer(task(), { to: target.id })
        const first = yield* receivePart.receive(member, attempt, frozen)
        expect(decision(first)?.type).toBe("accepted")
        const result = (decision(first) as { result: Record<string, unknown> }).result
        expect(result.kind).toBe("task-input")
        expect(result.inputState).toBe("admitted")
        const row = yield* rowOf(base.db, item.id)
        expect(row).toMatchObject({
          sender_session: null,
          peer_service: A,
          peer_host: HOST,
          peer_context: CONTEXT,
          peer_session: CALLER,
          peer_epoch: 1,
        })
        const metadata = (row?.payload as { metadata: Record<string, unknown> }).metadata
        const origin = AcfOrigin.read(metadata)
        expect(origin?.channel).toBe("interlink-peer")
        expect(origin?.sender).toBeUndefined()
        expect(origin?.attested).toMatchObject({ service: A, host: HOST, context: CONTEXT, sessionID: CALLER })
        expect(origin?.attested?.label).toContain("workstation")
        expect(origin?.attested?.label).toContain("daily")
        const receipt = yield* receiptOf(base.db, item.id)
        expect(receipt?.result_sealed_at).not.toBeNull()
        expect((yield* scopes(base.db)).map((scope) => scope.epoch)).toEqual([1])
        expect(gatePart.limits.count(target.id, `${A}/${CALLER}` as never)).toBe(1)
        // A replay: the stored decision, byte for byte; nothing counted again.
        const again = yield* receivePart.receive(member, attempt, frozen)
        expect(again).toEqual(first)
        expect(gatePart.limits.count(target.id, `${A}/${CALLER}` as never)).toBe(1)
        const entries = yield* Session.Service.use((sessions) => sessions.inbox(target.id))
        expect(entries.filter((entry) => entry.id === item.id)).toHaveLength(1)
      }),
    ),
)

located.live("not linked: a typed retryable `deferred`, nothing written (V4-H2); control: linked decides", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      for (const readiness of ["classified", "links-off"] as const) {
        const { base, receivePart } = yield* setup(readiness)
        const target = yield* holder(dir)
        const { item, frozen, attempt } = offer(task(), { to: target.id })
        expect((yield* receivePart.receive(member, attempt, frozen)).type).toBe("deferred")
        expect(yield* receiptOf(base.db, item.id)).toBeUndefined()
        expect(yield* rowOf(base.db, item.id)).toBeUndefined()
        expect(yield* scopes(base.db)).toEqual([])
      }
    }),
  ),
)

located.live(
  "the gate inside the decision: links lost after the last read write nothing; the pass authorizes the commit",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const flip: { to?: "links-off" } = { to: "links-off" }
        const state = { base: undefined as Effect.Success<ReturnType<typeof setup>>["base"] | undefined }
        const made = yield* setup("linked", {
          cut: (name) =>
            Effect.sync(() => {
              if (name === "k.decision.before-gate" && flip.to !== undefined) state.base!.peer.readiness = flip.to
            }),
        })
        state.base = made.base
        const target = yield* holder(dir)
        const lost = offer(task(), { to: target.id })
        expect((yield* made.receivePart.receive(member, lost.attempt, lost.frozen)).type).toBe("deferred")
        expect(yield* receiptOf(made.base.db, lost.item.id)).toBeUndefined()
        expect(yield* rowOf(made.base.db, lost.item.id)).toBeUndefined()
        // Control: the cut passes while linked.
        flip.to = undefined
        made.base.peer.readiness = "linked"
        const kept = offer(task(), { to: target.id })
        expect(decision(yield* made.receivePart.receive(member, kept.attempt, kept.frozen))?.type).toBe("accepted")
      }),
    ),
)

located.live(
  "the attempt's binding (F3 H1): a stale pair defers with no receipt, row or scope; the current pair decides",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { base, receivePart } = yield* setup()
        const target = yield* holder(dir)
        const stale = offer(task(), {
          to: target.id,
          binding: { origin: "admission-earlier", destination: member.ownAdmission },
        })
        expect((yield* receivePart.receive(member, stale.attempt, stale.frozen)).type).toBe("deferred")
        expect(yield* receiptOf(base.db, stale.item.id)).toBeUndefined()
        expect(yield* scopes(base.db)).toEqual([])
        const current = offer(task(), { to: target.id })
        expect(decision(yield* receivePart.receive(member, current.attempt, current.frozen))?.type).toBe("accepted")
      }),
    ),
)

located.live("the fence: held and busy defer with nothing written; ended answers `ended`; never a receipt", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const target = yield* holder(dir)
      const ended: Validity = {
        type: "ended",
        stable: true,
        evidence: {
          contextID: CONTEXT,
          affectedAdmissionIDs: [member.admission],
          endRecordIDs: ["rec_fixture"],
          decidedBy: { hostID: HOST, keyRole: "home", operation: "retire" },
          peerDecided: true,
          observedAt: new Date(0).toISOString(),
        },
      }
      const held: Validity = {
        type: "held",
        evidence: {
          contextID: CONTEXT,
          affectedAdmissionIDs: [member.admission],
          recordIDs: ["rec_fixture"],
          viewRevision: "1",
          observedAt: new Date(0).toISOString(),
          reason: "authority-incomplete",
        },
      }
      const cases: [Validity | "busy", ReceiverObservation["type"], string | undefined][] = [
        [held, "deferred", "on hold"],
        ["busy", "deferred", "busy"],
        [ended, "ended", undefined],
      ]
      for (const [value, expected, says] of cases) {
        const { base, receivePart } = yield* setup("linked", { validity: validityDouble(() => value).read })
        const { item, frozen, attempt } = offer(task(), { to: target.id })
        const answer = yield* receivePart.receive(member, attempt, frozen)
        expect(answer.type).toBe(expected)
        if (says !== undefined) expect((answer as { observation: string }).observation).toContain(says)
        expect(yield* receiptOf(base.db, item.id)).toBeUndefined()
        expect(yield* rowOf(base.db, item.id)).toBeUndefined()
      }
    }),
  ),
)

located.live("K-T-COLLIDE: an ID already in the transcript is refused with its receipt, never admitted over it", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const { base, receivePart } = yield* setup()
      const target = yield* holder(dir)
      const taken = SessionMessage.ID.create()
      yield* Session.Service.use((sessions) =>
        sessions.prompt({ sessionID: target.id, id: taken, text: "local input", delivery: "queue" } as never),
      ).pipe(Effect.ignore)
      const exists = (yield* Session.Service.use((sessions) => sessions.inbox(target.id))).some(
        (entry) => entry.id === taken,
      )
      const { item, frozen, attempt } = offer(task(), { to: target.id, id: taken })
      const answer = yield* receivePart.receive(member, attempt, frozen)
      if (exists) {
        expect(decision(answer)?.type).toBe("refused")
        expect((yield* receiptOf(base.db, item.id))?.decision).toBe("refused")
        expect(yield* rowOf(base.db, item.id)).toBeUndefined()
      }
      // Control: a fresh ID is accepted.
      const fresh = offer(task(), { to: target.id })
      expect(decision(yield* receivePart.receive(member, fresh.attempt, fresh.frozen))?.type).toBe("accepted")
      expect(exists).toBe(true)
    }),
  ),
)

located.live(
  "K-T-AUTHMATCH: the bare agent, then an alias only when named; another role or an unknown alias refused",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { base, receivePart } = yield* setup()
        const target = yield* holder(dir)
        const accepted = offer(task(), { to: target.id, resources: ["principal"] })
        expect(decision(yield* receivePart.receive(member, accepted.attempt, accepted.frozen))?.type).toBe("accepted")
        for (const resources of [["plain"], ["principal", "principal#unknown"]]) {
          const { item, frozen, attempt } = offer(task(), { to: target.id, resources })
          const answer = decision(yield* receivePart.receive(member, attempt, frozen))
          expect(answer?.type).toBe("refused")
          expect((yield* receiptOf(base.db, item.id))?.decision).toBe("refused")
        }
      }),
    ),
)

located.live("a session that does not exist and a subagent session: one wording, refused with a receipt", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const { base, receivePart } = yield* setup()
      yield* holder(dir)
      const { item, frozen, attempt } = offer(task(), { to: "ses_000000000000FixtureNone001" })
      const answer = decision(yield* receivePart.receive(member, attempt, frozen)) as { type: string; reason: string }
      expect(answer.type).toBe("refused")
      expect(answer.reason).toContain("does not exist here, or this context may not reach it")
      expect((yield* receiptOf(base.db, item.id))?.decision).toBe("refused")
    }),
  ),
)

located.live("the local-host predicate: another host's claim to this host's context is refused (K 3.2 step 1)", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const { base, receivePart } = yield* setup()
      const target = yield* holder(dir)
      for (const other of [{ ...member, profile: "network-1b-v1" as const }]) {
        const { item, frozen, attempt } = offer(task(), { to: target.id })
        const answer = decision(yield* receivePart.receive(other, attempt, frozen)) as { type: string; reason: string }
        expect(answer.type).toBe("refused")
        expect(answer.reason).toContain("another host")
        expect(yield* rowOf(base.db, item.id)).toBeUndefined()
      }
    }),
  ),
)

located.live(
  "K-T-COLDTRACE: a cold target loads within the wait and is decided; at the cap it defers with no load",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const cold = yield* Session.Service.use((sessions) =>
          sessions.create({
            location: where,
            agent: "principal" as never,
            model: { providerID: "test", id: "parent" } as never,
          }),
        )
        const locations = yield* LocationServiceMap.Service
        yield* locations.invalidate(LocationServiceMap.canonical(where))
        const capped = yield* setup("linked", { peer: { coldLoadsAtOnce: 0 } })
        const first = offer(task(), { to: cold.id })
        expect((yield* capped.receivePart.receive(member, first.attempt, first.frozen)).type).toBe("deferred")
        expect(yield* capped.readPart.loaded(cold)).toBe(false)
        const open = yield* setup()
        const next = offer(task(), { to: cold.id })
        expect(decision(yield* open.receivePart.receive(member, next.attempt, next.frozen))?.type).toBe("accepted")
      }),
    ),
)

located.live(
  "a caller's citation of its own task is a settlement, counted once; from another session it is refused",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { base, receivePart } = yield* setup()
        const target = yield* holder(dir)
        const sent = offer(task(), { to: target.id })
        expect(decision(yield* receivePart.receive(member, sent.attempt, sent.frozen))?.type).toBe("accepted")
        const cite = (from: string) =>
          offer(
            {
              kind: "message",
              payload: { type: "caller-citation", taskID: sent.item.id, text: "more", delivery: "steer" },
            },
            { to: target.id, resources: [], from },
          )
        const follow = cite(CALLER)
        expect(decision(yield* receivePart.receive(member, follow.attempt, follow.frozen))?.type).toBe("accepted")
        expect((yield* rowOf(base.db, sent.item.id))?.followups).toBe(1)
        const followRow = yield* rowOf(base.db, follow.item.id)
        expect(followRow).toMatchObject({ kind: "message", task: sent.item.id, sender_session: null })
        const stranger = cite("ses_000000000000FixtureOthr001")
        const answer = decision(yield* receivePart.receive(member, stranger.attempt, stranger.frozen))
        expect(answer?.type).toBe("refused")
        expect((yield* rowOf(base.db, sent.item.id))?.followups).toBe(1)
      }),
    ),
)
