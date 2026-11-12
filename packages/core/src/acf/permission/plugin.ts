export * as AcfPermission from "./plugin.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { Entry } from "@opencode/schema/config"
import { Tool } from "@opencode/schema/tool"
import { Effect, Schema } from "effect"
import { Config } from "../../config.js"
import { ConfigEntryObserver } from "../../config/plugin/entry-observer.js"
import { Permission } from "../../permission.js"
import { PluginHooks } from "../../plugin/hooks.js"
import { AcfPermissionState } from "./state.js"
import { AcfPermissionText } from "./text.js"

export const Input = Schema.Struct({
  request_id: Schema.String.annotate({ description: AcfPermissionText.field.request_id }),
  reason: Schema.String.annotate({ description: AcfPermissionText.field.reason }),
})

export const Plugin = define({
  id: "acf.permission",
  effect: Effect.fn("AcfPermission.Plugin")(function* (ctx) {
    const config = yield* Config.Service
    const hooks = yield* PluginHooks.Service
    const state = AcfPermissionState.make()
    const availability = { enabled: false }
    const reload = Effect.gen(function* () {
      const enabled = settings(yield* config.entries()).timeout !== undefined
      if (availability.enabled === enabled) return
      availability.enabled = enabled
      yield* ctx.tool.reload()
    })
    const loaded = yield* ConfigEntryObserver.observe(config, ctx.event, reload)
    availability.enabled = settings(loaded.entries).timeout !== undefined

    yield* hooks.register("permission", "grant", (event) =>
      Effect.sync(() => {
        if (state.consume(event.input, event.rules)) event.effect = "allow"
      }),
    )
    yield* hooks.register("permission", "declined", (event) =>
      Effect.sync(() => {
        if (!settings(loaded.entries).continued) return
        event.continue = true
        if (event.reason === "permission") event.message = AcfPermissionText.rejected
      }),
    )
    yield* hooks.register("permission", "wait", (event) =>
      Effect.sync(() => {
        const original = event.wait
        const entry = state.bind(event)
        if (entry !== undefined) {
          event.observe((outcome) => state.settle(entry, event, outcome))
          event.interrupt = event.withdraw.pipe(
            Effect.asVoid,
            Effect.catchCause((cause) => Effect.logError("Permission petition withdrawal failed", cause)),
          )
          return
        }
        const minutes = settings(loaded.entries).timeout
        if (minutes === undefined) return
        event.wait = original.pipe(
          Effect.timeoutOrElse({
            duration: minutes * 60_000,
            orElse: () =>
              event
                .expire(() => {
                  state.remember(event.request)
                  return AcfPermissionText.noReply(event.request, minutes, event.rules)
                })
                .pipe(
                  Effect.catchCause((cause) => Effect.logError("Permission expiry publication failed", cause)),
                  // A losing timer waits for the already claimed reply; a winner reads its own NoReply error.
                  Effect.andThen(original),
                ),
          }),
        )
      }),
    )

    const cleanup = (entry: AcfPermissionState.Entry) =>
      Effect.gen(function* () {
        if (entry.status !== "pending") return
        const raised = entry.raised
        if (raised?.claimed()) return
        if (raised !== undefined)
          yield* raised.withdraw.pipe(
            Effect.catchCause((cause) => Effect.logError("Permission petition cleanup failed", cause)),
          )
        if (!raised?.claimed()) state.restore(entry)
      })

    yield* ctx.tool.transform((editor) => {
      if (settings(loaded.entries).timeout === undefined) return
      editor.add({
        name: "request_access",
        options: { codemode: false },
        description: AcfPermissionText.description,
        input: Input,
        output: Schema.String,
        execute: (input, context) =>
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const source: Permission.Source = { type: "tool", messageID: context.messageID, id: context.id }
              const claimed = state.claim(input.request_id, context.sessionID, source)
              if (claimed.type !== "ready")
                return yield* new Tool.Error({
                  message:
                    claimed.type === "missing"
                      ? AcfPermissionText.missing(input.request_id)
                      : claimed.type === "pending"
                        ? AcfPermissionText.pending(input.request_id)
                        : AcfPermissionText.declined(input.request_id),
                })
              const entry = claimed.entry
              return yield* restore(
                Effect.gen(function* () {
                  yield* ctx.permission.assert({
                    sessionID: context.sessionID,
                    agent: context.agent,
                    action: entry.request.action,
                    resources: entry.request.resources,
                    save: entry.request.save,
                    source,
                    metadata: {
                      ...entry.request.metadata,
                      petition: {
                        reason: input.reason,
                        originalRequestID: entry.request.id,
                        ...(entry.request.source === undefined ? {} : { originalSource: entry.request.source }),
                      },
                    },
                  })
                  if (entry.decision === undefined) state.allowed(entry)
                  const text =
                    entry.decision === "once"
                      ? AcfPermissionText.once
                      : entry.decision === "session"
                        ? AcfPermissionText.session
                        : entry.decision === "always"
                          ? AcfPermissionText.always
                          : AcfPermissionText.allowed(entry.request)
                  return {
                    output: text,
                    content: text,
                    metadata: { title: entry.decision === "allowed" ? "Already allowed" : "Access approved" },
                  }
                }),
              ).pipe(Effect.ensuring(cleanup(entry)))
            }),
          ),
      })
    })
  }),
})

function settings(entries: ReadonlyArray<Entry>) {
  const result: { timeout?: number; continued: boolean } = { continued: false }
  // Keep v1's per-key layering: unrelated project experimental keys must not erase a configured timeout.
  for (const entry of entries) {
    if (entry.type !== "document") continue
    const experimental = entry.info.experimental
    if (experimental?.permission_timeout !== undefined) result.timeout = experimental.permission_timeout
    if (experimental?.continue_loop_on_deny !== undefined) result.continued = experimental.continue_loop_on_deny
  }
  return result
}
