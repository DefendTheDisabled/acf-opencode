export * as ContextNotice from "./notice.js"

import { and, eq, isNull } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../../database/database.js"
import type { Bus } from "../../bus.js"
import type { Session } from "@opencode/schema/session"
import { SessionNotice } from "../../session/notice.js"
import type { ContextOwners } from "./owners.js"
import type { ContextStore } from "./store.js"
import { ContextRecordTable } from "./tables.js"
import { WARNING } from "./release.js"

export const store = Effect.fn("ContextNotice.store")(function* (
  db: Database.Interface["db"],
  bus: Bus.Interface,
  owners: ContextOwners.Interface,
  state: ContextStore.SessionState | undefined,
  options: { readonly reused: boolean; readonly sessionID?: Session.ID },
) {
  const sessionID = state?.sessionID ?? options.sessionID
  if (!sessionID || owners.mode(state, sessionID) === "native") return { status: "skipped" } as const
  const owner = state?.owner ?? owners.current()?.input.owner
  const status = owners.status(state, sessionID)
  if (status === "active") owners.clearNotice(sessionID)
  if (!owner || status === "active" || (!state?.owner && status !== "failing")) return { status: "skipped" } as const
  const live = state?.owner
    ? yield* db
        .select({ id: ContextRecordTable.id })
        .from(ContextRecordTable)
        .where(and(eq(ContextRecordTable.session_id, sessionID), isNull(ContextRecordTable.retired_rev)))
        .limit(1)
        .get()
        .pipe(Effect.orDie)
    : true
  if (!live) return { status: "skipped" } as const
  const reason =
    owners.reason(sessionID) ??
    (status === "absent"
      ? `${owner} not loaded`
      : status === "incompatible"
        ? `${owner} context data or API incompatible`
        : `${owner} hook failed or timed out`)
  const mark = owners.noticeMark(sessionID, { status, reason, mark: state?.revision ?? 0 })
  const effect = state?.owner
    ? "Earlier management stays in force; no new decisions or overflow protection."
    : "The owner has not enrolled this session; native compaction remains disabled."
  return yield* SessionNotice.storeNow(
    db,
    bus,
    sessionID,
    {
      producer: "acf.context",
      key: `${state?.enrolledSeq ?? "pending"}:${status}:${mark}:${reason}`,
      kind: "context",
    },
    state?.owner && status === "failing"
      ? `Context management is degraded (${reason}): Core still runs its steps where they apply, but a request whose step fails is sent without that step's result, which can mean no overflow protection for that request. Tell the user about each new notice like this.`
      : `Context management is inactive (${reason}). ${effect} ${WARNING}`,
    options,
  )
})
