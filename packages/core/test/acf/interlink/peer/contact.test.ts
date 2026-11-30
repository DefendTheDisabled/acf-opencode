// ACF: CP-ocp-113 slice 8 (K 3.8, R1-M1). The open-relationship check compares the peer's registered contact with
// its last read: a value present in both that differs (an incarnation, an address version, a non-empty endpoint list)
// marks one reconcile round; a value appearing (a first publication) or disappearing (an ended peer reads with none)
// marks nothing. N's `query` is left out, so a marked round stays due and is read from the scope. Synthetic IDs only.
import { expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import type { NetworkSurface, SessionID } from "@opencode/core/acf/interlink/contract"
import type {
  EndEvidence,
  RegisteredContact,
  ValidatedSnapshot,
  Validity,
} from "@opencode/core/acf/interlink/network/contract"
import type { InterlinkPeerDispatch } from "@opencode/core/acf/interlink/peer/dispatch"
import { SessionMessage } from "@opencode/core/session/message"
import { CONTEXT, HOST, InterlinkPeerScope, InterlinkPeerTables, PEER, parts, routes, session, valid } from "./harness"

const Out = InterlinkPeerTables.OutboxTable
const Scopes = InterlinkPeerTables.ScopeTable
const KEY = InterlinkPeerScope.scopeKey(PEER, CONTEXT)
const HOLDER = "ses_000000000000FixtureHold001" as SessionID
const identity = { agentID: "principal" } as unknown as AcfAgentIdentity.Info

const none: RegisteredContact = { endpoints: [], bootID: null, addressVersion: null }
const first: RegisteredContact = {
  endpoints: ["https://127.0.0.1:41001"],
  bootID: "boot-fixture-1",
  addressVersion: "1",
}
const ended: Validity = {
  type: "ended",
  stable: true,
  evidence: {
    contextID: CONTEXT,
    affectedAdmissionIDs: ["admission-peer-fixture"],
    endRecordIDs: ["record-fixture-end"],
    decidedBy: { hostID: HOST, keyRole: "enroll", operation: "revoke" },
    peerDecided: false,
    observedAt: new Date(0).toISOString(),
  } as unknown as EndEvidence,
} as Validity

routes.live(
  "K 3.8 (R1-M1), the contact comparison pair: a changed incarnation or endpoint marks one round; a first publication, an unchanged contact or one that disappears marks nothing",
  () =>
    Effect.gen(function* () {
      const caller = yield* session
      const now = { value: valid as Validity, contact: none }
      const validity: NetworkSurface["validity"] = () =>
        Effect.sync(
          () =>
            ({
              value: now.value,
              viewRevision: "1",
              release: () => {},
              view: {} as ValidatedSnapshot["view"],
              registeredContact: structuredClone(now.contact),
            }) as ValidatedSnapshot,
        )
      const made = yield* parts("linked", { validity })
      // An accepted open task at the peer: the check reads the scope, and a round would have a candidate.
      const written = yield* made.dispatch.enqueue({
        kind: "task",
        caller,
        call: { message: SessionMessage.ID.create(), call: "call_contact_1" },
        service: PEER,
        host: HOST,
        context: CONTEXT as never,
        session: HOLDER,
        body: { kind: "task", payload: { text: "please do it", delivery: "queue" } },
        attestation: { sessionID: caller, projectID: "project-fixture", scope: "authorship" },
        identity,
        resources: ["principal"],
      })
      const task = (written as { row: InterlinkPeerDispatch.OutRow }).row.id
      yield* made.base.db
        .update(Out)
        .set({ delivery: "accepted", admission: "accepted", task_state: "open" })
        .where(eq(Out.id, task))
        .run()
        .pipe(Effect.orDie)

      const scopeOf = () => InterlinkPeerScope.scopeOf(made.base.db, PEER, CONTEXT)
      /** One reread of the scope with the given contact; returns whether a round is now due, and clears it. */
      const readWith = (contact: RegisteredContact, value: Validity = valid) =>
        Effect.gen(function* () {
          now.value = value
          now.contact = contact
          made.base.peer.rereads.add(KEY)
          yield* made.worker.pass
          const due = (yield* scopeOf())?.reconcile_due ?? null
          yield* made.base.db.update(Scopes).set({ reconcile_due: null }).run().pipe(Effect.orDie)
          return due !== null
        })

      // The first read records the contact; nothing to compare.
      expect(yield* readWith(none)).toBe(false)
      // A first publication: the contact appears. Not a proven restart.
      expect(yield* readWith(first)).toBe(false)
      // Unchanged.
      expect(yield* readWith(first)).toBe(false)
      // A new incarnation on the same endpoint (a restart that sent no hint): one round.
      expect(yield* readWith({ ...first, bootID: "boot-fixture-2", addressVersion: "2" })).toBe(true)
      // A changed endpoint alone: one round.
      expect(
        yield* readWith({
          ...first,
          endpoints: ["https://127.0.0.1:41002"],
          bootID: "boot-fixture-2",
          addressVersion: "2",
        }),
      ).toBe(true)
      // The contact disappears while the read stays valid: nothing. (This isolates the comparison: on an ended read
      // the end clears any round in the same step, so the ended control below cannot tell the two comparisons apart.)
      expect(yield* readWith(none)).toBe(false)
      // It reappears unchanged from before it disappeared: an appearance, nothing.
      expect(
        yield* readWith({
          ...first,
          endpoints: ["https://127.0.0.1:41002"],
          bootID: "boot-fixture-2",
          addressVersion: "2",
        }),
      ).toBe(false)
      // Control, value to empty on an ended read: the scope ends, its task closes, and no round is due.
      expect(yield* readWith(none, ended)).toBe(false)
      expect((yield* scopeOf())?.state).toBe("ended")
    }),
)
