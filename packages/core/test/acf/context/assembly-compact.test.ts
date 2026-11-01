import { expect } from "bun:test"
import { LLMClient, LLMEvent, LanguageModel, type LLMRequest } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { llmClient } from "@opencode/core/effect/app-node-platform"
import { Location } from "@opencode/core/location"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextStore } from "@opencode/core/acf/context/store"
import { Agent } from "@opencode/core/agent"
import { Instructions } from "@opencode/core/instructions/index"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/schema/session"
import type { StoredRow } from "@opencode/plugin/effect/acf-context"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { DateTime, Effect, Layer, Stream } from "effect"
import { eq } from "drizzle-orm"
import { ContextFixture } from "./fixture.js"
import { testEffect } from "../../lib/effect.js"

const requests: LLMRequest[] = []
const client = Layer.mock(LLMClient.Service)({
  stream: (request: LLMRequest) => {
    requests.push(request)
    return Stream.make(
      LLMEvent.textDelta({ id: "summary", text: "## Objective\n- ordinary compaction completed" }),
      LLMEvent.finish({ reason: { normalized: "stop" } }),
    )
  },
  generate: () => Effect.die("unused"),
})
const selected = SessionRunnerModel.resolved(
  LanguageModel.make({ id: "model", provider: "provider", route: OpenAIChat.route }),
  {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: [],
    limit: { context: 200_000, output: 32_000 },
  },
)
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      ContextStore.node,
      SessionCompaction.node,
      SessionModelRequest.node,
      PluginHooks.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      llmClient.replace(client),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("C:/cp097") })),
    ],
  ),
)

it.effect(
  "Q-AF later /compact: D-1 keeps the boundary carrier as oldest flattened exchange and the presented summary as lead",
  () =>
    Effect.gen(function* () {
      requests.length = 0
      const host = yield* ContextFixture.seed(Session.ID.make("ses_qaf_later_compact"))
      yield* host.db.delete(SessionMessageTable).where(eq(SessionMessageTable.session_id, host.id)).run()
      const checkpoint = SessionMessage.CompactionCompleted.make({
        id: SessionMessage.ID.make("msg_qaf_checkpoint"),
        type: "compaction",
        status: "completed",
        reason: "manual",
        summary: "QAF ORIGINAL STORED SUMMARY MUST NOT RETURN",
        metadata: { recent: "" },
        time: { created: DateTime.makeUnsafe(0) },
      })
      const user = (id: string, text: string) =>
        SessionMessage.User.make({
          id: SessionMessage.ID.make(id),
          type: "user",
          text,
          time: { created: DateTime.makeUnsafe(0) },
        })
      const rows: StoredRow[] = [
        { seq: 1, message: checkpoint },
        { seq: 2, message: user("msg_qaf_covered", "covered before the summary unit") },
        { seq: 3, message: user("msg_qaf_older", `older ${"o".repeat(900_000)}`) },
        { seq: 4, message: user("msg_qaf_newest", `newest ${"n".repeat(800_000)}`) },
      ]
      yield* ContextFixture.rows(host.id, rows)
      yield* host.owners.register("qaf-compact", ContextFixture.registration({ labels: null }))
      const enrolled = (yield* host.owners.enroll(host.input))!
      const commits = yield* ContextCommit.make(() => Effect.void).pipe(
        Effect.provideService(ContextOwners.Service, host.owners),
      )
      const carrier = "QAF BOUNDARY CARRIER IS THE OLDEST EXCHANGE"
      const replacement = "QAF PRESENTED SUMMARY STAYS THE LEAD"
      const result = yield* commits.commit("qaf-compact", host.id, {
        base: enrolled.revision,
        author: { kind: "operator" },
        records: [
          { kind: "carrier", id: "qaf-unit", anchor: checkpoint.id, text: carrier },
          {
            kind: "replace",
            id: "qaf-summary",
            unit: "qaf-unit",
            target: { messageID: checkpoint.id },
            field: "text",
            value: replacement,
          },
        ],
      })
      expect(result.ok).toBe(true)
      const shown = yield* SessionHistory.loadPresentedEntries(host.db, host.id, "latest")
      expect(shown.entries.slice(0, 2).map((entry) => entry.message.id)).toEqual(["ctx_qaf-unit", checkpoint.id])
      const summary = shown.entries[1]!.message
      expect(summary.type === "compaction" && summary.status === "completed" && summary.summary).toBe(replacement)
      const session = (yield* host.raw.get(host.id))!
      const compaction = yield* SessionCompaction.Service
      yield* compaction.transform((editor) => editor.configure({ keep: 0 }))
      const inputID = SessionMessage.ID.make("msg_qaf_compact_input")
      yield* host.bus.publish(SessionEvent.Compaction.Started, { sessionID: host.id, reason: "manual", inputID })
      expect(
        yield* compaction.compact({
          reason: "manual",
          inputID,
          context: {
            session,
            model: selected,
            messages: shown.entries.map((entry) => entry.message),
            presentation: shown.presentation,
            agent: { id: Agent.defaultID, info: Agent.Info.default(Agent.defaultID) },
            initial: [{ key: Instructions.Key.make("qaf/test"), text: "Session instructions" }],
            tools: { definitions: [], execute: () => Effect.die("The compaction proof must not execute tools") },
          },
        }),
      ).toEqual({ status: "completed" })
      expect(requests).toHaveLength(1)
      const lead = requests[0]!.messages[0]!
      const transcript = requests[0]!.messages[1]!
      const text = transcript.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
      console.log(`QAF_COMPACT_LEAD ${JSON.stringify(lead)}`)
      expect(lead.id).toBe(checkpoint.id)
      expect(transcript.id).toBeUndefined() // The ordinary path flattened; it did not send original request messages.
      expect(text).toStartWith(`[User]: ${carrier}`)
      expect(text.indexOf(carrier)).toBeLessThan(text.indexOf("[User]: older"))
      expect(text).not.toContain("[User]: newest")
      expect((yield* SessionHistory.load(host.db, host.id, "latest"))[0]?.metadata?.keepID).toBe("msg_qaf_newest")
      // If this fails, report the QAF_COMPACT_LEAD bytes and STOP: do not alter compaction.ts's TODO/rebuild code.
      expect(JSON.stringify(lead)).toContain(replacement)
      expect(JSON.stringify(lead)).not.toContain(checkpoint.summary)
    }),
)
