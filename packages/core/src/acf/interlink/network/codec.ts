// ACF: CP-ocp-114 (bounded revision-8 framing; no transport, configuration or K decisions).
export * as InterlinkNetworkCodec from "./codec.js"

import { Schema } from "effect"
import canonicalize from "canonicalize"
import { createHash } from "node:crypto"
import { visit } from "jsonc-parser"
import type { JSONPath } from "jsonc-parser"
import type { InterlinkNetworkContract } from "./contract.js"
import { InterlinkNetworkFormat } from "./format.js"

export const MAX_FRAME_BYTES = 4 * 1024 * 1024
export const MAX_ITEM_BYTES = 1024 * 1024
export const MAX_RESULT_BYTES = 2 * 1024 * 1024
export const MAX_DEPTH = 32
export const LOCAL_PROFILE = "local-1a-v1"
export const LOCAL_BIND_HOST = "127.0.0.1"
const encoder = new TextEncoder()
const forbidden = new Set(["__proto__", "prototype", "constructor"])
const exact =
  <T>() =>
  <S extends Schema.Codec<T>>(schema: S & ([T] extends [S["Type"]] ? unknown : never)) =>
    schema
const optional = Schema.optionalKey
const list = <S extends Schema.Constraint>(item: S, max?: number) => {
  const array = Schema.Array(item)
  return Schema.mutable(max === undefined ? array : array.check(Schema.isMaxLength(max)))
}
const nonempty = <S extends Schema.Constraint>(item: S, max?: number) => {
  const array = Schema.NonEmptyArray(item)
  return Schema.mutable(max === undefined ? array : array.check(Schema.isMaxLength(max)))
}
const unique = Schema.makeFilter<readonly string[]>((values) =>
  new Set(values).size === values.length ? undefined : "Duplicate IDs",
)
const string = (limit = 4096) =>
  Schema.String.check(
    Schema.makeFilter((s) =>
      s.isWellFormed() && encoder.encode(s).byteLength <= limit ? undefined : "Invalid or oversized UTF-8 string",
    ),
  )
const count = Schema.Number.check(
  Schema.makeFilter((n) => (Number.isSafeInteger(n) && n >= 0 ? undefined : "Expected a non-negative safe integer")),
)
const positive = count.check(Schema.makeFilter((n) => (n > 0 ? undefined : "Expected a positive count")))
const hash = string(52).check(
  Schema.makeFilter((s) => (InterlinkNetworkFormat.isHash(s) ? undefined : "Invalid SHA-256 encoding")),
)
const host = string(57).check(
  Schema.makeFilter((s) => (InterlinkNetworkFormat.isHostID(s) ? undefined : "Invalid HostID")),
)
const service = string(56).check(
  Schema.makeFilter((s) => (InterlinkNetworkFormat.isServiceID(s) ? undefined : "Invalid ServiceID")),
)
const admission = string(56).check(
  Schema.makeFilter((s) => (InterlinkNetworkFormat.isAdmissionID(s) ? undefined : "Invalid admission")),
)
const record = string(56).check(
  Schema.makeFilter((s) => (InterlinkNetworkFormat.isRecordID(s) ? undefined : "Invalid RecordID")),
)
const session = string(30).check(
  Schema.makeFilter((s) => (InterlinkNetworkFormat.isSessionID(s) ? undefined : "Invalid native session ID")),
)
const itemID = string(30).check(
  Schema.makeFilter((s) => (InterlinkNetworkFormat.isItemID(s) ? undefined : "Invalid native item ID")),
)
const context = Schema.declare<InterlinkNetworkContract.ContextID>(InterlinkNetworkFormat.isContextID)
const correlation = string(22).check(
  Schema.makeFilter((s) => (/^[A-Za-z0-9_-]{21}[AQgw]$/.test(s) ? undefined : "Invalid correlation ID")),
)
const revision = string(20).check(
  Schema.makeFilter((s) =>
    /^(0|[1-9][0-9]*)$/.test(s) && BigInt(s) <= 18446744073709551615n ? undefined : "Invalid uint64 revision",
  ),
)
const claim = string().check(Schema.makeFilter((s) => (/^[1-9][0-9]*$/.test(s) ? undefined : "Invalid claim number")))
const timestamp = string(128).check(
  Schema.makeFilter((s) => (isTimestamp(s) ? undefined : "Invalid RFC 3339 timestamp")),
)
const label = string(128),
  selector = string(512),
  text = string(),
  payloadText = string(MAX_ITEM_BYTES)
const literal = Schema.Literal,
  literals = Schema.Literals
