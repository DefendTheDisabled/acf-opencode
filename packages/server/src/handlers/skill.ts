import { Skill } from "@opencode/core/skill"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { awaitPlugins, response } from "../location"

export const SkillHandler = HttpApiBuilder.group(Api, "server.skill", (handlers) =>
  handlers.handle("skill.list", () =>
    Effect.gen(function* () {
      // ACF: configured skills are registered by plugin activation; wait as agent.list does.
      yield* awaitPlugins
      return yield* response(Skill.Service.use((skill) => skill.list()))
    }),
  ),
)
