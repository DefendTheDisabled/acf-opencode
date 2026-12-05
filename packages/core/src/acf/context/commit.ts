export * as ContextCommit from "./commit.js"

import { and, desc, eq, inArray, ne, not, or, sql } from "drizzle-orm"
import { Effect } from "effect"
import type {
  CommitInput,
  ImportCommitInput,
  CommitResult,
  StoredRow,
  Target,
} from "@opencode/plugin/effect/acf-context"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import type { Session } from "@opencode/schema/session"
import { Database } from "../../database/database.js"
import { Bus } from "../../bus.js"
import { KeyedMutex } from "../../effect/keyed-mutex.js"
import { SessionBlob } from "../../session/blob.js"
import { SessionHistory } from "../../session/history.js"
import { SessionMessageTable, SessionMessageUserOnly } from "../../session/sql.js"
import { ContextContent } from "./content.js"
import { ContextOwners } from "./owners.js"
import { ContextImport } from "./import.js"
import { ContextRecords } from "./records.js"
import { ContextStaleBase } from "./projector.js"
import { ContextStore } from "./store.js"
import { ContextCommitTable } from "./tables.js"
import { validate, type GoalRow } from "./validate.js"

type DB = Database.Interface["db"]
type MessageRow = typeof SessionMessageTable.$inferSelect
type RawRow = Omit<MessageRow, "data"> & { readonly data: string }
export interface Prepared {
  /** Validation inputs, not presentation: non-user media stays in its canonical stored form. */
  readonly rows: readonly StoredRow[]
  readonly author?: StoredRow
  readonly validation: ReturnType<typeof validate>
  readonly records: typeof AcfContextEvent.Committed.data.Type.records
}

