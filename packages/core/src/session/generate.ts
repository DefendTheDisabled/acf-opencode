export * as SessionGenerate from "./generate.js"

import type { FileSystem } from "../filesystem.js"
import { LLMClient, Message, type AIError } from "@opencode/ai/effect"
import { Effect } from "effect"
import { Database } from "../database/database.js"
import { Instance } from "../instance/service.js"
import { Plugin } from "../plugin/service.js"
import type { Instructions } from "../instructions/index.js"
import { SessionContext } from "./context.js"
import type { AgentNotFoundError } from "./error.js"
import { SessionHistory } from "./history.js"
import { SessionModelRequest } from "./model-request.js"
import { ModelRetry } from "../model-retry.js"
import type { SessionRunnerModel } from "./runner/model.js"
import type { SessionSchema } from "./schema.js"
import { ProfileAgent } from "../acf/profiles/agent.js"
import { Tool } from "../tool.js"

export type Error =
  | AgentNotFoundError
  | Instructions.InitializationBlocked
  | SessionRunnerModel.Error
  | AIError
  | FileSystem.DirectoryNotFoundError

/** Generates text from current Session context without mutating the Session. */
export const generate = Effect.fn("SessionGenerate.generate")(function* (input: {
  session: SessionSchema.Info
  prompt: string
}) {
  const instances = yield* Instance.Service
  const database = yield* Database.Service
  const llm = yield* LLMClient.Service

  return yield* Effect.gen(function* () {
    yield* Plugin.awaitActivation
    const context = yield* SessionContext.Service
    const selection = yield* context.select(input.session.id)
    const model = yield* context.resolveModel(selection.session)
    const definition = selection.agent.info
    const agent = definition.roleProfiles === true ? ProfileAgent.resolve(definition, model.ref).agent : definition
    const tools =
      definition.roleProfiles === true && ProfileAgent.refresh(definition, selection.profileModel, model.ref)
        ? yield* Tool.Service.use((registry) =>
            registry.snapshot(ProfileAgent.permissions(definition, model.ref, selection.session.permissions)),
          )
        : selection.tools
    const history = yield* SessionHistory.preview(database.db, selection.session.id, selection.instructions, model.ref)
    const transcript = SessionModelRequest.baseTranscript({
      agent,
      model,
      tools,
      initial: history.initial,
      messages: history.messages,
      identities: history.presentation !== undefined,
      items: history.presentation?.items,
      labels: history.presentation?.labels,
    })
    const prepared = yield* context.request.generate({
      session: selection.session,
      agent: selection.agent.id,
      model,
      tools,
      system: transcript.system,
      sources: transcript.sources,
      identities: transcript.identities,
      labels: history.presentation?.labels,
      // The prompt is for this request only, flagged so the cache breakpoint stays on the session's prefix
      // (CP-ocp-063). The pending instruction update is not flagged: the next turn stores it as a durable row.
      messages: [
        ...transcript.messages,
        ...history.instructionUpdates.map((text) => Message.system(text)),
        Message.make({ role: "user", content: input.prompt, requestOnly: true }),
      ],
    })
    yield* Effect.logInfo("sending session generation request", {
      sessionID: selection.session.id,
      providerID: model.ref.providerID,
      modelID: model.ref.id,
    })
    const response = yield* llm.generate(prepared.request, prepared.options).pipe(ModelRetry.retry)
    yield* Effect.logInfo("session generation usage diagnostic", { usage: response.usage })
    return response.text
  }).pipe(instances.provide(input.session))
})
