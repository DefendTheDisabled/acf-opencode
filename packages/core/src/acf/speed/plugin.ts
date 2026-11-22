export * as AcfSpeed from "./plugin.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { SessionRequest } from "@opencode/plugin/effect/session"
import type { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { Config } from "../../config.js"

// OpenAI documents Fast (priority) for each of these models. The TUI's acf/speed.tsx keeps the same list.
export const defaults = ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6-astra"]

export const Plugin = define({
  id: "acf.speed",
  effect: Effect.fn("AcfSpeed.Plugin")(function* (ctx) {
    const config = yield* Config.Service
    // Parentage is immutable; metadata is not. Cache only successful ancestry, never the switch.
    const roots = new Map<Session.ID, Session.ID>()
    const root = (sessionID: Session.ID): Effect.Effect<Session.ID, unknown> =>
      Effect.gen(function* () {
        const cached = roots.get(sessionID)
        if (cached) return cached
        const session = yield* ctx.session.get({ sessionID })
        const id = session.parentID ? yield* root(session.parentID) : sessionID
        roots.set(sessionID, id)
        return id
      })
    const hook = (event: SessionRequest) =>
      Effect.gen(function* () {
        const models =
          (yield* config.entries())
            .flatMap((entry) =>
              entry.type === "document" && entry.info.experimental?.fast_models !== undefined
                ? [entry.info.experimental.fast_models]
                : [],
            )
            .at(-1) ?? defaults
        if (!models.includes(event.model.id)) return
        const session = yield* ctx.session.get({ sessionID: yield* root(event.sessionID) })
        if (session.metadata?.acf_speed === "fast") event.options.serviceTier = "priority"
      }).pipe(
        Effect.catchCause((cause) => {
          roots.delete(event.sessionID)
          return Effect.logWarning("Fast setting unavailable; request unchanged", cause)
        }),
      )
    for (const kind of ["context", "compaction", "generate", "title"] as const)
      yield* ctx.session.hook(kind, hook, { providerID: "openai" })
    yield* ctx.session.hook("fork", (event) =>
      Effect.gen(function* () {
        const id = yield* root(event.parentID)
        const source = yield* ctx.session.get({ sessionID: id })
        const fork = yield* ctx.session.get({ sessionID: event.sessionID })
        const speed = source.metadata?.acf_speed === "fast" ? "fast" : undefined
        if (fork.metadata?.acf_speed === speed) return
        const metadata = { ...fork.metadata }
        if (speed) metadata.acf_speed = speed
        else delete metadata.acf_speed
        yield* ctx.session.update({ sessionID: event.sessionID, metadata })
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("Fork kept its copied Fast setting", cause))),
    )
  }),
})
