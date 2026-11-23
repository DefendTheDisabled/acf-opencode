// ACF: CP-ocp-114 (revision-8 peer bodies; pure shared contract).
export * as InterlinkNetworkContract from "./contract.js"

// Scalar encodings and framing bounds belong to the codec. K validates content,
// resources, native evidence and decisions. Declaring a later-phase body does
// not enable that operation. Opaque local views and authorities never serialize.
export type HostID = string
export type ServiceID = string
export type NetworkID = string
export type SessionID = string
export type ItemID = string
export type AdmissionID = string
export type RecordID = string
export type Hash = string
export type Revision = string
export type Timestamp = string
export type PositiveDecimal = string
export type Text = string
export type ContextID = `host:${HostID}` | `net:${NetworkID}`
export type NonEmpty<T> = [T, ...T[]]
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
export type Binding = { origin: AdmissionID; destination: AdmissionID }
export type Attempt = {
  context: ContextID
  originServiceID: ServiceID
  destinationServiceID: ServiceID
  itemID: ItemID
  digest: Hash
  claim: PositiveDecimal
  binding: Binding
}
export type Decider = {
  serviceID: ServiceID
  hostID?: HostID
  component: string
  rule?: string
  revision?: Revision
  state?: string
  limit?: string
}
export type Model = { providerID: string; modelID: string; variant?: string }
export type PeerParty = { hostID: HostID; serviceID: ServiceID; sessionID?: SessionID }
export type SessionAttestation = {
  sessionID: SessionID
  projectID: string
  projectLabel?: string
  agentID?: string
  profileAlias?: string
  selectedModel?: Model
  servedModel?: Model
  scope: "authorship" | "selection"
}
// ACF: CP-ocp-114 (revision-8.2 local label read; no wire or member-facade change).
export type LabelFact = {
  value: string | null
  source: "host-profile" | "home-grant" | "address" | "unknown"
  revision: Revision | null
}
export type LabelSnapshot = {
  device: LabelFact
  server: LabelFact
  contextAlias: string
  ownContext: boolean
  collisions?: { hostIDs: readonly HostID[]; serviceIDs: readonly ServiceID[] }
}
// ACF: CP-ocp-114 (revision-8.5 local label lookup; every match, never a routing choice).
export type ServiceMatches = readonly ServiceID[]
export type CredentialHolder = {
  kind: "credential-holder"
  serviceID: ServiceID
  credentialClass: "service-password"
  subject: "shared-home-credential"
}
export type ServerAttestation = {
  serviceID: ServiceID
  issuer: { kind: "agent" | "credential-holder"; label?: string }
  scope: "server-operator"
}
export type SessionDescriptor = {
  sessionID: SessionID
  projectID: string
  projectLabel: string | null
  agentID: string | null
  profileAlias: string | null
  selectedModel: Model | null
  servedModel: Model | null
  topLevel: true
  verification: "loaded" | "stored"
}
export type RetryWait = { attempt: number; at: Timestamp; error: Text }
export type WaitingForUser = { since: Timestamp | null; asks: number }
export type SessionActivity =
  | { state: "running"; retrying: RetryWait | null; waitingForUser: WaitingForUser | null }
  | { state: "idle"; inputUnread: boolean }
  | { state: "stopped" }
  | { state: "failed"; error: Text | null }
export type InputState = "pending" | "admitted" | "read" | "withdrawn" | "undeliverable"
export type ClosedCause = "no-return-tool" | "deleted" | "undo" | "undeliverable" | "relationship-ended" | "other"
export type TaskState =
  | { state: "open"; reason?: Text }
  | { state: "returned"; closedAt: Timestamp; reason?: Text }
  | {
      state: "cancelled"
      closedAt: Timestamp
      reason?: Text
      cause: "caller-cancel" | "user-withdrawal" | "relationship-ended" | "other"
    }
  | { state: "stopped"; closedAt: Timestamp; reason?: Text }
  | { state: "closed"; closedAt: Timestamp; cause: ClosedCause; reason: Text }
export type ClosedTaskState = Exclude<TaskState, { state: "open" }>
export type BeforeInputState = Exclude<ClosedTaskState, { state: "returned" }>
export type InputFacts = {
  sessionID: SessionID
  started: boolean | null
  inputState: InputState
  activity: SessionActivity | null
  recipient: SessionDescriptor
  observedAt: Timestamp
}
export type InputResult = InputFacts &
  (
    | { kind: "task-input"; taskState: TaskState }
    | { kind: "start-input"; taskState: TaskState }
    | { kind: "message-input" }
  )
