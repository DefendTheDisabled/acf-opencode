import { describe, expect, test } from "bun:test"
import { Effect, Schema, Stream } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigNormalize } from "@opencode/core/config/normalize"
import { ConfigAgentPlugin } from "@opencode/core/config/plugin/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { AgentPlugin } from "@opencode/core/plugin/agent"
import { State } from "@opencode/core/state"
import { Document, Event, Info } from "@opencode/schema/config"
import { Model } from "@opencode/schema/model"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"
import { advance } from "./lib/clock"
import { agentHost, host } from "./plugin/host"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Agent.node, Bus.node, FSUtil.node, Global.node])))
const opus = Model.Ref.parse("test/opus-5-5#xhigh")
const preferred = Model.Ref.parse("test/gpt-6.2-sol#max")
const fallback = Model.Ref.parse("test/gpt-6.1-sol#max")
const gemini = "Cannot resume this session: its Gemini model is no longer available. Start a new session."
const role = {
  system: "The current role prompt.",
  model_profiles: [
    { alias: "opus-5-5", model: "test/opus-5-5#xhigh" },
    { alias: "gpt-6.2-sol", model: "test/gpt-6.2-sol#max" },
    { alias: "gpt-6.1-sol", model: "test/gpt-6.1-sol#max" },
  ],
}

function document(agents: Record<string, unknown>, enabled = true, selected?: string) {
  const normalized = ConfigNormalize.normalize({
    experimental: { acf_role_profiles: enabled },
    ...(selected === undefined ? {} : { default_agent: selected }),
    agents,
  })
  if (normalized.type !== "normalized") throw new Error("Expected normalized configuration")
  return new Document({ type: "document", info: Schema.decodeUnknownSync(Info)(normalized.encoded) })
}

const install = Effect.fn("ResolutionTest.install")(function* (documents: Document[]) {
  const agents = yield* Agent.Service
  yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(agents) }))
  yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
    Effect.provide(Config.testLayer(documents)),
  )
  return agents
})

describe("supersession input preservation", () => {
  test("malformed or mixed records become a local refusal instead of an empty definition", () => {
    for (const entry of [
      { superseded_by: false },
      { superseded_by: "" },
      { superseded_by: " principal#opus-5-5 " },
      { unavailable: 42 },
      { unavailable: "\t\n" },
      { unavailable: " Retired " },
      { superseded_by: "principal#opus-5-5", system: "Old prompt" },
      { superseded_by: "principal#opus-5-5", unavailable: "Retired" },
    ]) {
      const result = document({ old: entry })
      expect(result.info.agents?.old).toMatchObject({
        unavailable: expect.stringContaining("Cannot resolve agent old:"),
      })
      expect(Object.hasOwn(result.info.agents?.old ?? {}, "system")).toBe(false)
    }
  })

  test("legacy syntax cannot forward a supersession field to a provider body", () => {
    for (const key of ["agent", "mode"]) {
      const result = ConfigNormalize.normalize({ [key]: { old: { superseded_by: "principal#opus-5-5" } } })
      expect(result.type).toBe("normalized")
      if (result.type !== "normalized") throw new Error("Expected normalized configuration")
      expect(result.encoded.agents).toEqual({
        old: { unavailable: "Cannot resolve agent old: superseded_by and unavailable require native agents syntax." },
      })
    }
  })
})

it.effect("a raw blank retirement refuses only its ID while real agents load and remain selectable", () =>
  Effect.gen(function* () {
    const failures: State.Failure[] = []
    const agents = yield* install([document({ principal: role, old: { unavailable: " " } })]).pipe(
      State.group((failure) => failures.push(failure)),
    )
    const selected = yield* agents.select(Agent.ID.make("old"))
    expect(selected.info).toBeUndefined()
    expect(selected.reason).toBe("Cannot resolve agent old: unavailable must be nonempty text.")
    expect(yield* agents.get(Agent.ID.make("old"))).toBeUndefined()
    expect((yield* agents.list()).map((entry) => entry.id)).not.toContain(Agent.ID.make("old"))
    const real = yield* agents.select(Agent.ID.make("principal"))
    expect(real.info?.id).toBe(Agent.ID.make("principal"))
    expect(real.info?.system).toBe(role.system)
    expect((yield* agents.resolve("principal"))?.id).toBe(Agent.ID.make("principal"))
    expect(failures).toEqual([])
  }),
)

