import { expect } from "bun:test"
import { Context, Effect, Layer, Scope } from "effect"
import { Agent } from "@opencode/core/agent"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Session } from "@opencode/core/session"
import { SessionContext } from "@opencode/core/session/context"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStore } from "@opencode/core/session/store"
import { Snapshot } from "@opencode/core/snapshot"
import { ToolOutput } from "@opencode/core/tool-output"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { handlerLayer } from "../../ai/test/lib/http"
import { frames, model, outputs } from "./fixture/cache-hold"
import { makePluginRunnerTestLayer } from "./plugin/fixture"
import { testEffect } from "./lib/effect"

const old = Agent.ID.make("principal-old")
const role = Agent.ID.make("principal")
const other = Agent.ID.make("other")
const a = model()
const b = model("plugin", "preferred")
const gemini = "Cannot resume this session: its Gemini model is no longer available. Start a new session."
const state = () => ({
  refusing: false,
  wire: [] as Array<{ model: string; system?: Array<{ text?: string }> }>,
  facts: [] as Array<{ agent: Agent.ID; model: Model.Ref }>,
  first: undefined as Effect.Effect<void> | undefined,
  beforeAvailable: undefined as Effect.Effect<void> | undefined,
  unstable: false,
  reads: 0,
})
class Run extends Context.Service<Run, ReturnType<typeof state>>()("test/agent-transition") {}
const layer = Layer.unwrap(
  Effect.sync(() => {
    const run = state()
    return makePluginRunnerTestLayer([
      LayerNodePlatform.httpClient.replace(
        handlerLayer((input) =>
          Effect.gen(function* () {
            run.wire.push(JSON.parse(input.text))
            const first = run.first
            run.first = undefined
            if (first) {
              yield* first
              return input.respond(
                JSON.stringify({ type: "error", error: { type: "api_error", message: "retryfixture" } }),
                {
                  status: 500,
                  headers: { "content-type": "application/json" },
                },
              )
            }
            return input.respond(frames("end_turn", { input_tokens: 20, output_tokens: 1 }), {
              headers: { "content-type": "text/event-stream" },
            })
          }),
        ),
      ),
      Snapshot.node.replace(Snapshot.noopLayer),
      ToolOutput.node.replace(outputs),
      Agent.node.replace(
        Agent.node.mapLayer((base) =>
          Layer.effect(
            Agent.Service,
            Effect.map(Agent.Service, (agents) => ({
              ...agents,
              select: (id: Agent.ID | undefined) =>
                agents.select(id).pipe(
                  Effect.map((selected) => {
                    if (!run.unstable || id !== old || !selected.info) return selected
                    run.reads++
                    if (run.reads > 4) throw new Error("Unbounded primary reselection")
                    return {
                      ...selected,
                      info: { ...selected.info, agentResolution: { ...selected.info.agentResolution } },
                    }
                  }),
                ),
            })),
          ).pipe(Layer.provide(base)),
        ),
      ),
      Model.node.replace(
        Layer.mock(Model.Service, {
          available: () =>
            Effect.gen(function* () {
              const before = run.beforeAvailable
              run.beforeAvailable = undefined
              if (before) yield* before
              return [Model.Info.default(a.ref.providerID, a.ref.id), Model.Info.default(b.ref.providerID, b.ref.id)]
            }),
          default: () => Effect.succeed(Model.Info.default(a.ref.providerID, a.ref.id)),
        }),
      ),
      SessionRunnerModel.node.replace(
        SessionRunnerModel.node.mapLayer((base) =>
          Layer.effect(
            SessionRunnerModel.Service,
            Effect.map(SessionRunnerModel.Service, (models) => ({
              // Upstream's tool policy reads the real selection; only the provider transport is faked.
              ...models,
              resolve: (session) =>
                Effect.succeed({
                  ...(session.model?.id === b.ref.id ? b : a),
                  notices: run.refusing ? { default: "refuse" } : { requestOnly: "allow" },
                }),
            })),
          ).pipe(Layer.provide(base)),
        ),
      ),
    ]).pipe(Layer.provideMerge(Layer.succeed(Run, run)))
  }),
)
const it = testEffect(layer)
const migration = Agent.Service.use((agents) =>
  agents.transform((editor) => {
    Agent.profiles(editor, { enabled: true, resolutions: { [old]: { superseded_by: "principal#preferred" } } })
  }),
)
const setup = Effect.fn("TransitionTest.setup")(function* (stored: Model.Ref | null = a.ref, retired = false) {
  const agents = yield* Agent.Service
  yield* agents.transform((editor) => {
    Agent.profiles(editor, { enabled: true, ...(retired ? { resolutions: { [old]: { unavailable: gemini } } } : {}) })
    editor.update(old, (entry) => {
      entry.mode = "primary"
      entry.system = "LEGACY PROMPT"
    })
    editor.update(role, (entry) => {
      entry.mode = "primary"
      entry.system = "CURRENT ROLE PROMPT"
      entry.model = a.ref
      entry.modelProfiles = [
        { alias: "first", model: a.ref },
        { alias: "preferred", model: b.ref },
      ]
    })
    editor.update(other, (entry) => {
      entry.mode = "primary"
      entry.system = "EXPLICIT OTHER PROMPT"
      entry.model = b.ref
    })
  })
  const location = yield* Location.Service
  const sessions = yield* Session.Service
  const session = yield* sessions.create({
    agent: old,
    ...(stored ? { model: stored } : {}),
    location: Location.Ref.make({ directory: location.directory, workspaceID: location.workspaceID }),
  })
  const run = yield* Run
  yield* (yield* PluginHooks.Service).register("session", "context", (event) =>
    Effect.gen(function* () {
      expect((yield* agents.get(event.agent))?.id).toBe(event.agent)
      run.facts.push({ agent: event.agent, model: event.model })
    }),
  )
  return { session, sessions, agents, run }
})
const switches = (id: Session.ID) =>
  SessionStore.Service.use((store) => store.context(id)).pipe(
    Effect.map((rows) => rows.filter((row) => row.type === "agent-switched" || row.type === "model-switched")),
  )
