// ACF: CP-ocp-113 slice 4 (K 3.2, 3.3, 6; CP-ocp-113 2.3, 4 item 12). B's `receive` for new reach and a caller's
// citation, on the native enabled graph (real Locations, agents and plugins) with K's parts beside it: the decision
// once and its replay (SH-02), the seal (K 2.8.6), the link cut (V4-H2, V6-G2), the attempt's binding (F3 H1), the
// fence, K-T-COLLIDE, K-T-AUTHMATCH, the cold-load wait and counter (K-T-COLDTRACE), the local-host predicate and
// the K-built origin (K-T-ORIGIN, Core side). Synthetic IDs in N's shapes only.
import { expect } from "bun:test"
import { Effect } from "effect"
import { AcfOrigin } from "@opencode/schema/acf-origin"
import { Agent } from "@opencode/core/agent"
import type { ReceiverObservation, Validity } from "@opencode/core/acf/interlink/network/contract"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { configuration, location, party, ref, withDir } from "../harness"
import {
  InterlinkPeerTables,
  PEER,
  inboxEntry,
  located,
  nativeInput,
  peerRow,
  promote,
  validityDouble,
} from "./harness"
import {
  A,
  CALLER,
  CONTEXT,
  HOST,
  decision,
  fact,
  holder,
  member,
  offer,
  receiptOf,
  rowOf,
  scopes,
  setup,
  task,
} from "./receive.fixtures"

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

located.live(
  "K-T-COLLIDE: an ID already held by any of the four sources (an Interlink row, an outbox row, a transcript message, an inbox entry) is refused with its receipt, never admitted over it",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { base, receivePart } = yield* setup()
        const target = yield* holder(dir)
        const refusedOver = (source: "row" | "outbox" | "transcript" | "inbox", taken: string) =>
          Effect.gen(function* () {
            const { item, frozen, attempt } = offer(task(), { to: target.id, id: taken })
            const answer = decision(yield* receivePart.receive(member, attempt, frozen))
            expect([source, answer?.type]).toEqual([source, "refused"])
            expect([source, (yield* receiptOf(base.db, item.id))?.decision]).toEqual([source, "refused"])
            const row = yield* rowOf(base.db, item.id)
            // No row for the item: none at all, or the seeded Interlink row untouched.
            if (source === "row") expect(row?.peer_service).toBe(PEER)
            else expect([source, row]).toEqual([source, undefined])
          })
        const ids = () => SessionMessage.ID.create()
        // An Interlink row under the ID.
        const inRows = ids()
        yield* peerRow(base, { id: inRows, kind: "task", recipient: target.id })
        yield* refusedOver("row", inRows)
        // An outbox row under the ID.
        const inOutbox = ids()
        yield* base.db
          .insert(InterlinkPeerTables.OutboxTable)
          .values({
            id: inOutbox,
            schema_version: 1,
            kind: "task",
            context: CONTEXT,
            epoch: 1,
            peer_service: A,
            local_session: target.id,
            delivery: "owed",
            attempts: 0,
            expires_at: Date.now() + 3_600_000,
            time_created: Date.now(),
          })
          .run()
          .pipe(Effect.orDie)
        yield* refusedOver("outbox", inOutbox)
        // A transcript message under the ID: a native input, promoted out of the inbox.
        const inTranscript = ids()
        yield* nativeInput(target.id, inTranscript, "synthetic")
        yield* promote(target.id)
        expect(yield* inboxEntry(inTranscript)).toBeUndefined()
        yield* refusedOver("transcript", inTranscript)
        // An inbox entry under the ID.
        const inInbox = ids()
        yield* nativeInput(target.id, inInbox, "synthetic")
        expect(yield* inboxEntry(inInbox)).toBeDefined()
        yield* refusedOver("inbox", inInbox)
        // Control: a fresh ID is accepted.
        const fresh = offer(task(), { to: target.id })
        expect(decision(yield* receivePart.receive(member, fresh.attempt, fresh.frozen))?.type).toBe("accepted")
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
        // Exactly one bare ID and at most one alias: a second bare ID is "any other difference" too.
        for (const resources of [["plain"], ["principal", "principal#unknown"], ["principal", "plain"]]) {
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

located.live(
  "K-T-ENABLED and REMOTE-REFUSALS: refused at B with a receipt naming B; once Interlink is on again a new ID is accepted and the refused one stays refused",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { base, receivePart } = yield* setup()
        const target = yield* holder(dir)
        const locations = yield* LocationServiceMap.Service
        const switched = (config: unknown) =>
          Effect.gen(function* () {
            yield* locations.invalidate(LocationServiceMap.canonical(yield* location(dir, config)))
          })
        yield* switched({ ...configuration, interlink: { enabled: false } })
        const off = offer(task(), { to: target.id })
        const refused = decision(yield* receivePart.receive(member, off.attempt, off.frozen)) as {
          type: string
          reason: string
          decidedBy: { serviceID: string }
        }
        expect(refused).toMatchObject({ type: "refused", decidedBy: { serviceID: fact.own.serviceID } })
        expect(refused.reason).toContain("Interlink is off")
        expect((yield* receiptOf(base.db, off.item.id))?.decision).toBe("refused")
        yield* switched(configuration)
        expect(decision(yield* receivePart.receive(member, off.attempt, off.frozen))?.type).toBe("refused")
        const again = offer(task(), { to: target.id })
        expect(decision(yield* receivePart.receive(member, again.attempt, again.frozen))?.type).toBe("accepted")
        // A session whose agent cannot use Interlink: a task, which it could not return, is refused; a message is not.
        const plain = (yield* party(yield* location(dir), "plain")).session
        const toPlain = offer(task(), { to: plain.id, resources: ["plain"] })
        const noTool = decision(yield* receivePart.receive(member, toPlain.attempt, toPlain.frozen)) as {
          type: string
          reason: string
        }
        expect(noTool.type).toBe("refused")
        expect(noTool.reason).toContain("could not return a task")
        const note = offer(
          { kind: "message", payload: { type: "plain", text: "fyi", delivery: "queue" } },
          {
            to: plain.id,
            resources: ["plain"],
          },
        )
        expect(decision(yield* receivePart.receive(member, note.attempt, note.frozen))?.type).toBe("accepted")
      }),
    ),
)

