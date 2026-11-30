export * as SessionTitle from "./title.js"

import { isDeepStrictEqual } from "node:util"
import { LLMClient, LLMEvent, Message, SystemPart } from "@opencode/ai/effect"
import type { Agent } from "@opencode/schema/agent"
import { Context, Data, DateTime, Effect, Layer, Stream } from "effect"
import { Database } from "../database/database.js"
import { Bus } from "../bus.js"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { isRecord } from "@opencode/util/record"
import { isExactRootFallback } from "@opencode/util/session-title-fallback"
import { TextBoundary } from "@opencode/util/text-boundary"
import { llmClient } from "../effect/app-node-platform.js"
import { SessionContext } from "./context.js"
import { SessionEvent } from "./event.js"
import { SessionHistory } from "./history.js"
import { SessionRecentText } from "./recent-text.js"
import type { SessionRunnerModel } from "./runner/model.js"
import { SessionSchema } from "./schema.js"
import { SessionUsage } from "./usage.js"
import { SessionStore } from "./store.js"
import { ProfileAgent } from "../acf/profiles/agent.js"

const MAX_LENGTH = 100
const MAX_CONTEXT_LENGTH = 8_000
const MAX_FIRST_MESSAGE_LENGTH = 2_000
// ACF: use protocol IDs, including wrappers around the same wire decoders, not provider or route IDs.
const CHAT_PROTOCOLS = new Set([
  "alibaba-chat",
  "digitalocean-chat",
  "groq-chat",
  "minimax-chat",
  "moonshot-chat",
  "openai-chat",
  "openrouter-chat",
  "venice-chat",
  "vercel-ai-gateway-chat",
  "zai-chat",
])
const RESPONSES_PROTOCOLS = new Set([
  "alibaba-responses",
  "meta-responses",
  "open-responses",
  "openai-responses",
  "openrouter-responses",
  "vercel-ai-gateway-responses",
  "xai-responses",
])
// The title moved on while the model was naming it; the newer title wins.
class TitleChanged extends Data.TaggedError("SessionTitle.TitleChanged") {}

export interface Interface {
  /** Generates an initial title or regenerates one from bounded conversation history. */
  readonly generate: (sessionID: SessionSchema.ID) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionTitle") {}

const truncate = (value: string) =>
  value.length <= MAX_LENGTH ? value : `${TextBoundary.head(value, MAX_LENGTH - 3)}...`
// Framing the input as text to name keeps models from answering or carrying out the request instead.
// ACF: a saved title has no user/generated provenance and may contain previously refused output. Do not echo it (#67135).
const messagePrompt = (text: string) =>
  `Here is the first message of the conversation:\n\n<message>\n${text}\n</message>\n\nReply with only the title.`
const conversationPrompt = (text: string) =>
  `Here is the conversation so far:\n\n<conversation>\n${text}\n</conversation>\n\nReply with only the title.`

const hasRefusal = (value: unknown) => isRecord(value) && typeof value.refusal === "string" && value.refusal.length > 0

function chatRefused(frame: unknown) {
  if (!isRecord(frame) || !Array.isArray(frame.choices)) return false
  // Follow the choice the Chat decoder actually uses; another choice is not the title candidate.
  const choice: unknown = frame.choices[0]
  return isRecord(choice) && (hasRefusal(choice.delta) || hasRefusal(choice.message))
}

const refusedItem = (item: unknown) =>
  isRecord(item) &&
  item.type === "message" &&
  Array.isArray(item.content) &&
  item.content.some((part) => isRecord(part) && part.type === "refusal")

function responsesRefused(frame: unknown) {
  if (!isRecord(frame)) return false
  if (frame.type === "response.refusal.delta" || frame.type === "response.refusal.done") return true
  if (frame.type === "response.output_item.done") return refusedItem(frame.item)
  return (
    frame.type === "response.completed" &&
    isRecord(frame.response) &&
    Array.isArray(frame.response.output) &&
    frame.response.output.some(refusedItem)
  )
}

export const isUntitled = (session: SessionSchema.Info) =>
  isExactRootFallback({
    title: session.title,
    time: { created: DateTime.toEpochMillis(session.time.created) },
  })

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const llm = yield* LLMClient.Service
    const context = yield* SessionContext.Service
    const store = yield* SessionStore.Service
    const db = (yield* Database.Service).db