const send = Effect.fn("TransitionTest.send")(function* (id: Session.ID) {
  yield* (yield* Session.Service).prompt({ sessionID: id, text: "Native transition fixture.", resume: false })
  yield* (yield* SessionRunner.Service).drain({ sessionID: id })
})

it.live("pure projection retains the stored full ref and never commits a selection", () =>
  Effect.gen(function* () {
    const stored = { ...a.ref, variant: Model.VariantID.make("saved-effort") }
    const f = yield* setup(stored)
    yield* migration
    const context = yield* SessionContext.Service
    for (const _ of [0, 1]) {
      const selected = yield* context.select(f.session.id)
      expect(selected.agent.id).toBe(role)
      expect(selected.session.model).toEqual(stored)
      expect(selected.transition).toEqual({ agent: old, model: stored })
    }
    expect((yield* f.sessions.get(f.session.id))?.agent).toBe(old)
    expect(yield* switches(f.session.id)).toEqual([])
  }),
)

it.live("absent model uses the pointer rather than role first, in one ordinary pre-instruction transition", () =>
  Effect.gen(function* () {
    const f = yield* setup(null)
    yield* migration
    yield* send(f.session.id)
    expect(yield* switches(f.session.id)).toMatchObject([
      { type: "agent-switched", agent: role },
      { type: "model-switched", model: b.ref },
    ])
    expect(f.run.wire.map((body) => body.model)).toEqual([b.ref.id])
    expect(f.run.facts).toEqual([{ agent: role, model: b.ref }])
    yield* send(f.session.id)
    expect(yield* switches(f.session.id)).toHaveLength(2)
  }),
)