export const Scalars = {
  hash,
  host,
  service,
  admission,
  record,
  session,
  itemID,
  context,
  correlation,
  revision,
  timestamp,
  label,
  selector,
  text,
  claim,
}
const Model = Schema.Struct({ providerID: selector, modelID: selector, variant: optional(selector) })
const Decider = Schema.Struct({
  serviceID: service,
  hostID: optional(host),
  component: label,
  rule: optional(text),
  revision: optional(revision),
  state: optional(text),
  limit: optional(text),
})
const Party = Schema.Struct({ hostID: host, serviceID: service, sessionID: optional(session) })
const Descriptor = Schema.Struct({
  sessionID: session,
  projectID: selector,
  projectLabel: Schema.NullOr(label),
  agentID: Schema.NullOr(selector),
  profileAlias: Schema.NullOr(selector),
  selectedModel: Schema.NullOr(Model),
  servedModel: Schema.NullOr(Model),
  topLevel: literal(true),
  verification: literals(["loaded", "stored"]),
})
const Activity = Schema.Union([
  Schema.Struct({
    state: literal("running"),
    retrying: Schema.NullOr(Schema.Struct({ attempt: positive, at: timestamp, error: text })),
    waitingForUser: Schema.NullOr(Schema.Struct({ since: Schema.NullOr(timestamp), asks: positive })),
  }),
  Schema.Struct({ state: literal("idle"), inputUnread: Schema.Boolean }),
  Schema.Struct({ state: literal("stopped") }),
  Schema.Struct({ state: literal("failed"), error: Schema.NullOr(text) }),
])
const InputState = literals(["pending", "admitted", "read", "withdrawn", "undeliverable"])
const ReturnedState = Schema.Struct({ state: literal("returned"), closedAt: timestamp, reason: optional(text) })
const CancelledState = Schema.Struct({
  state: literal("cancelled"),
  closedAt: timestamp,
  reason: optional(text),
  cause: literals(["caller-cancel", "user-withdrawal", "relationship-ended", "other"]),
})
const StoppedState = Schema.Struct({ state: literal("stopped"), closedAt: timestamp, reason: optional(text) })
const ClosedState = Schema.Struct({
  state: literal("closed"),
  closedAt: timestamp,
  reason: text,
  cause: literals(["no-return-tool", "deleted", "undo", "undeliverable", "relationship-ended", "other"]),
})
const BeforeInputState = Schema.Union([CancelledState, StoppedState, ClosedState])
const ClosedTaskState = Schema.Union([ReturnedState, BeforeInputState])
export const TaskState = exact<InterlinkNetworkContract.TaskState>()(
  Schema.Union([Schema.Struct({ state: literal("open"), reason: optional(text) }), ClosedTaskState]),
)
const inputFacts = {
  sessionID: session,
  started: Schema.NullOr(Schema.Boolean),
  inputState: InputState,
  activity: Schema.NullOr(Activity),
  recipient: Descriptor,
  observedAt: timestamp,
}
export const InputResult = exact<InterlinkNetworkContract.InputResult>()(
  Schema.Union([
    Schema.Struct({ ...inputFacts, kind: literal("task-input"), taskState: TaskState }),
    Schema.Struct({ ...inputFacts, kind: literal("start-input"), taskState: TaskState }),
    Schema.Struct({ ...inputFacts, kind: literal("message-input") }),
  ]),
)
export const FinalRefusal = exact<InterlinkNetworkContract.FinalRefusal>()(
  Schema.Struct({
    type: literal("refused"),
    reason: text,
    decidedBy: Decider,
    revisit: text,
    detail: optional(
      Schema.Struct({
        code: literals(["alias-required", "alias-unknown"]),
        agentID: selector,
        defaultAlias: Schema.NullOr(selector),
        aliases: list(selector, 128),
        aliasesComplete: Schema.Boolean,
      }),
    ),
  }),
)
const Tombstone = Schema.Struct({
  type: literal("tombstone"),
  at: timestamp,
  cause: literals(["cancelled-before-arrival", "withdrawn-before-arrival", "cancelled-before-session-created"]),
  causedByItemID: Schema.NullOr(itemID),
})
const beforeInputResult = Schema.Struct({
  sessionID: session,
  createdAt: Schema.NullOr(timestamp),
  taskState: BeforeInputState,
})
const ClosedBeforeInput = Schema.Struct({ type: literal("closed-before-input"), result: beforeInputResult })
const ClosedUnconfirmed = Schema.Struct({ type: literal("closed-input-unconfirmed"), result: beforeInputResult })
const InputKind = literals(["task", "start", "message"])
const AcceptedInput = Schema.Struct({
  itemID,
  kind: InputKind,
  digest: hash,
  decision: Schema.Struct({ type: literal("accepted"), result: InputResult }),
})
const RefusedInput = Schema.Struct({ itemID, kind: InputKind, digest: hash, decision: FinalRefusal })
const TombstonedInput = Schema.Struct({ itemID, kind: InputKind, digest: Schema.NullOr(hash), decision: Tombstone })
export const OriginalInputReceipt = exact<InterlinkNetworkContract.OriginalInputReceipt>()(
  Schema.Union([
    AcceptedInput,
    RefusedInput,
    TombstonedInput,
    Schema.Struct({ itemID, kind: literal("start"), digest: hash, decision: ClosedBeforeInput }),
    Schema.Struct({ itemID, kind: literal("start"), digest: hash, decision: ClosedUnconfirmed }),
  ]),
)
export const OriginDecision = exact<InterlinkNetworkContract.OriginDecision>()(AcceptedInput)
const CancelFate = Schema.Union([
  Schema.Struct({ kind: literals(["withdrawn-before-read", "notice-stored", "first-input-may-still-be-delivered"]) }),
  Schema.Struct({ kind: literal("notice-still-owed"), inputState: literal("read") }),
  Schema.Struct({ kind: literal("withdrawal-still-owed"), inputState: literal("admitted") }),
  Schema.Struct({ kind: literal("not-delivered"), inputState: literal("undeliverable") }),
])
export const CancelResult = exact<InterlinkNetworkContract.CancelResult>()(
  Schema.Union([
    Schema.Struct({ kind: literal("cancelled"), at: timestamp, input: CancelFate }),
    Schema.Struct({ kind: literal("closed-before-session-created"), at: timestamp }),
    Schema.Struct({
      kind: literal("already-closed"),
      state: ClosedTaskState,
      original: Schema.NullOr(OriginalInputReceipt),
    }),
    Schema.Struct({ kind: literal("never-admitted"), original: RefusedInput }),
    Schema.Struct({ kind: literal("tombstoned"), original: TombstonedInput }),
    Schema.Struct({ kind: literal("already-delivered") }),
  ]),
)
export const RecordedResult = exact<InterlinkNetworkContract.RecordedResult>()(
  Schema.Union([
    Schema.Struct({ kind: literal("return-recorded"), itemID, targetItemID: itemID, recordedAt: timestamp }),
    Schema.Struct({ kind: literal("notice-recorded"), itemID, targetItemID: itemID, recordedAt: timestamp }),
    Schema.Struct({ kind: literal("warning-recorded"), itemID, receivedAt: timestamp }),
  ]),
)
const Accepted = Schema.Struct({
  type: literal("accepted"),
  result: Schema.Union([InputResult, RecordedResult, CancelResult]),
})
export const FinalDecision = exact<InterlinkNetworkContract.FinalDecision>()(
  Schema.Union([Accepted, FinalRefusal, Tombstone, ClosedBeforeInput, ClosedUnconfirmed]),
)
const EndEvidence = Schema.Struct({
  contextID: context,
  affectedAdmissionIDs: nonempty(admission),
  endRecordIDs: nonempty(record),
  decidedBy: Schema.Struct({
    hostID: host,
    serviceID: optional(service),
    keyRole: literals(["root", "enroll", "home"]),
    operation: label,
  }),
  peerDecided: Schema.Boolean,
  observedAt: timestamp,
})
export const Ended = exact<InterlinkNetworkContract.Ended>()(
  Schema.Struct({ type: literal("ended"), stable: literal(true), evidence: EndEvidence }),
)
const Deferred = Schema.Struct({
  type: literal("deferred"),
  observation: text,
  decidedBy: Decider,
  retryAfter: optional(timestamp),
})
const Reserved = Schema.Struct({
  type: literal("reserved"),
  observation: text,
  decidedBy: Decider,
  retryAfter: optional(timestamp),
})
const Blocked = Schema.Struct({
  type: literal("blocked"),
  stable: literal(false),
  observation: text,
  decidedBy: Decider,
  revisit: text,
})
export const ReceiverObservation = exact<InterlinkNetworkContract.ReceiverObservation>()(
  Schema.Union([
    Schema.Struct({ type: literal("decided"), decision: FinalDecision }),
    Deferred,
    Reserved,
    Blocked,
    Ended,
  ]),
)
export const Binding = exact<InterlinkNetworkContract.Binding>()(
  Schema.Struct({ origin: admission, destination: admission }),
)
export const Attempt = exact<InterlinkNetworkContract.Attempt>()(
  Schema.Struct({
    context,
    originServiceID: service,
    destinationServiceID: service,
    itemID,
    digest: hash,
    claim,
    binding: Binding,
  }),
)
export const JsonValue: Schema.Codec<InterlinkNetworkContract.JsonValue> = Schema.suspend(() =>
  Schema.Union([
    Schema.Null,
    Schema.Boolean,
    Schema.Number.check(Schema.makeFilter((n) => (Number.isSafeInteger(n) ? undefined : "Expected a safe integer"))),
    string(),
    Schema.mutable(Schema.Array(JsonValue)),
    Schema.Record(Schema.String, JsonValue),
  ]),
)
const Measurement = Schema.Struct({ format: label, value: JsonValue }).check(
  Schema.makeFilter((value) => {
    try {
      assertJson(value.value, 8)
      return encoder.encode(canonicalize(value) ?? "").byteLength <= 32768 ? undefined : "Oversized measurement"
    } catch {
      return "Invalid measurement"
    }
  }),
)
const Attestation = Schema.Struct({
  sessionID: session,
  projectID: selector,
  projectLabel: optional(label),
  agentID: optional(selector),
  profileAlias: optional(selector),
  selectedModel: optional(Model),
  servedModel: optional(Model),
  scope: literals(["authorship", "selection"]),
})
const MessagePayload = Schema.Union([
  Schema.Struct({ type: literal("plain"), text: payloadText, delivery: literals(["queue", "steer"]) }),
  Schema.Struct({
    type: literal("caller-citation"),
    taskID: itemID,
    text: payloadText,
    delivery: literals(["queue", "steer"]),
  }),
  Schema.Struct({
    type: literal("holder-citation"),
    taskID: itemID,
    text: payloadText,
    delivery: literals(["queue", "steer"]),
    sourceState: TaskState,
    originDecision: OriginDecision,
  }),
])
export const ReturnPayload = Schema.Struct({
  taskID: itemID,
  text: payloadText,
  reportedAt: timestamp,
  sourceState: TaskState,
  originDecision: OriginDecision,
  measurement: optional(Measurement),
})
const noticeBase = {
  targetItemID: itemID,
  reportedAt: timestamp,
  originDecision: OriginDecision,
  measurement: optional(Measurement),
}
export const NoticePayload = exact<InterlinkNetworkContract.NoticePayload>()(
  Schema.Union([
    Schema.Struct({ ...noticeBase, type: literal("task-closed"), state: ClosedTaskState, sourceState: TaskState }),
    Schema.Struct({ ...noticeBase, type: literal("turn-failed"), error: Schema.NullOr(text) }),
    Schema.Struct({
      ...noticeBase,
      type: literal("message-undeliverable"),
      cause: literals(["recipient-deleted", "input-missing", "input-conflict", "other"]),
      reason: optional(text),
    }),
  ]),
)
const itemBase = {
  format: literal(1),
  id: itemID,
  context,
  from: Party,
  to: Party,
  sentAt: timestamp,
  expiresAt: timestamp,
  resources: list(text),
}
const sessionBase = { ...itemBase, attestation: Attestation, pairReset: optional(timestamp) }
export const Item = exact<InterlinkNetworkContract.Item>()(
  Schema.Union([
    Schema.Struct({
      ...sessionBase,
      kind: literal("task"),
      payload: Schema.Struct({ text: payloadText, delivery: literals(["queue", "steer"]) }),
    }),
    Schema.Struct({
      ...sessionBase,
      kind: literal("start"),
      payload: Schema.Struct({
        targetProject: Schema.Struct({ kind: literals(["id", "name", "directory"]), value: selector }),
        agentID: selector,
        modelProfile: optional(selector),
        model: optional(Model),
        text: payloadText,
      }),
    }),
    Schema.Struct({ ...sessionBase, kind: literal("message"), payload: MessagePayload }),
    Schema.Struct({ ...sessionBase, kind: literal("return"), payload: ReturnPayload }),
    Schema.Struct({ ...sessionBase, kind: literal("notice"), payload: NoticePayload }),
    Schema.Struct({
      ...sessionBase,
      kind: literal("cancel"),
      payload: Schema.Struct({ targetItemID: itemID, targetKind: InputKind, reason: text }),
    }),
    Schema.Struct({
      ...itemBase,
      kind: literal("warning"),
      attestation: Schema.Struct({
        serviceID: service,
        issuer: Schema.Struct({ kind: literals(["agent", "credential-holder"]), label: optional(label) }),
        scope: literal("server-operator"),
      }),
      payload: Schema.Struct({
        subject: Schema.Struct({ hostID: host, serviceID: optional(service), label: optional(label) }),
        evidence: string(MAX_ITEM_BYTES).check(
          Schema.makeFilter((s) => ([...s].length <= 8000 ? undefined : "Oversized warning evidence")),
        ),
        references: optional(list(text, 20)),
        seen: timestamp,
      }),
    }),
  ]),
)
export const FrozenItem = exact<InterlinkNetworkContract.FrozenItem>()(Schema.Struct({ item: Item, digest: hash }))
export const Offer = exact<InterlinkNetworkContract.Offer>()(Schema.Struct({ attempt: Attempt, frozen: FrozenItem }))
export const ItemReply = exact<InterlinkNetworkContract.ItemReply>()(
  Schema.Struct({ attempt: Attempt, observation: ReceiverObservation }),
)
const PeerUnavailable = Schema.Struct({
  type: literal("unavailable"),
  observation: Schema.Union([Deferred, Blocked, Ended]),
})
export const DeliverBody = exact<InterlinkNetworkContract.DeliverBody>()(Schema.Struct({ offers: nonempty(Offer, 32) }))
export const DeliverAnswer = exact<InterlinkNetworkContract.DeliverAnswer>()(
  Schema.Union([Schema.Struct({ type: literal("replies"), replies: nonempty(ItemReply, 32) }), PeerUnavailable]),
)
const kinds = literals(["task", "start", "message", "return", "notice", "cancel", "warning"])
export const CollectBody = exact<InterlinkNetworkContract.CollectBody>()(
  Schema.Struct({ kinds: Schema.NullOr(list(kinds, 7)), limit: positive }),
)
export const CollectAnswer = exact<InterlinkNetworkContract.CollectAnswer>()(
  Schema.Union([
    Schema.Struct({
      type: literal("offers"),
      page: Schema.Struct({ offers: list(Offer, 32), remaining: literals(["none", "more"]) }),
    }),
    PeerUnavailable,
  ]),
)
export const DecideBody = exact<InterlinkNetworkContract.DecideBody>()(
  Schema.Struct({ replies: nonempty(ItemReply, 32) }),
)
export const DecideAnswer = exact<InterlinkNetworkContract.DecideAnswer>()(
  Schema.Union([
    Schema.Struct({
      type: literal("report"),
      applications: nonempty(
        Schema.Union([
          Schema.Struct({ attempt: Attempt, status: literal("recorded") }),
          Schema.Struct({
            attempt: Attempt,
            status: literal("ignored"),
            code: literals(["no-live-claim", "attempt-mismatch", "contact-pair-mismatch", "scope-pair-mismatch"]),
          }),
        ]),
        32,
      ),
    }),
    PeerUnavailable,
  ]),
)
export const QueryRequest = exact<InterlinkNetworkContract.QueryRequest>()(
  Schema.Union([
    Schema.Struct({ kind: literal("lookup"), sessionID: session }),
    Schema.Struct({ kind: literal("session"), sessionID: session }),
    Schema.Struct({
      kind: literal("list"),
      after: Schema.NullOr(session),
      limit: positive.check(Schema.makeFilter((n) => (n <= 100 ? undefined : "Page limit exceeded"))),
    }),
    Schema.Struct({
      kind: literal("catalog"),
      after: Schema.NullOr(selector),
      limit: positive.check(Schema.makeFilter((n) => (n <= 100 ? undefined : "Page limit exceeded"))),
    }),
    Schema.Struct({ kind: literal("task"), id: itemID, return: Schema.Boolean }),
    Schema.Struct({ kind: literal("reconcile"), ids: nonempty(itemID, 100).check(unique), return: Schema.Boolean }),
  ]),
)
const ReceiptEvidence = Schema.Union([
  OriginalInputReceipt,
  Schema.Struct({
    itemID,
    kind: literals(["cancel", "return", "notice", "warning"]),
    digest: hash,
    decision: Schema.Union([Accepted, FinalRefusal]),
  }),
])
const ReturnText = Schema.Union([
  Schema.Struct({ type: literals(["not-requested", "not-returned"]) }),
  Schema.Struct({ type: literal("available"), text: payloadText, source: literals(["outbox", "holder-transcript"]) }),
  Schema.Struct({
    type: literal("unavailable"),
    // ACF: CP-ocp-113 (slice 8): `malformed` joins v1's fixed contract.
    code: literals(["removed-from-history", "record-missing", "oversize", "malformed"]),
  }),
])
const TaskSnapshot = Schema.Struct({
  holderSessionID: session,
  state: TaskState,
  inputState: InputState,
  activity: Schema.NullOr(Activity),
  outcomeDelivery: Schema.NullOr(
    Schema.Struct({
      itemID,
      kind: literals(["return", "notice"]),
      state: literals(["owed", "uncertain", "accepted", "refused", "expired", "withdrawn", "ended"]),
      updatedAt: timestamp,
      expiresAt: timestamp,
    }),
  ),
  returnText: ReturnText,
  measurement: Schema.NullOr(Measurement),
})
export const PerTaskAnswer = exact<InterlinkNetworkContract.PerTaskAnswer>()(
  Schema.Union([
    Schema.Struct({ type: literal("no-record"), id: itemID, observedAt: timestamp }),
    Schema.Struct({
      type: literal("reserved"),
      id: itemID,
      kind: literals(["task", "start", "cancel"]),
      digest: hash,
      observedAt: timestamp,
      retryAfter: optional(timestamp),
    }),
    Schema.Struct({
      type: literal("decided"),
      id: itemID,
      receipt: ReceiptEvidence,
      task: Schema.NullOr(TaskSnapshot),
      observedAt: timestamp,
    }),
    Schema.Struct({
      type: literal("unavailable"),
      id: itemID,
      code: literals(["record-too-large", "read-failed"]),
      observedAt: timestamp,
      retryAfter: optional(timestamp),
    }),
  ]),
).check(
  Schema.makeFilter((value) => {
    if (encoder.encode(JSON.stringify(value)).byteLength > MAX_RESULT_BYTES)
      return "Per-ID result exceeds the byte bound"
    return value.type !== "decided" || value.id === value.receipt.itemID
      ? undefined
      : "Receipt ID does not match the queried ID"
  }),
)
const TaskSummary = Schema.Struct({ id: itemID, callerSessionID: session, holderSessionID: session, state: TaskState })
const AgentCatalog = Schema.Struct({
  id: selector,
  label,
  defaultAlias: Schema.NullOr(selector),
  profiles: list(Schema.Struct({ alias: selector, model: Schema.NullOr(Model) }), 128),
})
const ProjectCatalog = Schema.Struct({
  id: selector,
  label,
  startsAllowed: Schema.Boolean,
  agents: Schema.Union([
    Schema.Struct({ state: literal("unverified") }),
    Schema.Struct({ state: literal("unavailable"), code: literal("catalog-too-large") }),
    Schema.Struct({ state: literal("verified"), entries: list(AgentCatalog) }),
  ]),
})
export const QueryAnswer = exact<InterlinkNetworkContract.QueryAnswer>()(
  Schema.Union([
    Schema.Struct({ kind: literal("lookup"), at: timestamp, session: Schema.NullOr(Descriptor) }),
    Schema.Struct({
      kind: literal("session"),
      at: timestamp,
      session: Schema.NullOr(
        Schema.Struct({
          descriptor: Descriptor,
          activity: Activity,
          lastActivity: Schema.NullOr(timestamp),
          openTasks: list(TaskSummary, 100),
          openTaskCount: count,
          openTasksComplete: Schema.Boolean,
        }),
      ),
    }),
    Schema.Struct({
      kind: literal("list"),
      at: timestamp,
      sessions: list(Schema.Struct({ descriptor: Descriptor, activity: Activity }), 100),
      nextAfter: Schema.NullOr(session),
      // ACF: CP-ocp-113 (slice 8, finding 6): present only when true (a bounded read ended before the page filled).
      partial: optional(literal(true)),
    }),
    Schema.Struct({
      kind: literal("catalog"),
      at: timestamp,
      projects: list(ProjectCatalog, 100),
      nextAfter: Schema.NullOr(selector),
    }),
    Schema.Struct({ kind: literal("task"), at: timestamp, task: PerTaskAnswer }),
    Schema.Struct({
      kind: literal("reconcile"),
      at: timestamp,
      tasks: list(PerTaskAnswer, 100),
      remaining: list(itemID, 100).check(unique),
    }),
  ]),
).check(
  Schema.makeFilter((answer) => {
    const ids =
      answer.kind === "reconcile"
        ? answer.tasks.map((task) => task.id)
        : answer.kind === "list"
          ? answer.sessions.map((session) => session.descriptor.sessionID)
          : answer.kind === "catalog"
            ? answer.projects.map((project) => project.id)
            : []
    return new Set(ids).size === ids.length ? undefined : "Duplicate query result IDs"
  }),
)
export const QueryPeerObservation = exact<InterlinkNetworkContract.QueryPeerObservation>()(
  Schema.Union([
    Schema.Struct({ type: literal("answer"), answer: QueryAnswer }),
    FinalRefusal,
    Deferred,
    Blocked,
    Ended,
  ]),
)
export const ReverseAnswer = exact<InterlinkNetworkContract.ReverseAnswer>()(
  Schema.Struct({ exchangeID: correlation, pageID: correlation, binding: Binding, observation: QueryPeerObservation }),
)
const Envelope = Schema.Struct({
  format: literal(1),
  requestID: correlation,
  context,
  from: service,
  to: service,
  body: Schema.Unknown,
})

