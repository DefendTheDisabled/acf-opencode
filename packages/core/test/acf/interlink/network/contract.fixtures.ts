// ACF: CP-ocp-114 (revision-8 structural corpus; synthetic data, not signature evidence).
import type {
  AdminAck,
  Attempt,
  AuthenticatedMember,
  BeforeInputState,
  Binding,
  Busy,
  CancelInputFate,
  CancelResult,
  ClosedBeforeInputDecision,
  ClosedBeforeInputReceipt,
  ClosedInputUnconfirmedDecision,
  ClosedInputUnconfirmedReceipt,
  CollectAnswer,
  ContextID,
  CredentialHolder,
  DecideBody,
  DecideReport,
  Deferred,
  DeliverAnswer,
  DeliverBody,
  DispatchOpenResult,
  DispatchState,
  Ended,
  EnrollmentFact,
  FinalRefusal,
  Frame,
  InputResult,
  Item,
  ItemReply,
  LabelSnapshot,
  LocalPeerEvent,
  NoticePayload,
  Offer,
  OriginDecision,
  OwnHomeIdentity,
  OwnHomeOptOutInput,
  OwnHomeOptOutResult,
  PeerSetupFailure,
  PerTaskAnswer,
  QueryAnswer,
  QueryObservation,
  QueryRequest,
  ReceiptEvidence,
  ReceiverObservation,
  ReconcilePage,
  RecordedResult,
  RefusedInputReceipt,
  Reserved,
  ReturnPayload,
  ReverseAnswer,
  Revision,
  ServiceMatches,
  SessionDescriptor,
  TaskSnapshot,
  TaskState,
  Timestamp,
  TombstonedInputReceipt,
  WorkCounts,
} from "../../../../src/acf/interlink/network/contract.js"

const fAt = "2000-01-01T00:00:00Z",
  fExpires = "2000-01-01T01:00:00Z",
  fHash = "a".repeat(52)
const fHost = "host_" + "a".repeat(52),
  fA = "srv_" + "a".repeat(52),
  fB = "srv_" + "b".repeat(51) + "a"
const fContext: ContextID = `host:${fHost}`
const fT = "msg_000000000000FixtureTask001",
  fU = "msg_000000000000FixtureTask002"
const fSession = "ses_000000000000FixtureSess001"
const fExchange = "e".repeat(21) + "A",
  fPageID = "p".repeat(21) + "A",
  fRequestID = "r".repeat(21) + "A"
