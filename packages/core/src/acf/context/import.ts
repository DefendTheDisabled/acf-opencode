export * as ContextImport from "./import.js"

import { Effect } from "effect"
import type { ImportCommitInput, RegisterInput } from "@opencode/plugin/effect/acf-context"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import type { Session } from "@opencode/schema/session"
import type { Bus } from "../../bus.js"
import type { ContextCommit } from "./commit.js"
import type { ContextStore } from "./store.js"
import { ContextRecords } from "./records.js"

/** Called under ContextCommit's lock, after C0 validation. One event owns enrollment, records, state and map. */
export const commit = Effect.fn("ContextImport.commit")(function* (
  bus: Bus.Interface,
  sessionID: Session.ID,
  owner: RegisterInput,
  current: ContextStore.SessionState | undefined,
  input: ImportCommitInput,
  prepared: ContextCommit.Prepared,
  invalidate: (sessionID: Session.ID, reason: string) => Effect.Effect<void>,
  refresh: (sessionID: Session.ID) => Effect.Effect<void>,
  source?: string,
) {
  const result = prepared.validation
  if (input.dryRun)
    return {
      ok: true,
      revision: current?.revision ?? 0,
      normalized: result.normalized,
      closure: result.closure,
    } as const
  const event = yield* bus.publish(AcfContextEvent.Committed, {
    sessionID,
    owner: owner.owner,
    base: input.base,
    author: { kind: "import", messageID: prepared.author!.message.id, seq: prepared.author!.seq },
    records: prepared.records,
    ...ContextRecords.retire(input, result),
    supersede: input.supersede ?? [],
    normalized: result.normalized,
    state: input.state,
    labels: input.labels,
    delta: input.delta,
    ...(current?.owner === undefined || current.ownerSource !== source
      ? { enrollment: { owner: owner.owner, api: owner.api, template: owner.labels ?? null, source: source ?? null } }
      : {}),
    labelMap: input.labelMap,
  })
  // The durable enrollment must invalidate pending predicates before any post-import invalidation yields.
  if (event.data.enrollment) yield* refresh(sessionID)
  // Match C0, including map-only imports: invalidation follows the record/template change, not opaque state.
  if (input.records.length || input.retire?.length || input.supersede?.length || input.labels !== undefined)
    yield* invalidate(sessionID, AcfContextEvent.Committed.type)
  // The author installs its own post-import state from this result; only transfer import sends lifecycle(import).
  return { ok: true, revision: event.durable.seq, normalized: result.normalized, closure: result.closure } as const
})
