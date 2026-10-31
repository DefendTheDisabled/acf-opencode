export * as ContextReadings from "./readings.js"

import { sql } from "drizzle-orm"
import { Effect, Schema } from "effect"
import type { Reading } from "@opencode/plugin/effect/acf-context"
import type { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { TokenUsage } from "@opencode/schema/token-usage"
import type { Database } from "../../database/database.js"

/** S10's stored usage, joined to the attempt binding; a missing binding remains non-crediting, not a missing reading. */
export const read = Effect.fn("ContextReadings.read")(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  options: { readonly since?: number },
) {
  const rows = yield* db
    .all<{ id: string; seq: number; tokens: string; revision: number | null; attempt: number | null }>(
      sql`
    SELECT m.id, m.seq, json_extract(m.data, '$.tokens') AS tokens, r.revision, r.attempt
    FROM session_message AS m LEFT JOIN _acf_context_reading AS r
      ON r.session_id = m.session_id AND r.assistant_message_id = m.id
    WHERE m.session_id = ${sessionID} AND m.type = 'assistant'
      AND json_type(m.data, '$.tokens') = 'object' ${options.since === undefined ? sql`` : sql`AND m.seq > ${options.since}`}
    ORDER BY m.seq
  `,
    )
    .pipe(Effect.orDie)
  return rows.map(
    (row): Reading => ({
      assistantMessageID: SessionMessage.ID.make(row.id),
      seq: row.seq,
      tokens: Schema.decodeUnknownSync(TokenUsage.Info)(JSON.parse(row.tokens)),
      ...(row.revision === null ? {} : { revision: row.revision, attempt: row.attempt! }),
    }),
  )
})