const fPair: Binding = { origin: "adm_" + "a".repeat(52), destination: "adm_" + "b".repeat(51) + "a" }
const fOpen = { state: "open" } satisfies TaskState
const fStopped = { state: "stopped", closedAt: fAt } satisfies BeforeInputState
const fCancelled = { state: "cancelled", closedAt: fAt, cause: "caller-cancel" } satisfies TaskState
const fDescriptor = {
  sessionID: fSession,
  projectID: "p",
  projectLabel: "project",
  agentID: "agent",
  profileAlias: null,
  selectedModel: null,
  servedModel: null,
  topLevel: true,
  verification: "loaded",
} satisfies SessionDescriptor
const fInput = {
  kind: "task-input",
  sessionID: fSession,
  started: null,
  inputState: "admitted",
  activity: null,
  recipient: fDescriptor,
  observedAt: fAt,
  taskState: fOpen,
} satisfies InputResult
const fStart = { ...fInput, kind: "start-input" } satisfies InputResult
const fMessageInput = {
  kind: "message-input",
  sessionID: fSession,
  started: null,
  inputState: "read",
  activity: null,
  recipient: fDescriptor,
  observedAt: fAt,
} satisfies InputResult
const fOrigin = {
  itemID: fT,
  kind: "task",
  digest: fHash,
  decision: { type: "accepted", result: fInput },
} satisfies OriginDecision
const fMessageOrigin = {
  itemID: fU,
  kind: "message",
  digest: fHash,
  decision: { type: "accepted", result: fMessageInput },
} satisfies OriginDecision
const fRefused = {
  type: "refused",
  reason: "alias needed",
  decidedBy: { serviceID: fB, component: "K" },
  revisit: "name an alias",
  detail: { code: "alias-required", agentID: "agent", defaultAlias: "one", aliases: ["one"], aliasesComplete: true },
} satisfies FinalRefusal
const fRefusalReceipt = { itemID: fT, kind: "start", digest: fHash, decision: fRefused } satisfies RefusedInputReceipt
const fTombstone = {
  itemID: fT,
  kind: "task",
  digest: null,
  decision: { type: "tombstone", at: fAt, cause: "cancelled-before-arrival", causedByItemID: fU },
} satisfies TombstonedInputReceipt
const fBefore = {
  type: "closed-before-input",
  result: { sessionID: fSession, createdAt: fAt, taskState: fStopped },
} satisfies ClosedBeforeInputDecision
const fBeforeUnknownTime = {
  ...fBefore,
  result: { ...fBefore.result, createdAt: null },
} satisfies ClosedBeforeInputDecision
const fBeforeReceipt = {
  itemID: fT,
  kind: "start",
  digest: fHash,
  decision: fBefore,
} satisfies ClosedBeforeInputReceipt
const fUnconfirmed = {
  type: "closed-input-unconfirmed",
  result: { sessionID: fSession, createdAt: fAt, taskState: fStopped },
} satisfies ClosedInputUnconfirmedDecision
const fUnconfirmedUnknownTime = {
  ...fUnconfirmed,
  result: { ...fUnconfirmed.result, createdAt: null },
} satisfies ClosedInputUnconfirmedDecision
const fUnconfirmedReceipt = {
  itemID: fT,
  kind: "start",
  digest: fHash,
  decision: fUnconfirmed,
} satisfies ClosedInputUnconfirmedReceipt
const fAttempt = {
  context: fContext,
  originServiceID: fA,
  destinationServiceID: fB,
  itemID: fT,
  digest: fHash,
  claim: "1",
  binding: fPair,
} satisfies Attempt
const fTask = {
  format: 1,
  id: fT,
  context: fContext,
  from: { hostID: fHost, serviceID: fA, sessionID: fSession },
  to: { hostID: fHost, serviceID: fB, sessionID: fSession },
  kind: "task",
  sentAt: fAt,
  expiresAt: fExpires,
  resources: ["agent"],
  attestation: { sessionID: fSession, projectID: "p", agentID: "agent", scope: "authorship" },
  payload: { text: "work", delivery: "queue" },
} satisfies Item
const fOffer = { attempt: fAttempt, frozen: { item: fTask, digest: fHash } } satisfies Offer
const fReturn = {
  taskID: fT,
  text: "result",
  reportedAt: fAt,
  sourceState: fOpen,
  originDecision: fOrigin,
} satisfies ReturnPayload
const fNotice = {
  type: "task-closed",
  targetItemID: fT,
  state: fStopped,
  reportedAt: fAt,
  sourceState: fOpen,
  originDecision: fOrigin,
} satisfies NoticePayload
const fFailedTask = {
  type: "turn-failed",
  targetItemID: fT,
  error: "turn failed",
  reportedAt: fAt,
  originDecision: fOrigin,
} satisfies NoticePayload
const fFailedMessage = {
  type: "turn-failed",
  targetItemID: fU,
  error: null,
  reportedAt: fAt,
  originDecision: fMessageOrigin,
} satisfies NoticePayload
const fUndelivered = {
  type: "message-undeliverable",
  targetItemID: fU,
  cause: "input-missing",
  reportedAt: fAt,
  originDecision: fMessageOrigin,
} satisfies NoticePayload
const fReserved = {
  type: "reserved",
  observation: "durable pending start",
  decidedBy: { serviceID: fB, component: "K" },
} satisfies Reserved
const fDeferred = {
  type: "deferred",
  observation: "before reservation",
  decidedBy: { serviceID: fB, component: "K" },
} satisfies Deferred
const fReply = {
  attempt: fAttempt,
  observation: { type: "decided", decision: { type: "accepted", result: fInput } },
} satisfies ItemReply
const fSnapshot = {
  holderSessionID: fSession,
  state: { state: "returned", closedAt: fAt },
  inputState: "read",
  activity: null,
  outcomeDelivery: { itemID: fU, kind: "return", state: "expired", updatedAt: fAt, expiresAt: fAt },
  returnText: { type: "available", text: "recovered without a reverse dial", source: "holder-transcript" },
  measurement: null,
} satisfies TaskSnapshot
const fPerTask = { type: "decided", id: fT, receipt: fOrigin, task: fSnapshot, observedAt: fAt } satisfies PerTaskAnswer
const fPerReserved = { type: "reserved", id: fU, kind: "start", digest: fHash, observedAt: fAt } satisfies PerTaskAnswer
const fRequests: QueryRequest[] = [
  { kind: "lookup", sessionID: fSession },
  { kind: "session", sessionID: fSession },
  { kind: "list", after: null, limit: 100 },
  { kind: "catalog", after: null, limit: 100 },
  { kind: "task", id: fT, return: true },
  { kind: "reconcile", ids: [fT, fU], return: true },
]
const fAnswers: QueryAnswer[] = [
  { kind: "lookup", at: fAt, session: fDescriptor },
  {
    kind: "session",
    at: fAt,
    session: {
      descriptor: fDescriptor,
      activity: { state: "idle", inputUnread: false },
      lastActivity: fAt,
      openTasks: [],
      openTaskCount: 0,
      openTasksComplete: true,
    },
  },
  { kind: "list", at: fAt, sessions: [{ descriptor: fDescriptor, activity: { state: "stopped" } }], nextAfter: null },
  {
    kind: "catalog",
    at: fAt,
    projects: [{ id: "p", label: "project", startsAllowed: true, agents: { state: "unverified" } }],
    nextAfter: null,
  },
  { kind: "task", at: fAt, task: fPerTask },
  { kind: "reconcile", at: fAt, tasks: [fPerTask], remaining: [fU] },
]
const fPage = {
  exchangeID: fExchange,
  pageID: fPageID,
  context: fContext,
  dialerServiceID: fB,
  request: { kind: "reconcile", ids: [fT, fU], return: true },
  binding: fPair,
} satisfies ReconcilePage
const fReverse = {
  exchangeID: fExchange,
  pageID: fPageID,
  binding: fPair,
  observation: { type: "answer", answer: { kind: "reconcile", at: fAt, tasks: [fPerTask], remaining: [fU] } },
} satisfies ReverseAnswer
const fCancels: CancelResult[] = [
  { kind: "cancelled", at: fAt, input: { kind: "withdrawn-before-read" } },
  { kind: "cancelled", at: fAt, input: { kind: "notice-stored" } },
  { kind: "cancelled", at: fAt, input: { kind: "first-input-may-still-be-delivered" } },
  { kind: "cancelled", at: fAt, input: { kind: "notice-still-owed", inputState: "read" } },
  { kind: "cancelled", at: fAt, input: { kind: "withdrawal-still-owed", inputState: "admitted" } },
  { kind: "cancelled", at: fAt, input: { kind: "not-delivered", inputState: "undeliverable" } },
  { kind: "closed-before-session-created", at: fAt },
  { kind: "already-closed", state: fStopped, original: fBeforeReceipt },
  { kind: "already-closed", state: fStopped, original: null },
  { kind: "never-admitted", original: fRefusalReceipt },
  { kind: "tombstoned", original: fTombstone },
  { kind: "already-delivered" },
]
const fRecorded: RecordedResult[] = [
  { kind: "return-recorded", itemID: fU, targetItemID: fT, recordedAt: fAt },
  { kind: "notice-recorded", itemID: fU, targetItemID: fT, recordedAt: fAt },
  { kind: "warning-recorded", itemID: fU, receivedAt: fAt },
]
const fCollect = { type: "offers", page: { offers: [fOffer], remaining: "more" } } satisfies CollectAnswer
const fCollectFailure = { type: "unavailable", observation: fDeferred } satisfies CollectAnswer
const fDecide = {
  type: "report",
  applications: [{ attempt: fAttempt, status: "ignored", code: "contact-pair-mismatch" }],
} satisfies DecideReport
const fEnd = {
  type: "ended",
  stable: true,
  evidence: {
    contextID: fContext,
    affectedAdmissionIDs: [fPair.origin],
    endRecordIDs: ["rec_" + fHash],
    decidedBy: { hostID: fHost, keyRole: "enroll", operation: "home-revoke" },
    peerDecided: false,
    observedAt: fAt,
  },
} satisfies Ended
const fActor = {
  kind: "credential-holder",
  serviceID: fA,
  credentialClass: "service-password",
  subject: "shared-home-credential",
} satisfies CredentialHolder
const fAck = {
  record: { value: false, revision: "2", since: fAt, by: fActor },
  revision: "2",
  counts: {
    nonFinalOutboxByKind: { task: 0, start: 0, message: 0, return: 0, notice: 0, cancel: 0, warning: 0 },
    pendingReceipts: 0,
    inFlightClaims: 0,
  },
} satisfies AdminAck<{ value: boolean; revision: Revision; since: Timestamp; by: CredentialHolder }, WorkCounts>
const fLocal = { kind: "opt-out", reason: "this home opts out" } satisfies OwnHomeOptOutInput
const fRevoked = {
  type: "revoked",
  serviceID: fA,
  homeGrantID: "grt_" + "a".repeat(21) + "A",
  endRecordID: "rec_" + fHash,
  generation: "2",
  revokedAt: 0,
} satisfies OwnHomeOptOutResult
const fMember = {
  hostID: fHost,
  serviceID: fB,
  profile: "local-1a-v1",
  contextID: fContext,
  admission: fPair.destination,
  ownAdmission: fPair.origin,
  viewRevision: "2",
} satisfies AuthenticatedMember
const fLocalOwn = {
  serviceID: fA,
  hostID: fHost,
  homeGrantID: fRevoked.homeGrantID,
  context: fContext,
  admission: fPair.origin,
  profile: "local-1a-v1",
} satisfies OwnHomeIdentity
const fLabels = {
  device: { value: "Fixture device", source: "host-profile", revision: "1" },
  server: { value: "Fixture server", source: "home-grant", revision: "1" },
  contextAlias: "Fixture local",
  ownContext: true,
} satisfies LabelSnapshot
const fUnknownLabels = {
  device: { value: null, source: "unknown", revision: null },
  server: { value: null, source: "unknown", revision: null },
  contextAlias: "unknown context",
  ownContext: false,
} satisfies LabelSnapshot
const fBusyVerification = {
  type: "busy",
  observation: "The current local admission could not be verified",
  failure: { cause: "home-mismatch", observation: "The actual home folders no longer match their binding" },
} satisfies Busy
const fServiceMatches = [fA, fB] satisfies ServiceMatches
const fSetupFailure = {
  cause: "store-busy",
  observation: "host registry was busy at startup",
  since: 0,
} satisfies PeerSetupFailure
const fEnrollmentFacts: EnrollmentFact[] = [
  { type: "absent" },
  { type: "active", own: fLocalOwn },
  { type: "retired", own: fLocalOwn, endRecordID: fRevoked.endRecordID, revokedAt: 0 },
  { type: "unavailable", failure: fSetupFailure },
]
const fDispatchResults: DispatchOpenResult[] = [{ type: "open" }, { type: "off", failure: fSetupFailure }]
const fPublishFailure = {
  cause: "publication",
  observation: "post-open publication did not complete",
  since: 0,
} satisfies PeerSetupFailure
const fDispatchStates: DispatchState[] = [
  { type: "closed" },
  { type: "opening" },
  { type: "open" },
  { type: "off", failure: fSetupFailure },
]
const fLocalEvents: LocalPeerEvent[] = [
  { type: "address-changed", serviceID: fB, context: fContext },
  { type: "reachable", serviceID: fB, context: fContext, bootID: fRequestID },
  { type: "membership-changed", serviceID: fB, context: fContext, value: fEnd },
  { type: "dispatch-off", failure: { cause: "listener", observation: "listener can no longer accept", since: 0 } },
  { type: "enrolled", fact: { type: "active", own: fLocalOwn } },
  { type: "own-home-ended", serviceID: fA, context: fContext, ownAdmission: fPair.origin, end: fEnd },
]
const fUnconfirmedReply = {
  attempt: fAttempt,
  observation: { type: "decided", decision: fUnconfirmed },
} satisfies ItemReply
const fUnconfirmedPush = { type: "replies", replies: [fUnconfirmedReply] } satisfies DeliverAnswer
const fUnconfirmedReconcile = {
  kind: "reconcile",
  at: fAt,
  tasks: [{ type: "decided", id: fT, receipt: fUnconfirmedReceipt, task: null, observedAt: fAt }],
  remaining: [],
} satisfies QueryAnswer
const fUnconfirmedReverse = {
  ...fReverse,
  observation: { type: "answer", answer: fUnconfirmedReconcile },
} satisfies ReverseAnswer
const fUnconfirmedDecide = { replies: [fUnconfirmedReply] } satisfies DecideBody
const fUnconfirmedCancel = {
  kind: "already-closed",
  state: fStopped,
  original: fUnconfirmedReceipt,
} satisfies CancelResult