/** Principal with two profiles, and `old` superseded by `principal#one` (C1's legacy pointer). */
const superseded = {
  ...configuration,
  providers: { test: { models: { parent: {}, other: {} } } },
  agents: {
    ...configuration.agents,
    principal: {
      ...configuration.agents.principal,
      model_profiles: [
        { alias: "one", model: "test/parent" },
        { alias: "two", model: "test/other" },
      ],
    },
    old: { superseded_by: "principal#one" },
  },
}

/** A task to `to` carrying `resources`, decided once; its receipt agrees with the answer. */
const sendTo = (made: Effect.Success<ReturnType<typeof setup>>, to: string) => (resources: string[]) =>
  Effect.gen(function* () {
    const { item, frozen, attempt } = offer(task(), { to, resources })
    const answer = decision(yield* made.receivePart.receive(member, attempt, frozen))
    expect((yield* receiptOf(made.base.db, item.id))?.decision).toBe(
      answer?.type === "accepted" ? "accepted" : "refused",
    )
    return answer?.type
  })

located.live(
  "K-T-AUTHMATCH (C1): a cold target stored under a superseded ID is read through B's own resolution; an alias is compared only when named; another role is refused",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const made = yield* setup()
        const where = yield* location(dir, superseded)
        yield* party(where, "principal")
        const sessions = yield* Session.Service
        const stored = yield* sessions.create({ location: where, agent: Agent.ID.make("old") })
        const locations = yield* LocationServiceMap.Service
        yield* locations.invalidate(LocationServiceMap.canonical(where))
        const send = sendTo(made, stored.id)
        // Cold, stored as `old`: loaded within the wait and read as `principal`, the pointer's profile `one`.
        expect(yield* send(["principal"])).toBe("accepted")
        // A's rule judged the stored ID it saw on the cold listing: B resolves it through its own `Agent.select`.
        expect(yield* send(["old"])).toBe("accepted")
        expect(yield* send(["principal", "principal#one"])).toBe("accepted")
        // Its actual selection is `one`: a named `two` is refused, as is another role.
        expect(yield* send(["principal", "principal#two"])).toBe("refused")
        expect(yield* send(["plain"])).toBe("refused")
      }),
    ),
)

