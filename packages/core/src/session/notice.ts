export * as SessionNotice from "./notice.js"

import { and, asc, eq, sql } from "drizzle-orm"
import { DateTime, Effect, Schema } from "effect"
import { Synthetic, SyntheticPayload } from "@opencode/schema/session-inbox"
import type { Info as InboxInfo } from "@opencode/schema/session-inbox"
import { Database } from "../database/database.js"
import { SessionHistory } from "./history.js"
import { SessionMessage } from "./message.js"
import { SessionSchema } from "./schema.js"
import { SessionInboxTable, SessionMessageTable } from "./sql.js"
import { Bus } from "../bus.js"
import { SessionEvent } from "./event.js"
import { SessionInbox } from "./inbox.js"
import type { Resolved } from "../model-resolver.js"
import type { NoticePolicy } from "@opencode/plugin/effect/session"

// ACF stored notices (CP-ocp-060, NOTICE-01). A stored notice is a `synthetic` row the model reads but that is never a
// turn: it never starts a request by itself and never counts as new input. Only this marker makes a row a notice;
// upstream's `metadata.notice` string is a display label and is not read here.

type DatabaseService = Database.Interface["db"]

/** Metadata key of the marker on a synthetic row or a synthetic inbox payload. */
export const KEY = "stored_notice"
/** Host-reserved user-payload metadata key carrying a prompt's admission notices until delivery. */
export const ADMISSION_KEY = "admission_notices"

export type Kind = "event" | "context"

export interface Marker {
  readonly producer: string
  readonly key: string
  readonly kind: Kind
}

/** A notice attached to a prompt by a `prompt` hook, delivered immediately before that prompt. */
export interface Admission {
  readonly text: string
  readonly stored_notice: Marker
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const filled = (value: unknown): value is string => typeof value === "string" && value.length > 0

const kind = (value: unknown): value is Kind => value === "event" || value === "context"

/** Strict read of a stored marker; anything else is not a notice. */
export const parse = (value: unknown): Marker | undefined => {
  if (!record(value) || !filled(value.producer) || !filled(value.key) || !kind(value.kind)) return undefined
  return { producer: value.producer, key: value.key, kind: value.kind }
}

/** Write decoder: `kind` defaults to "event"; returns the canonical marker or undefined when malformed. */
export const input = (value: unknown): Marker | undefined => {
  if (!record(value)) return undefined
  return parse({ ...value, kind: value.kind === undefined ? "event" : value.kind })
}

export const marker = (metadata: Readonly<Record<string, unknown>> | undefined) =>
  metadata === undefined ? undefined : parse(metadata[KEY])

/** A stored row is a notice only as a synthetic row with a valid marker. */
export const is = (message: { readonly type: string; readonly metadata?: Readonly<Record<string, unknown>> }) =>
  message.type === "synthetic" && marker(message.metadata) !== undefined

/** A waiting inbox item is a notice only as a synthetic item with a valid marker. */
export const pending = (item: InboxInfo) => item.type === "synthetic" && marker(item.payload.metadata) !== undefined

/** Valid admission entries, in order, and how many were dropped as malformed. */
export const admissions = (value: unknown) => {
  const list = Array.isArray(value) ? value : []
  const valid = list.flatMap((entry): Admission[] => {
    if (!record(entry) || typeof entry.text !== "string") return []
    const parsed = input(entry[KEY])
    return parsed === undefined ? [] : [{ text: entry.text, stored_notice: parsed }]
  })
  return { valid, dropped: list.length - valid.length }
}

/** Metadata without the host-reserved admission-notice key; unchanged when absent. */
export const withoutAdmissions = (
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined => {
  if (metadata === undefined || !(ADMISSION_KEY in metadata)) return metadata
  return Object.fromEntries(Object.entries(metadata).filter((entry) => entry[0] !== ADMISSION_KEY))
}

/** Identity of a key within a session's notices. */
export const identity = (value: Pick<Marker, "producer" | "key">) => `${value.producer}\u0000${value.key}`

/**
 * ACF CP-ocp-075: resolve on the serving model, never the originally selected route. CP-ocp-108: the user's setting
 * decides; without one the ACF default is "refuse", so only the user's explicit "allow" admits request-only content. A
 * plugin's recommendation can only make delivery stricter: its "allow" is ignored. The result is always explicit, so a
 * reader never has to guess what an absent policy means.
 */
export const policy = (model: Pick<Resolved, "notices">): NoticePolicy => {
  const user = model.notices?.requestOnly
  if (user !== undefined) return { requestOnly: user, source: "user" }
  return { requestOnly: "refuse", source: model.notices?.default === "refuse" ? "plugin" : "default" }
}

/** Host-only same-request notice. A reused response row must never acquire a later, preceding notice. */
export const storeNow = (
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  value: Marker,
  text: string,
  options: { readonly reused: boolean },
) =>
  SessionInbox.serialized(
    sessionID,
    Effect.gen(function* () {
      if (options.reused) return { status: "deferred" as const }
      if (yield* find(db, sessionID, value)) return { status: "existing" as const }
      yield* bus.publish(SessionEvent.Synthetic, { sessionID, text, metadata: { [KEY]: value } })
      const row = (yield* storedRows(db, sessionID, value))[0]
      if (!row) return yield* Effect.die(new Error("Stored host notice was not projected"))
      return { status: "stored" as const, row: yield* SessionHistory.decodeMessageRow(row) }
    }),
  )

const decodeSynthetic = Schema.decodeUnknownSync(SyntheticPayload)

const waitingRows = (db: DatabaseService, sessionID: SessionSchema.ID, value: Pick<Marker, "producer" | "key">) =>
  db
    .select()
    .from(SessionInboxTable)
    .where(
      and(
        eq(SessionInboxTable.session_id, sessionID),
        eq(SessionInboxTable.type, "synthetic"),
        sql`json_extract(${SessionInboxTable.payload}, '$.metadata.stored_notice.producer') = ${value.producer}`,
        sql`json_extract(${SessionInboxTable.payload}, '$.metadata.stored_notice.key') = ${value.key}`,
      ),
    )
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(Effect.orDie)

const storedRows = (db: DatabaseService, sessionID: SessionSchema.ID, value: Pick<Marker, "producer" | "key">) =>
  db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "synthetic"),
        sql`json_extract(${SessionMessageTable.data}, '$.metadata.stored_notice.producer') = ${value.producer}`,
        sql`json_extract(${SessionMessageTable.data}, '$.metadata.stored_notice.key') = ${value.key}`,
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)