/** Commit-time reads only. The public service supplies caller/enrollment/CAS checks before this step. */
export const prepare = Effect.fn("ContextCommit.prepare")(function* (
  db: DB,
  sessionID: Session.ID,
  owner: string,
  input: CommitInput | ImportCommitInput,
  boundSeq?: number,
  tenureStart?: number,
): Effect.fn.Return<Prepared> {
  // Keep malformed top-level plugin data on C0's rejection path before collecting query inputs.
  if (input === null || typeof input !== "object" || !Array.isArray(input.records))
    return {
      rows: [],
      validation: validate(input, { rows: [], entries: [], owner, newest: -1, goals: [], commits: 0 }),
      records: [],
    }
  // Record changes need retired/released IDs too; state-only batches need no historical record bodies.
  const entries = yield* input.records.length > 0 ||
  (input.retire?.length ?? 0) > 0 ||
  (input.supersede?.length ?? 0) > 0 ||
  input.author?.kind === "import"
    ? ContextStore.entries(db, sessionID)
    : Effect.succeed([])
  const newest = yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, sessionID))
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  // This is upstream's stored settledness fence, not the stronger per-target terminal-tool predicate.
  const bound = yield* db
    .select({ id: SessionMessageTable.id })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        boundSeq === undefined ? undefined : eq(SessionMessageTable.seq, boundSeq),
        not(SessionMessageUserOnly),
        or(
          ne(SessionMessageTable.type, "assistant"),
          sql`json_extract(${SessionMessageTable.data}, '$.time.completed') IS NOT NULL`,
        ),
      ),
    )
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  const commits = yield* db
    .select({ count: sql<number>`count(*)` })
    .from(ContextCommitTable)
    .where(eq(ContextCommitTable.session_id, sessionID))
    .get()
    .pipe(Effect.orDie)
  const ids = new Set<string>()
  const ranges: Array<{ lo: number; hi: number }> = []
  if (bound) ids.add(bound.id)
  if (input.author?.kind === "tool-call" && typeof input.author.messageID === "string") ids.add(input.author.messageID)
  if (input.author?.kind === "import") {
    const imported = input as ImportCommitInput
    if (typeof input.author.anchor === "string") ids.add(input.author.anchor)
    for (const group of Array.isArray(imported.groups) ? imported.groups : []) {
      const author = group?.author as { readonly messageID?: unknown } | undefined
      if (typeof author?.messageID === "string") ids.add(author.messageID)
    }
    for (const label of Array.isArray(imported.labelMap) ? imported.labelMap : [])
      if (typeof label?.messageID === "string") ids.add(label.messageID)
  }
  for (const item of input.records) {
    if (item === null || typeof item !== "object") continue
    if (item.kind === "carrier" && typeof item.anchor === "string") ids.add(item.anchor)
    if ((item.kind === "replace" || item.kind === "dropItem") && typeof item.target?.messageID === "string")
      ids.add(item.target.messageID)
    if (item.kind === "hideCarrier") {
      const carrier = [...entries.map((entry) => entry.record), ...input.records].find(
        (candidate) => candidate?.id === item.carrier && candidate.kind === "carrier",
      )
      if (carrier?.kind === "carrier") ids.add(carrier.anchor)
    }
    if (item.kind !== "omit") continue
    for (const id of Array.isArray(item.keep) ? item.keep : []) if (typeof id === "string") ids.add(id)
    for (const interval of Array.isArray(item.intervals) ? item.intervals : [])
      if (interval && Number.isFinite(interval.lo) && Number.isFinite(interval.hi))
        ranges.push({ lo: interval.lo, hi: interval.hi })
  }
  // Two derived relations, one statement: PK probes for IDs plus indexed seq ranges, with duplicate rows removed.
  // Binding JSON avoids SQLite's variable/expression limits for large batches of targets and omissions.
  // The explicit native unique-index name is a base-move coupling, covered by the Core suite at every new base.
  const selected = yield* db
    .all<RawRow>(
      sql`
      SELECT message.* FROM json_each(${JSON.stringify([...ids])}) AS target
      CROSS JOIN session_message AS message
      WHERE message.id = CAST(target.value AS TEXT) AND message.session_id = ${sessionID}
      UNION
      SELECT message.* FROM json_each(${JSON.stringify(ranges)}) AS bounds
      CROSS JOIN session_message AS message INDEXED BY session_message_session_seq_idx
      WHERE message.session_id = ${sessionID}
        AND message.seq BETWEEN json_extract(bounds.value, '$.lo') AND json_extract(bounds.value, '$.hi')
      ORDER BY seq
    `,
    )
    .pipe(Effect.orDie)
  const parts = yield* SessionHistory.withParts(
    db,
    selected.map((row): MessageRow => ({ ...row, data: JSON.parse(row.data) })),
  )
  const stored = new Map(parts.map((row) => [row.id, ContextContent.decode(row)]))
  // Non-user canonical messages already satisfy Info and validate never reads media bytes. Only user file refs
  // need native hydration to satisfy C0's StoredRow type; avoid loading every screenshot in an omission range.
  const users = yield* Effect.forEach(
    yield* SessionBlob.hydrate(
      db,
      parts.filter((row) => row.type === "user"),
    ),
    SessionHistory.decodeMessageRow,
  ).pipe(Effect.orDie)
  const hydrated = new Map(users.map((message) => [message.id, message]))
  const rows = parts.map((row): StoredRow => {
    const message = stored.get(row.id)!
    return { message: message.type === "user" ? hydrated.get(row.id)! : message, seq: row.seq }
  })
  const goals = yield* rows.some(
    (row) =>
      (row.message.type === "synthetic" || row.message.type === "user") && row.message.metadata?.source === "goal",
  )
    ? db
        .select({
          id: SessionMessageTable.id,
          seq: SessionMessageTable.seq,
          // -> preserves JSON booleans, unlike json_extract which conflates false/true with 0/1.
          goal: sql<string | null>`${SessionMessageTable.data} -> '$.metadata.goalID'`,
        })
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            inArray(SessionMessageTable.type, ["synthetic", "user"]),
            not(SessionMessageUserOnly),
            sql`json_extract(${SessionMessageTable.data}, '$.metadata.source') = 'goal'`,
          ),
        )
        .all()
        .pipe(Effect.orDie)
    : Effect.succeed([])
  const requested = input.author
  const author =
    requested?.kind === "tool-call"
      ? rows.find((row) => row.message.id === requested.messageID)
      : requested?.kind === "import"
        ? rows.find((row) => row.message.id === requested.anchor)
        : rows.find((row) => row.message.id === bound?.id)
  const validation = validate(input, {
    rows,
    entries,
    owner,
    newest: newest?.seq ?? -1,
    bound: rows.find((row) => row.message.id === bound?.id),
    ...(tenureStart === undefined ? {} : { tenureStart }),
    goals: goals.map(
      (row): GoalRow => ({
        id: row.id,
        seq: row.seq,
        goalID: String(row.goal === null ? "" : (JSON.parse(row.goal) ?? "")),
      }),
    ),
    commits: commits?.count ?? 0,
  })
  return {
    rows,
    author,
    validation,
    records:
      validation.rejected.length > 0
        ? []
        : ContextRecords.resolve(validation.records, rows).map((record, index) => {
            const item = validation.records[index]!.record
            const targets: readonly Target[] =
              item.kind === "replace" || item.kind === "dropItem"
                ? [item.target]
                : record.targets.map((messageID) => ({ messageID }))
            return {
              ...record,
              contentHash: targets.map((target) => ({
                target,
                hash: ContextContent.hash(stored.get(target.messageID)!, target)!,
              })),
            }
          }),
  }
})

