// CP-ocp-097 M1b: manual, model-free warm-load sanity instrument. Run measurements only after ISC timing admission.
// --verify checks the selective path and an opposite raw control, without collecting or reporting timings.
import assert from "node:assert/strict"
import { DateTime, Effect } from "effect"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import type { ContextRecord, StoredRow } from "@opencode/plugin/effect/acf-context"
import { ContextStore } from "../src/acf/context/store"
import { lineage, metadata } from "../src/acf/context/present"
import { ContextPresentation } from "../src/acf/context/presentation"
import { SessionHistory } from "../src/session/history"
import { graph, project, seed } from "../test/acf/context/real-fixture"
import { equal, template } from "../test/acf/context/suite"

const verify = Bun.argv.includes("--verify")
const ref = Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("test") })
const id = (seq: number) => SessionMessage.ID.make(`msg_timing_${seq.toString().padStart(6, "0")}`)
const time = DateTime.makeUnsafe(0)
const stats = (samples: number[]) => {
  const sorted = [...samples].sort((a, b) => a - b)
  return {
    median: sorted[Math.floor(sorted.length / 2)],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    min: sorted[0],
    max: sorted.at(-1),
    samples,
  }
}

// Make any accidental graph expansion into networking a loud instrument failure, never a provider call.
globalThis.fetch = Object.assign(() => Promise.reject(new Error("Network is forbidden in the M1b timing instrument")), {
  preconnect: fetch.preconnect,
})

const run = (size: number) =>
  Effect.gen(function* () {
    const rows: StoredRow[] = Array.from({ length: size }, (_, index) => {
      const seq = index + 1
      if (seq % 97 === 0 && seq < size)
        return {
          seq,
          message: SessionMessage.System.make({
            id: id(seq),
            type: "system",
            text: "stored control",
            time: { created: time },
          }),
        }
      if (seq % 2)
        return {
          seq,
          message: SessionMessage.User.make({
            id: id(seq),
            type: "user",
            text: `question ${seq} ${"input ".repeat(40)}`,
            time: { created: time },
          }),
        }
      return {
        seq,
        message: SessionMessage.Assistant.make({
          id: id(seq),
          type: "assistant",
          agent: Agent.ID.make("build"),
          model: ref,
          content: [
            {
              type: "tool",
              id: `call_${seq}`,
              name: "read",
              state: {
                status: "completed",
                input: { path: `file-${seq}.txt` },
                content: [{ type: "text", text: `result ${seq} ${"payload ".repeat(128)}` }],
              },
              time: { created: time },
            },
          ],
          time: { created: time, completed: time },
        }),
      }
    })
    const host = yield* seed(rows, Session.ID.make(`ses_timing_${size}`))
    yield* host.bus.publish(AcfContextEvent.Enrolled, { sessionID: host.sessionID, owner: "icm", api: 1, template })
    const records: ContextRecord[] = Array.from({ length: size / 50 }, (_, index) => {
      const lo = index * 50 + 1
      const unit = `block_${index}`
      return [
        { kind: "carrier" as const, id: unit, anchor: id(lo), text: `summary ${index}` },
        { kind: "omit" as const, id: `omit_${index}`, intervals: [{ lo, hi: lo + 39 }], keep: [id(lo + 39)], unit },
      ]
    }).flat()
    const checked = yield* project(host, { author: { kind: "operator" }, records })
    assert.deepEqual(checked.rejected, [])
    const raw = () => SessionHistory.load(host.db, host.sessionID, "latest")
    const managed = () => SessionHistory.loadPresentedEntries(host.db, host.sessionID, "latest")
    const control = yield* raw()
    const selected = yield* managed()
    const entries = (yield* ContextStore.records(host.db, host.sessionID, { bodies: true })).map((row) => row.entry!)
    const population = { lo: 0, hi: Number.MAX_SAFE_INTEGER }
    equal(
      selected.entries,
      ContextPresentation.render(rows, entries, {
        population,
        lineage: lineage(entries.map(metadata), population),
        template,
      }),
      "timing selective load vs frozen presentation",
    )
    assert.equal(control.length, size)
    assert.ok(selected.entries.length < size / 2)
    assert.ok(selected.entries.some((row) => row.message.id.startsWith("ctx_")))
    assert.equal(
      control.some((row) => row.id.startsWith("ctx_")),
      false,
    )
    if (verify) {
      console.log(
        JSON.stringify({
          verify: true,
          rows: size,
          shown: selected.entries.length,
          records: records.length,
          intervals: selected.presentation?.intervals.length,
        }),
      )
      return
    }
    for (const _ of [0, 1, 2]) {
      yield* raw()
      yield* managed()
    }
    const rawSamples: number[] = []
    const managedSamples: number[] = []
    for (const index of Array.from({ length: 9 }, (_, index) => index)) {
      const order = index % 2 ? (["managed", "raw"] as const) : (["raw", "managed"] as const)
      for (const name of order) {
        const start = performance.now()
        yield* name === "raw" ? raw() : managed()
        const elapsed = performance.now() - start
        ;(name === "raw" ? rawSamples : managedSamples).push(elapsed)
      }
    }
    console.log(
      JSON.stringify({
        rows: size,
        shown: selected.entries.length,
        carriers: size / 50,
        records: records.length,
        intervals: selected.presentation?.intervals.length,
        raw_ms: stats(rawSamples),
        presented_ms: stats(managedSamples),
        rss: process.memoryUsage().rss,
        limits:
          "Warm in-memory load only; no hooks, converter, network, owner claim, request preparation, paid model or A4 claim. Three warmups; nine alternated pairs.",
      }),
    )
  })

for (const size of verify ? [200] : [1_000, 5_000, 20_000])
  await run(size).pipe(Effect.scoped, Effect.provide(graph), Effect.runPromise)