it.effect(
  "one catalog publishes real roles only and one shared map; the pointer default is not the role first profile",
  () =>
    Effect.gen(function* () {
      const agents = yield* install([
        document(
          {
            principal: role,
            "principal-gpt": { superseded_by: "principal#gpt-6.2-sol" },
            "principal-gemini": { unavailable: gemini },
          },
          true,
          "principal-gpt",
        ),
      ])
      const selected = yield* agents.select(Agent.ID.make("principal-gpt"))
      expect(selected.id).toBe(Agent.ID.make("principal"))
      expect(selected.info?.id).toBe(selected.id)
      expect(selected.requested).toBe(Agent.ID.make("principal-gpt"))
      expect(selected.profile).toEqual({ alias: "gpt-6.2-sol", model: preferred })
      expect(selected.info?.model).toEqual(opus)
      expect(selected.info?.modelProfiles?.at(-1)?.model).toEqual(fallback)
      expect((yield* agents.select()).id).toBe(selected.id)
      expect((yield* agents.get(Agent.ID.make("principal-gpt")))?.id).toBe(selected.id)
      expect((yield* agents.resolve("principal-gpt"))?.id).toBe(selected.id)
      const listed = yield* agents.list()
      expect(listed.map((entry) => entry.id)).not.toContain(Agent.ID.make("principal-gpt"))
      expect(listed.map((entry) => entry.id)).not.toContain(Agent.ID.make("principal-gemini"))
      const snapshot = listed[0].agentResolution
      expect(snapshot?.["principal-gpt"]).toEqual({ agent: Agent.ID.make("principal"), profile: "gpt-6.2-sol" })
      expect(snapshot?.["principal-gemini"]).toEqual({ reason: gemini })
      expect(listed.every((entry) => entry.roleProfiles === true && entry.agentResolution === snapshot)).toBe(true)
    }),
)

it.effect("a bad configured pointer refuses its default without stranding explicit selection of a real role", () =>
  Effect.gen(function* () {
    const failures: State.Failure[] = []
    const agents = yield* install([
      document(
        {
          principal: role,
          stale: { superseded_by: "principal#missing" },
          chain: { superseded_by: "stale#opus-5-5" },
          cycle: { superseded_by: "cycle#opus-5-5" },
          malformed: { superseded_by: "principal#opus-5-5#extra" },
          mixed: { superseded_by: "principal#opus-5-5", permissions: [] },
          "principal-gemini": { unavailable: gemini },
        },
        true,
        "stale",
      ),
    ]).pipe(State.group((failure) => failures.push(failure)))
    expect((yield* agents.select()).info).toBeUndefined()
    expect((yield* agents.select()).reason).toContain("missing or ambiguous")
    for (const id of ["stale", "chain", "cycle", "malformed", "mixed"]) {
      const selected = yield* agents.select(Agent.ID.make(id))
      expect(selected.info).toBeUndefined()
      expect(selected.reason).toContain("Cannot resolve agent")
      expect(yield* agents.resolve(id)).toBeUndefined()
    }
    const retired = yield* agents.select(Agent.ID.make("principal-gemini"))
    expect(retired.info).toBeUndefined()
    expect(retired.reason).toBe(gemini)
    expect((yield* agents.select(Agent.ID.make("principal"))).info?.id).toBe(Agent.ID.make("principal"))
    expect(failures).toEqual([])
  }),
)

it.effect("encoded literal ID segments are not guessed as profile separators", () =>
  Effect.gen(function* () {
    const agents = yield* install([
      document({
        "role#literal": role,
        encoded: { superseded_by: "role%23literal#opus-5-5" },
        guessed: { superseded_by: "role#literal#opus-5-5" },
      }),
    ])
    expect((yield* agents.select(Agent.ID.make("encoded"))).info?.id).toBe(Agent.ID.make("role#literal"))
    expect((yield* agents.select(Agent.ID.make("guessed"))).info).toBeUndefined()
  }),
)

it.effect("the implicit native build default also consumes a declared pointer carrier", () =>
  Effect.gen(function* () {
    const agents = yield* install([document({ principal: role, build: { superseded_by: "principal#gpt-6.2-sol" } })])
    const selected = yield* agents.select()
    expect(selected.id).toBe(Agent.ID.make("principal"))
    expect(selected.requested).toBe(Agent.ID.make("build"))
    expect(selected.profile?.model).toEqual(preferred)
  }),
)

it.effect(
  "source-ordered pointers replace old definitions; partial overlays refuse, complete replacements recover",
  () =>
    Effect.gen(function* () {
      const agents = yield* install([
        document({
          principal: role,
          old: { system: "Old persona", hidden: true },
          partial: { system: "Prior" },
          complete: { system: "Prior" },
        }),
        document({
          old: { superseded_by: "principal#opus-5-5" },
          partial: { superseded_by: "principal#opus-5-5" },
          complete: { superseded_by: "principal#opus-5-5" },
        }),
        document({ partial: { hidden: false, mode: "primary" }, complete: { system: "Intentional replacement" } }),
      ])
      expect((yield* agents.get(Agent.ID.make("old")))?.system).toBe("The current role prompt.")
      expect((yield* agents.select(Agent.ID.make("partial"))).reason).toContain("partial definition")
      const complete = yield* agents.get(Agent.ID.make("complete"))
      expect(complete?.id).toBe(Agent.ID.make("complete"))
      expect(complete?.system).toBe("Intentional replacement")
      expect(complete?.hidden).toBe(false)
      expect(complete?.agentResolution?.complete).toBeUndefined()
    }),
)

