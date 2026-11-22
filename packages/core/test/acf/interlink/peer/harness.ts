// ACF: CP-ocp-113 slice 3. Shared fixtures for the native seams at B: native's parts composed as `service.ts` composes
// them, real sessions, peer rows, scopes and receipts written through K's declarations, inputs stored natively, an N
// validity double and the item port's double. Synthetic IDs only.
import { eq, sql } from "drizzle-orm"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import type { SessionMessage } from "@opencode/schema/session-message"
import { InterlinkBase } from "@opencode/core/acf/interlink/base"
import {
  defaults,
  type NetworkInput,
  type NetworkSurface,
  type PeerSettings,
} from "@opencode/core/acf/interlink/contract"
import { InterlinkPeerReceive } from "@opencode/core/acf/interlink/peer/receive"
import { InterlinkPeerFacts } from "@opencode/core/acf/interlink/peer/facts"
import { InterlinkPeerQuery } from "@opencode/core/acf/interlink/peer/query"
import { InterlinkPeerDispatch } from "@opencode/core/acf/interlink/peer/dispatch"
import { InterlinkPeerTool } from "@opencode/core/acf/interlink/peer/tool"
import { InterlinkPeerLife } from "@opencode/core/acf/interlink/peer/life"
import { InterlinkPeerReconcile } from "@opencode/core/acf/interlink/peer/reconcile"
import { InterlinkPeerWorker } from "@opencode/core/acf/interlink/peer/worker"
import { InterlinkPeerBoot } from "@opencode/core/acf/interlink/peer/boot"
import { InterlinkGates } from "@opencode/core/acf/interlink/gates"
import { InterlinkLifecycle } from "@opencode/core/acf/interlink/lifecycle"
import type { Busy, EnrollmentFact, ValidatedSnapshot, Validity } from "@opencode/core/acf/interlink/network/contract"
import type { InterlinkPeerItems } from "@opencode/core/acf/interlink/peer/items"
import { InterlinkPeerScope } from "@opencode/core/acf/interlink/peer/scope"
import { InterlinkPeerTables } from "@opencode/core/acf/interlink/peer/tables"
import { InterlinkReads } from "@opencode/core/acf/interlink/reads"
import { InterlinkRows } from "@opencode/core/acf/interlink/rows"
import { InterlinkSend } from "@opencode/core/acf/interlink/send"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Instance } from "@opencode/core/instance/service"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionStore } from "@opencode/core/session/store"
import { tempGlobalLayer } from "../../../fixture/global"
import { offlineModels } from "../../../fixture/models"
import { tmpdir } from "../../../fixture/tmpdir"
import { testEffect } from "../../../lib/effect"
import { nodeList, replacements } from "../harness"

export const routes = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionStore.node,
      SessionExecution.node,
      SessionInbox.node,
      Instance.node,
      Project.node,
      Job.node,
      Session.node,
      LocationServiceMap.node,
    ]),
    [Global.node.replace(tempGlobalLayer), offlineModels],
  ),
)

/**
 * The native enabled graph (real Locations, plugins and agents; execution faked to observe wakes) with the session
 * services K's parts read exposed at the top, for receive's tests (slice 4).
 */
export const located = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([...nodeList, SessionStore.node, SessionInbox.node, Instance.node]),
    replacements({ enabled: true }),
  ),
)

export const id = (value: string) => value as SessionMessage.ID
export const PEER = "service-fixture-b"
export const HOST = "host-fixture-b"
export const CONTEXT = "host:host-fixture"
export const OWN = { serviceID: "service-fixture-a", hostID: "host-fixture-a" }

const active = {
  type: "active",
  own: {
    serviceID: OWN.serviceID,
    hostID: OWN.hostID,
    homeGrantID: "grant-fixture",
    context: CONTEXT,
    admission: "admission-own-fixture",
    profile: "local-1a-v1",
  },
} as EnrollmentFact

/**
 * A test's N input (E2 S3). Production's type requires N's whole surface with an `active` fact, and none of it with
 * another. K's tests drive part of N: a member a test leaves out is absent at run time, as it is for a retired,
 * unavailable or absent home, and each path's own guard for that decides.
 */
export const partial = (input: { readonly fact: EnrollmentFact } & Partial<NetworkSurface>) =>
  input as unknown as NetworkInput

