export * as AttachedReturn from "./attached-return.js"

import type { Entry } from "@opencode/schema/config"
import { and, eq } from "drizzle-orm"
import { Effect, Option } from "effect"
import { Config } from "../config.js"
import type { Database } from "../database/database.js"
import type { Instance } from "../instance/service.js"
import type { Job } from "../job.js"
import type { Hold } from "./run-coordinator.js"
import { SessionInbox } from "./inbox.js"
import type { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"
import { SessionInboxTable, SessionMessageTable } from "./sql.js"
import type { SessionStore } from "./store.js"

// CP-ocp-065 C-1: a subagent run stays open while background subagents launched from its session still owe it
// a result. Ownership is per session and read from durable records, so recovery order and replaced registry
// slots never hide an owed outcome.

type DatabaseService = Database.Interface["db"]

/** Per-key layering, as CP-ocp-061 reads its settings: an unrelated experimental key never resets this one. */
export function enabledIn(entries: ReadonlyArray<Entry>) {
  let enabled = false
  for (const entry of entries) {
    if (entry.type !== "document") continue
    const value = entry.info.experimental?.subagent_attached_return
    if (value !== undefined) enabled = value
  }
  return enabled
}

/** Reads the switch for the session's location, at each decision. An unloadable location reads as off. */
export const enabled = Effect.fnUntraced(function* (
  store: Pick<SessionStore.Interface, "get">,
  instances: Instance.Interface,
  sessionID: SessionSchema.ID,
) {
  const session = yield* store.get(sessionID)
  if (session === undefined) return false
  // A location graph without Config (a test host or embedder) reads as off.
  return yield* Effect.serviceOption(Config.Service).pipe(
    Effect.flatMap((config) => (Option.isSome(config) ? config.value.entries() : Effect.succeed([]))),
    instances.provide(session),
    Effect.map(enabledIn),
    Effect.orElseSucceed(() => false),
  )
})

/** Whether a notice with this id is already in the session's inbox or transcript as a synthetic row (native order). */
export const admitted = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  id: SessionMessage.ID,
) {
  // Promotion moves an item from the inbox to the transcript in one transaction, so this order has no gap.
  const pending = yield* db
    .select({ id: SessionInboxTable.id })
    .from(SessionInboxTable)
    .where(
      and(eq(SessionInboxTable.id, id), eq(SessionInboxTable.session_id, sessionID), eq(SessionInboxTable.type, "synthetic")),
    )
    .get()
    .pipe(Effect.orDie)
  if (pending !== undefined) return true
  const message = yield* db
    .select({ id: SessionMessageTable.id })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.id, id),
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "synthetic"),
      ),
    )
    .get()
    .pipe(Effect.orDie)
  return message !== undefined
})

/** Durable subagent records parented by the session whose notices have not been admitted there. */
export const outstanding = Effect.fnUntraced(function* (
  jobs: Pick<Job.Interface, "pendingBackground">,
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const result: Job.Background[] = []
  for (const record of yield* jobs.pendingBackground) {
    if (record.recovery.kind !== "subagent" || record.recovery.parentSessionID !== sessionID) continue
    if (yield* admitted(db, sessionID, record.notificationID)) continue
    result.push(record)
  }
  return result
})

/** Outstanding records the session still waits for: evidence never holds it (C-1). */
export const owed = (jobs: Pick<Job.Interface, "pendingBackground">, db: DatabaseService, sessionID: SessionSchema.ID) =>
  outstanding(jobs, db, sessionID).pipe(Effect.map((records) => records.filter((record) => record.evidence !== true)))

/** Records parented by the session whose delivery was exhausted (C-4): the session's result says so. */
export const undelivered = Effect.fnUntraced(function* (
  jobs: Pick<Job.Interface, "pendingBackground">,
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const result: Job.Background[] = []
  for (const record of yield* jobs.pendingBackground) {
    if (record.recovery.kind !== "subagent" || record.recovery.parentSessionID !== sessionID) continue
    if (record.exhausted !== true) continue
    if (yield* admitted(db, sessionID, record.notificationID)) continue
    result.push(record)
  }
  return result
})

/** The coordinator's hold decision for one session (C-1). */
export const decide = Effect.fnUntraced(function* (
  input: {
    readonly jobs: Pick<Job.Interface, "get" | "pendingBackground">
    readonly db: DatabaseService
    readonly store: Pick<SessionStore.Interface, "get">
    readonly instances: Instance.Interface
  },
  sessionID: SessionSchema.ID,
  scope: SessionInbox.Promotable,
) {
  const job = yield* input.jobs.get(sessionID)
  if (job?.type !== "subagent" || job.status !== "running") return "end" satisfies Hold
  if (!(yield* enabled(input.store, input.instances, sessionID))) return "end" satisfies Hold
  if ((yield* owed(input.jobs, input.db, sessionID)).length > 0) return "wait" satisfies Hold
  if ((yield* SessionInbox.nextPromotable(input.db, sessionID, scope)) !== undefined) return "drain" satisfies Hold
  return "end" satisfies Hold
})