export class CodecError extends Error {
  constructor(
    readonly code: "size" | "json" | "body" | "correlation" | "phase",
    message: string,
  ) {
    super(message)
  }
}

/** Structural body validation only. It does not decide K's kind/result, party, resource or native-evidence predicates. */
export function body<S extends Schema.Codec<unknown>>(schema: S, value: unknown): S["Type"] {
  assertJson(value)
  return schemaValue(schema, value)
}

function schemaValue<S extends Schema.Codec<unknown>>(schema: S, value: unknown): S["Type"] {
  try {
    return Schema.decodeUnknownSync(schema, { onExcessProperty: "error" })(value)
  } catch {
    throw new CodecError("body", "Invalid peer body")
  }
}

export function encode<S extends Schema.Codec<unknown>>(
  schema: S,
  value: InterlinkNetworkContract.Frame<S["Type"]>,
): Uint8Array {
  const envelope = body(Envelope, value)
  const bytes = encoder.encode(JSON.stringify({ ...envelope, body: schemaValue(schema, envelope.body) }))
  if (bytes.byteLength > MAX_FRAME_BYTES) throw new CodecError("size", "Peer frame exceeds the byte bound")
  return bytes
}

export function decode<S extends Schema.Codec<unknown>>(
  schema: S,
  input: Uint8Array | string,
  expected?: Partial<Pick<InterlinkNetworkContract.Frame<unknown>, "requestID" | "context" | "from" | "to">>,
): InterlinkNetworkContract.Frame<S["Type"]> {
  const value = schemaValue(Envelope, parse(input))
  if (
    (expected?.requestID !== undefined && value.requestID !== expected.requestID) ||
    (expected?.context !== undefined && value.context !== expected.context) ||
    (expected?.from !== undefined && value.from !== expected.from) ||
    (expected?.to !== undefined && value.to !== expected.to)
  ) {
    throw new CodecError("correlation", "Peer frame does not match this authenticated exchange")
  }
  return { ...value, body: schemaValue(schema, value.body) }
}

