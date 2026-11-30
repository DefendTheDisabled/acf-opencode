import { Agent } from "@opencode/core/agent"
import { ProfileAgent } from "@opencode/core/acf/profiles/agent"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { awaitPlugins, response } from "../location"
import { AgentNotFoundError } from "@opencode/protocol/errors"

// ACF: both reads wait for the Location's plugins (location.ts awaitPlugins; kept at v2.4.3 for parity), so a cold
// first read lists configured agents and a retired agent's refusal text instead of an empty list or a bare not-found.
export const AgentHandler = HttpApiBuilder.group(Api, "server.agent", (handlers) =>
  handlers
    .handle("agent.list", () =>
      Effect.gen(function* () {
        yield* awaitPlugins
        return yield* response(Agent.Service.use((agent) => agent.list()))
      }),
    )
    .handle(
      "agent.get",
      Effect.fn(function* (ctx) {
        // ACF: V2-72 F-2, before the first lookup.
        yield* awaitPlugins
        const agents = yield* Agent.Service
        const agent = yield* agents.get(ctx.params.agentID)
        if (!agent) {
          const selected = yield* agents
            .select(ctx.params.agentID)
            .pipe(
              Effect.catchDefect((error) =>
                error instanceof ProfileAgent.ConfigurationError ? Effect.succeed(undefined) : Effect.die(error),
              ),
            )
          return yield* new AgentNotFoundError({
            agentID: ctx.params.agentID,
            message: selected?.reason ?? `Agent not found: ${ctx.params.agentID}`,
          })
        }
        return yield* response(Effect.succeed(agent))
      }),
    ),
)
