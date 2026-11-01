import { expect } from "bun:test"
import { DateTime, Effect } from "effect"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { SessionMessage } from "@opencode/schema/session-message"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import type { StoredRow } from "@opencode/plugin/effect/acf-context"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionRecentText } from "@opencode/core/session/recent-text"
import { ContextView } from "@opencode/core/acf/context/view"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { convert } from "./a1"
import { graph, project, seed } from "./real-fixture"
import { fixtureRows, template } from "./suite"
import { testEffect } from "../../lib/effect"

const it = testEffect(graph)
const ref = Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("model") })
const user = (id: string, seq: number, text: string): StoredRow => ({
  seq,
  message: { id: SessionMessage.ID.make(id), type: "user", text, time: { created: DateTime.makeUnsafe(0) } },
})

for (const mode of ["emit", "disabled", "null", "originally-empty", "unplanned"] as const)
  it.effect(`Q-AD real result.messages preserves only a labelled drop-emptied turn (${mode})`, () =>
    Effect.gen(function* () {
      const tools = fixtureRows().find((row) => row.message.id === "msg_tools")!.message
      if (tools.type !== "assistant") throw new Error("tool fixture")
      const original = tools.content.filter((item) => item.type === "tool" && item.id === "c1")
      expect(original).toHaveLength(1)
      const target = SessionMessage.ID.make("msg_v25_empty")
      const next = SessionMessage.ID.make("msg_v25_next")
      const host = yield* seed([
        { seq: 10, message: { ...tools, id: target, content: mode === "originally-empty" ? [] : original } },
        user(next, 20, "next row"),
      ])
      const labels = mode === "null" ? null : { ...template, emit: mode !== "disabled" }
      yield* host.bus.publish(AcfContextEvent.Enrolled, {
        sessionID: host.sessionID,
        owner: "icm",
        api: 1,
        template: labels,
      })
      if (mode !== "originally-empty")
        expect(
          (yield* project(host, {
            author: { kind: "operator" },
            records: [{ kind: "dropItem", id: "d", target: { messageID: target, callID: "c1" } }],
          })).rejected,
        ).toEqual([])
      const shown = yield* SessionHistory.loadPresentedEntries(host.db, host.sessionID, "local")
      const plan =
        mode === "unplanned"
          ? shown.presentation!.labels.filter((item) => item.messageID !== target)
          : shown.presentation!.labels
      const result = convert({ rows: shown.entries, labels: plan, model: ref, items: shown.presentation!.items })
      expect(result.messages.map((message) => message.id)).toEqual(mode === "emit" ? [target, next] : [next])
      if (mode === "emit") {
        const label = plan.find((item) => item.messageID === target)!
        expect(result.messages[0]).toMatchObject({
          id: target,
          role: "assistant",
          content: [{ type: "text", text: label.text }],
        })
        expect(result.messages[0]!.content).toHaveLength(1)
        expect(result.sources.get(result.messages[0]!)).toEqual({ row: target })
      }
      // The ordinary converter is deliberately unchanged, even for the new presented empty row.
      expect(
        toLLMMessages(
          shown.entries.filter((row) => row.message.id === target).map((row) => row.message),
          ref,
        ),
      ).toEqual([])
      const view = yield* ContextView.view(host.db, host.sessionID, { presented: false })
      expect(view.rows.find((row) => row.id === next)?.ordinal).toBe(1)
      const nextLabel = plan.find((item) => item.messageID === next)
      if (labels?.emit) {
        expect(nextLabel?.text).toContain("msg0001")
        expect(
          result.messages
            .find((message) => message.id === next)
            ?.content.some((part) => part.type === "text" && part.text === nextLabel?.text),
        ).toBe(true)
      }
    }),
  )

for (const active of [true, false])
  it.effect(`Q-AE attached skill text is stripped on the real template-only loader (template=${active})`, () =>
    Effect.gen(function* () {
      const raw = fixtureRows().filter((row) => ["msg_user_skills", "msg_skill_echo"].includes(row.message.id))
      const host = yield* seed(raw)
      yield* host.bus.publish(AcfContextEvent.Enrolled, {
        sessionID: host.sessionID,
        owner: "icm",
        api: 1,
        template: active ? { ...template, emit: false } : null,
      })
      const shown = yield* SessionHistory.loadPresentedEntries(host.db, host.sessionID, "local")
      const attached = shown.entries.find((row) => row.message.id === "msg_user_skills")!.message
      const skill = shown.entries.find((row) => row.message.id === "msg_skill_echo")!.message
      if (attached.type !== "user" || skill.type !== "skill") throw new Error("skill fixture")
      if (!active) {
        expect(shown.entries.map((row) => row.message)).toEqual(raw.map((row) => row.message))
        return
      }
      expect(attached.text).toBe("User ")
      expect(attached.skills?.[0]?.text).toBe("Attached \n inline  end <icm-id>msg123</icm-id>")
      expect(attached.skills?.[1]?.text).toBeUndefined()
      expect(skill.text).toBe("Activated  and ")
      expect(shown.presentation!.labels).toEqual([])
    }),
  )

it.effect("Q-AF summary replacement follows carrier applicability while withRecentText preserves kept text", () =>
  Effect.gen(function* () {
    const raw = fixtureRows()
    const summary = raw.find((row) => row.message.id === "msg_summary")!.message
    const kept = raw.find((row) => row.message.id === "msg_kept")!
    if (summary.type !== "compaction" || summary.status !== "completed") throw new Error("summary fixture")
    const host = yield* seed([
      kept,
      { seq: 40, message: { ...summary, summary: "STORED SUMMARY", native: { fixture: "summary-hook" } } },
      user("msg_v25_author", 100, "later author"),
    ])
    yield* host.bus.publish(AcfContextEvent.Enrolled, {
      sessionID: host.sessionID,
      owner: "icm",
      api: 1,
      template: null,
    })
    expect(
      (yield* project(host, {
        author: { kind: "operator" },
        records: [
          { kind: "carrier", id: "c", anchor: summary.id, text: "SUMMARY BLOCK" },
          {
            kind: "replace",
            id: "r",
            unit: "c",
            field: "text",
            target: { messageID: summary.id },
            value: "CHECKPOINT POINTER",
          },
        ],
      })).rejected,
    ).toEqual([])
    const active = yield* SessionHistory.loadPresentedEntries(host.db, host.sessionID, "local")
    expect(active.entries.slice(0, 2).map((row) => row.message.id)).toEqual(["ctx_c", summary.id])
    expect(active.entries.find((row) => row.message.id === summary.id)?.message).toMatchObject({
      summary: "CHECKPOINT POINTER",
      metadata: { recent: SessionRecentText.messageToText(kept.message) },
    })
    expect((yield* SessionHistory.load(host.db, host.sessionID, "local"))[0]).toMatchObject({
      summary: "STORED SUMMARY",
    })
    expect(
      (yield* project(host, {
        author: { kind: "operator" },
        records: [{ kind: "carrier", id: "u", anchor: kept.message.id, text: "outside-main consumer" }],
        supersede: [{ by: "u", ids: ["c"] }],
      })).rejected,
    ).toEqual([])
    const inactive = yield* SessionHistory.loadPresentedEntries(host.db, host.sessionID, "local")
    expect(inactive.presentation!.population.boundary).toBe(40)
    expect(inactive.entries.some((row) => row.message.id === "ctx_c" || row.message.id === "ctx_u")).toBe(false)
    expect(inactive.entries.find((row) => row.message.id === summary.id)?.message).toMatchObject({
      summary: "STORED SUMMARY",
    })
  }),
)
