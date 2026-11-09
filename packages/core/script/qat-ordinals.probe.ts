// Author: Partner-GPT 2026-11-08T19:04:40-06:00
// Edited by: Partner-GPT 2026-11-08T19:50:52-06:00 — Verify the real imported-map bounds before the sole measurement.
// Run once under actual host-queue timing admission; not a test-discovery filename or a performance assertion.
import { Effect } from "effect"
import { eq } from "drizzle-orm"
import { SessionMessage } from "@opencode/schema/session-message"
import type { StoredRow } from "@opencode/plugin/effect/acf-context"
import { SessionMessageTable } from "../src/session/sql.js"
import { ContextLabelMap } from "../src/acf/context/label-map.js"
import { ContextOrdinals } from "../src/acf/context/ordinals.js"
import { ContextView } from "../src/acf/context/view.js"
import { ContextFixture } from "../test/acf/context/fixture.js"
import { fixtureRows } from "../test/acf/context/suite.js"

const result = await Effect.runPromise(
  Effect.gen(function* () {
    const pool = fixtureRows()
    const user = pool.find((row) => row.message.type === "user")!.message
    const synthetic = pool.find((row) => row.message.type === "synthetic")!.message
    if (user.type !== "user" || synthetic.type !== "synthetic") throw new Error("Native fixture templates required")
    const rows: StoredRow[] = Array.from({ length: 20_000 }, (_, seq) => ({
      seq,
      message:
        seq % 10 < 2
          ? {
              ...synthetic,
              id: SessionMessage.ID.make(`msg_timing_${seq}`),
              text: `Synthetic report ${seq}`,
              description: `Receipt ${seq}`,
              metadata: { acf: { userOnly: seq % 10 === 0 ? true : seq % 20 === 1 ? 1 : "true" } },
            }
          : { ...user, id: SessionMessage.ID.make(`msg_timing_${seq}`), text: `Ordinary user ${seq}` },
    }))
    const host = yield* ContextFixture.seed()
    yield* host.db.delete(SessionMessageTable).where(eq(SessionMessageTable.session_id, host.id)).run()
    yield* ContextFixture.rows(host.id, rows)
    yield* ContextLabelMap.write(host.db, host.id, [
      { messageID: rows[1001]!.message.id, ordinal: 100 },
      { messageID: rows[9999]!.message.id, ordinal: 500 },
    ])
    const keys = yield* ContextView.keys(host.db, host.id)
    if (keys.length !== 20_000 || keys.filter((key) => key.userOnly).length !== 2000)
      throw new Error("The real SQL fixture must expose exactly 20K keys and 2K literal-true notes")
    const intervals = [
      { lo: 1000, hi: 1009 },
      { lo: 6000, hi: 6009 },
      { lo: 15000, hi: 15009 },
      { lo: 19990, hi: 19999 },
    ]
    const selected = keys.filter((key) =>
      intervals.some((interval) => interval.lo <= key.seq && key.seq <= interval.hi),
    )
    if (selected.length !== 40) throw new Error("Expected forty shown keys across four intervals")
    const imported = yield* ContextLabelMap.read(host.db, host.id, [])
    if (imported?.through !== 9999 || imported.maximum !== 500)
      throw new Error("Expected the actual frozen import cut and maximum")
    // Seeding and metadata-key projection are outside the single measurement; those reads warm SQLite's pages.
    const started = performance.now()
    const resolved = yield* ContextOrdinals.resolve(host.db, host.id, selected, { intervals })
    const milliseconds = performance.now() - started
    const expected = selected.map((key) => [
      key.id,
      key.seq % 10 === 0
        ? undefined
        : key.seq === 1001
          ? 100
          : key.seq <= 9999
            ? undefined
            : 501 + key.seq - Math.ceil(key.seq / 10) - 9000,
    ])
    if (JSON.stringify([...resolved]) !== JSON.stringify(expected))
      throw new Error("Measured Core resolver disagrees with the independently seeded geometry")
    return {
      rows: keys.length,
      synthetics: 4000,
      notes: 2000,
      confusables: 2000,
      shown: selected.length,
      intervals,
      ranges: 5,
      imported_through: 9999,
      imported_maximum: 500,
      calls: 1,
      milliseconds,
      correct: true,
      condition:
        "one warm-page resolver call; includes label-map reads and the batched SQL prefix/gap/import correction; excludes seeding and key projection",
    }
  }).pipe(Effect.scoped, Effect.provide(ContextFixture.layer)),
)
console.log(`ORDINAL_TIMING ${JSON.stringify(result)}`)
