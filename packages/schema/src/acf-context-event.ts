export * as AcfContextEvent from "./acf-context-event.js"

import { Schema } from "effect"
import { Event } from "./event.js"
import { SessionID } from "./session-id.js"
import { SessionMessage } from "./session-message.js"
import { DateTimeUtcFromMillis, optional } from "./schema.js"

const options = { durable: { aggregate: "sessionID", version: 1 } } as const
const base = { sessionID: SessionID }
const reason = Schema.Literals(["owner", "content-changed", "released", "closure"])
const template = Schema.Struct({
  emit: Schema.Boolean,
  separator: Schema.String,
  open: Schema.String,
  prefix: Schema.String,
  blockPrefix: Schema.String,
  minDigits: Schema.Int,
  close: Schema.String,
})
const enrollment = {
  owner: Schema.String,
  api: Schema.Int,
  template: Schema.NullOr(template),
  source: optional(Schema.NullOr(Schema.String)),
}

export const Enrolled = Event.durable({
  type: "context.enrolled",
  ...options,
  schema: {
    ...base,
    ...enrollment,
  },
})

// The service has already validated these records with the frozen C0 validator.
// Events carry the resolved author/targets/anchors; projection never reloads history.
export const Committed = Event.durable({
  type: "context.committed",
  ...options,
  schema: {
    ...base,
    owner: Schema.String,
    base: Schema.Int,
    author: Schema.Struct({
      kind: Schema.Literals(["tool-call", "preparation", "operator", "import"]),
      messageID: SessionMessage.ID,
      seq: Schema.Int,
    }),
    records: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        kind: Schema.Literals(["omit", "carrier", "replace", "dropItem", "hideCarrier"]),
        body: Schema.Unknown,
        targets: Schema.Array(SessionMessage.ID),
        omission: optional(
          Schema.Struct({
            intervals: Schema.Array(Schema.Struct({ lo: Schema.Int, hi: Schema.Int })),
            keep: Schema.Array(Schema.Int),
          }),
        ),
        authorMessageID: SessionMessage.ID,
        authorSeq: Schema.Int,
        anchorSeq: optional(Schema.Int),
        anchorTime: optional(DateTimeUtcFromMillis),
        unit: optional(Schema.String),
        contentHash: optional(
          Schema.Array(
            Schema.Struct({
              target: Schema.Union([
                Schema.Struct({ messageID: SessionMessage.ID, callID: Schema.String }),
                Schema.Struct({ messageID: SessionMessage.ID, ordinal: Schema.Int }),
                Schema.Struct({ messageID: SessionMessage.ID }),
              ]),
              hash: Schema.String,
            }),
          ),
        ),
      }),
    ),
    retire: Schema.Array(Schema.String),
    // Complete derived stamp plan, including retired consumers; not CommitResult's newly-retired report.
    closure: Schema.Array(Schema.String),
    supersede: Schema.Array(Schema.Struct({ by: Schema.String, ids: Schema.Array(Schema.String) })),
    normalized: Schema.Array(Schema.Struct({ record: Schema.String, kept: Schema.Array(SessionMessage.ID) })),
    state: optional(Schema.Struct({ version: Schema.Int, blob: Schema.Unknown })),
    labels: optional(Schema.NullOr(template)),
    delta: optional(Schema.Unknown),
    // Import-only internal facts. C0's public import API and its validation remain unchanged.
    enrollment: optional(Schema.Struct(enrollment)),
    labelMap: optional(Schema.Array(Schema.Struct({ messageID: SessionMessage.ID, ordinal: Schema.Int }))),
  },
})

export const Retired = Event.durable({
  type: "context.retired",
  ...options,
  schema: { ...base, ids: Schema.Array(Schema.String), reason },
})
/** Shared mechanism: an owner-free local presentation becomes one native checkpoint and its row unit. */
export const HandedOver = Event.durable({
  type: "context.handedOver",
  ...options,
  schema: {
    ...base,
    owner: Schema.String,
    base: Schema.Int,
    newestSeq: Schema.Int,
    summary: Schema.String,
    metadata: SessionMessage.CompactionCompleted.fields.metadata,
    model: SessionMessage.CompactionCompleted.fields.model,
    // User media stays externalized; no hydrated bytes are retained in the durable event.
    rows: Schema.Array(SessionMessage.MediaInfo),
  },
})

/** A different owner starts from an exact, already committed handover. Not an ordinary enrollment. */
export const TakenOver = Event.durable({
  type: "context.takenOver",
  ...options,
  schema: {
    ...base,
    previousOwner: Schema.String,
    handoverID: SessionMessage.ID,
    base: Schema.Int,
    enrollment: Schema.Struct(enrollment),
  },
})

// Decode-only v1 history for persist:true hosts. No current publishers, projectors or public API exports.
const released = Event.durable({
  type: "context.released",
  ...options,
  schema: { ...base, owner: Schema.String },
})
const reenrolled = Event.durable({
  type: "context.reenrolled",
  ...options,
  schema: { ...base, owner: Schema.String },
})
// Deliberately absent from SessionEvent.Definitions and the public event manifest.
export const DurableDefinitions = Event.inventory(
  Enrolled,
  Committed,
  Retired,
  HandedOver,
  TakenOver,
  released,
  reenrolled,
)
