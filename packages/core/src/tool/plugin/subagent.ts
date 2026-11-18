export * as SubagentTool from "./subagent.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect, Predicate, Schema } from "effect"
import { Agent } from "../../agent.js"
import { Config } from "../../config.js"
import { Job } from "../../job.js"
import { Model } from "../../model.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"
import { AttachedReturn } from "../../session/attached-return.js"
import { SessionSchema } from "../../session/schema.js"
import { SubagentCompletion } from "../../session/subagent-completion.js"
import { SubagentJob } from "../../session/subagent-job.js"

export const name = "subagent"

const backgroundResult = (sessionID: SessionSchema.ID) => ({
  sessionID,
  status: "running" as const,
  output: [
    `The subagent is working in the background (sessionID: ${sessionID}). You will be notified automatically when it finishes.`,
    "DO NOT sleep, poll for progress, ask the subagent for status, or duplicate this subagent's work; avoid working with the same files or topics it is using.",
    "Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.",
    "To send it follow-ups or change its instructions while it runs, call subagent again with this sessionID.",
  ].join("\n"),
})

// CP-ocp-065 S1 supplemental receipts; CP-ocp-066 rewords them in the ACF protocol's terms.
const joinedResult = (sessionID: SessionSchema.ID, background: boolean) => ({
  sessionID,
  status: "running" as const,
  output: background
    ? `Supplemental prompt registered for the running async subagent (sessionID: ${sessionID}) and queued for admission. You will be notified of its answers.`
    : `Supplemental prompt registered for the running subagent call (sessionID: ${sessionID}) and queued for admission. Its reply arrives with that call's result.`,
})

export const Input = Schema.Struct({
  agent: Schema.String.annotate({
    description:
      "The type of specialized agent to use for this task. If the user asks for a subagent by a name that is not one of the available subagents, they most likely mean a model: pick a suitable agent and pass the name through the model parameter instead.",
  }),
  description: Schema.String.annotate({ description: "A short 3-5 word label for the task, displayed to the user" }),
  prompt: Schema.String.annotate({ description: "The task for the subagent to perform" }),
  model: Schema.optionalKey(Schema.String).annotate({
    description:
      'NEVER set this unless the user explicitly asks for a particular model or variant. It must be a chat model; image and decision models can\'t run subagents. The value is written as "providerID/modelID", or "providerID/modelID#variant" to include a variant. Do not guess the ID: look the model up with the models tool, filtering to your own provider first.',
  }),
  sessionID: Schema.optionalKey(SessionSchema.ID).annotate({
    description: "Send a follow-up to an existing subagent, running or finished. Omit to start a new one.",
  }),
  background: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Run the subagent in the background and return immediately. You will be notified when it completes. DO NOT sleep, poll, or proactively check on its progress.",
  }),
})

export const Output = Schema.Struct({
  sessionID: SessionSchema.ID,
  status: Schema.Literals(["completed", "running"]),
  output: Schema.String,
})
export const description = [
  "Spawns an agent in a child session to work on the specified task.",
  "The output includes a sessionID you can pass back later to continue that specific conversation with the subagent.",
  "New child sessions start with fresh context, so include all relevant context and instructions when you don't pass a sessionID.",
  "Foreground (default) runs the subagent to completion and returns its final response.",
  "Background mode (background=true) launches it asynchronously and returns immediately; you are notified when it finishes.",
  "Use background only for independent work that can run while you continue elsewhere.",
].join("\n")

