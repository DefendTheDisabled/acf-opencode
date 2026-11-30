export * as SessionChangeLog from "./change-log.js"

import { and, asc, eq, gt, inArray, sql } from "drizzle-orm"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { Effect, Option, Schema } from "effect"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { V1Migration } from "../database/v1-migration.js"
import { Session } from "@opencode/schema/session"
import type { SessionMessage } from "./message.js"
import { SessionMessageTable, SessionTable } from "./sql.js"
import { SessionHistory } from "./history.js"
import { SessionBlob } from "./blob.js"

type DB = Database.Interface["db"]
const Update = sqliteTable("_acf_message_update", {
  id: text().primaryKey(),
  session_id: text().notNull(),
  seq: integer().notNull(),
})
const History = sqliteTable("_acf_session_history", {
  session_id: text().primaryKey(),
  generation: text().notNull(),
  removed_seq: integer().notNull(),
})
const Revision = Schema.Struct({
  version: Schema.Literals([1]),
  nonce: Schema.String,
  sessionID: Session.ID,
  life: Schema.String,
  seq: Schema.Number.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(-1),
    Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
  ),
  imported: Schema.Boolean,
  ticket: Schema.optional(Schema.String),
})
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Revision))
const scopes = new WeakMap<DB, { nonce: string; counter: bigint }>()
const scope = (db: DB) => {
  const stored = scopes.get(db)
  if (stored) return stored
  const created = { nonce: crypto.randomUUID(), counter: 0n }
  scopes.set(db, created)
  return created
}
const next = (db: DB) => {
  const issuer = scope(db)
  issuer.counter++
  return `${issuer.nonce}:${issuer.counter}`
}

// Derived metadata outside upstream's generated migration chain (CP-ocp-079).
export const ensure = (db: DB) =>
  Effect.forEach(
    [
      "CREATE TABLE IF NOT EXISTS _acf_message_update (id TEXT PRIMARY KEY REFERENCES session_message(id) ON DELETE CASCADE, session_id TEXT NOT NULL, seq INTEGER NOT NULL)",
      "CREATE INDEX IF NOT EXISTS _acf_message_update_session_seq_idx ON _acf_message_update(session_id, seq)",
      "CREATE TABLE IF NOT EXISTS _acf_session_history (session_id TEXT PRIMARY KEY REFERENCES session_v2(id) ON DELETE CASCADE, generation TEXT NOT NULL, removed_seq INTEGER NOT NULL DEFAULT -1)",
    ],
    (statement) => db.run(sql.raw(statement)),
    { discard: true },
  ).pipe(Effect.orDie)

export function created(db: DB, sessionID: Session.ID) {
  const generation = next(db)
  return db
    .insert(History)
    .values({ session_id: sessionID, generation, removed_seq: -1 })
    .onConflictDoUpdate({ target: History.session_id, set: { generation, removed_seq: -1 } })
    .run()
    .pipe(Effect.orDie)
}

export const updated = (db: DB, sessionID: Session.ID, ids: ReadonlyArray<SessionMessage.ID>, seq: number) =>
  ids.length === 0
    ? Effect.void
    : db
        .run(
          sql`
    INSERT INTO _acf_message_update(id, session_id, seq)
    SELECT id, session_id, ${seq} FROM session_message
    WHERE ${SessionMessageTable.session_id} = ${sessionID} AND ${inArray(SessionMessageTable.id, ids)}
    ON CONFLICT(id) DO UPDATE SET seq = excluded.seq
  `,
        )
        .pipe(Effect.orDie)

export const removed = (db: DB, sessionID: Session.ID, seq: number) =>
  db
    .insert(History)
    .values({ session_id: sessionID, generation: "initial", removed_seq: seq })
    .onConflictDoUpdate({ target: History.session_id, set: { removed_seq: seq } })
    .run()
    .pipe(Effect.orDie)

export const capture = Effect.fn("SessionChangeLog.capture")(function* (db: DB, sessionID: Session.ID) {
  const row = yield* db
    .select({ id: SessionTable.id, life: History.generation, removed: History.removed_seq })
    .from(SessionTable)
    .leftJoin(History, eq(History.session_id, SessionTable.id))
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(Effect.orDie)
  if (!row) return
  const imported =
    (yield* V1Migration.status().pipe(Effect.provideService(Database.Service, { db }))).status === "completed"
  return {
    token: {
      version: 1 as const,
      nonce: scope(db).nonce,
      sessionID,
      life: row.life ?? "initial",
      seq: yield* Bus.latestSequence(db, sessionID),
      imported,
      ...(imported ? {} : { ticket: next(db) }),
    },
    removed: row.removed ?? -1,
  }
})

/** Metadata only; callers needing a joint snapshot own the read transaction. */
export const inspect = Effect.fn("SessionChangeLog.inspect")(function* (
  db: DB,
  sessionID: Session.ID,
  revision?: string,
) {
  const captured = yield* capture(db, sessionID)
  if (!captured) return
  const token = captured.token
  const after = Option.getOrUndefined(decode(revision))
  const reset =
    !after ||
    !token.imported ||
    !after.imported ||
    after.nonce !== token.nonce ||
    after.sessionID !== token.sessionID ||
    after.life !== token.life ||
    after.seq > token.seq ||
    captured.removed > after.seq
  return { ...captured, after, reset }
})

export const read = Effect.fn("SessionChangeLog.read")(function* (db: DB, sessionID: Session.ID, revision?: string) {
  return yield* db
    .transaction(() =>
      Effect.gen(function* () {
        const captured = yield* inspect(db, sessionID, revision)
        if (!captured) return
        const token = captured.token
        const after = captured.after
        const reset = captured.reset
        const inserted = yield* db
          .select()
          .from(SessionMessageTable)
          .where(
            and(
              eq(SessionMessageTable.session_id, sessionID),
              reset ? undefined : gt(SessionMessageTable.seq, after!.seq),
            ),
          )
          .orderBy(asc(SessionMessageTable.seq))
          .all()
          .pipe(Effect.orDie)
        // CROSS JOIN fixes the small changed-ID range as the outer loop, never a session-wide OR scan.
        const updated = reset
          ? []
          : yield* db
              .select({ row: SessionMessageTable })
              .from(Update)
              .crossJoin(SessionMessageTable)
              .where(
                and(
                  eq(Update.session_id, sessionID),
                  gt(Update.seq, after!.seq),
                  eq(SessionMessageTable.id, Update.id),
                  eq(SessionMessageTable.session_id, sessionID),
                ),
              )
              .all()
              .pipe(
                Effect.orDie,
                Effect.map((rows) => rows.map((item) => item.row)),
              )
        const rows = Array.from(new Map([...inserted, ...updated].map((row) => [row.id, row])).values()).sort(
          (a, b) => a.seq - b.seq,
        )
        // Copy parts and blobs under the same SQLite snapshot as the revision, then decode outside it as before.
        const hydrated = yield* SessionBlob.hydrate(db, yield* SessionHistory.withParts(db, rows))
        return { revision: JSON.stringify(token), reset, rows: hydrated }
      }),
      // A pure read: deferred keeps it on the committed snapshot while another connection writes (w1-db B1).
      { behavior: "deferred" },
    )
    .pipe(Effect.orDie)
})
