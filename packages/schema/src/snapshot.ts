export * as Snapshot from "./snapshot.js"

import { Schema } from "effect"
import { optional, PositiveInt } from "./schema.js"

export const ID = Schema.String.pipe(Schema.brand("Snapshot.ID"), Schema.annotate({ identifier: "Snapshot.ID" }))
export type ID = typeof ID.Type

/**
 * A pre-mutation path, coverage, saved-authority or staged-admission refusal. Late I/O/publication failure
 * is not a refusal and cannot claim that nothing changed.
 */
export const RefusalReason = Schema.Literals([
  "invalid_restore_target",
  "nested_repository_boundary",
  "gitlink_pointer",
  "incomplete_coverage",
  "imported_history_files",
  "baseline_unavailable",
  "saved_authority_unavailable",
  "unresolved_marker",
  "staged_resume",
]).annotate({ identifier: "Snapshot.RefusalReason" })
export type RefusalReason = typeof RefusalReason.Type

/** A refused restore. `path` is the project-relative path the refusal stopped at, omitted when it is unsafe to show. */
export const Refusal = Schema.Struct({
  reason: RefusalReason,
  path: Schema.String.pipe(optional),
}).annotate({ identifier: "Snapshot.Refusal" })
export interface Refusal extends Schema.Schema.Type<typeof Refusal> {}

/** A stamp describes this attempt only. Absence is unknown, never implicit coverage. */
export const Coverage = Schema.Struct({
  status: Schema.Literals(["covered", "uncovered", "unavailable"]),
}).annotate({ identifier: "Snapshot.Coverage" })
export interface Coverage extends Schema.Schema.Type<typeof Coverage> {}

export const CauseCode = Schema.Literals([
  "prepare",
  "scope",
  "capture",
  "clone",
  "fetch",
  "checkout",
  "reset",
  "create",
  "refresh",
  "write_tree",
  "list_files",
  "diff",
  "restore",
  "pack",
]).annotate({ identifier: "Snapshot.CauseCode" })

/** Presentation survives attempt replacement; it is not file-restore authority. */
export const Presentation = Schema.Struct({
  scope: Schema.String,
  episode: Schema.String,
  /** Present only when this assistant was registered as affected in this episode. */
  ordinal: PositiveInt.pipe(optional),
  fingerprint: Schema.String,
  condition: Schema.String,
  notice: Schema.Literals(["first", "changed", "cadence"]).pipe(optional),
  text: Schema.String.pipe(optional),
  acknowledge: Schema.Boolean.pipe(optional),
  resumed: Schema.Boolean.pipe(optional),
}).annotate({ identifier: "Snapshot.Presentation" })
export interface Presentation extends Schema.Schema.Type<typeof Presentation> {}
