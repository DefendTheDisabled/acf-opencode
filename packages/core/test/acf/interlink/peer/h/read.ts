// ACF: CP-ocp-113 slice 8 (CP-ocp-115's H cases). K's offline reader: it opens a stopped home's database read-only and
// returns K's rows through K's own declarations (`peer/tables.ts`), so K's columns are declared once and the harness
// keeps raw SQL for native tables only. Only on a stopped home: a running service is that database's writer.
import { Database } from "bun:sqlite"
import { inArray, isNotNull, isNull } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { InterlinkPeerTables } from "@opencode/core/acf/interlink/peer/tables"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { SessionNotice } from "@opencode/core/session/notice"
import { SessionInboxTable, SessionMessageTable } from "@opencode/core/session/sql"

export type Scope = typeof InterlinkPeerTables.ScopeTable.$inferSelect
export type Receipt = typeof InterlinkPeerTables.ReceiptTable.$inferSelect
export type Outbox = typeof InterlinkPeerTables.OutboxTable.$inferSelect
export type PeerRow = InterlinkPeerTables.PeerRow
export type LocalRow = InterlinkSql.Row

export interface KRows {
  /** Which of K's structures exist: its three tables, and its six columns on native's `_acf_interlink`. */
  readonly present: {
    readonly scope: boolean
    readonly receipts: boolean
    readonly outbox: boolean
    readonly peerColumns: boolean
  }
  readonly scopes: readonly Scope[]
  readonly receipts: readonly Receipt[]
  readonly outbox: readonly Outbox[]
  /** Native's rows with a peer party (`peer_service` set), read through K's declaration of that table. */
  readonly peerRows: readonly PeerRow[]
  /** Native's own rows (no peer party: local tasks, messages, returns and notices), through native's declaration. */
  readonly localRows: readonly LocalRow[]
  /**
   * For each peer input (a peer row's task or message, no local sender): whether native holds an entry under its
   * ID, in the session inbox or the transcript, read through native's declarations (K-FI-NH4 (p)'s absence).
   */
  readonly peerInputs: readonly PeerInput[]
  /**
   * Native's own record of each `_acf_interlink` row's input, by the row's ID: its entry in the session inbox, or
   * once promoted its stored message. Promotion clears the row's `payload` (`il/projectors.ts:58-65`, the presence
   * settler `il/rows.ts:92-110`), so a verdict reads an input's text and markers here, never from the row.
   */
  readonly native: Readonly<Record<string, NativeInput>>
}

export interface PeerInput {
  readonly id: string
  readonly inbox: boolean
  readonly transcript: boolean
}

export interface NativeInput {
  readonly where: "inbox" | "transcript"
  /** The session native holds the input in (its own `session_id`): where the input actually landed. */
  readonly session: string
  readonly text: string
  /** Native's stored-notice marker (`SessionNotice.KEY`): set only for a passive notice, which never wakes. */
  readonly stored: boolean
}

type Carried = { readonly text?: unknown; readonly metadata?: Readonly<Record<string, unknown>> } | null
const nativeOf = (where: NativeInput["where"], session: string, carried: Carried): NativeInput => ({
  where,
  session,
  text: typeof carried?.text === "string" ? carried.text : "",
  stored: carried?.metadata?.[SessionNotice.KEY] !== undefined,
})

/** K's rows from an open connection. Every statement is K's declaration; nothing is written. */
export function rows(client: Database): KRows {
  const tables = new Set(
    client
      .query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .all()
      .map((row) => row.name),
  )
  const columns = tables.has("_acf_interlink")
    ? new Set(
        client
          .query<{ name: string }, []>("PRAGMA table_info(_acf_interlink)")
          .all()
          .map((row) => row.name),
      )
    : new Set<string>()
  const present = {
    scope: tables.has("_acf_interlink_scope"),
    receipts: tables.has("_acf_interlink_in"),
    outbox: tables.has("_acf_interlink_out"),
    peerColumns: InterlinkPeerTables.peerColumns.every(([name]) => columns.has(name)),
  }
  const db = drizzle({ client })
  const table = InterlinkPeerTables.PeerInterlinkTable
  const native = InterlinkSql.InterlinkTable
  const peerRows = present.peerColumns ? db.select().from(table).where(isNotNull(table.peer_service)).all() : []
  const inputIDs = peerRows
    .filter((row) => row.sender_session === null && (row.kind === "task" || row.kind === "message"))
    .map((row) => row.id)
  const held = (has: boolean, ids: () => readonly { id: string }[]) =>
    new Set(has && inputIDs.length > 0 ? ids().map((row) => row.id) : [])
  const inbox = held(tables.has("session_inbox"), () =>
    db
      .select({ id: SessionInboxTable.id })
      .from(SessionInboxTable)
      .where(inArray(SessionInboxTable.id, inputIDs))
      .all(),
  )
  const transcript = held(tables.has("session_message"), () =>
    db
      .select({ id: SessionMessageTable.id })
      .from(SessionMessageTable)
      .where(inArray(SessionMessageTable.id, inputIDs))
      .all(),
  )
  const localRows = !tables.has("_acf_interlink")
    ? []
    : present.peerColumns
      ? db.select().from(table).where(isNull(table.peer_service)).all()
      : db.select().from(native).all()
  const ids = [...peerRows, ...localRows].map((row) => row.id)
  const entries: Record<string, NativeInput> = {}
  if (ids.length > 0 && tables.has("session_message"))
    for (const row of db
      .select({ id: SessionMessageTable.id, session: SessionMessageTable.session_id, data: SessionMessageTable.data })
      .from(SessionMessageTable)
      .where(inArray(SessionMessageTable.id, ids))
      .all())
      entries[row.id] = nativeOf("transcript", row.session, row.data as Carried)
  if (ids.length > 0 && tables.has("session_inbox"))
    for (const row of db
      .select({ id: SessionInboxTable.id, session: SessionInboxTable.session_id, payload: SessionInboxTable.payload })
      .from(SessionInboxTable)
      .where(inArray(SessionInboxTable.id, ids))
      .all())
      entries[row.id] = nativeOf("inbox", row.session, row.payload as Carried)
  return {
    present,
    scopes: present.scope ? db.select().from(InterlinkPeerTables.ScopeTable).all() : [],
    receipts: present.receipts ? db.select().from(InterlinkPeerTables.ReceiptTable).all() : [],
    outbox: present.outbox ? db.select().from(InterlinkPeerTables.OutboxTable).all() : [],
    peerRows,
    localRows,
    peerInputs: inputIDs.map((id) => ({ id, inbox: inbox.has(id), transcript: transcript.has(id) })),
    native: entries,
  }
}

/**
 * K's rows from a stopped home's database file: opened read-only, read in one read transaction (one consistent view
 * across K's tables), and closed with `close(true)` before returning, so the process never exits holding it.
 */
export function offline(file: string): KRows {
  const client = new Database(file, { readonly: true })
  try {
    return client.transaction(() => rows(client))()
  } finally {
    client.close(true)
  }
}
