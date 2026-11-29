export * as NoticeWithdraw from "./withdraw.js"

import { eq, sql } from "drizzle-orm"
import { sqliteTable, text } from "drizzle-orm/sqlite-core"
import { Effect, Semaphore } from "effect"
import path from "node:path"
import type { SessionInput } from "@opencode/plugin/session-input"
import type { Plugin } from "@opencode/schema/plugin"
import { Npm } from "@opencode/util/npm"
import type { Bus } from "../../bus.js"
import type { Database } from "../../database/database.js"
import { AbsolutePath } from "../../schema.js"
import { SessionEvent } from "../../session/event.js"
import { SessionInbox } from "../../session/inbox.js"
import type { SessionMessage } from "../../session/message.js"
import { SessionNotice } from "../../session/notice.js"
import { SessionInboxTable, SessionMessageTable, SessionTable } from "../../session/sql.js"
import { ContextInventory } from "../context/inventory.js"

export interface Writer {
  readonly pluginID: string
  readonly source: string
}

/** Source is supplied by the loader, not by the plugin or the notice marker. */
export const writer = (pluginID: string, source: Plugin.Source | undefined): Effect.Effect<Writer | undefined> =>
  Effect.gen(function* () {
    if (source?.type === "builtin") return { pluginID, source: `builtin:${pluginID}` }
    if (source?.type === "local" || (source?.type === "package" && path.isAbsolute(source.target))) {
      const normalized = ContextInventory.source(source)
      return normalized !== undefined && path.isAbsolute(normalized) ? { pluginID, source: normalized } : undefined
    }
    if (source?.type !== "package" || !(yield* Effect.promise(() => Npm.isRegistryPackage(source.target)))) return
    // Only after classification: an npm alias can otherwise look like the direct package's name.
    const target = source.target.trim()
    const suffix = target.indexOf("@", 1)
    return { pluginID, source: suffix === -1 ? target : target.slice(0, suffix) }
  })

const WriterTable = sqliteTable("_acf_notice_writer", {
  inboxID: text("inbox_id")
    .$type<SessionMessage.ID>()
    .primaryKey()
    .references(() => SessionInboxTable.id, { onDelete: "cascade" }),
  pluginID: text("plugin_id").notNull(),
  source: text().notNull(),
})

type DB = Database.Interface["db"]
const ready = new WeakMap<DB, { readonly lock: Semaphore.Semaphore; done: boolean }>()

/** Ensure before the admission transaction, so a rolled-back insert cannot leave false readiness. */
export const ensure = (db: DB) =>
  Effect.suspend(() => {
    const state = ready.get(db) ?? { lock: Semaphore.makeUnsafe(1), done: false }
    if (state.done) return Effect.void
    ready.set(db, state)
    return state.lock.withPermit(
      Effect.gen(function* () {
        if (state.done) return
        yield* db
          .run(
            sql`CREATE TABLE IF NOT EXISTS _acf_notice_writer (
            inbox_id TEXT PRIMARY KEY REFERENCES session_inbox(id) ON DELETE CASCADE,
            plugin_id TEXT NOT NULL, source TEXT NOT NULL
          )`,
          )
          .pipe(Effect.orDie)
        state.done = true
      }),
    )
  })

/** Bus invokes this after the inbox projector, before their shared transaction commits. */
export const record = (db: DB, writer: Writer, inboxID: SessionMessage.ID) => () =>
  db
    .insert(WriterTable)
    .values({ ...writer, inboxID })
    .run()
    .pipe(Effect.orDie, Effect.asVoid)

type Input = typeof SessionInput.WithdrawNotice.Type
type Result = typeof SessionInput.WithdrawNoticeResult.Type
const result = (status: Result["status"]): Result => ({ status })

const keyOf = (value: unknown) =>
  typeof value === "object" &&
  value !== null &&
  "metadata" in value &&
  typeof value.metadata === "object" &&
  value.metadata !== null &&
  SessionNotice.KEY in value.metadata
    ? SessionNotice.parse(value.metadata[SessionNotice.KEY])?.key
    : undefined

const locked = Effect.fn("NoticeWithdraw.locked")(function* (
  db: DB,
  bus: Bus.Interface,
  input: Input,
  writer?: Writer,
) {
  yield* ensure(db)
  // Deletion need not acquire the inbox lock. Read the row, writer and route in the same SQLite snapshot.
  const pending = yield* db
    .select({
      sessionID: SessionInboxTable.session_id,
      type: SessionInboxTable.type,
      payload: SessionInboxTable.payload,
      pluginID: WriterTable.pluginID,
      source: WriterTable.source,
      directory: SessionTable.directory,
      workspaceID: SessionTable.workspace_id,
    })
    .from(SessionInboxTable)
    .leftJoin(WriterTable, eq(WriterTable.inboxID, SessionInboxTable.id))
    .leftJoin(SessionTable, eq(SessionTable.id, SessionInboxTable.session_id))
    .where(eq(SessionInboxTable.id, input.noticeID))
    .get()
    .pipe(Effect.orDie)
  if (
    pending?.sessionID === input.sessionID &&
    pending.type === "synthetic" &&
    pending.directory !== null &&
    keyOf(pending.payload) === input.key
  ) {
    if (!writer || pending.pluginID !== writer.pluginID || pending.source !== writer.source) return result("not-owner")
    return yield* bus
      .publish(
        SessionEvent.InboxCancelled,
        { sessionID: input.sessionID, inboxID: input.noticeID },
        {
          location: { directory: AbsolutePath.make(pending.directory), workspaceID: pending.workspaceID ?? undefined },
        },
      )
      .pipe(
        Effect.as(result("withdrawn")),
        Effect.catchDefect((defect) =>
          defect instanceof SessionInbox.LifecycleConflict ? Effect.succeed(result("absent")) : Effect.die(defect),
        ),
      )
  }
  const stored = yield* db
    .select({
      sessionID: SessionMessageTable.session_id,
      type: SessionMessageTable.type,
      data: SessionMessageTable.data,
    })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.id, input.noticeID))
    .get()
    .pipe(Effect.orDie)
  return result(
    stored?.sessionID === input.sessionID && stored.type === "synthetic" && keyOf(stored.data) === input.key
      ? "delivered"
      : "absent",
  )
})

export const withdraw = Effect.fn("NoticeWithdraw.withdraw")((db: DB, bus: Bus.Interface, input: Input, writer?: Writer) =>
  // Leave the caller interruptible while waiting; once inside, settle through commit and notification.
  SessionInbox.serialized(input.sessionID, Effect.uninterruptible(locked(db, bus, input, writer))),
)