/** Only these two application operations are enabled by the 1a codec; later schemas are structural declarations. */
export function decodeLocalRequest(
  operation: "deliver",
  input: Uint8Array | string,
): InterlinkNetworkContract.Frame<InterlinkNetworkContract.DeliverBody>
export function decodeLocalRequest(
  operation: "query",
  input: Uint8Array | string,
): InterlinkNetworkContract.Frame<InterlinkNetworkContract.QueryRequest>
export function decodeLocalRequest(operation: string, input: Uint8Array | string) {
  const value =
    operation === "deliver" ? decode(DeliverBody, input) : operation === "query" ? decode(QueryRequest, input) : null
  if (!value || !value.context.startsWith("host:"))
    throw new CodecError("phase", "Operation or context is not supported by the local profile")
  if ("offers" in value.body) {
    for (const offer of value.body.offers) {
      const attempt = offer.attempt,
        item = offer.frozen.item
      if (item.kind === "warning")
        throw new CodecError("phase", "Private warnings are not enabled by the local profile")
      if (
        attempt.context !== value.context ||
        attempt.originServiceID !== value.from ||
        attempt.destinationServiceID !== value.to ||
        attempt.itemID !== item.id ||
        attempt.digest !== offer.frozen.digest ||
        item.context !== value.context ||
        item.from.hostID !== value.context.slice(5) ||
        item.to.hostID !== value.context.slice(5) ||
        item.from.serviceID !== value.from ||
        item.to.serviceID !== value.to
      )
        throw new CodecError("correlation", "Offer does not match its frame and attempt")
    }
  }
  return value
}