export const Plugin = {
  id: "opencode.tool.subagent",
  effect: Effect.fn("SubagentTool.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const jobs = yield* Job.Service
    const agents = yield* Agent.Service
    const config = yield* Config.Service
    const permission = yield* Permission.Service
    const models = yield* Model.Service
    const subagents = yield* SubagentJob.Service

    const resolveModel = Effect.fn("SubagentTool.resolveModel")(function* (input: string) {
      const ref = yield* Effect.try({
        try: () => Model.Ref.parse(input),
        catch: () =>
          new ToolFailure({
            message: `Invalid model "${input}". Use "providerID/modelID" or "providerID/modelID#variant".`,
          }),
      })
      const model = (yield* models.available()).find(
        (model) => model.providerID === ref.providerID && model.id === ref.id,
      )
      if (model === undefined) {
        const other = (yield* models.available(["image", "decision"])).find(
          (model) => model.providerID === ref.providerID && model.id === ref.id,
        )
        return yield* new ToolFailure({
          message: other
            ? `Model "${ref.providerID}/${ref.id}" is ${other.type === "image" ? "an image" : "a decision"} model; subagents need a chat model. Use the models tool to find one.`
            : `Model "${ref.providerID}/${ref.id}" is not available. Use the models tool to see what is available.`,
        })
      }
      if (ref.variant !== undefined && !model.variants.some((variant) => variant.id === ref.variant))
        return yield* new ToolFailure({
          message:
            model.variants.length === 0
              ? `Model "${ref.providerID}/${ref.id}" has no variants. Omit the variant.`
              : `Variant "${ref.variant}" is not available for "${ref.providerID}/${ref.id}". Available: ${model.variants.map((variant) => variant.id).join(", ")}.`,
        })
      return ref
    })

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const parent = yield* sessions
                .get(context.sessionID)
                .pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: `Parent session not found: ${context.sessionID}`, error }),
                  ),
                )
              let current = parent
              let depth = 0
              while (current.parentID) {
                depth++
                current = yield* sessions
                  .get(current.parentID)
                  .pipe(
                    Effect.mapError(
                      (error) => new ToolFailure({ message: `Parent session not found: ${current.parentID}`, error }),
                    ),
                  )
              }
              const limit = Config.latest(yield* config.entries(), "experimental")?.subagent_depth ?? 1
              if (depth >= limit)
                return yield* new ToolFailure({
                  message: `Subagent depth limit reached (${limit}). Increase "experimental.subagent_depth" to allow nested subagents.`,
                })
              const selected = yield* agents.select(Agent.ID.make(input.agent))
              const agent = selected.info
              if (agent === undefined)
                return yield* new ToolFailure({ message: selected.reason ?? `Unknown agent: ${input.agent}` })
              if (agent.mode === "primary")
                return yield* new ToolFailure({ message: `Agent ${input.agent} cannot run as a subagent` })
              yield* permission
                .assert({
                  action: name,
                  resources: [agent.id],
                  save: [agent.id],
                  sessionID: context.sessionID,
                  agent: context.agent,
                  source: {
                    type: "tool",
                    messageID: context.messageID,
                    id: context.id,
                  },
                })
                .pipe(Effect.mapError((error) => new ToolFailure({ message: `Subagent denied: ${agent.id}`, error })))

              const existing =
                input.sessionID === undefined
                  ? undefined
                  : yield* sessions
                      .get(input.sessionID)
                      .pipe(
                        Effect.mapError(
                          (error) =>
                            new ToolFailure({ message: `Subagent session not found: ${input.sessionID}`, error }),
                        ),
                      )
              if (existing !== undefined && existing.parentID !== context.sessionID)
                return yield* new ToolFailure({
                  message: `Session ${existing.id} is not a child of the current session`,
                })
              const override = input.model === undefined ? undefined : yield* resolveModel(input.model)
              const active =
                existing?.agent === undefined
                  ? undefined
                  : existing.agent === agent.id
                    ? selected
                    : yield* agents.select(existing.agent)
              const equivalent = existing?.agent === agent.id || (active?.info !== undefined && active.id === agent.id)
              const changed = existing !== undefined && existing.agent !== agent.id
              const continued =
                existing === undefined
                  ? undefined
                  : (override ??
                    (changed
                      ? ((equivalent ? existing.model : undefined) ?? selected.profile?.model ?? agent.model)
                      : undefined) ??
                    existing.model)
              // Continuing with a different agent switches the child, mirroring create semantics
              // where an explicit model wins over the agent's configured model, which wins over the inherited one.
              if (existing !== undefined) {
                const switched = changed
                const model = override ?? (switched ? continued : undefined)
                yield* Effect.all([
                  switched ? sessions.switchAgent({ sessionID: existing.id, agent: agent.id }) : Effect.void,
                  model === undefined ? Effect.void : sessions.switchModel({ sessionID: existing.id, model }),
                ]).pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: `Failed to switch subagent session: ${existing.id}`, error }),
                  ),
                )
              }

              const model = override ?? selected.profile?.model ?? agent.model ?? parent.model
              const child =
                existing ??
                (yield* sessions
                  .create({
                    parentID: context.sessionID,
                    title: input.description,
                    agent: agent.id,
                    model,
                    // CP-ocp-065 C-6: the creating call, durable so a crash can still name this child. Children
                    // inherit metadata, so this call's own values replace an inherited marker.
                    metadata: {
                      ...parent.metadata,
                      subagent_call: { messageID: context.messageID, callID: context.id },
                    },
                  })
                  .pipe(
                    Effect.mapError(
                      (error) => new ToolFailure({ message: `Parent session not found: ${context.sessionID}`, error }),
                    ),
                  ))

              const background = input.background === true
              const launch = existing === undefined ? model : continued
              const metadata = agent.roleProfiles && launch ? { agent: agent.id, model: launch } : {}
              yield* context.progress({ sessionID: child.id, status: "running", ...metadata })

              const recovery = {
                kind: "subagent" as const,
                parentSessionID: context.sessionID,
                childSessionID: child.id,
                agent: agent.name,
                description: input.description,
              }
              // CP-ocp-065 C-2: the child's Job is registered or joined before its prompt is admitted, and the
              // prompt never wakes it directly: a new run starts on it, and a joined run is woken after admission.
              const attachedReturn = AttachedReturn.enabledIn(yield* config.entries())
              const accepted = yield* subagents
                .launch({
                  recovery,
                  background,
                  admit: sessions
                    .prompt({
                      sessionID: child.id,
                      text:
                        existing === undefined
                          ? ["You are a subagent spawned by another session.", input.prompt].join("\n")
                          : input.prompt,
                      resume: false,
                    })
                    .pipe(
                      Effect.mapError(
                        (error) => new ToolFailure({ message: `Failed to prompt subagent: ${child.id}`, error }),
                      ),
                    ),
                })
                .pipe(
                  Effect.catchTag(
                    "SubagentJob.CallerStoppingError",
                    () => new ToolFailure({ message: "Caller is stopping; subagent not started" }),
                  ),
                )

              const generation = accepted.generation
              const receipt = (info: Job.Info, kind: SubagentCompletion.Receipt = "started") =>
                ({
                  output: backgroundResult(child.id),
                  extra: {
                    ...metadata,
                    receipt: kind,
                    ...(info.notificationID === undefined ? {} : { notificationID: info.notificationID }),
                  },
                }) as const

              // S1 (switch): a prompt joining a running generation keeps that call's mode; it never promotes or
              // blocks it, and returns a supplemental receipt at once.
              if (accepted.type === "joined" && attachedReturn)
                return {
                  output: joinedResult(child.id, accepted.background),
                  extra: { ...metadata, receipt: accepted.background ? "joined-async" : "joined-sync" },
                } as const

              if (background) {
                const info =
                  accepted.type === "joined"
                    ? ((yield* jobs.background(child.id, { generation })) ?? accepted.info)
                    : accepted.info
                yield* subagents.observe(recovery, accepted)
                // A joined call is not a new launch: answer-or-yield matching counts only the started generation's receipt.
                return receipt(info, accepted.type === "joined" ? "joined-async" : "started")
              }

              const blocked = yield* jobs.block({ id: child.id, sessionID: context.sessionID, generation }).pipe(
                // Bound to this call's generation: a slot already holding newer work is left running (audit F1).
                Effect.onInterrupt(() =>
                  Effect.gen(function* () {
                    const current = yield* jobs.get(child.id)
                    if (current?.status === "running" && current.generation === generation)
                      yield* sessions.interrupt(child.id)
                    yield* jobs.cancel(child.id, { generation })
                  }),
                ),
              )
              if (blocked?.type === "backgrounded") {
                yield* subagents.observe(recovery, accepted)
                // The person released the call (Ctrl+B): it runs asynchronously from here (CP-ocp-066 receipt kind).
                return receipt(blocked.info, "released")
              }
              // M3: a slot already holding a later run means this generation has settled; await its own outcome.
              const info = blocked?.info ?? (yield* accepted.outcome)
              // Failure surfaces keep the sessionID visible so the model can continue the child (C-5: one formatter).
              if (info.status === "error")
                return yield* new ToolFailure({ message: SubagentCompletion.failed(child.id, info.error) })
              if (info.status === "cancelled")
                return yield* new ToolFailure({
                  message: `Subagent cancelled (sessionID: ${child.id})${info.cause === undefined ? "" : `: ${info.cause}`}`,
                })
              return {
                output: {
                  sessionID: child.id,
                  status: "completed" as const,
                  output: info.output ?? SubagentCompletion.NO_TEXT,
                },
                extra: metadata,
              } as const
            }).pipe(
              Effect.map((result) => ({
                output: result.output,
                content:
                  result.output.status === "completed"
                    ? `<subagent sessionID="${result.output.sessionID}" state="completed">\n${result.output.output}\n</subagent>`
                    : result.output.output,
                metadata: { sessionID: result.output.sessionID, status: result.output.status, ...result.extra },
              })),
            ),
        }),
      )
      .pipe(Effect.orDie)

    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.sync(() => {
        if (event.tool !== name || !Predicate.isObject(event.input)) return
        if (event.input.model !== "" && event.input.sessionID !== "") return
        const input = { ...event.input }
        if (input.model === "") delete input.model
        if (input.sessionID === "") delete input.sessionID
        event.input = input
      }),
    )

    const hook = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const tool = event.tools[name]
        if (!tool) return
        const selected = yield* agents.resolve(event.agent)
        if (!selected) return
        const available = (yield* agents.list())
          .filter(
            (agent) =>
              agent.mode !== "primary" &&
              !agent.hidden &&
              Permission.evaluate(name, agent.id, selected.permissions).effect !== "deny",
          )
          .toSorted((a, b) => a.id.localeCompare(b.id))
        if (available.length === 0) return
        tool.description = [
          tool.description,
          "",
          "Available subagents:",
          ...available.map(
            (agent) =>
              `- ${agent.id}: ${agent.description ?? "This subagent should only be called when explicitly requested."}`,
          ),
        ].join("\n")
      })
    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
  }),
}