export type RecordedResult =
  | { kind: "return-recorded"; itemID: ItemID; targetItemID: ItemID; recordedAt: Timestamp }
  | { kind: "notice-recorded"; itemID: ItemID; targetItemID: ItemID; recordedAt: Timestamp }
  | { kind: "warning-recorded"; itemID: ItemID; receivedAt: Timestamp } // 1b-own
export type CancelInputFate =
  | { kind: "withdrawn-before-read" }
  | { kind: "notice-stored" }
  | { kind: "first-input-may-still-be-delivered" }
  | { kind: "notice-still-owed"; inputState: "read" }
  | { kind: "withdrawal-still-owed"; inputState: "admitted" }
  | { kind: "not-delivered"; inputState: "undeliverable" }
export type CancelResult =
  | { kind: "cancelled"; at: Timestamp; input: CancelInputFate }
  | { kind: "closed-before-session-created"; at: Timestamp }
  | { kind: "already-closed"; state: ClosedTaskState; original: OriginalInputReceipt | null }
  | { kind: "never-admitted"; original: RefusedInputReceipt }
  | { kind: "tombstoned"; original: TombstonedInputReceipt }
  | { kind: "already-delivered" } // message withdrawal only; no recall
export type KResult = InputResult | RecordedResult | CancelResult
export type AcceptedDecision = { type: "accepted"; result: KResult }
export type AliasDetail = {
  code: "alias-required" | "alias-unknown"
  agentID: string
  defaultAlias: string | null
  aliases: string[]
  aliasesComplete: boolean
}
export type FinalRefusal = { type: "refused"; reason: Text; decidedBy: Decider; revisit: Text; detail?: AliasDetail }
export type TombstoneDecision = {
  type: "tombstone"
  at: Timestamp
  cause: "cancelled-before-arrival" | "withdrawn-before-arrival" | "cancelled-before-session-created"
  causedByItemID: ItemID | null
}
export type ClosedBeforeInputDecision = {
  type: "closed-before-input"
  result: { sessionID: SessionID; createdAt: Timestamp | null; taskState: BeforeInputState }
}
export type ClosedInputUnconfirmedDecision = {
  type: "closed-input-unconfirmed"
  result: ClosedBeforeInputDecision["result"]
}
export type FinalDecision =
  | AcceptedDecision
  | FinalRefusal
  | TombstoneDecision
  | ClosedBeforeInputDecision
  | ClosedInputUnconfirmedDecision
export type ItemKind = "task" | "start" | "message" | "return" | "notice" | "cancel" | "warning"
export type InputKind = "task" | "start" | "message"
export type AcceptedInputReceipt = {
  itemID: ItemID
  kind: InputKind
  digest: Hash
  decision: { type: "accepted"; result: InputResult }
}
export type RefusedInputReceipt = { itemID: ItemID; kind: InputKind; digest: Hash; decision: FinalRefusal }
export type TombstonedInputReceipt = {
  itemID: ItemID
  kind: InputKind
  digest: Hash | null
  decision: TombstoneDecision
}
export type ClosedBeforeInputReceipt = {
  itemID: ItemID
  kind: "start"
  digest: Hash
  decision: ClosedBeforeInputDecision
}
export type ClosedInputUnconfirmedReceipt = {
  itemID: ItemID
  kind: "start"
  digest: Hash
  decision: ClosedInputUnconfirmedDecision
}
export type OriginalInputReceipt =
  | AcceptedInputReceipt
  | RefusedInputReceipt
  | TombstonedInputReceipt
  | ClosedBeforeInputReceipt
  | ClosedInputUnconfirmedReceipt
export type ReceiptEvidence =
  | OriginalInputReceipt
  | {
      itemID: ItemID
      kind: "cancel" | "return" | "notice" | "warning"
      digest: Hash
      decision: AcceptedDecision | FinalRefusal
    }
export type OriginDecision = AcceptedInputReceipt
export type ReportedMeasurement = { format: string; value: JsonValue }
export type DeliveryMode = "queue" | "steer"
export type ProjectSelector = { kind: "id" | "name" | "directory"; value: string }
export type MessagePayload =
  | { type: "plain"; text: string; delivery: DeliveryMode }
  | { type: "caller-citation"; taskID: ItemID; text: string; delivery: DeliveryMode }
  | {
      type: "holder-citation"
      taskID: ItemID
      text: string
      delivery: DeliveryMode
      sourceState: TaskState
      originDecision: OriginDecision
    }
