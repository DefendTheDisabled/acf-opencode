// ACF: CP-ocp-113 slice 8 (CP-ocp-115's H cases). K's offline reader: it opens a stopped home's database read-only and
// returns K's rows through K's own declarations (`peer/tables.ts`), so K's columns are declared once and the harness
// keeps raw SQL for native tables only. Only on a stopped home: a running service is that database's writer.
import { Database } from "bun:sqlite"
import { isNotNull, isNull } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { InterlinkPeerTables } from "@opencode/core/acf/interlink/peer/tables"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"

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
}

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
  return {
    present,
    scopes: present.scope ? db.select().from(InterlinkPeerTables.ScopeTable).all() : [],
    receipts: present.receipts ? db.select().from(InterlinkPeerTables.ReceiptTable).all() : [],
    outbox: present.outbox ? db.select().from(InterlinkPeerTables.OutboxTable).all() : [],
    peerRows: present.peerColumns ? db.select().from(table).where(isNotNull(table.peer_service)).all() : [],
    localRows: !tables.has("_acf_interlink")
      ? []
      : present.peerColumns
        ? db.select().from(table).where(isNull(table.peer_service)).all()
        : db.select().from(native).all(),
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
