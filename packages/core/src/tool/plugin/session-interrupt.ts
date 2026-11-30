export * as SessionInterruptTool from "./session-interrupt.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Option, Schema } from "effect"
import { Flag } from "../../flag.js"
import { Session } from "../../session.js"
import { SubagentJob } from "../../session/subagent-job.js"
import { toolFailure } from "../runtime.js"

export const Input = Schema.Struct({
  sessionID: Session.ID.annotate({ description: "The session to stop." }),
})

export const Plugin = {
  id: "opencode.tool.session-interrupt",
  effect: Effect.fn("SessionInterruptTool.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const flags = yield* Flag.Service
    // ACF: review CR-04. The verb stops a session as Stop does (CP-ocp-065 branch Stop): its run, the subagents under
    // it and their attached commands, with their results delivered and its Interlink work closed. Upstream cancelled
    // every job of the session and its children (`Job.cancelSession`, which deletes their durable records) around a
    // raw interrupt, so an owed result could be lost and nothing was closed. Background commands, scripts, images and
    // videos a session started on its own keep running, as under Stop. Every internal plugin host provides
    // SubagentJob; one without it (a fixture) gets no verb.
    const subagents = yield* Effect.serviceOption(SubagentJob.Service)

    yield* ctx.tool
      .transform((editor) => {
        if (!flags.current().full_codemode.enabled || Option.isNone(subagents)) return
        const stop = subagents.value.stop
        editor.add({
          name: "interrupt",
          description:
            "Stop a session as Stop does: its turn, the subagents it started and their attached commands. Background commands and scripts it started on their own keep running.",
          input: Input,
          output: Schema.String,
          options: { namespace: "opencode.session", codemode: true },
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* sessions.get(input.sessionID)
              // Stopping the caller or a session above it would stop this call and the caller's own work.
              let id: Session.ID | undefined = context.sessionID
              while (id) {
                if (id === input.sessionID)
                  return yield* new ToolFailure({ message: "A session can't stop itself or a session above it" })
                id = (yield* sessions.get(id)).parentID
              }
              const stopped = yield* stop(input.sessionID)
              return {
                output: stopped
                  ? `Stopped session ${input.sessionID}.`
                  : `Session ${input.sessionID} had nothing running to stop.`,
              }
            }).pipe(Effect.mapError(toolFailure(`Unable to stop session ${input.sessionID}`))),
        })
      })
      .pipe(Effect.orDie)
  }),
}