export type ReturnPayload = {
  taskID: ItemID
  text: string
  reportedAt: Timestamp
  sourceState: TaskState
  originDecision: OriginDecision
  measurement?: ReportedMeasurement
}
export type NoticeBase = {
  targetItemID: ItemID
  reportedAt: Timestamp
  originDecision: OriginDecision
  measurement?: ReportedMeasurement
}
export type MessageUndeliverableCause = "recipient-deleted" | "input-missing" | "input-conflict" | "other"
export type NoticePayload = NoticeBase &
  (
    | { type: "task-closed"; state: ClosedTaskState; sourceState: TaskState }
    | { type: "turn-failed"; error: Text | null }
    | { type: "message-undeliverable"; cause: MessageUndeliverableCause; reason?: Text }
  )
export type ItemBase = {
  format: 1
  id: ItemID
  context: ContextID
  from: PeerParty
  to: PeerParty
  sentAt: Timestamp
  expiresAt: Timestamp
  resources: string[]
}
export type SessionItem = { attestation: SessionAttestation; pairReset?: Timestamp } & (
  | { kind: "task"; payload: { text: string; delivery: DeliveryMode } }
  | {
      kind: "start"
      payload: { targetProject: ProjectSelector; agentID: string; modelProfile?: string; model?: Model; text: string }
    }
  | { kind: "message"; payload: MessagePayload }
  | { kind: "return"; payload: ReturnPayload }
  | { kind: "notice"; payload: NoticePayload }
  | { kind: "cancel"; payload: { targetItemID: ItemID; targetKind: "task" | "start" | "message"; reason: Text } }
)
export type WarningItem = {
  kind: "warning"
  attestation: ServerAttestation
  pairReset?: never
  payload: {
    subject: { hostID: HostID; serviceID?: ServiceID; label?: string }
    evidence: string
    references?: string[]
    seen: Timestamp
  }
} // 1b-own only
export type Item = ItemBase & (SessionItem | WarningItem)
export type FrozenItem = { item: Item; digest: Hash }
export type Offer = { attempt: Attempt; frozen: FrozenItem }
export type ItemReply = { attempt: Attempt; observation: ReceiverObservation }
export type Deferred = { type: "deferred"; observation: Text; decidedBy: Decider; retryAfter?: Timestamp }
export type Reserved = { type: "reserved"; observation: Text; decidedBy: Decider; retryAfter?: Timestamp }
export type Blocked = { type: "blocked"; stable: false; observation: Text; decidedBy: Decider; revisit: Text }
export type EndEvidence = {
  contextID: ContextID
  affectedAdmissionIDs: NonEmpty<AdmissionID>
  endRecordIDs: NonEmpty<RecordID>
  decidedBy: { hostID: HostID; serviceID?: ServiceID; keyRole: "root" | "enroll" | "home"; operation: string }
  peerDecided: boolean
  observedAt: Timestamp
}
export type Ended = { type: "ended"; stable: true; evidence: EndEvidence }
export type ReceiverObservation = { type: "decided"; decision: FinalDecision } | Deferred | Reserved | Blocked | Ended
export type NotSent = { type: "notSent"; cause: "admission-changed" | "transport"; observation: Text }
export type Unknown = { type: "unknown"; observation: Text }
export type TransportObservation = ReceiverObservation | NotSent | Unknown
export type DeliverBody = { offers: NonEmpty<Offer> }
export type PeerUnavailable = { type: "unavailable"; observation: Deferred | Blocked | Ended }
export type DeliverAnswer = { type: "replies"; replies: NonEmpty<ItemReply> } | PeerUnavailable
export type OfferPage = { offers: Offer[]; remaining: "none" | "more" }
export type CollectBody = { kinds: ItemKind[] | null; limit: number } // 1b-own; null = all supported
export type CollectAnswer = { type: "offers"; page: OfferPage } | PeerUnavailable
export type CollectObservation = CollectAnswer | NotSent | Unknown
export type DecideBody = { replies: NonEmpty<ItemReply> } // 1b-own
export type ClaimApplication =
  | { attempt: Attempt; status: "recorded" }
  | {
      attempt: Attempt
      status: "ignored"
      code: "no-live-claim" | "attempt-mismatch" | "contact-pair-mismatch" | "scope-pair-mismatch"
    }