/** Storage may supply its own fixed byte bound; peer frame codecs always use the default, never negotiation. */
export function parse(input: Uint8Array | string, maxBytes = MAX_FRAME_BYTES): unknown {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new CodecError("size", "Invalid JSON byte bound")
  if (typeof input === "string" && !input.isWellFormed()) throw new CodecError("json", "Malformed Unicode")
  const bytes = typeof input === "string" ? encoder.encode(input) : input
  if (bytes.byteLength > maxBytes) throw new CodecError("size", "Encoded JSON exceeds the byte bound")
  try {
    const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
    // A full syntax tree amplifies small-value frames into millions of retained nodes.
    // Keep only nesting, each open object's keys and a possible per-ID byte range.
    const stack: { keys: Set<string> | null; start: number; perID: boolean }[] = []
    const begin = (start: number, keys: Set<string> | null, path: JSONPath) => {
      if (stack.length >= MAX_DEPTH) throw new CodecError("json", "JSON nesting exceeds the bound")
      stack.push({ keys, start, perID: perTaskPath(path) })
    }
    const end = (offset: number, length: number) => {
      const scope = stack.pop()
      if (scope?.perID && encoder.encode(source.slice(scope.start, offset + length)).byteLength > MAX_RESULT_BYTES) {
        throw new CodecError("size", "Per-ID result exceeds the received byte bound")
      }
    }
    visit(
      source,
      {
        onObjectBegin: (offset, _length, _line, _column, path) => begin(offset, new Set(), path()),
        onArrayBegin: (offset, _length, _line, _column, path) => begin(offset, null, path()),
        onObjectEnd: end,
        onArrayEnd: end,
        onObjectProperty: (key) => {
          const keys = stack.at(-1)?.keys
          if (!keys || forbidden.has(key) || !key.isWellFormed() || keys.has(key))
            throw new CodecError("json", "Duplicate, malformed or confusable key")
          keys.add(key)
        },
        onLiteralValue: (value: unknown) => {
          if (
            (typeof value === "number" && !Number.isSafeInteger(value)) ||
            (typeof value === "string" && !value.isWellFormed())
          ) {
            throw new CodecError("json", "Invalid JSON scalar")
          }
        },
        onError: () => {
          throw new CodecError("json", "Malformed peer JSON")
        },
      },
      { disallowComments: true, allowTrailingComma: false, allowEmptyContent: false },
    )
    return JSON.parse(source)
  } catch (error) {
    if (error instanceof CodecError) throw error
    throw new CodecError("json", "Malformed or unbounded peer JSON")
  }
}