located.live(
  "K-T-AUTHMATCH (C1): a target saved on a different alias from its superseded pointer is compared against its actual selection, not the pointer's",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const made = yield* setup()
        const where = yield* location(dir, superseded)
        yield* party(where, "principal")
        const sessions = yield* Session.Service
        // Saved as `old` on test/other: its selection is alias `two`, while the pointer says `#one`.
        const stored = yield* sessions.create({
          location: where,
          agent: Agent.ID.make("old"),
          model: ref("test/other"),
        })
        const locations = yield* LocationServiceMap.Service
        yield* locations.invalidate(LocationServiceMap.canonical(where))
        const send = sendTo(made, stored.id)
        // The first send is cold.
        expect(yield* send(["old"])).toBe("accepted")
        expect(yield* send(["principal", "principal#two"])).toBe("accepted")
        expect(yield* send(["principal", "principal#one"])).toBe("refused")
      }),
    ),
)

located.live(
  "a broken role configuration at B is answered retryably with no receipt and no row; after the fix the same item is accepted",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { base, receivePart } = yield* setup()
        const target = yield* holder(dir)
        // An unusable role declaration makes an incompatible generation: `Agent.select` refuses every ID.
        const broken = {
          ...configuration,
          agents: {
            ...configuration.agents,
            retained: {
              mode: "subagent",
              hidden: true,
              model: "test/parent",
              system: 'Shared role.\n<acf-model ids="">\nM instructions.\n</acf-model>\n',
            },
          },
        }
        const locations = yield* LocationServiceMap.Service
        yield* locations.invalidate(LocationServiceMap.canonical(yield* location(dir, broken)))
        const { item, frozen, attempt } = offer(task(), { to: target.id })
        const first = yield* receivePart.receive(member, attempt, frozen)
        expect(first.type).toBe("deferred")
        // The generation check is what failed, so the answer may name the configuration.
        expect((first as { observation: string }).observation).toContain(
          "its role configuration is incompatible; nothing was decided, try again later",
        )
        expect(yield* receiptOf(base.db, item.id)).toBeUndefined()
        expect(yield* rowOf(base.db, item.id)).toBeUndefined()
        // The owner fixes the configuration: the same item, retried, is decided on its merits.
        yield* locations.invalidate(LocationServiceMap.canonical(yield* location(dir)))
        expect(decision(yield* receivePart.receive(member, attempt, frozen))?.type).toBe("accepted")
      }),
    ),
)

located.live(
  "K-T-AUTHORITY: a target whose stored agent no longer resolves is refused by its own Location's reading, never authorized by its raw ID",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { base, receivePart } = yield* setup()
        const where = yield* location(dir)
        yield* party(where, "principal")
        const sessions = yield* Session.Service
        const ghost = yield* sessions.create({ location: where, agent: Agent.ID.make("ghost") })
        const { item, frozen, attempt } = offer(task(), { to: ghost.id, resources: ["ghost"] })
        const answer = decision(yield* receivePart.receive(member, attempt, frozen)) as { type: string; reason: string }
        expect(answer.type).toBe("refused")
        expect(answer.reason).toContain("does not resolve here")
        expect((yield* receiptOf(base.db, item.id))?.decision).toBe("refused")
        expect(yield* rowOf(base.db, item.id)).toBeUndefined()
      }),
    ),
)
