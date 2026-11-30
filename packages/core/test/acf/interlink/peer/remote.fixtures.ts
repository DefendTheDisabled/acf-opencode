// ACF: CP-ocp-113 slice 7. Shared fixtures for A's remote tool paths through the real tool registry: a home built
// with N's local doubles (lookup, session, list and task reads, delivery, label resolution), K brought to `linked`,
// and K's tables read back. Synthetic IDs in N's shapes only.
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import type { ActiveNetwork, NetworkInput } from "@opencode/core/acf/interlink/contract"
import type {
  DispatchOpenResult,
  Item,
  LabelFact,
  QueryAnswer,
  QueryRequest,
  ServiceID,
  SessionActivity,
  SessionDescriptor,
} from "@opencode/core/acf/interlink/network/contract"
import { InterlinkNetworkFormat } from "@opencode/core/acf/interlink/network/format"
import { InterlinkPeerTables } from "@opencode/core/acf/interlink/peer/tables"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { Database } from "@opencode/core/database/database"
import { Instance } from "@opencode/core/instance/service"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionStore } from "@opencode/core/session/store"
import { testEffect } from "../../../lib/effect"
import { nodeList, replacements } from "../harness"
import { valid, validityDouble } from "./harness"
import { A, B, CONTEXT, fact } from "./receive.fixtures"

export const REMOTE = "ses_0123456789abFixture0000000"
export const OTHER = `srv_${"b".repeat(51)}a` as ServiceID
export const reference = (service: string, session?: string) =>
  InterlinkNetworkFormat.formatReference(
    session === undefined
      ? { kind: "service", serviceID: service as ServiceID, contextID: CONTEXT }
      : { kind: "session", serviceID: service as ServiceID, sessionID: session as never, contextID: CONTEXT },
  )
export const descriptor = (agentID: string | null = "principal"): SessionDescriptor => ({
  sessionID: REMOTE as never,
  projectID: "project-fixture",
  projectLabel: "fixture",
  agentID,
  profileAlias: null,
  selectedModel: null,
  servedModel: null,
  topLevel: true,
  verification: "loaded",
})
export const at = new Date(0).toISOString()

const unknown: LabelFact = { value: null, source: "unknown", revision: null }

/** B's answer to a read other than `lookup`, when a test gives one. */
export type Reader = (request: QueryRequest) => QueryAnswer | undefined

/** N's doubles, one log per home: lookups asked, items delivered, labels resolved, reads asked. */
export const doubles = (
  labels: Record<string, readonly ServiceID[]> = {},
  agentID: string | null = "principal",
  reader: Reader = () => undefined,
) => {
  const log = { lookups: 0, delivered: [] as Item[], resolved: [] as string[], reads: [] as QueryRequest[] }
  const network: ActiveNetwork = {
    fact,
    validity: validityDouble(() => valid).read,
    // N's unknown label, as K shows a peer N has no label for: its service ID.
    labels: (_host, _service, context) => ({
      device: unknown,
      server: unknown,
      contextAlias: context,
      ownContext: false,
    }),
    attemptDeadline: 10_000,
    ownServiceID: () => B,
    registerHandlers: () => () => {},
    subscribe: () => () => {},
    openDispatch: (publish) => publish().pipe(Effect.as({ type: "open" } as DispatchOpenResult)),
    dispatchState: () => ({ type: "open" }),
    query: (_context, _target, request) =>
      Effect.sync(() => {
        if (request.kind === "lookup") {
          log.lookups++
          return {
            type: "answer",
            answer: { kind: "lookup", at, session: request.sessionID === REMOTE ? descriptor(agentID) : null },
          } as const
        }
        log.reads.push(request)
        const answer = reader(request)
        return answer === undefined
          ? ({ type: "unknown", observation: "no answer (fixture)" } as const)
          : ({ type: "answer", answer } as const)
      }),
    deliver: (_context, _target, frozen) =>
      Effect.sync(() => {
        log.delivered.push(frozen.item as Item)
        return {
          type: "deferred",
          observation: "not yet (fixture)",
          decidedBy: { serviceID: A, component: "interlink" },
        } as const
      }),
    // N's normalization is N's: the double folds case and trims; K passes the label as given.
    resolve: (label) => {
      log.resolved.push(label)
      return labels[label.trim().toLowerCase()] ?? []
    },
  }
  return { log, network }
}

export const running = (waiting?: { since: string | null; asks: number }): SessionActivity => ({
  state: "running",
  retrying: null,
  waitingForUser: waiting ?? null,
})

export const home = (network: NetworkInput) =>
  testEffect(
    AppNodeBuilder.build(LayerNode.group([...nodeList, SessionStore.node, SessionInbox.node, Instance.node]), [
      ...replacements({ enabled: true, network }),
    ]),
  )

/** Boots K and runs Interlink's `afterRecovery`: an active fact with N's doubles reaches `linked`. */
export const linkedUp = Effect.gen(function* () {
  const service = yield* AcfInterlink.Service
  yield* service.afterRecovery(yield* service.boot)
  return (yield* service.peerState).readiness
})

/** Whether K's outbox table exists: an `unavailable` fact with no footprint creates none (M2). */
export const outboxExists = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  const found = yield* db
    .all<{
      name: string
    }>(sql.raw("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_acf_interlink_out'"))
    .pipe(Effect.orDie)
  return found.length === 1
})
export const outbox = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  return yield* db.select().from(InterlinkPeerTables.OutboxTable).all().pipe(Effect.orDie)
})
export const nativeRows = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  if (!(yield* InterlinkSql.exists(db))) return 0
  return (yield* db.select().from(InterlinkSql.InterlinkTable).all().pipe(Effect.orDie)).length
})
/** A tool's registered input schema, by tool ID. */
export const inputOf = (
  from: { registry: { list: () => Effect.Effect<readonly { id: string; input: unknown }[]> } },
  tool = "interlink",
) => from.registry.list().pipe(Effect.map((tools) => tools.find((entry) => entry.id === tool)?.input))