it.effect("an editor writes the raw key, never redirects its mutation into the canonical role", () =>
  Effect.gen(function* () {
    const agents = yield* install([document({ principal: role, old: { superseded_by: "principal#opus-5-5" } })])
    yield* agents.transform((editor) => {
      expect(editor.get(Agent.ID.make("old"))).toBeUndefined()
      editor.update(Agent.ID.make("old"), (agent) => {
        agent.system = "Raw builder mutation"
      })
    })
    expect((yield* agents.get(Agent.ID.make("principal")))?.system).toBe("The current role prompt.")
    expect((yield* agents.get(Agent.ID.make("old")))?.id).toBe(Agent.ID.make("principal"))
    expect((yield* agents.list()).map((entry) => entry.id)).not.toContain(Agent.ID.make("old"))
  }),
)

it.effect("a raw builder cannot make a retired intermediate into a one-hop supersession target", () =>
  Effect.gen(function* () {
    const agents = yield* install([
      document({
        principal: role,
        intermediate: { superseded_by: "principal#opus-5-5" },
        outer: { superseded_by: "intermediate#opus-5-5" },
      }),
    ])
    yield* agents.transform((editor) => {
      editor.update(Agent.ID.make("intermediate"), (agent) => {
        agent.system = "A later plugin wrote this raw slot"
        agent.modelProfiles = [{ alias: "opus-5-5", model: opus }]
      })
      expect(editor.get(Agent.ID.make("intermediate"))?.system).toBe("A later plugin wrote this raw slot")
    })
    const outer = yield* agents.select(Agent.ID.make("outer"))
    expect(outer.info).toBeUndefined()
    expect(outer.reason).toBe("Cannot resolve agent outer: supersession chains and cycles are not supported.")
    expect((yield* agents.get(Agent.ID.make("intermediate")))?.id).toBe(Agent.ID.make("principal"))
    expect((yield* agents.list()).map((agent) => agent.id)).not.toContain(Agent.ID.make("intermediate"))
  }),
)

// ACF: CP-ocp-117. The old switch is ignored: a retirement declares a role feature, so role features are on and the
// retired ID resolves, even with experimental.acf_role_profiles: false.
it.effect("a retirement turns role features on even with the retired switch set to false", () =>
  Effect.gen(function* () {
    const agents = yield* install([document({ principal: role, old: { superseded_by: "principal#opus-5-5" } }, false)])
    const selected = yield* agents.select(Agent.ID.make("old"))
    expect(selected.reason).toBeUndefined()
    expect(selected.profile?.model).toEqual(opus)
    expect((yield* agents.select(Agent.ID.make("principal"))).info).toBeDefined()
    for (const entry of yield* agents.list()) expect(entry.roleProfiles).toBe(true)
  }),
)

it.effect("changing only a pointer publishes a native Agent.Updated catalog generation", () =>
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    const config = yield* Config.Test
    const bus = yield* Bus.Service
    yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(agents) }))
    let reloads = 0
    let updates = 0
    yield* ConfigAgentPlugin.Plugin.effect(
      host({
        agent: {
          ...agentHost(agents),
          reload: () => agents.reload().pipe(Effect.tap(() => Effect.sync(() => reloads++))),
        },
        event: { subscribe: () => bus.subscribe(Event.Updated) },
      }),
    )
    yield* bus.subscribe(Agent.Event.Updated).pipe(
      Stream.runForEach(() => Effect.sync(() => updates++)),
      Effect.forkScoped({ startImmediately: true }),
    )
    expect((yield* agents.select(Agent.ID.make("old"))).profile?.model).toEqual(opus)
    yield* config.setEntries([document({ principal: role, old: { superseded_by: "principal#gpt-6.2-sol" } })])
    yield* bus.publish(Event.Updated, {})
    yield* advance(() => reloads > 0 && updates > 0)
    expect((yield* agents.select(Agent.ID.make("old"))).profile?.model).toEqual(preferred)
    expect(updates).toBeGreaterThan(0)
  }).pipe(
    Effect.provide(Config.testLayer([document({ principal: role, old: { superseded_by: "principal#opus-5-5" } })])),
  ),
)