/** N's validity read, as a test controls it: one value per call, `busy` included; each release counted. */
export const validityDouble = (value: () => Validity | "busy") => {
  const calls = { reads: 0, released: 0 }
  const read: NetworkSurface["validity"] = () =>
    Effect.sync((): ValidatedSnapshot | Busy => {
      calls.reads++
      const next = value()
      if (next === "busy") return { type: "busy", observation: "store busy (fixture)" }
      return {
        value: next,
        viewRevision: "1",
        release: () => {
          calls.released++
        },
        view: {} as ValidatedSnapshot["view"],
        registeredContact: { endpoints: [], bootID: null, addressVersion: null },
      } as ValidatedSnapshot
    })
  return { read, calls }
}

export const valid: Validity = {
  type: "valid",
  admission: "admission-peer-fixture",
  ownAdmission: "admission-own-fixture",
}

/** N's time encoding and K's slice-4 reads, as doubles: an ISO stamp, a fixed attestation and session facts. */
export const portDouble: InterlinkPeerItems.Port = {
  stamp: (ms) => new Date(ms).toISOString(),
  attest: (sessionID) => Effect.succeed({ sessionID, projectID: "project-fixture", scope: "authorship" }),
  describe: (sessionID) =>
    Effect.succeed({
      sessionID,
      started: null,
      inputState: "admitted",
      activity: null,
      recipient: {
        sessionID,
        projectID: "project-fixture",
        projectLabel: null,
        agentID: "principal",
        profileAlias: null,
        selectedModel: null,
        servedModel: null,
        topLevel: true,
        verification: "stored",
      },
      observedAt: new Date(0).toISOString(),
    }),
}

/** Native's parts, composed as `service.ts` composes them, with K at `readiness` and N's fact `active`. */
export const parts = (
  readiness: InterlinkPeerScope.Readiness,
  input: {
    validity?: NetworkSurface["validity"]
    labels?: NetworkSurface["labels"]
    fact?: EnrollmentFact
    cut?: (name: string) => Effect.Effect<void>
    peer?: Partial<PeerSettings>
    deliver?: NetworkSurface["deliver"]
    query?: NetworkSurface["query"]
    attemptDeadline?: number
    /** Slice 6: the rest of N's local surface, for peer resume. */
    surface?: Partial<
      Pick<
        NetworkSurface,
        "ownServiceID" | "registerHandlers" | "openDispatch" | "dispatchState" | "subscribe" | "resolve"
      >
    >
  } = {},
) =>
  Effect.gen(function* () {
    const base = yield* InterlinkBase.make(
      { ...defaults, enabled: true, peer: { ...defaults.peer, ...input.peer } },
      {
        network: partial({
          fact: input.fact ?? active,
          ...(input.validity === undefined ? {} : { validity: input.validity }),
          ...(input.labels === undefined ? {} : { labels: input.labels }),
          ...(input.deliver === undefined ? {} : { deliver: input.deliver }),
          ...(input.query === undefined ? {} : { query: input.query }),
          ...(input.attemptDeadline === undefined ? {} : { attemptDeadline: input.attemptDeadline }),
          ...input.surface,
        }),
        ...(input.cut === undefined ? {} : { test: { cut: input.cut } }),
      },
    )
    yield* base.ensure
    yield* InterlinkPeerTables.baseStep(base.db)
    yield* InterlinkPeerTables.peerTables(base.db)
    const rowPart = yield* InterlinkRows.make(base)
    const readPart = yield* InterlinkReads.make(base, rowPart)
    const sendPart = yield* InterlinkSend.make(base, rowPart)
    const gatePart = yield* InterlinkGates.make(base, readPart)
    const receivePart = yield* InterlinkPeerReceive.make(base, rowPart, readPart, sendPart, gatePart.limits)
    const facts = yield* InterlinkPeerFacts.make(base, readPart)
    const queryPart = yield* InterlinkPeerQuery.make(base, readPart, receivePart, facts)
    const dispatch = yield* InterlinkPeerDispatch.make(base, rowPart, gatePart.limits)
    const tool = yield* InterlinkPeerTool.make(base, sendPart, dispatch)
    const reconcile = yield* InterlinkPeerReconcile.make(base, rowPart, dispatch)
    const lifetime = yield* InterlinkPeerLife.make(base, rowPart, sendPart, dispatch, receivePart, reconcile)
    const worker = yield* InterlinkPeerWorker.make(
      base,
      rowPart,
      dispatch,
      sendPart.outbox,
      reconcile,
      receivePart,
      lifetime,
    )
    const boot = yield* InterlinkPeerBoot.make(base, dispatch, lifetime, worker, reconcile, {
      receive: receivePart.receive,
      query: queryPart.query,
    })
    const life = yield* InterlinkLifecycle.make(base, rowPart, readPart, sendPart, gatePart, boot.classify)
    base.peer.readiness = readiness
    base.peer.items = portDouble
    return {
      base,
      rowPart,
      readPart,
      sendPart,
      gatePart,
      life,
      receivePart,
      facts,
      queryPart,
      dispatch,
      tool,
      reconcile,
      lifetime,
      worker,
      boot,
    }
  })

