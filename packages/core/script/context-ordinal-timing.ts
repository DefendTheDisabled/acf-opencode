// Author: Partner-GPT 2026-10-31T17:03:55-05:00
// CP v0.23 S-4: production resolver, not a substitute count-query spike. Measure only after ISC timing admission.
import assert from "node:assert/strict"
import { existsSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { sql, type SQL } from "drizzle-orm"
import { SQLiteDialect } from "drizzle-orm/sqlite-core"
import { Effect } from "effect"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import type { StoredRow } from "@opencode/plugin/effect/acf-context"
import { ContextOrdinals } from "../src/acf/context/ordinals"
import { numbered, ordinals } from "../src/acf/context/labels"
import { graph, observe, seed } from "../test/acf/context/real-fixture"
import { fixtureRows } from "../test/acf/context/suite"

const verify = Bun.argv.includes("--verify")
// CP097_ROOT names an existing, disposable run root outside this repository. The script writes one file there,
// ordinal-timing.json, created exclusively, so an existing one is never replaced. It does not check who owns the folder.
const root = process.env.CP097_ROOT
if (!root || !isAbsolute(root) || !existsSync(root) || !statSync(root).isDirectory())
  throw new Error("Set CP097_ROOT to an existing, absolute run-root folder")
const inside = relative(realpathSync(resolve(import.meta.dir, "../../..")), realpathSync(root))
if (inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside))
  throw new Error("CP097_ROOT must be outside this repository")
if (!verify && existsSync(`${root}/ordinal-timing.json`))
  throw new Error("CP097_ROOT already holds ordinal-timing.json; use a fresh run root")
globalThis.fetch = Object.assign(() => Promise.reject(new Error("Networking is forbidden in ordinal timing")), {
  preconnect: fetch.preconnect,
})
const dialect = new SQLiteDialect()
const payload = "x".repeat(7_900)
const source = fixtureRows()
// Same numbered/non-numbered mix as SP-K4. Its legacy idle slot is represented by current-schema system.
const types = [
  "assistant",
  "assistant",
  "user",
  "assistant",
  "synthetic",
  "assistant",
  "shell",
  "system",
  "system",
  "synthetic",
  "agent-switched",
  "assistant",
  "model-switched",
  "skill",
  "location-switched",
  "compaction",
] as const
const results: object[] = []
const covering = (plan: readonly { detail: string }[]) =>
  plan.some((row) => row.detail.includes("SEARCH m USING COVERING INDEX session_message_session_type_seq_idx")) &&
  !plan.some((row) => /(?:SEARCH|SCAN) m\b/.test(row.detail) && !row.detail.includes("COVERING INDEX"))

