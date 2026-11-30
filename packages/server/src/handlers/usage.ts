import { App } from "@opencode/core/app"
import { Integration } from "@opencode/core/integration"
import { OpenAIUsage } from "@opencode/core/plugin/provider/openai-usage"
import { UsageLimits } from "@opencode/core/usage-limits"
import { ServiceUnavailableError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { awaitPlugins, response } from "../location"

export const UsageHandler = HttpApiBuilder.group(Api, "server.usage", (handlers) =>
  Effect.gen(function* () {
    return handlers
      .handle(
        "usage.limits",
        Effect.fn("server.usage.limits")(function* () {
          // ACF: kept at v2.4.3 for parity. The OpenCode Console plugin registers the sign-in method that refreshes
          // an expired credential.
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
          if (ctx.params.providerID !== "openai")
            return yield* response(Effect.succeed(OpenAIUsage.empty("unsupported")))
          const integration = yield* Integration.Service
          const app = yield* App.Service
          // ACF (CP-ocp-109): the OpenAI plugin registers the methods that refresh an expiring token, so an ask first
          // waits for plugins, inside its deadline. A cache-only read waits for nothing.
          return yield* response(
            OpenAIUsage.read({ integration, app, refresh: ctx.query.refresh, ready: awaitPlugins.pipe(Effect.ignore) }),
          )
        }),
      )
  }),
)
