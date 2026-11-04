export * as ContextNotice from "./notice.js"

import { and, eq, isNull } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../../database/database.js"
import type { Bus } from "../../bus.js"
import { SessionNotice } from "../../session/notice.js"
import type { ContextOwners } from "./owners.js"
import type { ContextStore } from "./store.js"
import { ContextRecordTable } from "./sql.js"
import { WARNING } from "./release.js"

export const store = Effect.fn("ContextNotice.store")(function* (
  db: Database.Interface["db"],
  bus: Bus.Interface,
  owners: ContextOwners.Interface,
  state: ContextStore.SessionState | undefined,
  options: { readonly reused: boolean },
) {
  // P2-1 merge: accept options.sessionID for no-row failing owns, and use durable owners.reason in text/key.
  if (!state?.owner) return { status: "skipped" } as const
  const status = owners.status(state)
  if (status === "active") return { status: "skipped" } as const
  const live = yield* db
    .select({ id: ContextRecordTable.id })
    .from(ContextRecordTable)
    .where(and(eq(ContextRecordTable.session_id, state.sessionID), isNull(ContextRecordTable.retired_rev)))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  if (!live) return { status: "skipped" } as const
  const reason =
    status === "absent"
      ? `${state.owner} not loaded`
      : status === "incompatible"
        ? `${state.owner} API incompatible`
        : `${state.owner} failed or timed out`
  return yield* SessionNotice.storeNow(
    db,
    bus,
    state.sessionID,
    { producer: "acf.context", key: `${state.enrolledSeq}:${status}:${state.revision}`, kind: "context" },
    `Context management is inactive (${reason}). Earlier management stays in force; no new decisions or overflow protection. ${WARNING}`,
    options,
  )
})