const run = (size: number, mixed: boolean, gaps?: number) =>
  Effect.gen(function* () {
    const rows = Array.from({ length: size }, (_, index): StoredRow => {
      const type = mixed ? types[index % types.length]! : "user"
      const base = source.find((row) => row.message.type === type)
      if (!base) throw new Error(`Missing schema-valid benchmark type ${type}`)
      return {
        seq: index * 3 + 2,
        message: {
          ...base.message,
          id: SessionMessage.ID.make(`msg_ordinal_timing_${index}`),
          metadata: { ...base.message.metadata, ordinalBenchmark: payload },
        },
      }
    })
    const host = yield* seed(rows, Session.ID.make(`ses_ordinal_${size}_${mixed}`))
    const expected = ordinals(rows)
    const probe = rows.findLast((row) => numbered(row.message.type))!
    const key = { id: probe.message.id, type: probe.message.type, seq: probe.seq }
    const positive = yield* ContextOrdinals.resolve(host.db, host.sessionID, [key], {
      intervals: [{ lo: key.seq, hi: key.seq }],
    })
    const opposite = yield* ContextOrdinals.resolve(host.db, Session.ID.make("ses_no_ordinal_rows"), [key], {
      intervals: [{ lo: key.seq, hi: key.seq }],
    })
    assert.equal(positive.get(key.id), expected.get(key.id))
    assert.equal(opposite.get(key.id), 0)
    assert.notEqual(positive.get(key.id), opposite.get(key.id))
    const cases = gaps === undefined ? (verify ? [1, Math.min(100, size), size] : [1, 1_000, 5_000, 20_000]) : [gaps]
    for (const count of cases) {
      const selected =
        gaps === undefined
          ? rows.slice(-count)
          : Array.from({ length: count + 1 }, (_, index) => rows[3 + Math.floor((index * (size - 7)) / (count + 1))]!)
      const keys = selected.map((row) => ({ id: row.message.id, type: row.message.type, seq: row.seq }))
      const intervals =
        gaps === undefined
          ? [{ lo: keys[0]!.seq, hi: keys.at(-1)!.seq }]
          : keys.map((row) => ({ lo: row.seq, hi: row.seq }))
      const captured: SQL[] = []
      const actual = yield* ContextOrdinals.resolve(observe(host.db, captured), host.sessionID, keys, { intervals })
      for (const row of keys) assert.equal(actual.get(row.id), expected.get(row.id))
      const counts = captured.filter((query) => dialect.sqlToQuery(query).sql.includes("count(*)"))
      assert.equal(counts.length, 1)
      const statement = dialect.sqlToQuery(counts[0]!)
      const ranges = JSON.parse(String(statement.params.at(-1))) as number[][]
      assert.equal(ranges.length, gaps === undefined ? 1 : count + 1)
      if (gaps === undefined) assert.deepEqual(ranges, [[0, keys[0]!.seq - 1]])
      const plan = yield* host.db.all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${counts[0]!}`)
      const negative = yield* host.db.all<{ detail: string }>(
        sql`EXPLAIN QUERY PLAN SELECT count(*) FROM session_message AS m NOT INDEXED WHERE m.session_id=${host.sessionID}`,
      )
      assert.equal(covering(plan), true)
      assert.equal(covering(negative), false)
      if (verify) {
        console.log(
          JSON.stringify({
            verify: true,
            rows: size,
            shown: keys.length,
            omittedGaps: gaps ?? 0,
            countRanges: ranges.length,
          }),
        )
        continue
      }
      for (const _ of Array.from({ length: 10 }))
        yield* ContextOrdinals.resolve(host.db, host.sessionID, keys, { intervals })
      const samples: number[] = []
      for (const _ of Array.from({ length: 101 })) {
        const start = performance.now()
        yield* ContextOrdinals.resolve(host.db, host.sessionID, keys, { intervals })
        samples.push(performance.now() - start)
      }
      const sorted = samples.toSorted((left, right) => left - right)
      const result = {
        rows: size,
        shown: keys.length,
        omittedGaps: gaps ?? 0,
        countRanges: ranges.length,
        p50_ms: sorted[50],
        p95_ms: sorted[95],
        min_ms: sorted[0],
        max_ms: sorted.at(-1),
        samples,
        equality: "pass",
        wrongSession: "pass",
        coveringPlan: "pass",
        tableScanOpposite: "pass",
        rss: process.memoryUsage().rss,
      }
      results.push(result)
      console.log(JSON.stringify(result))
    }
  })

await run(verify ? 200 : 20_000, false).pipe(Effect.scoped, Effect.provide(graph), Effect.runPromise)
for (const shape of verify
  ? [{ rows: 500, gaps: 50 }]
  : [
      { rows: 500, gaps: 50 },
      { rows: 5_000, gaps: 500 },
      { rows: 20_000, gaps: 2_000 },
    ])
  await run(shape.rows, true, shape.gaps).pipe(Effect.scoped, Effect.provide(graph), Effect.runPromise)
if (!verify)
  writeFileSync(
    `${root}/ordinal-timing.json`,
    JSON.stringify(
      {
        bun: Bun.version,
        warmups: 10,
        samples: 101,
        results,
        limits:
          "Warm in-memory production ordinal resolver, including label-map read/range construction/SQL/local sweep. Not load, converter, hooks, owner callback or A4. SP-K4 legacy idle slot represented by system (same non-numbered class); schema-valid 7900-char metadata payloads. No imported-map timing (C-6 remains M3).",
      },
      null,
      2,
    ),
    { flag: "wx" },
  )