export type DecideReport = { type: "report"; applications: NonEmpty<ClaimApplication> }
export type DecideAnswer = DecideReport | PeerUnavailable
export type DecideObservation = DecideAnswer | NotSent | Unknown
export type TaskQuery = { kind: "task"; id: ItemID; return: boolean }
export type ReconcileQuery = { kind: "reconcile"; ids: NonEmpty<ItemID>; return: boolean }
export type QueryRequest =
  | { kind: "lookup"; sessionID: SessionID }
  | { kind: "session"; sessionID: SessionID }
  | { kind: "list"; after: SessionID | null; limit: number }
  | { kind: "catalog"; after: string | null; limit: number }
  | TaskQuery
  | ReconcileQuery
export type ReturnText =
  | { type: "not-requested" }
  | { type: "not-returned" }
  | { type: "available"; text: string; source: "outbox" | "holder-transcript" }
  // ACF: CP-ocp-113 (slice 8, the guard-fitness review): `malformed`, a holder's text that is not well-formed UTF-16
  // (a lone surrogate), which no answer could carry.
  | { type: "unavailable"; code: "removed-from-history" | "record-missing" | "oversize" | "malformed" }
export type OutcomeDelivery = {
  itemID: ItemID
  kind: "return" | "notice"
  state: "owed" | "uncertain" | "accepted" | "refused" | "expired" | "withdrawn" | "ended"
  updatedAt: Timestamp
  expiresAt: Timestamp
}
export type TaskSnapshot = {
  holderSessionID: SessionID
  state: TaskState
  inputState: InputState
  activity: SessionActivity | null
  outcomeDelivery: OutcomeDelivery | null
  returnText: ReturnText
  measurement: ReportedMeasurement | null
}
export type QueriedKind = "task" | "start" | "cancel"
export type PerTaskAnswer =
  | { type: "no-record"; id: ItemID; observedAt: Timestamp }
  | { type: "reserved"; id: ItemID; kind: QueriedKind; digest: Hash; observedAt: Timestamp; retryAfter?: Timestamp }
  | { type: "decided"; id: ItemID; receipt: ReceiptEvidence; task: TaskSnapshot | null; observedAt: Timestamp }
  | {
      type: "unavailable"
      id: ItemID
      code: "record-too-large" | "read-failed"
      observedAt: Timestamp
      retryAfter?: Timestamp
    }
export type TaskSummary = { id: ItemID; callerSessionID: SessionID; holderSessionID: SessionID; state: TaskState }
export type SessionSnapshot = {
  descriptor: SessionDescriptor
  activity: SessionActivity
  lastActivity: Timestamp | null
  openTasks: TaskSummary[]
  openTaskCount: number
  openTasksComplete: boolean
}
export type ProjectCatalog = {
  id: string
  label: string
  startsAllowed: boolean
  agents:
    | { state: "unverified" }
    | { state: "unavailable"; code: "catalog-too-large" }
    | {
        state: "verified"
        entries: {
          id: string
          label: string
          defaultAlias: string | null
          profiles: { alias: string; model: Model | null }[]
        }[]
      }
}
export type QueryAnswer =
  | { kind: "lookup"; at: Timestamp; session: SessionDescriptor | null }
  | { kind: "session"; at: Timestamp; session: SessionSnapshot | null }
  | {
      kind: "list"
      at: Timestamp
      sessions: { descriptor: SessionDescriptor; activity: SessionActivity }[]
      nextAfter: SessionID | null
      // ACF: CP-ocp-113 (slice 8, the guard-fitness review's finding 6; part of the v1 contract before release). Present
      // only when true: the answering service's bounded read ended before the page filled, with sessions unread.
      partial?: true
    }
  | { kind: "catalog"; at: Timestamp; projects: ProjectCatalog[]; nextAfter: string | null }
  | { kind: "task"; at: Timestamp; task: PerTaskAnswer }
  | { kind: "reconcile"; at: Timestamp; tasks: PerTaskAnswer[]; remaining: ItemID[] }