// Every negative is used below, so noUnusedLocals cannot masquerade as its type error.
// Keep each bad literal on one line so its expected diagnostic stays anchored.
// prettier-ignore
// @ts-expect-error a label resolver returns every match, not a chosen ServiceID
const badServiceMatches:ServiceMatches = fA
// prettier-ignore
// @ts-expect-error contention is plain Busy, not a verification-failure cause
const badBusyContention:Busy = {...fBusyVerification,failure:{cause:"store-busy",observation:"contended"}}
// prettier-ignore
// @ts-expect-error an unverified peer header is not a verified label source
const badLabelSource:LabelSnapshot = {...fLabels,device:{...fLabels.device,source:"peer-header"}}
// prettier-ignore
// @ts-expect-error an own-context claim is a local policy boolean, not peer text
const badLabelContext:LabelSnapshot = {...fLabels,ownContext:"same user"}
// prettier-ignore
// @ts-expect-error verification proofs are N-private, not part of the local K facade
const badMemberPrivateProof:AuthenticatedMember = {...fMember,verifiedHome:{role:"home"}}
// prettier-ignore
// @ts-expect-error an unconfirmed closed input is not accepted origin authority
const badUnconfirmedOrigin:OriginDecision = {...fOrigin,decision:fUnconfirmed}
// prettier-ignore
// @ts-expect-error unconfirmed input requires creation time or explicit unknown null
const badUnconfirmedCreated:ClosedInputUnconfirmedDecision = {type:"closed-input-unconfirmed",result:{sessionID:fSession,taskState:fStopped}}
// prettier-ignore
// @ts-expect-error a local fatal-listener event requires its typed failure
const badDispatchEvent:LocalPeerEvent = {type:"dispatch-off"}
// prettier-ignore
// @ts-expect-error dispatch-off never becomes a peer receiver observation
const badDispatchWire:ReceiverObservation = {type:"dispatch-off",failure:fSetupFailure}
// prettier-ignore
// @ts-expect-error query has no top-level reservation
const badQuery:QueryObservation = fReserved
// prettier-ignore
// @ts-expect-error one query union, not legacy tasks[]
const badQueryAlias:QueryRequest = {kind:"reconcile",tasks:[fT],return:true}
// prettier-ignore
// @ts-expect-error a start's accepted result must include current TaskState
const badStart:InputResult = {...fStart,taskState:undefined}
// prettier-ignore
// @ts-expect-error a closed-before-input is not accepted origin proof
const badOrigin:OriginDecision = {...fOrigin,decision:fBefore}
// prettier-ignore
// @ts-expect-error null original digest belongs only to a tombstone
const badNullDigest:RefusedInputReceipt = {...fRefusalReceipt,digest:null}
// prettier-ignore
// @ts-expect-error return requires pre-operation sourceState
const badReturn:ReturnPayload = {taskID:fT,text:"result",reportedAt:fAt,originDecision:fOrigin}
// prettier-ignore
// @ts-expect-error no English-string cancel input fate
const badCancel:CancelResult = {kind:"cancelled",at:fAt,input:"notice-stored"}
// prettier-ignore
// @ts-expect-error owed notice must carry the observed read state
const badOwed:CancelInputFate = {kind:"notice-still-owed",inputState:"admitted"}
// prettier-ignore
// @ts-expect-error native closed reason alone cannot select returnability
const badClosed:TaskState = {state:"closed",closedAt:fAt,reason:"no return tool"}
// prettier-ignore
// @ts-expect-error operation has no durable collection reservation
const badCollect:CollectAnswer = {type:"unavailable",observation:fReserved}
// prettier-ignore
// @ts-expect-error decide report is not another acceptance
const badReport:DecideReport = {type:"report",applications:[{attempt:fAttempt,status:"accepted"}]}
// prettier-ignore
// @ts-expect-error reverse answer must name its exchange
const badReverse:ReverseAnswer = {pageID:fPageID,binding:fPair,observation:fReverse.observation}
// prettier-ignore
// @ts-expect-error an end without IDs is a hint, not this authoritative body
const badEnd:Ended = {...fEnd,evidence:{...fEnd.evidence,affectedAdmissionIDs:[]}}
// prettier-ignore
// @ts-expect-error remaining IDs are explicit, not silently advanced
const badPage:QueryAnswer = {kind:"reconcile",at:fAt,tasks:[fPerTask]}
// prettier-ignore
// @ts-expect-error operator is not the canonical actor spelling
const badActor:CredentialHolder = {...fActor,kind:"operator"}
// prettier-ignore
// @ts-expect-error a sibling target is not an own-home entry argument
const badSibling:OwnHomeOptOutInput = {...fLocal,serviceID:fB}
// prettier-ignore
// @ts-expect-error closed-before-input requires explicit creation time or unknown null
const badCreated:ClosedBeforeInputDecision = {...fBefore,result:{sessionID:fSession,taskState:fStopped}}
// prettier-ignore
// @ts-expect-error a notice must name its native kind
const badNotice:NoticePayload = {targetItemID:fT,state:fStopped,reportedAt:fAt,sourceState:fOpen,originDecision:fOrigin}
// prettier-ignore
// @ts-expect-error a non-closing turn failure does not invent a message TaskState
const badFailed:NoticePayload = {...fFailedMessage,state:fStopped}
// prettier-ignore
// @ts-expect-error not-delivered is a specific undeliverable input, not admitted
const badUndelivered:CancelInputFate = {kind:"not-delivered",inputState:"admitted"}
// prettier-ignore
// @ts-expect-error A's view-only cause is not B's reported native TaskState
const badAView:TaskState = {state:"closed",closedAt:fAt,cause:"caller-gone",reason:"caller gone"}
// prettier-ignore
// @ts-expect-error compound display labels are formatted by the receiver
const badLabel:SessionDescriptor = {...fDescriptor,label:"preformatted label"}
// prettier-ignore
// @ts-expect-error persistence does not report local sweep completion
const badOptOut:OwnHomeOptOutResult = {...fRevoked,type:"retired"}
// prettier-ignore
// @ts-expect-error recorded revocation time is mandatory, including on replay
const badOptOutTime:OwnHomeOptOutResult = {type:"revoked",serviceID:fA,homeGrantID:fRevoked.homeGrantID,endRecordID:fRevoked.endRecordID,generation:"2"}
// prettier-ignore
// @ts-expect-error epoch milliseconds are numeric, not an ISO string
const badOptOutTimeType:OwnHomeOptOutResult = {...fRevoked,revokedAt:fAt}
// prettier-ignore
// @ts-expect-error a peer/reverse answer cannot report a local notSent
const badQueryTransport:ReverseAnswer = {...fReverse,observation:{type:"notSent",cause:"transport",observation:"local"}}
// prettier-ignore
// @ts-expect-error proved absence has no identity
const badAbsentFact:EnrollmentFact = {type:"absent",own:fLocalOwn}
// prettier-ignore
// @ts-expect-error active fact requires the proved identity
const badActiveFact:EnrollmentFact = {type:"active"}
// prettier-ignore
// @ts-expect-error a power-state guess is not a setup cause
const badSetupCause:PeerSetupFailure = {...fSetupFailure,cause:"asleep"}
// prettier-ignore
// @ts-expect-error the recorded retirement time is numeric
const badRetiredFact:EnrollmentFact = {type:"retired",own:fLocalOwn,endRecordID:fRevoked.endRecordID,revokedAt:fAt}
// prettier-ignore
// @ts-expect-error an own-home end names its own admission explicitly
const badOwnEndEvent:LocalPeerEvent = {type:"own-home-ended",serviceID:fA,context:fContext,end:fEnd}
// prettier-ignore
// @ts-expect-error gate failure needs its typed cause and observation
const badDispatchResult:DispatchOpenResult = {type:"off"}

