export * as ContextLabelMap from "./label-map.js"

import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { LabelOrdinal } from "@opencode/plugin/effect/acf-context"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Database } from "../../database/database.js"

type DB = Database.Interface["db"]

/** Validated map only, in the caller's import transaction. Resolve immutable row positions once, not on every load. */
export const write = (db: DB, sessionID: Session.ID, labels: readonly LabelOrdinal[]) =>
  labels.length === 0
    ? Effect.void
    : db
        .run(
          sql`
      INSERT INTO _acf_context_label(session_id, message_id, ordinal, seq)
      SELECT ${sessionID}, m.id, json_extract(j.value, '$.ordinal'), m.seq
      FROM json_each(${JSON.stringify(labels)}) AS j CROSS JOIN session_message AS m
      WHERE m.id = json_extract(j.value, '$.messageID') AND m.session_id = ${sessionID}
    `,
        )
        .pipe(Effect.orDie, Effect.asVoid)

/** Two covering-index seeks plus PK probes for shown IDs. No full imported-map read or bound computation. */
export const read = Effect.fn("ContextLabelMap.read")(function* (
  db: DB,
  sessionID: Session.ID,
  ids: readonly SessionMessage.ID[],
) {
  const bounds = yield* db
    .get<{ through: number | null; maximum: number | null }>(
      sql`
    SELECT
      (SELECT seq FROM _acf_context_label WHERE session_id = ${sessionID} ORDER BY seq DESC LIMIT 1) AS through,
      (SELECT ordinal FROM _acf_context_label WHERE session_id = ${sessionID} ORDER BY ordinal DESC LIMIT 1) AS maximum
  `,
    )
    .pipe(Effect.orDie)
  if (bounds?.through === null || bounds?.through === undefined) return
  const labels =
    ids.length === 0
      ? []
      : yield* db
          .all<LabelOrdinal>(
            sql`
    SELECT l.message_id AS messageID, l.ordinal
    FROM json_each(${JSON.stringify(ids)}) AS j CROSS JOIN _acf_context_label AS l
    WHERE l.session_id = ${sessionID} AND l.message_id = CAST(j.value AS TEXT)
  `,
          )
          .pipe(Effect.orDie)
  return { through: bounds.through, maximum: bounds.maximum!, labels }
})
