// ACF: CP-ocp-113 slice 4. Shared fixtures for B's `receive` tests: N's fact and member for this host's context, a
// label snapshot double, a frozen item and its attempt as N hands them to K, and K's tables read back. Synthetic IDs
// in N's shapes only.
import { and, eq } from "drizzle-orm"
import { Effect } from "effect"
import { InterlinkNetworkCodec } from "@opencode/core/acf/interlink/network/codec"
import type {
  AuthenticatedMember,
  Attempt,
  Item,
  ReceiverObservation,
} from "@opencode/core/acf/interlink/network/contract"
import type { InterlinkNetworkFormat } from "@opencode/core/acf/interlink/network/format"
import { InterlinkPeerTables } from "@opencode/core/acf/interlink/peer/tables"
import type { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { SessionMessage } from "@opencode/core/session/message"
import { location, party } from "../harness"
import { fixtures } from "../network/contract.fixtures"
import { parts, valid, validityDouble } from "./harness"

export const HOST = fixtures.fHost
export const A = fixtures.fA
export const B = fixtures.fB
export const CONTEXT = fixtures.fContext
export const CALLER = "ses_000000000000FixtureCall001"

export const fact = {
  type: "active",
  own: {
    serviceID: B,
    hostID: HOST,
    homeGrantID: "grant-fixture",
    context: CONTEXT,
    admission: "admission-own-fixture",
    profile: "local-1a-v1",
  },
} as const

export const member: AuthenticatedMember = {
  hostID: HOST,
  serviceID: A,
  profile: "local-1a-v1",
  contextID: CONTEXT,
  admission: "admission-peer-fixture",
  ownAdmission: "admission-own-fixture",
  viewRevision: "1",
}

export const labels = (): InterlinkNetworkFormat.LabelSnapshot => ({
  device: { value: "workstation", source: "host-profile", revision: "1" },
  server: { value: "daily", source: "home-grant", revision: "1" },
  contextAlias: "this host",
  ownContext: true,
})

export const setup = (
  readiness: "linked" | "classified" | "links-off" = "linked",
  extra: Parameters<typeof parts>[1] = {},
) => parts(readiness, { fact, validity: validityDouble(() => valid).read, labels, ...extra })

/** A frozen item from A's caller session to `to`, and its attempt, as N hands them to K. */
export const offer = (
  body: Pick<
    Extract<Item, { kind: "task" | "message" | "start" | "cancel" | "return" | "notice" }>,
    "kind" | "payload"
  >,
  input: {
    to?: string
    resources?: string[]
    id?: string
    binding?: Attempt["binding"]
    from?: string
  } = {},
) => {
  const item = {
    format: 1,
    id: input.id ?? SessionMessage.ID.create(),
    context: CONTEXT,
    from: { hostID: HOST, serviceID: A, sessionID: input.from ?? CALLER },
    to: { hostID: HOST, serviceID: B, ...(input.to === undefined ? {} : { sessionID: input.to }) },
    sentAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    resources: input.resources ?? ["principal"],
    attestation: { sessionID: input.from ?? CALLER, projectID: "project-a", agentID: "principal", scope: "authorship" },
    ...body,
  } as Item
  const frozen = InterlinkNetworkCodec.freezeItem(item)
  const attempt: Attempt = {
    context: CONTEXT,
    originServiceID: A,
    destinationServiceID: B,
    itemID: item.id,
    digest: frozen.digest,
    claim: "1",
    binding: input.binding ?? { origin: member.admission, destination: member.ownAdmission },
  }
  return { item, frozen, attempt }
}

export const task = (text = "please do it") => ({
  kind: "task" as const,
  payload: { text, delivery: "queue" as const },
})

export const decision = (answer: ReceiverObservation) => (answer.type === "decided" ? answer.decision : undefined)

type DB = Parameters<typeof InterlinkSql.exists>[0]

export const receiptOf = (db: DB, id: string) =>
  db
    .select()
    .from(InterlinkPeerTables.ReceiptTable)
    .where(
      and(eq(InterlinkPeerTables.ReceiptTable.peer_service, A), eq(InterlinkPeerTables.ReceiptTable.id, id as never)),
    )
    .get()
    .pipe(Effect.orDie)

export const rowOf = (db: DB, id: string) =>
  db
    .select()
    .from(InterlinkPeerTables.PeerInterlinkTable)
    .where(eq(InterlinkPeerTables.PeerInterlinkTable.id, id as never))
    .get()
    .pipe(Effect.orDie)

export const scopes = (db: DB) => db.select().from(InterlinkPeerTables.ScopeTable).all().pipe(Effect.orDie)

/** A loaded holder session, Interlink on in its project, its agent `principal`. */
export const holder = (dir: string, config?: unknown) =>
  Effect.gen(function* () {
    const where = config === undefined ? yield* location(dir) : yield* location(dir, config)
    return (yield* party(where, "principal")).session
  })