export const negativeTypeBodies = [
  badServiceMatches,
  badBusyContention,
  badLabelSource,
  badLabelContext,
  badMemberPrivateProof,
  badUnconfirmedOrigin,
  badUnconfirmedCreated,
  badDispatchEvent,
  badDispatchWire,
  badQuery,
  badQueryAlias,
  badStart,
  badOrigin,
  badNullDigest,
  badReturn,
  badCancel,
  badOwed,
  badClosed,
  badCollect,
  badReport,
  badReverse,
  badEnd,
  badPage,
  badActor,
  badSibling,
  badCreated,
  badNotice,
  badFailed,
  badUndelivered,
  badAView,
  badLabel,
  badOptOut,
  badOptOutTime,
  badOptOutTimeType,
  badQueryTransport,
  badAbsentFact,
  badActiveFact,
  badSetupCause,
  badRetiredFact,
  badOwnEndEvent,
  badDispatchResult,
]

export const fixtureBodies = [
  ...fRequests.map((body, i) => ({ name: `request-${i}`, body })),
  ...fAnswers.map((body, i) => ({ name: `answer-${i}`, body })),
  ...fCancels.map((body, i) => ({ name: `cancel-${i}`, body })),
  ...fRecorded.map((body, i) => ({ name: `recorded-${i}`, body })),
  ...fEnrollmentFacts.map((body, i) => ({ name: `local-enrollment-${i}`, body })),
  ...fDispatchResults.map((body, i) => ({ name: `local-gate-result-${i}`, body })),
  ...fDispatchStates.map((body, i) => ({ name: `local-gate-state-${i}`, body })),
  ...fLocalEvents.map((body, i) => ({ name: `local-event-${i}`, body })),
  { name: "local-own-identity", body: fLocalOwn },
  { name: "input", body: fInput },
  { name: "start", body: fStart },
  { name: "message-input", body: fMessageInput },
  { name: "origin", body: fOrigin },
  { name: "refusal", body: fRefusalReceipt },
  { name: "tombstone-null", body: fTombstone },
  { name: "closed-before-input", body: fBeforeReceipt },
  { name: "created-time-unknown", body: fBeforeUnknownTime },
  { name: "closed-input-unconfirmed", body: fUnconfirmed },
  { name: "unconfirmed-time-unknown", body: fUnconfirmedUnknownTime },
  { name: "unconfirmed-receipt", body: fUnconfirmedReceipt },
  { name: "unconfirmed-push-reply", body: fUnconfirmedReply },
  { name: "unconfirmed-push", body: fUnconfirmedPush },
  { name: "unconfirmed-reconcile", body: fUnconfirmedReconcile },
  { name: "unconfirmed-reverse", body: fUnconfirmedReverse },
  { name: "unconfirmed-decide", body: fUnconfirmedDecide },
  { name: "unconfirmed-cancel", body: fUnconfirmedCancel },
  { name: "cancel-no-reason", body: fCancelled },
  { name: "return", body: fReturn },
  { name: "notice", body: fNotice },
  { name: "turn-failed-task", body: fFailedTask },
  { name: "turn-failed-message", body: fFailedMessage },
  { name: "message-undeliverable", body: fUndelivered },
  { name: "per-id-reserved", body: fPerReserved },
  { name: "reply", body: fReply },
  {
    name: "push",
    body: {
      format: 1,
      requestID: fRequestID,
      context: fContext,
      from: fA,
      to: fB,
      body: { offers: [fOffer] },
    } satisfies Frame<DeliverBody>,
  },
  { name: "pull", body: fCollect },
  { name: "collect-failure", body: fCollectFailure },
  { name: "decide", body: fDecide },
  { name: "page", body: fPage },
  { name: "reverse", body: fReverse },
  { name: "ended", body: fEnd },
  { name: "ack", body: fAck },
  { name: "own-opt-out", body: fLocal },
  { name: "own-revoked", body: fRevoked },
  { name: "query-local-unknown", body: { type: "unknown", observation: "response lost" } satisfies QueryObservation },
  { name: "local-authenticated-member", body: fMember },
  { name: "local-label-snapshot", body: fLabels },
  { name: "local-label-unknown", body: fUnknownLabels },
  { name: "local-busy-verification", body: fBusyVerification },
  { name: "local-service-matches", body: fServiceMatches },
]

// Concrete exports are test inputs, not an independent decision cache.
export const fixtures = {
  fAt,
  fExpires,
  fHost,
  fA,
  fB,
  fHash,
  fT,
  fU,
  fSession,
  fContext,
  fPair,
  fAttempt,
  fTask,
  fOffer,
  fInput,
  fStart,
  fOrigin,
  fBefore,
  fUnconfirmed,
  fBeforeReceipt,
  fUnconfirmedReceipt,
  fUnconfirmedReply,
  fUnconfirmedPush,
  fUnconfirmedReconcile,
  fEnd,
  fReverse,
  fAck,
  fRequests,
  fAnswers,
  fPublishFailure,
}

export const receiptFixture: ReceiptEvidence = fUnconfirmedReceipt
