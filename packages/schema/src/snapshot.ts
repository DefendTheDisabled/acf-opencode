export * as Snapshot from "./snapshot.js"

import { Schema } from "effect"

export const ID = Schema.String.pipe(Schema.brand("Snapshot.ID"), Schema.annotate({ identifier: "Snapshot.ID" }))
export type ID = typeof ID.Type

/**
 * Why a restore was refused before it changed any file: a selected path could not be validated as a plain
 * file target, lies inside a separate Git repository, or is recorded in the snapshot as a gitlink.
 */
export const RefusalReason = Schema.Literals([
  "invalid_restore_target",
  "nested_repository_boundary",
  "gitlink_pointer",
]).annotate({ identifier: "Snapshot.RefusalReason" })
export type RefusalReason = typeof RefusalReason.Type

/** A refused restore. `path` is the project-relative path the refusal stopped at, omitted when it is unsafe to show. */
export const Refusal = Schema.Struct({
  reason: RefusalReason,
  path: Schema.optional(Schema.String),
}).annotate({ identifier: "Snapshot.Refusal" })
export interface Refusal extends Schema.Schema.Type<typeof Refusal> {}
