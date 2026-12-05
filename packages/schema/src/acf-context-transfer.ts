export * as AcfContextTransfer from "./acf-context-transfer.js"

import { Effect, Schema } from "effect"
import { SessionID } from "./session-id.js"
import { SessionMessage } from "./session-message.js"
import { NonNegativeInt, optional } from "./schema.js"

const id = SessionMessage.ID
const nullable = Schema.NullOr
const interval = Schema.Struct({ lo: NonNegativeInt, hi: NonNegativeInt })
const template = Schema.Struct({
  emit: Schema.Boolean,
  separator: Schema.String,
  open: Schema.String,
  prefix: Schema.String,
  blockPrefix: Schema.String,
  minDigits: NonNegativeInt,
  close: Schema.String,
})
const tool = Schema.Struct({ messageID: id, callID: Schema.String })
const text = Schema.Struct({ messageID: id, ordinal: NonNegativeInt })
const row = Schema.Struct({ messageID: id })
const base = { id: Schema.String, meta: optional(Schema.Unknown) }
const lifetime = [
  { recoverable: optional(Schema.Literal(false)), unit: optional(Schema.String) },
  { recoverable: Schema.Literal(true) },
] as const
const record = Schema.Union([
  Schema.Struct({
    ...base,
    kind: Schema.Literal("omit"),
    intervals: Schema.Array(interval),
    keep: optional(Schema.Array(id)),
    unit: optional(Schema.String),
  }),
  Schema.Struct({ ...base, kind: Schema.Literal("carrier"), anchor: id, text: Schema.String }),
  ...lifetime.map((fields) =>
    Schema.Struct({
      ...base,
      ...fields,
      kind: Schema.Literal("replace"),
      target: tool,
      field: Schema.Literal("tool.output"),
      value: Schema.String,
    }),
  ),
  Schema.Struct({
    ...base,
    kind: Schema.Literal("replace"),
    target: tool,
    field: Schema.Literal("tool.input"),
    value: Schema.Record(Schema.String, Schema.Unknown),
    unit: optional(Schema.String),
  }),
  ...lifetime.map((fields) =>
    Schema.Struct({
      ...base,
      ...fields,
      kind: Schema.Literal("replace"),
      target: Schema.Union([text, row]),
      field: Schema.Literal("text"),
      value: Schema.String,
    }),
  ),
  Schema.Struct({ ...base, kind: Schema.Literal("dropItem"), target: tool, unit: optional(Schema.String) }),
  Schema.Struct({ ...base, kind: Schema.Literal("hideCarrier"), carrier: Schema.String }),
])

/** Versioned ACF storage snapshot. Opaque owner blobs/deltas are carried, never interpreted by Core. */
export const Snapshot = Schema.Struct({
  version: Schema.Literals([1, 2]),
  seqs: Schema.Array(Schema.Struct({ id, seq: NonNegativeInt })),
  session: Schema.Struct({
    owner: nullable(Schema.String),
    owner_source: nullable(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
    schema_version: NonNegativeInt,
    api_version: NonNegativeInt,
    revision: NonNegativeInt,
    state_version: nullable(NonNegativeInt),
    state: Schema.Unknown,
    template: nullable(template),
    released_seq: nullable(NonNegativeInt),
    handover_id: nullable(id).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
    enrolled_seq: NonNegativeInt,
    // Core checks the v2 owner and enrollment invariants on import. A v1 export never includes this field.
    tenure_seq: optional(Schema.Int),
    fork_parent: nullable(SessionID),
    fork_through: nullable(Schema.Int),
  }),
  records: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      owner: Schema.String,
      kind: Schema.Literals(["omit", "carrier", "replace", "dropItem", "hideCarrier"]),
      targets: Schema.Array(id),
      body: Schema.Struct({ record, keep: optional(Schema.Array(id)), authorMessageID: optional(id) }),
      omission: nullable(Schema.Struct({ intervals: Schema.Array(interval), keep: Schema.Array(NonNegativeInt) })),
      author_message_id: nullable(id),
      author_seq: NonNegativeInt,
      created_seq: NonNegativeInt,
      commit_rev: NonNegativeInt,
      ordinal: NonNegativeInt,
      anchor_seq: nullable(NonNegativeInt),
      anchor_time: nullable(Schema.Number),
      unit: nullable(Schema.String),
      supersedes: Schema.Array(Schema.String),
      target_message_id: nullable(id),
      retired_rev: nullable(NonNegativeInt),
      retired_reason: nullable(Schema.Literals(["owner", "closure", "released", "content-changed"])),
      content_hash: nullable(
        Schema.Array(
          Schema.Struct({
            target: Schema.Union([tool, text, row]),
            hash: Schema.String,
          }),
        ),
      ),
      meta: nullable(Schema.Struct({ value: Schema.Unknown })),
    }),
  ),
  commits: Schema.Array(
    Schema.Struct({
      revision: NonNegativeInt,
      author_kind: Schema.Literals(["tool-call", "preparation", "operator", "import"]),
      author_message_id: id,
      author_seq: NonNegativeInt,
      delta: nullable(Schema.Struct({ value: Schema.Unknown })),
      delta_stale: Schema.Boolean,
      normalized: Schema.Array(Schema.Struct({ record: Schema.String, kept: Schema.Array(id) })),
    }),
  ),
  readings: Schema.Array(
    Schema.Struct({ assistant_message_id: id, revision: NonNegativeInt, attempt: NonNegativeInt }),
  ),
  labels: Schema.Array(Schema.Struct({ message_id: id, ordinal: NonNegativeInt, seq: NonNegativeInt })),
}).annotate({ identifier: "AcfContextTransfer.Snapshot" })
export type Snapshot = typeof Snapshot.Type
