export * as ContextReadings from "./readings.js"

import { sql } from "drizzle-orm"
import { Effect, Schema } from "effect"
import type { Reading } from "@opencode/plugin/effect/acf-context"
import type { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { TokenUsage } from "@opencode/schema/token-usage"
import type { Database } from "../../database/database.js"
import { SessionRecentText } from "../../session/recent-text.js"
import { ContextReadingTable } from "./tables.js"

type Row = {
  readonly id: string
  readonly seq: number
  readonly tokens: string
  readonly revision: number | null
  readonly attempt: number | null
}
const reading = (row: Row): Reading => ({
  assistantMessageID: SessionMessage.ID.make(row.id),
  seq: row.seq,
  tokens: Schema.decodeUnknownSync(TokenUsage.Info)(JSON.parse(row.tokens)),
  ...(row.revision === null ? {} : { revision: row.revision, attempt: row.attempt! }),
})

type Candidate = Row & { readonly finish: string | null; readonly error: string | null }
const PAGE = 16
const refused = (row: Candidate) =>
  SessionRecentText.refused({
    type: "assistant",
    finish: row.finish ?? undefined,
    error: row.error === null ? undefined : { type: row.error },
  })

/**
 * Indexed newest-first assistant read; ordinary preparation reads one row, never the whole readings history.
 * A refused assistant is skipped: request conversion never sends it again, so its usage measures no row the next
 * request contains. The reading is then the newest stored row that is not refused. It can still be absent from the
 * request (an errored row whose content converts to nothing, or one the owner's view omits); owners handle that.
 * Only after a refusal are older rows read, a page at a time.
 */
export const latest = Effect.fn("ContextReadings.latest")(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
) {
  const page = (before: number | undefined): Effect.Effect<Reading | undefined> => {
    const size = before === undefined ? 1 : PAGE
    return db
      .all<Candidate>(
        sql`
    SELECT m.id, m.seq, json_extract(m.data, '$.tokens') AS tokens, r.revision, r.attempt,
      json_extract(m.data, '$.finish') AS finish, json_extract(m.data, '$.error.type') AS error
    FROM session_message AS m LEFT JOIN _acf_context_reading AS r
      ON r.session_id = m.session_id AND r.assistant_message_id = m.id
    WHERE m.session_id = ${sessionID} AND m.type = 'assistant' AND json_type(m.data, '$.tokens') = 'object'
      ${before === undefined ? sql`` : sql`AND m.seq < ${before}`}
    ORDER BY m.seq DESC LIMIT ${size}
  `,
      )
      .pipe(
        Effect.orDie,
        Effect.flatMap((rows) => {
          const kept = rows.find((row) => !refused(row))
          if (kept) return Effect.succeed(reading(kept))
          if (rows.length < size) return Effect.succeed(undefined)
          return page(rows[rows.length - 1]!.seq)
        }),
      )
  }
  return yield* page(undefined)
})

/** Written only for the final prepared request, before Step.Started may have created its assistant row. */
export const bind = (
  db: Database.Interface["db"],
  input: {
    readonly sessionID: Session.ID
    readonly assistantMessageID: SessionMessage.ID
    readonly revision: number
    readonly attempt: number
  },
) =>
  db
    .insert(ContextReadingTable)
    .values({
      session_id: input.sessionID,
      assistant_message_id: input.assistantMessageID,
      revision: input.revision,
      attempt: input.attempt,
    })
    .onConflictDoUpdate({
      target: [ContextReadingTable.session_id, ContextReadingTable.assistant_message_id],
      set: { revision: input.revision, attempt: input.attempt },
    })
    .run()
    .pipe(Effect.orDie)

/** S10's stored usage, joined to the attempt binding; a missing binding remains non-crediting, not a missing reading. */
export const read = Effect.fn("ContextReadings.read")(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  options: { readonly since?: number },
) {
  const rows = yield* db
    .all<Row>(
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
  return rows.map(reading)
})
