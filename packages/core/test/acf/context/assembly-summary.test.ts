import { expect } from "bun:test"
import { Effect } from "effect"
import { SessionHistory } from "@opencode/core/session/history"
import { ContextStore } from "@opencode/core/acf/context/store"
import { SessionMessage } from "@opencode/schema/session-message"
import { ContextFixture } from "./fixture.js"
import { M1cAdapter } from "./m1c-adapter.js"
import { convert } from "./a1.js"
import { fixtureRows } from "./suite.js"
import { testEffect } from "../../lib/effect.js"

const it = testEffect(ContextFixture.layer)

it.effect("Q-AF: withRecentText kept-path conversion uses the presented summary, never the stored summary", () =>
  Effect.gen(function* () {
    const selected = fixtureRows()
      .filter((row) => ["msg_user", "msg_kept", "msg_summary"].includes(row.message.id))
      .map((row) =>
        row.message.type === "compaction" && row.message.status === "completed"
          ? { ...row, message: { ...row.message, summary: "QAF ORIGINAL STORED CHECKPOINT SENTINEL" } }
          : row,
      )
    const host = yield* M1cAdapter.create(selected)
    const checkpoint = selected.find((row) => row.message.id === "msg_summary")!.message
    if (checkpoint.type !== "compaction" || checkpoint.status !== "completed")
      throw new Error("Missing summary fixture")
    expect(checkpoint.metadata?.keepID).toBe("msg_kept")
    const before = (yield* ContextStore.session(host.db, host.id))!
    const replacement = "QAF managed checkpoint, distinct from stored summary"
    const committed = yield* host.commits.commit(M1cAdapter.caller, host.id, {
      base: before.revision,
      author: { kind: "operator" },
      records: [
        { kind: "carrier", id: "summary-unit", anchor: checkpoint.id, text: "earlier summary compressed" },
        {
          kind: "replace",
          id: "summary-replace",
          unit: "summary-unit",
          target: { messageID: checkpoint.id },
          field: "text",
          value: replacement,
        },
      ],
    })
    expect(committed.ok).toBe(true)
    const loaded = yield* SessionHistory.loadPresentedEntries(host.db, host.id, "latest")
    const shown = loaded.entries.find((row) => row.message.id === checkpoint.id)?.message
    if (shown?.type !== "compaction" || shown.status !== "completed")
      throw new Error("Presented checkpoint disappeared")
    expect(shown.summary).toBe(replacement)
    expect(shown.metadata?.keepID).toBe(checkpoint.metadata?.keepID)
    expect(String(shown.metadata?.recent)).toContain("kept ")
    expect(loaded.presentation?.population.kept).toBeDefined()
    expect(loaded.presentation?.population.boundary).toBe(40)
    const converted = convert({
      rows: loaded.entries,
      labels: loaded.presentation!.labels,
      items: loaded.presentation!.items,
      model: ContextFixture.model,
    })
    const request = JSON.stringify(converted.messages)
    expect(request).toContain(`<summary>\\n${replacement}\\n</summary>`)
    expect(request).not.toContain(checkpoint.summary)
    const raw = yield* SessionHistory.load(host.db, host.id, "latest")
    const stored = raw.find((row) => row.id === SessionMessage.ID.make("msg_summary"))
    expect(stored?.type === "compaction" && stored.status === "completed" && stored.summary).toBe(checkpoint.summary)
    // Same kept-text rebuild, opposite summary bytes: a stored-summary shadow at conversion fails the assertion above.
    expect(JSON.stringify(raw)).toContain(checkpoint.summary)
  }),
)
