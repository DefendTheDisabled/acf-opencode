export * as ContextRelease from "./release.js"

import { Context, Effect, Layer } from "effect"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import type { ContextDomain } from "@opencode/plugin/effect/acf-context"
import type { Session } from "@opencode/schema/session"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Bus } from "../../bus.js"
import { Database } from "../../database/database.js"
import type { SessionContext } from "../../session/context.js"
import { SessionHistory } from "../../session/history.js"
import { SessionCompaction } from "../../session/compaction.js"
import { InstructionState } from "../../session/instruction-state.js"
import { Instructions } from "../../instructions/index.js"
import { ContextHooks } from "./hooks.js"
import { ContextOwners } from "./owners.js"
import { ContextReadings } from "./readings.js"
import { ContextStore } from "./store.js"

export const WARNING =
  "Releasing restores the raw conversation and stops context-management labels. A long session may become too large to send while its context owner is off and automatic compaction is disabled. Re-enable the owner, turn on automatic compaction, or run /compact if needed."

/** On-demand only: use upstream's raw history and its estimator, never the presented loader or an owner counter. */
export const preview = Effect.fn("ContextRelease.preview")(function* (
  db: Database.Interface["db"],
  selection: SessionContext.Selection,
  model: SessionContext.Loaded["model"],
) {
  const messages = yield* SessionHistory.load(db, selection.session.id, model.ref)
  const initial =
    (yield* InstructionState.current(db, selection.session.id)) !== undefined
      ? yield* InstructionState.initial(db, selection.session.id, selection.instructions)
      : (yield* InstructionState.preview(
          db,
          selection.session.id,
          selection.instructions,
          yield* Instructions.read(selection.instructions),
          InstructionState.dateTextsOf(messages),
        )).initial
  const estimate = SessionCompaction.estimatePrompt({
    ...selection,
    model,
    initial,
    // Measured assistant usage belongs to the managed request, not this raw history. Force a full raw estimate.
    messages: messages
      .map((message) => (message.type === "assistant" ? { ...message, tokens: undefined } : message))
      .filter(
        (message) =>
          !(
            message.type === "system" &&
            message.metadata?.notice === "instructions" &&
            message.metadata.instructionsRebaselined
          ),
      ),
  })
  const limit =
    model.limit.input && model.limit.context
      ? Math.min(model.limit.input, model.limit.context)
      : model.limit.input || model.limit.context
  return { tokens: estimate.measured + estimate.estimated, limit, warning: WARNING }
})

export interface Interface extends Pick<ContextDomain, "release" | "reenroll" | "readings"> {
  readonly status: (sessionID: Session.ID) => Effect.Effect<{
    readonly enrolled: boolean
    readonly released: boolean
    readonly owner?: string
    readonly status: ContextOwners.Status
  }>
}
export class Service extends Context.Service<Service, Interface>()("@opencode/acf/ContextRelease") {}
export const make = Effect.fn("ContextRelease.make")(function* () {
  const db = (yield* Database.Service).db
  const bus = yield* Bus.Service
  const store = yield* ContextStore.Service
  const owners = yield* ContextOwners.Service
  const hooks = yield* ContextHooks.Service
  return Service.of({
    status: (sessionID) =>
      Effect.gen(function* () {
        const state = yield* store.session(sessionID)
        return {
          enrolled: state?.owner !== undefined,
          released: state?.releasedSeq !== undefined,
          ...(state?.owner === undefined ? {} : { owner: state.owner }),
          status: owners.status(state),
        }
      }),
    release: (sessionID) =>
      Effect.gen(function* () {
        const state = yield* store.session(sessionID)
        if (!state?.owner || state.releasedSeq !== undefined) return
        yield* bus.publish(AcfContextEvent.Released, { sessionID, owner: state.owner })
        yield* hooks.lifecycle({ type: "release", sessionID })
      }),
    reenroll: owners.reenroll,
    readings: (sessionID, options) => ContextReadings.read(db, sessionID, options),
  })
})
export const node = makeLocationNode({
  service: Service,
  deps: [Database.node, Bus.node, ContextStore.node, ContextOwners.node, ContextHooks.node],
  layer: Layer.effect(Service, make()),
})
