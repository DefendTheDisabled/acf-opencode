export * as ContextOwnership from "./ownership.js"

import { desc, eq } from "drizzle-orm"
import { Effect, Option } from "effect"
import type { Session } from "@opencode/schema/session"
import type { Database } from "../../database/database.js"
import { SessionMessageTable } from "../../session/sql.js"
import type { Snapshot } from "./inventory.js"
import type { ContextOwners } from "./owners.js"
import type { ContextStore } from "./store.js"
import type { ContextTakeover } from "./takeover.js"

export type Handover = (
  sessionID: Session.ID,
  input: {
    readonly owner: string
    readonly revision: number
    readonly newestSeq: number
    readonly check: Effect.Effect<boolean>
  },
) => Effect.Effect<"handed-over" | "stale" | "deferred">
export interface Input extends ContextOwners.EnrollmentInput {
  /** A retry may reuse an existing assistant row. Its answer must never land behind a new boundary. */
  readonly resumed?: boolean
}
export interface Dependencies {
  readonly db: Database.Interface["db"]
  readonly owners: ContextOwners.Interface
  readonly store: ContextStore.Interface
  readonly inventory: () => Snapshot
  readonly handover: Handover
  readonly takeover?: ReturnType<typeof ContextTakeover.make>
}

const foreign = (deps: Dependencies, state: ContextStore.SessionState) => {
  const candidate = deps.owners.current()
  return candidate !== undefined && candidate.input.owner !== state.owner
}

/** Above the plugin and context-owner layers: neither layer needs to depend on the other. */
export const resolve = Effect.fn("ContextOwnership.resolve")(function* (deps: Dependencies, input: Input) {
  const state = yield* deps.store.session(input.sessionID)
  // Import enrollment invalidates that session's previous owns answer; it does not override a fresh decline.
  deps.owners.refresh(state, input.sessionID)
  if (!state?.owner || state.handoverID !== undefined) {
    if (state?.owner && state.handoverID !== undefined && deps.takeover && foreign(deps, state)) {
      const actual = input.resumed ? state : yield* deps.takeover(input, state)
      return deps.owners.mode(actual, input.sessionID)
    }
    const enrolled = yield* deps.owners.enroll(input)
    if (deps.owners.status(enrolled ?? state, input.sessionID) !== "failing") deps.owners.unavailable(input.sessionID)
    return deps.owners.mode(enrolled ?? state, input.sessionID)
  }
  const decision = yield* deps.owners.decide(input, state.owner)
  if (decision && Option.isSome(decision.answer) && decision.answer.value) {
    const enrolled = yield* deps.owners.enroll(input)
    deps.owners.unavailable(input.sessionID)
    return deps.owners.mode(enrolled ?? state, input.sessionID)
  }
  if (decision && Option.isNone(decision.answer)) {
    // Only a throw sets a durable reason in ContextOwners.decide. An overrun logs, but creates no stored notice.
    return "managed" as const
  }
  const inventory = deps.inventory()
  const declined = decision && Option.isSome(decision.answer) && !decision.answer.value && decision.current()
  const removed = () =>
    deps.owners.get(state.owner!) === undefined &&
    inventory.complete &&
    ((state.ownerSource !== undefined && !inventory.requested.has(state.ownerSource)) ||
      inventory.disabled?.has(state.owner!) === true) &&
    !inventory.loaded.has(state.owner!)
  if (!declined && !removed()) {
    const reason =
      deps.owners.get(state.owner) !== undefined
        ? undefined
        : !state.ownerSource
          ? `${state.owner} not loaded; its installation source is not recorded`
          : !inventory.complete
            ? `${state.owner} not loaded; ${inventory.reason ?? "plugin activation or its request list is incomplete"}`
            : inventory.loaded.has(state.owner)
              ? `${state.owner} is loaded but has not registered as context owner`
              : `${state.owner} is still requested but has not registered; remove its configuration entry to use compaction`
    deps.owners.unavailable(input.sessionID, reason)
    return "managed" as const
  }
  if (input.resumed) {
    deps.owners.unavailable(
      input.sessionID,
      deps.owners.status(state, input.sessionID) === "absent" ? `${state.owner} not loaded` : undefined,
    )
    return "managed" as const
  }
  const newest = yield* deps.db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, input.sessionID))
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  const result = yield* deps.handover(input.sessionID, {
    owner: state.owner,
    revision: state.revision,
    newestSeq: newest?.seq ?? 0,
    check: Effect.sync(() =>
      declined
        ? decision!.current() && Option.isSome(decision!.answer) && decision!.answer.value === false
        : deps.inventory() === inventory && removed(),
    ),
  })
  deps.owners.unavailable(
    input.sessionID,
    result === "handed-over" || deps.owners.status(state, input.sessionID) !== "absent"
      ? undefined
      : `${state.owner} not loaded`,
  )
  if (result === "handed-over" && deps.takeover && foreign(deps, state)) {
    const actual = yield* deps.store.session(input.sessionID)
    return deps.owners.mode(actual ? yield* deps.takeover(input, actual) : actual, input.sessionID)
  }
  return result === "handed-over" ? ("native" as const) : ("managed" as const)
})

export const make = (deps: Dependencies) => ({ resolve: (input: Input) => resolve(deps, input) })
