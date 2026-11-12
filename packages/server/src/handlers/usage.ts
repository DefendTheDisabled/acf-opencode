import { App } from "@opencode/core/app"
import { Integration } from "@opencode/core/integration"
import { OpenAIUsage } from "@opencode/core/plugin/provider/openai-usage"
import { UsageLimits } from "@opencode/core/usage-limits"
import { ServiceUnavailableError } from "@opencode/protocol/errors"
import { Clock, Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { awaitPlugins, response } from "../location"

export const UsageHandler = HttpApiBuilder.group(Api, "server.usage", (handlers) =>
  Effect.gen(function* () {
    return handlers
      .handle(
        "usage.limits",
        Effect.fn("server.usage.limits")(function* () {
          // The OpenCode Console plugin registers the sign-in method that refreshes an expired credential.
          yield* awaitPlugins
          const limits = yield* UsageLimits.Service
          return yield* response(
            limits.get().pipe(
              Effect.map((info) => info ?? null),
              Effect.mapError((error) => new ServiceUnavailableError({ message: error.message, service: "opencode" })),
            ),
          )
        }),
      )
      .handle(
        "usage.subscription",
        Effect.fn("server.usage.subscription")(function* (ctx) {
          // ACF (CP-ocp-109): the OpenAI plugin registers the sign-in methods that refresh an expiring token. If it
          // isn't active yet, the read goes ahead and an ask that needs a refresh comes back unavailable.
          yield* awaitPlugins.pipe(Effect.ignore)
          const integration = yield* Integration.Service
          const app = yield* App.Metadata
          return yield* response(
            ctx.params.providerID === "openai"
              ? OpenAIUsage.read({ integration, app, refresh: ctx.query.refresh })
              : Clock.currentTimeMillis.pipe(Effect.map((now) => OpenAIUsage.empty("unsupported", now))),
          )
        }),
      )
  }),
)
