export * as InterlinkContacts from "./contacts.js"

import { sql } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import type { AcfInterlinkView } from "@opencode/schema/acf-interlink-view"
import type { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import type { Project } from "@opencode/schema/project"
import { SessionTable } from "../../session/sql.js"
import { Table, type DB, type SessionID } from "./contract.js"

// B5's contact map (CP-ocp-104 field item 1): which top-level sessions a family root has exchanged Interlink work
// with, read from the retained journal and the native session rows. Metadata only: no payload, Location, catalog or
// `Session.get` per contact. Window reads only; the footer's open-task view never runs these.

/**
 * A task, message or return that reached its recipient: it has an admission position, its inbox enqueue or its
 * transcript position (`rows.ts` `admission`; set by `settle`, the delivered projector, first-task settlement and
 * readmission). Undo, a later withdrawal by the user and a later non-delivery keep that position, so an admitted
 * exchange stays a contact. Inputs withdrawn or refused while still pending never had one. Notices name no sender.
 */
const admitted = sql`${Table.kind} IN ('task', 'message', 'return')
  AND (${Table.enqueued_seq} IS NOT NULL OR ${Table.read_seq} IS NOT NULL)`
const selection = Schema.decodeUnknownOption(Schema.fromJsonString(Model.Ref))

/**
 * One statement: the root's sent rows by the sender indexes, its received rows by the recipient indexes, their
 * distinct counterparts, then each counterpart's native row by primary key. CROSS JOIN keeps the counterparts as the
 * outer loop (SQLite's documented join-order control): otherwise `session_v2_parent_idx` makes `parent_id IS NULL` an
 * outer scan of every top-level session in the home. Deleted sessions drop out at the join; children (a subagent's
 * message to its own parent stays in its native family) at `parent_id`. Archived sessions remain, as in the native list.
 */
export const query = (root: SessionID, model = false) => sql`WITH other(id) AS (
    SELECT ${Table.recipient_session} FROM ${Table}
    WHERE ${Table.sender_session} = ${root} AND ${admitted}
    UNION
    SELECT ${Table.sender_session} FROM ${Table}
    WHERE ${Table.recipient_session} = ${root} AND ${Table.sender_session} IS NOT NULL AND ${admitted}
  )
  SELECT ${SessionTable.id} AS id, ${SessionTable.project_id} AS project_id,
    ${SessionTable.title} AS title, ${SessionTable.agent} AS agent,
    ${SessionTable.time_created} AS created, ${SessionTable.time_updated} AS updated
    ${model ? sql`, ${SessionTable.model} AS model` : sql``}
  FROM other CROSS JOIN ${SessionTable} ON ${SessionTable.id} = other.id
  WHERE ${SessionTable.parent_id} IS NULL AND ${SessionTable.id} <> ${root}
  ORDER BY ${SessionTable.time_updated} DESC, ${SessionTable.id}`

/** Every contact of `root`, newest activity first. The caller has established that the journal table exists. */
export const list = (db: DB, root: SessionID, model = false) =>
  db
    .all<{
      id: SessionID
      project_id: Project.ID
      title: string | null
      agent: Agent.ID | null
      created: number
      updated: number
      model?: string | null
    }>(query(root, model))
    .pipe(
      Effect.orDie,
      Effect.map((rows) =>
        rows.map((row): AcfInterlinkView.Contact => {
          const ref = model && row.model != null ? Option.getOrUndefined(selection(row.model)) : undefined
          return {
            sessionID: row.id,
            projectID: row.project_id,
            ...(row.title === null ? {} : { title: row.title }),
            ...(row.agent === null ? {} : { agent: row.agent }),
            ...(ref === undefined ? {} : { model: ref }),
            created: row.created,
            updated: row.updated,
          }
        }),
      ),
    )
