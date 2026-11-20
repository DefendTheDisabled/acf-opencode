export * as InterlinkPeerFacts from "./facts.js"

import { Effect } from "effect"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import type { Model } from "@opencode/schema/model"
import { Form } from "../../../form.js"
import { Permission } from "../../../permission.js"
import type { SessionSchema } from "../../../session/schema.js"
import { InterlinkIdentity } from "../identity.js"
import { InterlinkText } from "../text.js"
import type { InterlinkBase } from "../base.js"
import type { InterlinkReads } from "../reads.js"
import type {
  InputFacts,
  Model as PeerModel,
  SessionActivity,
  SessionAttestation,
  SessionDescriptor,
  SessionID,
} from "../network/contract.js"
import { InterlinkPeerItems } from "./items.js"

// ACF: CP-ocp-113 (K 3.2 step 10, 6.1, 8.1; CP-ocp-113 3.2; slice 4). What B reports of its own sessions: a
// session's descriptor and activity, the facts stored with an accepted input, and a holder's first-hand attestation
// on the items K writes for it. Read-only. A cold project is never built: its sessions are described from their
// stored facts, marked `stored`, and only an already loaded Location is read (K 8.1, C8 condition 3).

const peerModel = (ref: Model.Ref | undefined): PeerModel | null =>
  ref === undefined
    ? null
    : { providerID: ref.providerID, modelID: ref.id, ...(ref.variant === undefined ? {} : { variant: ref.variant }) }

export const make = (base: InterlinkBase.Part, readPart: InterlinkReads.Part) =>
  Effect.gen(function* () {
    const stamp = (ms: number) => base.peer.items!.stamp(ms)

    /** The session's identity: read in its own Location when that is loaded, else its stored facts. */
    const identityOf = Effect.fnUntraced(function* (session: SessionSchema.Info) {
      if (!(yield* readPart.loaded(session))) return { identity: InterlinkIdentity.stored(session), loaded: false }
      const read = yield* readPart.identify(session).pipe(
        Effect.map((found) => found.identity),
        Effect.catchTag("AcfInterlink.Refused", () => Effect.succeed(undefined)),
      )
      return read === undefined
        ? { identity: InterlinkIdentity.stored(session), loaded: false }
        : { identity: read, loaded: true }
    })

    const describeIdentity = (
      session: SessionSchema.Info,
      identity: AcfAgentIdentity.Info,
      loaded: boolean,
    ): SessionDescriptor => ({
      sessionID: session.id as SessionID,
      projectID: session.projectID,
      projectLabel: identity.projectLabel ?? null,
      agentID: identity.agentID ?? session.agent ?? null,
      profileAlias: identity.profile.state === "known" ? identity.profile.alias : null,
      selectedModel: peerModel(identity.selectedModel),
      servedModel: identity.served.state === "known" ? peerModel(identity.served.model) : null,
      topLevel: true,
      verification: loaded ? "loaded" : "stored",
    })

    const descriptor = Effect.fnUntraced(function* (session: SessionSchema.Info) {
      const read = yield* identityOf(session)
      return describeIdentity(session, read.identity, read.loaded)
    })

    /**
     * K 8.1 "waiting for its user": pending permission asks and open questions in an already loaded Location, a count
     * with no content. Neither records when it was raised, so `since` is null (v0.10.3, settled at dd5a).
     */
    const waiting = Effect.fnUntraced(function* (session: SessionSchema.Info) {
      if (!(yield* readPart.loaded(session))) return null
      const asks = yield* readPart
        .located(session, () =>
          Effect.gen(function* () {
            const permissions = yield* Permission.Service
            const forms = yield* Form.Service
            return (
              (yield* permissions.forSession(session.id)).length + (yield* forms.list({ sessionID: session.id })).length
            )
          }),
        )
        .pipe(Effect.catchTag("AcfInterlink.Refused", () => Effect.succeed(0)))
      return asks === 0 ? null : { since: null, asks }
    })

    /** The session's condition as native status reads it (`il/status.ts` `condition`), typed. */
    const activity = Effect.fnUntraced(function* (session: SessionSchema.Info) {
      if (yield* base.execution.isActive(session.id)) {
        const retry = yield* readPart.retrying(session.id)
        return {
          state: "running",
          retrying:
            retry === undefined
              ? null
              : { attempt: retry.attempt, at: stamp(retry.at), error: InterlinkText.providerError(retry.error) },
          waitingForUser: yield* waiting(session),
        } satisfies SessionActivity as SessionActivity
      }
      if (session.outcome === "interrupted") return { state: "stopped" } satisfies SessionActivity as SessionActivity
      if (session.outcome === "failed") {
        const error = yield* readPart.failure(session.id)
        return {
          state: "failed",
          error: error === undefined ? null : InterlinkText.providerError(error),
        } satisfies SessionActivity as SessionActivity
      }
      return {
        state: "idle",
        inputUnread: yield* InterlinkPeerItems.inputUnread(base.db, session.id as SessionID),
      } satisfies SessionActivity as SessionActivity
    })

    /** The facts stored with an accepted input (K 3.2 step 10); its caller sets `started` and `inputState`. */
    const describe = Effect.fnUntraced(function* (sessionID: SessionID) {
      const observedAt = stamp(yield* base.now)
      const session = yield* base.store.get(sessionID as SessionSchema.ID)
      if (session === undefined)
        return {
          sessionID,
          started: null,
          inputState: "pending",
          activity: null,
          recipient: {
            sessionID,
            projectID: "",
            projectLabel: null,
            agentID: null,
            profileAlias: null,
            selectedModel: null,
            servedModel: null,
            topLevel: true,
            verification: "stored",
          },
          observedAt,
        } satisfies InputFacts as InputFacts
      return {
        sessionID,
        started: null,
        inputState: "pending",
        activity: yield* activity(session),
        recipient: yield* descriptor(session),
        observedAt,
      } satisfies InputFacts as InputFacts
    })

    /** The holder's first-hand attestation on an item K writes for it (K 6.1): its current selection. */
    const attest = Effect.fnUntraced(function* (sessionID: SessionID) {
      const session = yield* base.store.get(sessionID as SessionSchema.ID)
      if (session === undefined) return { sessionID, projectID: "", scope: "selection" } satisfies SessionAttestation
      const read = yield* identityOf(session)
      const described = describeIdentity(session, read.identity, read.loaded)
      return {
        sessionID,
        projectID: described.projectID,
        ...(described.projectLabel === null ? {} : { projectLabel: described.projectLabel }),
        ...(described.agentID === null ? {} : { agentID: described.agentID }),
        ...(described.profileAlias === null ? {} : { profileAlias: described.profileAlias }),
        ...(described.selectedModel === null ? {} : { selectedModel: described.selectedModel }),
        ...(described.servedModel === null ? {} : { servedModel: described.servedModel }),
        scope: "selection",
      } satisfies SessionAttestation as SessionAttestation
    })

    return { descriptor, activity, describe, attest }
  })

export type Part = Effect.Success<ReturnType<typeof make>>