/** Whether a stored notice row with this producer and key exists in the session. */
export const stored = Effect.fn("SessionNotice.stored")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  value: Pick<Marker, "producer" | "key">,
) {
  const rows = yield* storedRows(db, sessionID, value)
  return rows.some((row) => {
    const parsed = marker(SessionHistory.decodeMessageRowSync(row).metadata)
    return parsed?.producer === value.producer && parsed.key === value.key
  })
})

/**
 * The session's existing notice with this producer and key, as a synthetic receipt: a waiting one first, else a
 * stored row. Candidates are rechecked with the strict marker. Callers hold the session's inbox lock.
 */
export const find = Effect.fn("SessionNotice.find")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  value: Pick<Marker, "producer" | "key">,
) {
  for (const row of yield* waitingRows(db, sessionID, value)) {
    const payload = decodeSynthetic(row.payload)
    const parsed = marker(payload.metadata)
    if (parsed?.producer !== value.producer || parsed.key !== value.key) continue
    return Synthetic.make({
      id: SessionMessage.ID.make(row.id),
      sessionID,
      time: { created: DateTime.makeUnsafe(row.time_created) },
      type: "synthetic",
      payload,
      delivery: row.delivery,
    })
  }
  for (const row of yield* storedRows(db, sessionID, value)) {
    const message = SessionHistory.decodeMessageRowSync(row)
    if (message.type !== "synthetic") continue
    const parsed = marker(message.metadata)
    if (parsed?.producer !== value.producer || parsed.key !== value.key) continue
    return Synthetic.make({
      id: message.id,
      sessionID,
      time: { created: message.time.created },
      type: "synthetic",
      payload: decodeSynthetic(message),
      delivery: "steer",
    })
  }
  return undefined
})
