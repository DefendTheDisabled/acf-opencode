// ACF: CP-ocp-113 slice 1 (K 2.8.1; K-T-PARITY): K's second declaration of native's table, its hand-written DDL, and
// the base step that migrates a home's table to it.
import { describe, expect } from "bun:test"
import { getTableColumns, sql } from "drizzle-orm"
import { getTableConfig, type SQLiteTable } from "drizzle-orm/sqlite-core"
import { Effect, Exit, Layer } from "effect"
import { InterlinkPeerTables } from "@opencode/core/acf/interlink/peer/tables"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { Database } from "@opencode/core/database/database"
import { tempGlobalLayer } from "../../../fixture/global"
import { testEffect } from "../../../lib/effect"

const it = testEffect(Database.layer().pipe(Layer.provide(tempGlobalLayer)))

/** What K-T-PARITY compares per column: the SQL name, storage, nullability, key and default. */
const shape = (table: SQLiteTable) =>
  Object.fromEntries(
    Object.values(getTableColumns(table)).map((column) => [
      column.name,
      {
        sqlType: column.getSQLType(),
        dataType: column.dataType,
        notNull: column.notNull,
        primary: column.primary,
        hasDefault: column.hasDefault,
      },
    ]),
  )

type Shape = ReturnType<typeof shape>

/** The two declarations differ only by the six `peer_*` columns; an empty list means parity holds. */
const compare = (native: { name: string; shape: Shape }, peer: { name: string; shape: Shape }) => {
  const a = native.shape
  const b = peer.shape
  const problems: string[] = []
  if (native.name !== peer.name) problems.push("table name")
  for (const [name, column] of Object.entries(a))
    if (JSON.stringify(b[name]) !== JSON.stringify(column)) problems.push(`native column ${name}`)
  const extra = Object.keys(b)
    .filter((name) => !(name in a))
    .toSorted()
  const expected = InterlinkPeerTables.peerColumns.map(([name]) => name).toSorted()
  if (JSON.stringify(extra) !== JSON.stringify(expected)) problems.push(`extra columns ${extra.join(",")}`)
  for (const [name, type] of InterlinkPeerTables.peerColumns)
    if (b[name] !== undefined && (b[name].sqlType.toUpperCase() !== type || b[name].notNull))
      problems.push(`peer column ${name}`)
  return problems
}
const described = (table: SQLiteTable) => ({ name: getTableConfig(table).name, shape: shape(table) })
const native = described(InterlinkSql.InterlinkTable)
const peer = described(InterlinkPeerTables.PeerInterlinkTable)

describe("K-T-PARITY: K's declaration is native's plus exactly six peer columns", () => {
  it.effect("the shipped declarations agree", () =>
    Effect.sync(() => {
      expect(compare(native, peer)).toEqual([])
    }),
  )

  it.effect("a column added, dropped, retyped or made nullable, or another table, is reported (mutants)", () =>
    Effect.sync(() => {
      const mutant = (change: (shape: Shape) => void, name = peer.name) => {
        const copy: Shape = structuredClone(peer.shape)
        change(copy)
        return compare(native, { name, shape: copy })
      }
      expect(mutant((s) => void delete s.notice)).toContain("native column notice")
      expect(mutant((s) => void (s.followups = { ...s.followups, sqlType: "text", dataType: "string" }))).toContain(
        "native column followups",
      )
      expect(mutant((s) => void (s.kind = { ...s.kind, notNull: false }))).toContain("native column kind")
      expect(mutant((s) => void (s.peer_extra = { ...s.peer_host }))).toContain(
        "extra columns peer_context,peer_epoch,peer_extra,peer_host,peer_sent_at,peer_service,peer_session",
      )
      expect(mutant((s) => void delete s.peer_epoch)).toContain(
        "extra columns peer_context,peer_host,peer_sent_at,peer_service,peer_session",
      )
      expect(mutant((s) => void (s.peer_epoch = { ...s.peer_epoch, sqlType: "text" }))).toContain(
        "peer column peer_epoch",
      )
      expect(mutant(() => {}, "_acf_interlink_other")).toEqual(["table name"])
    }),
  )
})

type Column = { name: string; type: string; notnull: number; pk: number }

const columns = (db: Database.Interface["db"], table: string) =>
  db.all<Column>(sql.raw(`PRAGMA table_info(${table})`)).pipe(Effect.orDie)

