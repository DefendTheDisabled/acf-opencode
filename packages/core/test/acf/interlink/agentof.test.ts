import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { Agent } from "@opencode/core/agent"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { Plugin } from "@opencode/core/plugin/service"
import { Session } from "@opencode/core/session"
import { configuration, enabled, location, party, withDir } from "./harness"

describe("Interlink stored-agent identity", () => {
  // Ported from the auditor's zz-audit-agentof probe, whose exact12ad control returned these raw IDs.
  for (const flag of [undefined, false])
    enabled.live(`warm missing and disabled IDs stay raw with role profiles ${String(flag)}`, () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, {
            ...configuration,
            ...(flag === undefined ? {} : { experimental: { acf_role_profiles: flag } }),
            agents: { ...configuration.agents, gone: { disabled: true } },
          })
          const warm = yield* party(where, "principal")
          expect(
            yield* Plugin.Service.use((plugins) => Effect.succeed(plugins.contextInventory?.().complete)).pipe(
              Effect.provide(warm.scoped),
            ),
          ).toBe(true)
          const sessions = yield* Session.Service
          const link = yield* AcfInterlink.Service
          const ghost = yield* sessions.create({ location: where, agent: Agent.ID.make("ghost") })
          const gone = yield* sessions.create({ location: where, agent: Agent.ID.make("gone") })
          const real = yield* sessions.create({ location: where, agent: Agent.ID.make("principal") })
          expect({
            ghost: yield* link.agentOf(ghost),
            gone: yield* link.agentOf(gone),
            real: yield* link.agentOf(real),
          }).toEqual({ ghost: Agent.ID.make("ghost"), gone: Agent.ID.make("gone"), real: Agent.ID.make("principal") })
        }),
      ),
    )

  enabled.live("only a successful declared pointer canonicalizes; unavailable and broken IDs remain raw", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, {
          ...configuration,
          experimental: { acf_role_profiles: true },
          agents: {
            ...configuration.agents,
            principal: { ...configuration.agents.principal, model_profiles: [{ alias: "one", model: "test/parent" }] },
            old: { superseded_by: "principal#one" },
            broken: { superseded_by: "principal#missing" },
            gemini: {
              unavailable: "Cannot resume this session: its Gemini model is no longer available. Start a new session.",
            },
            gone: { disabled: true },
          },
        })
        yield* party(where, "principal")
        const sessions = yield* Session.Service
        const link = yield* AcfInterlink.Service
        for (const id of ["old", "broken", "gemini", "gone", "ghost"]) {
          const stored = yield* sessions.create({ location: where, agent: Agent.ID.make(id) })
          expect(yield* link.agentOf(stored)).toBe(Agent.ID.make(id === "old" ? "principal" : id))
          expect((yield* sessions.get(stored.id)).agent).toBe(Agent.ID.make(id))
        }
      }),
    ),
  )

  enabled.live("only an unset agent uses the native project default; an empty stored ID never authorizes it", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, { ...configuration, default_agent: "principal" })
        const sessions = yield* Session.Service
        const link = yield* AcfInterlink.Service
        const unset = yield* sessions.create({ location: where })
        const empty = yield* sessions.create({ location: where, agent: Agent.ID.make("") })
        expect(yield* link.agentOf(empty)).toBeUndefined()
        yield* party(where, "principal")
        expect(unset.agent).toBeUndefined()
        expect(yield* link.agentOf(unset)).toBe(Agent.ID.make("principal"))
        expect(yield* link.agentOf(empty)).toBeUndefined()
        expect((yield* sessions.get(unset.id)).agent).toBeUndefined()
      }),
    ),
  )

  enabled.live("an incompatible generation preserves stored IDs and makes an unset default a clear refusal", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, { ...configuration, default_agent: "principal" })
        const warm = yield* party(where, "principal")
        const agents = yield* Agent.Service.pipe(Effect.provide(warm.scoped))
        yield* agents.transform((editor) =>
          Agent.profiles(editor, {
            enabled: true,
            lost: [{ agent: "principal", field: "system", reason: "lost fixture source" }],
          }),
        )
        const sessions = yield* Session.Service
        const link = yield* AcfInterlink.Service
        const ghost = yield* sessions.create({ location: where, agent: Agent.ID.make("ghost") })
        expect(yield* link.agentOf(warm.session)).toBe(Agent.ID.make("principal"))
        expect(yield* link.agentOf(ghost)).toBe(Agent.ID.make("ghost"))
        const unset = yield* sessions.create({ location: where })
        const refused = yield* link.agentOf(unset).pipe(Effect.flip)
        expect(refused).toBeInstanceOf(AcfInterlink.Refused)
        expect(refused.message).toContain("Role/model profile configuration refused")
        expect(refused.message).toContain("lost fixture source")
      }),
    ),
  )
})