// Shared across plugin facades/Locations in this process. The native mutex removes idle keys.
const locks = KeyedMutex.makeUnsafe<Session.ID>()
// One preparation per session in this process. Neither the window nor its floor exemption is a plugin API.
const windows = new Set<Session.ID>()
export const openFloor = (sessionID: Session.ID) => {
  windows.add(sessionID)
}
export const closeFloor = (sessionID: Session.ID) => {
  windows.delete(sessionID)
}
interface Options {
  readonly floor?: boolean
}
const rejected = (code: "not-owner" | "handed-over" | "stale-base"): CommitResult => ({
  ok: false,
  rejected: [{ code }],
})
export interface Interface {
  readonly commit: (
    caller: string,
    sessionID: Session.ID,
    input: CommitInput | ImportCommitInput,
    boundSeq?: number,
    options?: Options,
  ) => Effect.Effect<CommitResult>
}
const normal = (input: CommitInput | ImportCommitInput): input is CommitInput => input?.author?.kind !== "import"
export const make = Effect.fn("ContextCommit.make")(function* (
  invalidate: (sessionID: Session.ID, reason: string) => Effect.Effect<void>,
) {
  const db = (yield* Database.Service).db
  const bus = yield* Bus.Service
  const store = yield* ContextStore.Service
  const owners = yield* ContextOwners.Service
  return {
    commit: (caller, sessionID, input, boundSeq?: number, options?: Options) =>
      locks
        .withLock(sessionID)(
          Effect.gen(function* () {
            const state = yield* store.session(sessionID)
            if (input?.base !== (state?.revision ?? 0)) return rejected("stale-base")
            const owner = state?.owner ? owners.get(state.owner) : !normal(input) ? owners.forCaller(caller) : undefined
            if (!owner || owner.caller !== caller) return rejected("not-owner")
            if (state?.handoverID !== undefined) return rejected("handed-over")
            const prepared = yield* prepare(
              db,
              sessionID,
              owner.input.owner,
              input,
              input.author?.kind === "preparation" && (!windows.has(sessionID) || options?.floor)
                ? boundSeq
                : undefined,
              state?.tenureStart,
            )
            const result = prepared.validation
            const changing =
              input?.records?.length || input?.retire?.length || input?.supersede?.length || input?.labels !== undefined
            const refusals = [
              ...(windows.has(sessionID) && !options?.floor && changing ? [{ code: "floor-window" as const }] : []),
              ...result.rejected,
            ]
            if (refusals.length > 0) return { ok: false, rejected: refusals } as const
            if (!normal(input))
              return yield* ContextImport.commit(
                bus,
                sessionID,
                owner.input,
                state,
                input,
                prepared,
                invalidate,
                (id) =>
                  Effect.gen(function* () {
                    owners.refresh(yield* store.session(id), id)
                  }),
                owner.source,
              )
            const event = yield* bus.publish(AcfContextEvent.Committed, {
              sessionID,
              owner: owner.input.owner,
              base: input.base,
              author: { kind: input.author.kind, messageID: prepared.author!.message.id, seq: prepared.author!.seq },
              records: prepared.records,
              ...ContextRecords.retire(input, result),
              supersede: input.supersede ?? [],
              normalized: result.normalized,
              state: input.state,
              labels: input.labels,
              delta: input.delta,
            })
            if (
              input.records.length > 0 ||
              (input.retire?.length ?? 0) > 0 ||
              (input.supersede?.length ?? 0) > 0 ||
              input.labels !== undefined
            )
              yield* invalidate(sessionID, AcfContextEvent.Committed.type)
            return {
              ok: true,
              revision: event.durable.seq,
              normalized: result.normalized,
              closure: result.closure,
            } as const
          }),
        )
        .pipe(
          Effect.catchDefect((defect) =>
            defect instanceof ContextStaleBase ? Effect.succeed(rejected("stale-base")) : Effect.die(defect),
          ),
        ),
  } satisfies Interface
})