/** A real top-level session, so native admission finds its recipient. */
export const session = Effect.gen(function* () {
  const dir = yield* Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (made) => Effect.promise(() => made[Symbol.asyncDispose]()),
  )
  const sessions = yield* Session.Service
  const made = yield* sessions.create({
    location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
    agent: Agent.ID.make("principal"),
    model: Model.Ref.parse("test/parent"),
  })
  return made.id
})

/** K's peer origin, as K writes it into a peer input's metadata (K 6.1). */
export const peerMetadata = (kind: "task" | "message", task: string | undefined, service = PEER) => ({
  source: "interlink",
  acf: {
    origin: {
      kind: "agent",
      channel: "interlink-peer",
      at: 1,
      relation: { kind, ...(task === undefined ? {} : { task }) },
      attested: { service, host: HOST, context: CONTEXT },
    },
    interlink: { kind, ...(task === undefined ? {} : { task }) },
  },
})

export interface PeerRowInput {
  readonly id: string
  readonly kind: "task" | "message"
  readonly recipient: Session.ID
  readonly admitted?: InterlinkSql.Admitted
  readonly state?: InterlinkSql.TaskState | null
  readonly reason?: string | null
  readonly owed?: InterlinkSql.Owed | null
  readonly created?: boolean
  readonly created_at?: number | null
  readonly enqueued_seq?: number | null
  readonly read_seq?: number | null
  readonly epoch?: number
  readonly payload?: InterlinkSql.Payload | null
  readonly time_closed?: number | null
  readonly task?: string | null
  /** The relationship, when not the fixed fixture one (slice 6's real-store tests). */
  readonly service?: string
  readonly context?: string
}

/** A peer row, through K's declaration: no sender, `peer_*` set, a synthetic payload with K's origin by default. */
export const peerRow = (base: InterlinkBase.Part, value: PeerRowInput) =>
  base.db
    .insert(InterlinkPeerTables.PeerInterlinkTable)
    .values({
      id: id(value.id),
      schema_version: 1,
      kind: value.kind,
      task: value.task === undefined || value.task === null ? null : id(value.task),
      sender_session: null,
      recipient_session: value.recipient,
      created: value.created ?? false,
      created_at: value.created_at ?? null,
      payload:
        value.payload === undefined
          ? {
              type: "synthetic",
              text: "peer input (fixture)",
              description: "Interlink: fixture",
              metadata: peerMetadata(value.kind, value.kind === "task" ? value.id : (value.task ?? undefined)),
              delivery: value.kind === "task" ? "queue" : "steer",
              wake: true,
            }
          : value.payload,
      admitted: value.admitted ?? "pending",
      enqueued_seq: value.enqueued_seq ?? null,
      read_seq: value.read_seq ?? null,
      state: value.kind === "task" ? (value.state === undefined ? "open" : value.state) : null,
      reason: value.reason ?? null,
      owed: value.owed ?? null,
      followups: 0,
      time_created: 1,
      time_closed: value.time_closed ?? null,
      peer_service: value.service ?? PEER,
      peer_host: HOST,
      peer_context: value.context ?? CONTEXT,
      peer_session: "ses_fixture_peer_caller",
      peer_epoch: value.epoch ?? 1,
    })
    .run()
    .pipe(Effect.orDie)

/** The relationship's scope row, `valid` in epoch 1 by default, with the stored admission pair. */
export const scope = (
  base: InterlinkBase.Part,
  value: {
    state?: "valid" | "held" | "ended"
    epoch?: number
    end_cause?: "peer" | "copy" | "other"
    /** The relationship and its pair, when not the fixed fixture ones (slice 6's real-store tests). */
    service?: string
    context?: string
    admission?: string
    own_admission?: string
  } = {},
) =>
  base.db
    .insert(InterlinkPeerTables.ScopeTable)
    .values({
      peer_service: value.service ?? PEER,
      context: value.context ?? CONTEXT,
      admission: value.admission ?? "admission-peer-fixture",
      own_admission: value.own_admission ?? "admission-own-fixture",
      epoch: value.epoch ?? 1,
      state: value.state ?? "valid",
      since: 5,
      ...(value.end_cause === undefined ? {} : { end_cause: value.end_cause }),
    })
    .run()
    .pipe(Effect.orDie)