export function assertJson(
  value: unknown,
  maxDepth = MAX_DEPTH,
  depth = 0,
): asserts value is InterlinkNetworkContract.JsonValue {
  if (depth > maxDepth || (typeof value === "object" && value !== null && depth >= maxDepth))
    throw new CodecError("json", "JSON nesting exceeds the bound")
  if (value === null || typeof value === "boolean") return
  if (typeof value === "number" && Number.isSafeInteger(value)) return
  if (typeof value === "string" && value.isWellFormed()) return
  if (typeof value !== "object") throw new CodecError("json", "Non-JSON value")
  if (Object.getOwnPropertySymbols(value).length) throw new CodecError("json", "Non-JSON symbol property")
  if (Array.isArray(value)) {
    for (const entry of value) assertJson(entry, maxDepth, depth + 1)
    return
  }
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    throw new CodecError("json", "Non-JSON prototype")
  for (const [key, entry] of Object.entries(value)) {
    if (forbidden.has(key) || !key.isWellFormed()) throw new CodecError("json", "Prototype-confusable or malformed key")
    assertJson(entry, maxDepth, depth + 1)
  }
}

function perTaskPath(path: JSONPath): boolean {
  if (path[0] !== "body") return false
  const offset = path[1] === "observation" ? 2 : 1
  if (path[offset] !== "answer") return false
  return (
    (path.length === offset + 2 && path[offset + 1] === "task") ||
    (path.length === offset + 3 && path[offset + 1] === "tasks" && typeof path[offset + 2] === "number")
  )
}