for (const refusing of [false, true])
  it.live(`a ${refusing ? "refused reused" : "write-allowed"} retry respects CP075 and canonical request facts`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const scope = yield* Scope.Scope
      f.run.first = migration.pipe(
        Effect.provideService(Agent.Service, f.agents),
        Effect.provideService(Scope.Scope, scope),
        Effect.andThen(
          Effect.sync(() => {
            f.run.refusing = refusing
          }),
        ),
      )
      yield* send(f.session.id)
      expect(f.run.wire.map((body) => body.model)).toEqual([a.ref.id, a.ref.id])
      expect(f.run.facts.map((fact) => fact.agent)).toEqual([old, role])
      expect(f.run.facts[1]?.model).toEqual(a.ref)
      expect((f.run.wire[1]?.system ?? []).map((part) => part.text ?? "").join("\n")).toContain("CURRENT ROLE PROMPT")
      expect(yield* switches(f.session.id)).toMatchObject(refusing ? [] : [{ type: "agent-switched", agent: role }])
      expect((yield* f.sessions.get(f.session.id))?.agent).toBe(refusing ? old : role)
      const history = yield* (yield* SessionStore.Service).context(f.session.id)
      // Native retries update the still-unaccepted assistant header for the new request, not old completed turns.
      expect(history.find((row) => row.type === "assistant")).toMatchObject({ agent: role })
      f.run.refusing = false
      yield* send(f.session.id)
      yield* send(f.session.id)
      expect(yield* switches(f.session.id)).toMatchObject([{ type: "agent-switched", agent: role }])
      expect((yield* f.sessions.get(f.session.id))?.agent).toBe(role)
    }),
  )

it.live("a concurrent explicit selector wins the stale batch", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* migration
    f.run.beforeAvailable = f.sessions
      .switchAgent({ sessionID: f.session.id, agent: other })
      .pipe(Effect.andThen(f.sessions.switchModel({ sessionID: f.session.id, model: b.ref })), Effect.orDie)
    yield* send(f.session.id)
    expect(f.run.facts.at(-1)?.agent).toBe(other)
    expect(f.run.wire.map((body) => body.model)).toEqual([b.ref.id])
    expect(yield* switches(f.session.id)).toMatchObject([
      { type: "agent-switched", agent: other },
      { type: "model-switched", model: b.ref },
    ])
  }),
)

it.live("persistent same-generation mismatch re-selects only once and still requests the readable role", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* migration
    f.run.unstable = true
    yield* send(f.session.id)
    expect(f.run.reads).toBe(4)
    expect(yield* switches(f.session.id)).toEqual([])
    expect(f.run.facts.at(-1)?.agent).toBe(role)
    expect(f.run.wire).toHaveLength(1)
  }),
)

it.live("Gemini reason reaches the native context error without any transition writes", () =>
  Effect.gen(function* () {
    const f = yield* setup(null, true)
    const error = yield* (yield* SessionContext.Service).select(f.session.id).pipe(Effect.flip)
    expect(error.message).toBe(gemini)
    expect(yield* switches(f.session.id)).toEqual([])
    expect((yield* f.sessions.get(f.session.id))?.agent).toBe(old)
  }),
)

it.live("unavailable Google refuses before agent or model selection writes", () =>
  Effect.gen(function* () {
    const stored = Model.Ref.parse("google/retired-gemini#saved")
    const f = yield* setup(stored)
    yield* migration
    const error = yield* send(f.session.id).pipe(Effect.flip)
    expect(error.message).toBe("Model unavailable: google/retired-gemini")
    expect(yield* switches(f.session.id)).toEqual([])
    expect(f.run.facts).toEqual([])
    expect(f.run.wire).toEqual([])
    expect(yield* f.sessions.get(f.session.id)).toMatchObject({ agent: old, model: stored })
  }),
)

it.live("ordinary transition does not repaint an earlier completed assistant header", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* send(f.session.id)
    const before = (yield* (yield* SessionStore.Service).context(f.session.id)).find((row) => row.type === "assistant")
    expect(before).toMatchObject({ agent: old })
    yield* migration
    yield* send(f.session.id)
    const history = yield* (yield* SessionStore.Service).context(f.session.id)
    expect(history.find((row) => row.id === before?.id)).toEqual(before)
    expect(history.filter((row) => row.type === "assistant").at(-1)).toMatchObject({ agent: role })
  }),
)
