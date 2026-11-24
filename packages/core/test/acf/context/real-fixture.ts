import { asc, eq, type SQL } from "drizzle-orm"
import { DateTime, Effect, Schema } from "effect"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionEvent } from "@opencode/schema/session-event"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import type { StoredRow } from "@opencode/plugin/effect/acf-context"
import type { CommitInput } from "@opencode/plugin/effect/acf-context"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { SessionMessageTable, SessionPartTable } from "@opencode/core/session/sql"
import { ProjectTable } from "@opencode/core/project/sql"
import { EventSequenceTable } from "@opencode/core/event/sql"
import { ContextStore } from "@opencode/core/acf/context/store"
import { ContextRecords } from "@opencode/core/acf/context/records"
import { validate, goals } from "@opencode/core/acf/context/validate"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { equal } from "./suite"

export const graph = AppNodeBuilder.build(
  LayerNode.group([Global.node, Database.node, Bus.node, SessionProjector.node, SessionStore.node, ContextStore.node]),
)

/** Match the projector's encoding, including empty assistant envelopes backed by session_part. */
const insert = Effect.fn(function* (db: Database.Interface["db"], sessionID: Session.ID, rows: readonly StoredRow[]) {
  for (const row of rows) {
    const encoded = Schema.encodeSync(SessionMessage.Info)(row.message)
    const { id: _id, type, ...data } = encoded
    yield* db
      .insert(SessionMessageTable)
      .values({
        id: row.message.id,
        session_id: sessionID,
        type,
        seq: row.seq,
        time_created: DateTime.toEpochMillis(row.message.time.created),
        data: type === "assistant" && "content" in data ? { ...data, content: [] } : data,
      })
      .run()
    if (type === "assistant" && "content" in data)
      for (const [ordinal, item] of data.content.entries())
        yield* db
          .insert(SessionPartTable)
          .values({
            message_id: row.message.id,
            session_id: sessionID,
            ordinal,
            type: item.type,
            call_id: item.type === "tool" ? item.id : null,
            data: item,
            time_created: DateTime.toEpochMillis(row.message.time.created),
          })
          .run()
  }
})

export const seed = Effect.fn(function* (rows: readonly StoredRow[], sessionID = Session.ID.make("ses_presented")) {
  const db = (yield* Database.Service).db
  const bus = yield* Bus.Service
  const directory = AbsolutePath.make("C:/cp097-m1b")
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
    .onConflictDoNothing()
    .run()
  yield* bus.publish(SessionEvent.Created, {
    sessionID,
    projectID: Project.ID.global,
    location: { directory },
    slug: "fixture",
    version: "fixture",
  })
  yield* insert(db, sessionID, rows)
  yield* db
    .update(EventSequenceTable)
    .set({ seq: Math.max(1, ...rows.map((row) => row.seq)) })
    .where(eq(EventSequenceTable.aggregate_id, sessionID))
    .run()
  const stored = yield* db
    .select()
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, sessionID))
    .orderBy(asc(SessionMessageTable.seq))
    .all()
  const decoded = yield* SessionHistory.decodeMessageRows(db, stored)
  equal(
    decoded,
    [...rows].sort((a, b) => a.seq - b.seq).map((row) => row.message),
    "real fixture seed fidelity",
  )
  return { db, bus, sessionID, rows }
})

export type Host = Effect.Success<ReturnType<typeof seed>>

export const read = Effect.fn(function* (host: Host) {
  const stored = yield* host.db
    .select()
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, host.sessionID))
    .orderBy(asc(SessionMessageTable.seq))
    .all()
  const messages = yield* SessionHistory.decodeMessageRows(host.db, stored)
  return stored.map((row, index): StoredRow => ({ seq: row.seq, message: messages[index]! }))
})

/** Reader-fixture insertion at C0's pinned seq, not a simulation of a native session append event. */
export const append = Effect.fn(function* (host: Host, row: StoredRow) {
  yield* insert(host.db, host.sessionID, [row])
  yield* Bus.reserveSequence(host.db, host.sessionID, row.seq)
  equal(
    (yield* read(host)).find((entry) => entry.message.id === row.message.id),
    row,
    "real fixture append fidelity",
  )
})

/** Fixture seeding through the frozen validator and actual event/projector; NOT the phase-B commit service. */
export const project = Effect.fn(function* (host: Host, input: Omit<CommitInput, "base">, bound?: SessionMessage.ID) {
  const state = (yield* ContextStore.session(host.db, host.sessionID))!
  const rows = yield* read(host)
  const newest = rows.reduce<StoredRow | undefined>(
    (latest, row) => (!latest || row.seq > latest.seq ? row : latest),
    undefined,
  )
  if (!newest) throw new Error("A fixture commit requires a raw author")
  const proposal: CommitInput = { ...input, base: state.revision }
  const checked = validate(proposal, {
    rows,
    entries: (yield* ContextStore.records(host.db, host.sessionID, { bodies: true })).map((row) => row.entry!),
    owner: state.owner!,
    newest: newest.seq,
    bound: bound ? rows.find((row) => row.message.id === bound) : newest,
    goals: goals(rows),
    commits: (yield* ContextStore.commits(host.db, host.sessionID)).length,
  })
  if (checked.rejected.length) return checked
  const author = checked.records[0]
  yield* host.bus.publish(AcfContextEvent.Committed, {
    sessionID: host.sessionID,
    owner: state.owner!,
    base: state.revision,
    author: {
      kind: input.author.kind,
      messageID: author?.authorMessageID ?? newest.message.id,
      seq: author?.authorSeq ?? newest.seq,
    },
    records: ContextRecords.resolve(checked.records, rows),
    ...ContextRecords.retire(proposal, checked),
    supersede: input.supersede ?? [],
    normalized: checked.normalized,
    ...(input.state ? { state: input.state } : {}),
    ...(input.delta === undefined ? {} : { delta: input.delta }),
    ...(input.labels === undefined ? {} : { labels: input.labels }),
  })
  return checked
})

/** Observe both the Drizzle terminal reads and the raw-SQL path used by interval/count statements. */
export const observe = <T extends object>(value: T, queries: SQL[]): T =>
  new Proxy(value, {
    get(target, key) {
      // oxlint-disable-next-line no-restricted-globals -- Proxy forwarding: the property is chosen at run time.
      const method = Reflect.get(target, key, target)
      if (typeof method !== "function") return method
      return (...args: unknown[]) => {
        const result = method.apply(target, args)
        if (key === "get" || key === "all")
          return Effect.sync(() => {
            const query = args[0]
            if ("getSQL" in target && typeof target.getSQL === "function") queries.push(target.getSQL())
            else if (query && typeof query === "object" && "getSQL" in query && typeof query.getSQL === "function")
              queries.push(query.getSQL())
          }).pipe(Effect.andThen(result))
        // A transaction callback must receive the instrumented handle, not the closed-over raw DB.
        return result &&
          typeof result === "object" &&
          (typeof result.all === "function" || typeof result.from === "function")
          ? observe(result, queries)
          : result
      }
    },
  })