export function canonical(value: unknown): string {
  assertJson(value)
  const encoded = canonicalize(value)
  if (encoded === undefined) throw new CodecError("json", "Value has no canonical JSON representation")
  return encoded
}

/** Epoch milliseconds to the wire's RFC3339 scalar; zero is a real time, never a missing-value convention. */
export function stamp(ms: number): InterlinkNetworkContract.Timestamp {
  if (!Number.isSafeInteger(ms)) throw new CodecError("body", "Invalid epoch milliseconds")
  const value = new Date(ms)
  if (!Number.isFinite(value.getTime())) throw new CodecError("body", "Epoch milliseconds are outside Date range")
  return body(Scalars.timestamp, value.toISOString())
}

export function base32(bytes: Uint8Array): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567"
  let bits = 0,
    value = 0,
    output = ""
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      output += alphabet[(value >>> bits) & 31]
    }
  }
  if (bits) output += alphabet[(value << (5 - bits)) & 31]
  return output
}

export function domainHash(domain: string, bytes: Uint8Array): string {
  return base32(createHash("sha256").update(`${domain}\0`).update(bytes).digest())
}

/** K calls this on its validated Item. The claim and admission pair are not part of its digest. */
export function itemDigest(item: InterlinkNetworkContract.Item): string {
  const bytes = encoder.encode(canonical(item))
  if (bytes.byteLength > MAX_ITEM_BYTES) throw new CodecError("size", "Canonical item exceeds the byte bound")
  return domainHash("opencode-interlink-item-v1", bytes)
}

export function freezeItem(item: InterlinkNetworkContract.Item): InterlinkNetworkContract.FrozenItem {
  const snapshot = structuredClone(item)
  const frozen = { item: snapshot, digest: itemDigest(snapshot) }
  checkFrozenSize(frozen)
  return frozen
}

/** K calls this after replay/reservation precedence, before a new effect or outbox write. No native content/party decision is made here. */
export function verifyFrozen(frozen: InterlinkNetworkContract.FrozenItem): void {
  checkFrozenSize(frozen)
  if (frozen.digest !== itemDigest(frozen.item))
    throw new CodecError("body", "Frozen item digest does not match its content")
}

function checkFrozenSize(frozen: InterlinkNetworkContract.FrozenItem): void {
  if (encoder.encode(canonical(frozen)).byteLength > MAX_ITEM_BYTES)
    throw new CodecError("size", "Canonical frozen item exceeds the byte bound")
}