export type QueryPeerObservation = { type: "answer"; answer: QueryAnswer } | FinalRefusal | Deferred | Blocked | Ended
export type QueryObservation = QueryPeerObservation | NotSent | Unknown
export type ReconcilePage = {
  exchangeID: string
  pageID: string
  context: ContextID
  dialerServiceID: ServiceID
  request: ReconcileQuery
  binding: Binding
} // 1b-own
export type ReverseAnswer = { exchangeID: string; pageID: string; binding: Binding; observation: QueryPeerObservation }
export type HoldEvidence = {
  contextID: ContextID
  affectedAdmissionIDs: NonEmpty<AdmissionID>
  recordIDs: NonEmpty<RecordID>
  viewRevision: Revision
  observedAt: Timestamp
  reason: "key-conflict" | "authority-incomplete" | "unknown-critical-end"
}
export type Busy = {
  type: "busy"
  observation: Text
  retryAfter?: Timestamp
  /** Local verification diagnostic, absent for actual guard contention; K owns first-unverified time. */
  failure?: { cause: "vault" | "home-mismatch" | "identity" | "attach"; observation: Text }
}
export type Validity =
  | { type: "valid"; admission: AdmissionID; ownAdmission: AdmissionID }
  | { type: "held"; evidence: HoldEvidence }
  | Ended
export type RegisteredContact = { endpoints: string[]; bootID: string | null; addressVersion: Revision | null }
export type OpaqueLocalRegistryView = { readonly __registryView: unique symbol }
export type ValidatedSnapshot = {
  value: Validity
  viewRevision: Revision
  release: () => void
  view: OpaqueLocalRegistryView
  registeredContact: RegisteredContact
} // never wire
export type OwnHomeIdentity = {
  serviceID: ServiceID
  hostID: HostID
  homeGrantID: string
  context: ContextID
  admission: AdmissionID
  profile: "local-1a-v1" | "network-1b-v1"
}
// ACF: CP-ocp-114 (revision-8.1 local facade; revision-8 wire bodies are unchanged).
export type AuthenticatedMember = {
  readonly hostID: HostID
  readonly serviceID: ServiceID
  readonly profile: OwnHomeIdentity["profile"]
  readonly contextID: ContextID
  readonly admission: AdmissionID
  readonly ownAdmission: AdmissionID
  readonly viewRevision: Revision
}
export type PeerSetupCause =
  | "reference"
  | "home-mismatch"
  | "vault"
  | "store-busy"
  | "identity"
  | "runtime"
  | "attach"
  | "listener"
  | "address"
  | "publication"
  | "not-active"
  | "shutdown"
export type PeerSetupFailure = { cause: PeerSetupCause; observation: Text; since: number }
export type EnrollmentFact =
  | { type: "absent" }
  | { type: "active"; own: OwnHomeIdentity }
  | { type: "retired"; own: OwnHomeIdentity; endRecordID: RecordID; revokedAt: number }
  | { type: "unavailable"; failure: PeerSetupFailure }
export type DispatchOpenResult = { type: "open" } | { type: "off"; failure: PeerSetupFailure }
export type DispatchState = { type: "closed" | "opening" | "open" } | { type: "off"; failure: PeerSetupFailure }
export type LocalPeerEvent =
  | { type: "address-changed"; serviceID: ServiceID; context: ContextID }
  | { type: "reachable"; serviceID: ServiceID; context: ContextID; bootID: string }
  | { type: "membership-changed"; serviceID: ServiceID; context: ContextID; value: Validity }
  | { type: "dispatch-off"; failure: PeerSetupFailure } // local fatal listener, after successful open only
  | { type: "enrolled"; fact: Extract<EnrollmentFact, { type: "active" }> }
  | { type: "own-home-ended"; serviceID: ServiceID; context: ContextID; ownAdmission: AdmissionID; end: Ended } // last two events: 1b-own only
export type OwnHomeAuthority = { readonly __ownManagedHome: unique symbol } // 1b-own; never wire/caller-made
export type OwnHomeOptOutInput = { kind: "opt-out"; reason: Text } // 1b-own native entry, never peer
export type OwnHomeOptOutResult =
  | {
      type: "revoked"
      serviceID: ServiceID
      homeGrantID: string
      endRecordID: RecordID
      generation: Revision
      revokedAt: number
    }
  | { type: "rejected"; code: "not-own-home" | "binding-changed" | "lease-not-held"; observation: Text }
export type AdminAck<R, C> = { record: R; revision: Revision; counts: C } // 1b-own
export type WorkCounts = {
  nonFinalOutboxByKind: { [K in ItemKind]: number }
  pendingReceipts: number
  inFlightClaims: number
}
export type Frame<B> = { format: 1; requestID: string; context: ContextID; from: ServiceID; to: ServiceID; body: B }