    const attempt = Effect.fn("SessionTitle.attempt")(function* (input: {
      readonly session: SessionSchema.Info
      readonly agent: Agent.Info
      readonly text: string
      readonly model: SessionRunnerModel.Resolved
    }) {
      const chunks: Array<{ id: string; text: string }> = []
      const commentary = new Set<string>()
      let failed = false
      let usage: SessionUsage.Recorded | undefined
      const recordUsage = Effect.suspend(() =>
        usage
          ? bus.publish(SessionEvent.UsageRecorded, {
              sessionID: input.session.id,
              source: "title",
              ...usage,
            })
          : Effect.void,
      )
      const agent =
        input.agent.roleProfiles === true ? ProfileAgent.resolve(input.agent, input.model.ref).agent : input.agent
      const prepared = yield* context.request.title({
        session: input.session,
        agent: input.agent.id,
        model: input.model,
        system: agent.system ? [SystemPart.make(agent.system)] : [],
        messages: [Message.user(input.text)],
      })
      if (prepared.event.result !== undefined) return prepared.event.result
      const metadataKey = prepared.request.model.route.providerMetadataKey ?? prepared.request.model.provider
      // ACF: Chat and Responses can emit labeled refusals as ordinary text ending in `stop`.
      // Inspect the local raw stream, not the prose. The flag is not sent to the provider.
      const protocol = prepared.request.model.route.protocol
      const rawRefused = RESPONSES_PROTOCOLS.has(protocol)
        ? responsesRefused
        : CHAT_PROTOCOLS.has(protocol)
          ? chatRefused
          : undefined
      const request = rawRefused ? { ...prepared.request, includeRaw: true } : prepared.request
      yield* llm.stream(request, prepared.options).pipe(
        Stream.runForEach((event) => {
          if (LLMEvent.is.finish(event) && event.reason.normalized === "content-filter") failed = true
          if (rawRefused && LLMEvent.is.raw(event) && rawRefused(event.data)) failed = true
          // Responses can classify a text block only when it ends; filter after the stream completes.
          if (LLMEvent.is.textStart(event) || LLMEvent.is.textDelta(event) || LLMEvent.is.textEnd(event)) {
            const phase = event.providerMetadata?.[metadataKey]?.phase
            if (phase === "commentary") commentary.add(event.id)
            if (phase === "final_answer" || phase === null) commentary.delete(event.id)
          }
          if (LLMEvent.is.textDelta(event)) chunks.push({ id: event.id, text: event.text })
          if (LLMEvent.is.stepFinish(event)) {
            const step = SessionUsage.record(event.usage, input.model.cost)
            usage = usage ? SessionUsage.add(usage, step) : step
          }
          return Effect.void
        }),
        Effect.catchTag("AI.Error", () =>
          Effect.sync(() => {
            failed = true
          }),
        ),
        Effect.onInterrupt(() => recordUsage.pipe(Effect.asVoid)),
      )
      yield* recordUsage
      if (failed) return
      return chunks
        .filter((chunk) => !commentary.has(chunk.id))
        .map((chunk) => chunk.text)
        .join("")
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0)
    })

    const generate = Effect.fn("SessionTitle.generate")(function* (sessionID: SessionSchema.ID) {
      const session = yield* store.get(sessionID)
      if (!session) return
      const firstUser = yield* SessionHistory.firstUserMessage(db, session.id)
      if (!firstUser) return
      const regenerate = !!session.title && !isUntitled(session)
      const text = regenerate
        ? yield* store.context(session.id).pipe(
            Effect.map((messages) => {
              const original = `Original request:\n${TextBoundary.head(firstUser.text, MAX_FIRST_MESSAGE_LENGTH)}`
              const recent = messages
                .flatMap((message) => {
                  if (message.type === "user" && message.id !== firstUser.id) return [`User: ${message.text.trim()}`]
                  if (message.type !== "assistant" || SessionRecentText.refused(message)) return []
                  const text = message.content
                    .flatMap((part) => (part.type === "text" ? [part.text.trim()] : []))
                    .filter(Boolean)
                    .join("\n")
                  return text ? [`Assistant: ${text}`] : []
                })
                .join("\n\n")
              if (!recent) return conversationPrompt(original)
              const prefix = `${original}\n\nRecent conversation:\n`
              const budget = MAX_CONTEXT_LENGTH - conversationPrompt("").length - prefix.length
              return conversationPrompt(`${prefix}${TextBoundary.tail(recent, budget)}`)
            }),
            Effect.orElseSucceed(() => messagePrompt(firstUser.text)),
          )
        : messagePrompt(firstUser.text)
      const selection = yield* context.selectTitle(session)
      if (!selection) return
      const title =
        (yield* attempt({ session, agent: selection.agent, text, model: selection.selected })) ??
        (selection.primary && !isDeepStrictEqual(selection.selected.ref, selection.primary.ref)
          ? yield* attempt({ session, agent: selection.agent, text, model: selection.primary })
          : undefined)
      if (!title) return
      const expectedSequence = (yield* Bus.latestSequence(db, sessionID)) + 1
      const current = yield* store.get(sessionID)
      if (!current || current.title !== session.title || current.title === truncate(title)) return
      yield* bus
        .publish(
          SessionEvent.Renamed,
          {
            sessionID: session.id,
            title: truncate(title),
          },
          { commit: (sequence) => (sequence === expectedSequence ? Effect.void : Effect.fail(new TitleChanged())) },
        )
        .pipe(Effect.catchTag("SessionTitle.TitleChanged", () => Effect.void))
    })
    return Service.of({ generate })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Bus.node, llmClient, SessionContext.node, SessionStore.node, Database.node],
})