/** Framing correlation, not authority or receipt merging. K separately joins its live page, peer and admission pair. */
export function correlateQuery(
  request: InterlinkNetworkContract.QueryRequest,
  observation: InterlinkNetworkContract.QueryPeerObservation,
) {
  body(QueryRequest, request)
  const parsed = body(QueryPeerObservation, observation)
  if (parsed.type !== "answer") return parsed
  const answer = parsed.answer
  if (request.kind !== answer.kind) throw new CodecError("correlation", "Query answer kind does not match its request")
  if (request.kind === "list" && answer.kind === "list" && answer.sessions.length > request.limit)
    throw new CodecError("correlation", "Session page exceeds the requested count")
  if (request.kind === "catalog" && answer.kind === "catalog" && answer.projects.length > request.limit)
    throw new CodecError("correlation", "Catalog page exceeds the requested count")
  if (
    request.kind === "lookup" &&
    answer.kind === "lookup" &&
    answer.session !== null &&
    answer.session.sessionID !== request.sessionID
  ) {
    throw new CodecError("correlation", "Unrequested session lookup")
  }
  if (
    request.kind === "session" &&
    answer.kind === "session" &&
    answer.session !== null &&
    answer.session.descriptor.sessionID !== request.sessionID
  ) {
    throw new CodecError("correlation", "Unrequested session snapshot")
  }
  if (request.kind === "task" && answer.kind === "task" && request.id !== answer.task.id)
    throw new CodecError("correlation", "Unrequested task answer")
  if (request.kind === "reconcile" && answer.kind === "reconcile") {
    const ids = answer.tasks.map((task) => task.id)
    const answered = new Set(answer.tasks.filter((task) => task.type !== "unavailable").map((task) => task.id))
    const remaining = request.ids.filter((id) => !answered.has(id))
    if (
      ids.some((id, index) => id !== request.ids[index]) ||
      remaining.length !== answer.remaining.length ||
      remaining.some((id, index) => id !== answer.remaining[index])
    )
      throw new CodecError("correlation", "Uncorrelated reconcile page")
  }
  return parsed
}

/** A fixed actual wrapper is budgeted on every step, including reverse-exchange correlation and admission fields. */
export function reconcilePage(input: {
  request: InterlinkNetworkContract.ReconcileQuery
  results: InterlinkNetworkContract.PerTaskAnswer[]
  at: InterlinkNetworkContract.Timestamp
  frame: Omit<InterlinkNetworkContract.Frame<unknown>, "body">
  reverse?: { exchangeID: string; pageID: string; binding: InterlinkNetworkContract.Binding }
}): InterlinkNetworkContract.QueryAnswer & { kind: "reconcile" } {
  body(QueryRequest, input.request)
  if (!input.request.return && input.reverse)
    throw new CodecError("body", "Reverse reconciliation requires return text")
  const ids = new Set(input.request.ids)
  if (
    new Set(input.results.map((result) => result.id)).size !== input.results.length ||
    input.results.some((result) => !ids.has(result.id))
  ) {
    throw new CodecError("correlation", "Unrequested or duplicate reconcile result")
  }
  const results = new Map(input.results.map((result) => [result.id, result]))
  const tasks: InterlinkNetworkContract.PerTaskAnswer[] = []
  const answered = new Set<string>()
  const empty: InterlinkNetworkContract.QueryAnswer = {
    kind: "reconcile",
    at: input.at,
    tasks: [],
    remaining: input.request.ids,
  }
  const observation = { type: "answer" as const, answer: empty }
  const wrapper = { ...input.frame, body: input.reverse ? { ...input.reverse, observation } : observation }
  assertJson(wrapper)
  // Reserve the whole remaining list. It only shrinks: at most ~3.4 KiB of unused
  // headroom avoids repeatedly serializing an ever-growing 4 MiB frame.
  let used = encoder.encode(JSON.stringify(wrapper)).byteLength
  if (used > MAX_FRAME_BYTES) throw new CodecError("size", "Reconcile wrapper exceeds the byte bound")
  for (const id of input.request.ids) {
    const result = results.get(id)
    if (!result) break
    const entry =
      encoder.encode(JSON.stringify(result)).byteLength > MAX_RESULT_BYTES
        ? { type: "unavailable" as const, id, code: "record-too-large" as const, observedAt: input.at }
        : body(PerTaskAnswer, result)
    const bytes = encoder.encode(JSON.stringify(entry)).byteLength + (tasks.length ? 1 : 0)
    if (used + bytes > MAX_FRAME_BYTES) break
    tasks.push(entry)
    used += bytes
    if (entry.type !== "unavailable") answered.add(entry.id)
  }
  return { kind: "reconcile", at: input.at, tasks, remaining: input.request.ids.filter((id) => !answered.has(id)) }
}

/** Validate the raw spelling, before any URL normalizer can turn an alternate host spelling into loopback. */
export function localEndpoint(value: string) {
  const match = /^https:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/peer\/v1$/.exec(value)
  if (!match || Number(match[1]) > 65535) throw new CodecError("phase", "The local profile requires literal 127.0.0.1")
  return { url: value, hostname: LOCAL_BIND_HOST, port: Number(match[1]) }
}

function isTimestamp(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/.exec(value)
  if (!match) return false
  const year = Number(match[1]),
    month = Number(match[2]),
    day = Number(match[3])
  const days = [
    31,
    year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ]
  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= days[month - 1] &&
    Number(match[4]) < 24 &&
    Number(match[5]) < 60 &&
    Number(match[6]) <= 60 &&
    (match[7] === undefined || (Number(match[8]) < 24 && Number(match[9]) < 60))
  )
}