/** A fresh sample of the scope's current lifetime, as the prepass or a reread would leave it. */
export const sampled = (base: InterlinkBase.Part, epoch = 1) =>
  InterlinkPeerScope.sampled(base.peer, InterlinkPeerScope.scopeKey(PEER, CONTEXT), epoch)

/** B's receipt for a peer item. An accepted input receipt carries its result, so it proves its kind (K 5.2). */
export const receipt = (
  base: InterlinkBase.Part,
  value: {
    id: string
    kind: "task" | "start" | "message" | "cancel"
    decision: (typeof InterlinkPeerTables.ReceiptTable.$inferSelect)["decision"]
    sessionID?: Session.ID
    target?: string
  },
) =>
  base.db
    .insert(InterlinkPeerTables.ReceiptTable)
    .values({
      peer_service: PEER,
      id: id(value.id),
      context: CONTEXT,
      kind: value.kind,
      digest: `sha-fixture-${value.id}`,
      decision: value.decision,
      result:
        value.decision === "accepted" && value.kind !== "cancel"
          ? {
              kind: value.kind === "message" ? "message-input" : `${value.kind}-input`,
              sessionID: value.sessionID ?? "ses_fixture_holder",
              taskState: { state: "open" },
            }
          : null,
      row_id: value.kind === "cancel" ? null : id(value.id),
      ...(value.target === undefined ? {} : { target: id(value.target) }),
      epoch: 1,
      time_created: 1,
    })
    .run()
    .pipe(Effect.orDie)

export const rowOf = (base: InterlinkBase.Part, value: string) =>
  base.db
    .select()
    .from(InterlinkPeerTables.PeerInterlinkTable)
    .where(eq(InterlinkPeerTables.PeerInterlinkTable.id, id(value)))
    .get()
    .pipe(Effect.orDie)

export const receiptOf = (base: InterlinkBase.Part, value: string) =>
  base.db
    .select()
    .from(InterlinkPeerTables.ReceiptTable)
    .where(eq(InterlinkPeerTables.ReceiptTable.id, id(value)))
    .get()
    .pipe(Effect.orDie)

export const outbox = (base: InterlinkBase.Part) =>
  base.db.select().from(InterlinkPeerTables.OutboxTable).all().pipe(Effect.orDie)

/** Native rows of one kind, for notices. */
export const notices = (base: InterlinkBase.Part, recipient: Session.ID) =>
  base.db
    .select()
    .from(InterlinkSql.InterlinkTable)
    .where(
      sql`${InterlinkSql.InterlinkTable.kind} = 'notice' AND ${InterlinkSql.InterlinkTable.recipient_session} = ${recipient}`,
    )
    .all()
    .pipe(Effect.orDie)

/** A native input stored under an ID, of the given type, with no peer origin: a replacement or a conflict. */
export const nativeInput = (
  recipient: Session.ID,
  value: string,
  type: "synthetic" | "user",
  metadata: Record<string, unknown> = { source: "native-fixture" },
) =>
  Effect.gen(function* () {
    const inbox = yield* SessionInbox.Service
    yield* inbox.admit({
      id: id(value),
      sessionID: recipient,
      item:
        type === "user"
          ? {
              type: "user",
              payload: SessionInbox.UserPayload.make({ text: "native input", metadata }),
              delivery: "queue",
            }
          : {
              type: "synthetic",
              payload: SessionInbox.SyntheticPayload.make({ text: "native input", metadata }),
              delivery: "steer",
            },
    })
  })

/** Whether an inbox entry still exists under an ID, and with which metadata. */
export const inboxEntry = (value: string) =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    return yield* SessionInbox.find(database.db, id(value))
  })

/** Native promotion of a session's inbox into its transcript, with its projectors. */
export const promote = (recipient: Session.ID) =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const bus = yield* Bus.Service
    return yield* SessionInbox.promote(database.db, bus, recipient, "input")
  })

export { InterlinkSql, InterlinkPeerScope, InterlinkPeerTables }