const indexes = (db: Database.Interface["db"], table: string) =>
  db.all<{ name: string; unique: number; partial: number }>(sql.raw(`PRAGMA index_list(${table})`)).pipe(
    Effect.orDie,
    Effect.map((rows) => rows.filter((row) => !row.name.startsWith("sqlite_autoindex"))),
  )

/** The DDL's columns compared with the declaration's: name, storage type, NOT NULL and key position. */
const declared = (table: SQLiteTable) => {
  const config = getTableConfig(table)
  const keys = config.primaryKeys.flatMap((key) => key.columns.map((column) => column.name))
  return Object.values(getTableColumns(table))
    .map((column) => ({
      name: column.name,
      type: column.getSQLType().toUpperCase(),
      notnull: column.notNull || column.primary || keys.includes(column.name) ? 1 : 0,
      key: column.primary || keys.includes(column.name),
    }))
    .toSorted((a, b) => a.name.localeCompare(b.name))
}

const found = (rows: readonly Column[]) =>
  rows
    .map((row) => ({ name: row.name, type: row.type.toUpperCase(), notnull: row.notnull, key: row.pk > 0 }))
    .toSorted((a, b) => a.name.localeCompare(b.name))

describe("the hand-written DDL creates what K declares", () => {
  it.live("each peer table's columns, keys and indexes match its declaration", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* InterlinkPeerTables.peerTables(db)
      for (const table of [
        InterlinkPeerTables.OutboxTable,
        InterlinkPeerTables.ReceiptTable,
        InterlinkPeerTables.ScopeTable,
      ]) {
        const config = getTableConfig(table)
        expect(found(yield* columns(db, config.name))).toEqual(declared(table))
        const created = (yield* indexes(db, config.name)).map((row) => row.name).toSorted()
        expect(created).toEqual(config.indexes.map((index) => index.config.name).toSorted())
      }
    }),
  )

  it.live("the peer tables are idempotent", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* InterlinkPeerTables.peerTables(db)
      yield* InterlinkPeerTables.peerTables(db)
      expect((yield* columns(db, "_acf_interlink_scope")).length).toBe(13)
    }),
  )
})

describe("the base step (K 2.8.1 step 3)", () => {
  it.live("adds the six peer columns and the closed-peer-row index; the table then matches K's declaration", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* InterlinkSql.ensure(db)
      const before = yield* columns(db, "_acf_interlink")
      expect(before.some((column) => column.name.startsWith("peer_"))).toBe(false)
      yield* InterlinkPeerTables.baseStep(db)
      expect(found(yield* columns(db, "_acf_interlink"))).toEqual(declared(InterlinkPeerTables.PeerInterlinkTable))
      const peerIndex = (yield* indexes(db, "_acf_interlink")).find((row) => row.name === "_acf_interlink_peer_idx")
      expect(peerIndex?.partial).toBe(1)
      // Native's live index is untouched (C14).
      expect((yield* indexes(db, "_acf_interlink")).some((row) => row.name === "_acf_interlink_live_idx")).toBe(true)
    }),
  )

  it.live("a rerun changes nothing, and a partial migration is completed", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* InterlinkSql.ensure(db)
      yield* db.run(sql.raw("ALTER TABLE _acf_interlink ADD COLUMN peer_service TEXT")).pipe(Effect.orDie)
      yield* db.run(sql.raw("ALTER TABLE _acf_interlink ADD COLUMN peer_host TEXT")).pipe(Effect.orDie)
      yield* InterlinkPeerTables.baseStep(db)
      const once = yield* columns(db, "_acf_interlink")
      yield* InterlinkPeerTables.baseStep(db)
      expect(yield* columns(db, "_acf_interlink")).toEqual(once)
      expect(found(once)).toEqual(declared(InterlinkPeerTables.PeerInterlinkTable))
    }),
  )

  it.live("a peer column of another type fails the step and adds nothing", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* InterlinkSql.ensure(db)
      yield* db.run(sql.raw("ALTER TABLE _acf_interlink ADD COLUMN peer_service INTEGER")).pipe(Effect.orDie)
      const before = yield* columns(db, "_acf_interlink")
      const result = yield* Effect.exit(InterlinkPeerTables.baseStep(db))
      expect(Exit.isFailure(result)).toBe(true)
      expect(yield* columns(db, "_acf_interlink")).toEqual(before)
    }),
  )

  it.live("an absent table fails the step and creates nothing", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      const result = yield* Effect.exit(InterlinkPeerTables.baseStep(db))
      expect(Exit.isFailure(result)).toBe(true)
      expect(yield* InterlinkSql.exists(db)).toBe(false)
    }),
  )
})
