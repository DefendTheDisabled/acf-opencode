// ACF: CP-ocp-116. The provider and agent axes, settings parity with today's production block, the per-provider
// circuit and the hold log lines, through the real settings parser, real agent selection and the hold scheduler.
import { describe, expect } from "bun:test"
import { LanguageModel } from "@opencode/ai"
import { LLMClient, type HttpMiddleware } from "@opencode/ai/route"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { CacheHoldSettings } from "@opencode/core/acf/cache-hold/settings"
import { Agent as AgentService } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { ConfigNormalize } from "@opencode/core/config/normalize"
import { ConfigAgentPlugin } from "@opencode/core/config/plugin/agent"
import { Job } from "@opencode/core/job"
import type { ModelResolver } from "@opencode/core/model-resolver"
import { AgentPlugin } from "@opencode/core/plugin/agent"
import { Session } from "@opencode/core/session"
import { Agent } from "@opencode/schema/agent"
import { Document, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { Deferred, Effect, Layer, Schema, Scope } from "effect"
import { HttpClientRequest } from "effect/http"
import { TestClock, TestConsole } from "effect/testing"
import { handlerLayer, runtimeLayer } from "../../ai/test/lib/http"
import {
  body,
  catalog,
  catalogLayer,
  enroll,
  frames,
  holds,
  info,
  measured,
  model,
  observation,
  setup,
} from "./fixture/cache-hold"
import { testEffect } from "./lib/effect"
import { agentHost, host } from "./plugin/host"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(Layer.effect(Job.Service, Job.make).pipe(Layer.provideMerge(PluginTestLayer)))
const document = (value: unknown) =>
  new Document({
    type: "document",
    info: new Info({ experimental: Schema.decodeUnknownSync(ConfigExperimental.Info)({ cache_hold: value }) }),
  })
const resolve = (value: unknown) => CacheHoldSettings.resolve([document(value)])
/** Today's production block, literally. */
const production = { enabled: true, interval_seconds: 3000, max_holds: 3 }
const full = { cache_read_input_tokens: 120, cache_creation_input_tokens: 0, output_tokens: 0 }
const cold = { cache_read_input_tokens: 0, cache_creation_input_tokens: 120, output_tokens: 1 }
const keepalive = "keepalive session cache"

type Current = Effect.Success<typeof setup>
type Logged = { readonly level: string; readonly fields: Record<string, unknown> }
/** The hold service's structured log lines: the line's prefix (level) and its fields. */
const logged = Effect.gen(function* () {
  const lines: ReadonlyArray<unknown> = yield* TestConsole.logLines
  const out: Logged[] = []
  for (let index = 1; index + 1 < lines.length; index++) {
    const fields = lines[index + 1]
    if (lines[index] === "prompt-cache-hold" && typeof fields === "object" && fields !== null)
      out.push({ level: String(lines[index - 1]), fields: fields as Record<string, unknown> })
  }
  return out
})
const events = (name: string) => logged.pipe(Effect.map((lines) => lines.filter((line) => line.fields.event === name)))
// A hold's outcome follows its upstream response through the stream drain, which is not driven by the test clock.
const until = (predicate: Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    for (const _ of Array.from({ length: 100 })) {
      if (yield* predicate) return true
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)))
      yield* TestClock.adjust(0)
    }
    return false
  })
const count = (name: string, n: number) => until(events(name).pipe(Effect.map((lines) => lines.length >= n)))
const child = (jobs: Job.Interface, id: string, parent: Session.ID) =>
  jobs.start({
    id,
    type: "subagent",
    run: Effect.never,
    recovery: {
      kind: "subagent",
      parentSessionID: parent,
      childSessionID: Session.ID.make(`ses_${id}`),
      agent: "partner",
      description: id,
    },
  })
/** One original request through the real request path, accepted with its measured usage. */
const capture = (
  current: Current,
  service: CacheHold.Interface,
  selected: ModelResolver.Resolved,
  target: Session.Info,
  http: ReturnType<Current["response"]>,
) =>
  Effect.gen(function* () {
    const attempt = yield* service.acquire(target.id)
    if (!attempt) return false
    const prepared = yield* current.prepare(attempt, selected, target)
    const result = yield* LLMClient.generate(prepared.request, prepared.options).pipe(Effect.provide(http))
    return yield* attempt.accept(true, result.usage)
  })
/** An upstream that answers originals with a full read and lets each test decide a ping's answer. */
const upstream = (answer: (model: string) => Effect.Effect<Record<string, number>> = () => Effect.succeed(full)) => {
  const sent: string[] = []
  const http = handlerLayer((input) =>
    Effect.gen(function* () {
      sent.push(input.text)
      const parsed: { model: string; messages: unknown[] } = JSON.parse(input.text)
      const ping = JSON.stringify(parsed.messages.at(-1)).includes(keepalive)
      const usage = ping ? yield* answer(parsed.model) : full
      return input.respond(frames("end_turn", usage), { headers: { "content-type": "text/event-stream" } })
    }),
  )
  return { sent, layer: Layer.fresh(runtimeLayer(http).pipe(Layer.provideMerge(http))) }
}

describe("provider axis (CP-ocp-116 §3.5)", () => {
  const anthropic = ["anthropic", "anthropic-messages"] as const
  const bedrock = ["amazon-bedrock", "bedrock-converse"] as const
  const vertex = ["google-vertex-anthropic", "anthropic-messages"] as const
  const openrouter = ["openrouter", "openrouter-chat"] as const
  for (const cell of [
    { block: { enabled: true }, at: anthropic, interval: 3_000_000 },
    { block: { enabled: true }, at: ["anthropic", "bedrock-converse"] as const, interval: undefined },
    { block: { enabled: true }, at: vertex, interval: undefined },
    { block: { enabled: true }, at: bedrock, interval: undefined },
    { block: { enabled: true }, at: ["openai", "openai-responses"] as const, interval: undefined },
    { block: { enabled: true, providers: { anthropic: {} } }, at: anthropic, interval: 3_000_000 },
    { block: { enabled: true, providers: { anthropic: { interval_seconds: 240 } } }, at: anthropic, interval: 240_000 },
    { block: { enabled: true, providers: { "google-vertex-anthropic": {} } }, at: vertex, interval: undefined },
    {
      block: { enabled: true, providers: { "google-vertex-anthropic": { interval_seconds: 240 } } },
      at: vertex,
      interval: undefined,
    },
    { block: { enabled: true, providers: { "amazon-bedrock": {} } }, at: bedrock, interval: undefined },
    {
      block: { enabled: true, providers: { "google-vertex-anthropic": { enabled: true } } },
      at: vertex,
      interval: 3_000_000,
    },
    { block: { enabled: true, providers: { "amazon-bedrock": { enabled: true } } }, at: bedrock, interval: 3_000_000 },
    {
      block: { enabled: true, providers: { openrouter: { enabled: true, interval_seconds: 1800 } } },
      at: openrouter,
      interval: 1_800_000,
    },
    // A format without a table row is not held, and enabling it is no warning.
    {
      block: { enabled: true, providers: { openai: { enabled: true } } },
      at: ["openai", "openai-responses"] as const,
      interval: undefined,
    },
    {
      block: { enabled: true, providers: { openai: { enabled: true } } },
      at: ["openai", "openai-chat"] as const,
      interval: undefined,
    },
    { block: { enabled: true, providers: { anthropic: { enabled: false } } }, at: anthropic, interval: undefined },
    {
      block: { enabled: true, providers: { "not-configured": { enabled: true } } },
      at: anthropic,
      interval: 3_000_000,
    },
    {
      block: { enabled: true, providers: { anthropic: { enabled: "yes" } } },
      at: anthropic,
      interval: undefined,
      warnings: ["providers.anthropic"],
    },
    {
      block: { enabled: true, providers: { anthropic: { interval_seconds: 0 } } },
      at: anthropic,
      interval: undefined,
      warnings: ["providers.anthropic"],
    },
    {
      block: { enabled: true, providers: { anthropic: { interval_seconds: 21_601 } } },
      at: anthropic,
      interval: undefined,
      warnings: ["providers.anthropic"],
    },
    {
      block: { enabled: true, providers: { anthropic: null, openrouter: { enabled: true } } },
      at: openrouter,
      interval: 3_000_000,
      warnings: ["providers.anthropic"],
    },
    // An invalid container is ignored with one warning; the default stays.
    { block: { enabled: true, providers: [] }, at: anthropic, interval: 3_000_000, warnings: ["providers"] },
    { block: { enabled: true, providers: "anthropic" }, at: anthropic, interval: 3_000_000, warnings: ["providers"] },
  ])
    it.effect(`${JSON.stringify(cell.block)} at ${cell.at.join("/")}`, () =>
      Effect.sync(() => {
        const settings = resolve(cell.block)
        expect(settings.invalid).toBe(false)
        expect(CacheHoldSettings.provider(settings.policy, cell.at[0], cell.at[1])).toBe(cell.interval)
        expect(settings.warnings).toEqual(cell.warnings ?? [])
      }),
    )

  it.effect("an invalid global block turns everything off, a provider enabled and an agent set to true included", () =>
    Effect.sync(() => {
      const settings = resolve({ enabled: true, max_holds: 0, providers: { "amazon-bedrock": { enabled: true } } })
      expect(settings.invalid).toBe(true)
      expect(settings.policy).toMatchObject({ enabled: false, valid: false, providers: {} })
      expect(settings.warnings).toEqual([])
      expect(CacheHoldSettings.holds(settings.policy, true)).toBe(false)
      expect(CacheHoldSettings.holds(settings.policy, undefined)).toBe(false)
    }),
  )

  it.effect("the provider normalizer admits the block unchanged", () =>
    Effect.sync(() => {
      const value = { enabled: true, providers: { anthropic: { interval_seconds: 240 }, x: "bad" } }
      const normalized = ConfigNormalize.normalize({ experimental: { cache_hold: value, fast_models: [] } })
      expect(normalized.type).not.toBe("rejected")
      if (normalized.type === "rejected") return
      expect<unknown>(Schema.decodeUnknownSync(Info)(normalized.encoded).experimental?.cache_hold).toEqual(value)
    }),
  )

  // The same axis through observation and acceptance, on one protocol with a plugin-free route.
  const foreign = model("foreign", "foreign-model")
  for (const cell of [
    { block: { enabled: true }, foreign: false, anthropic: true },
    { block: { enabled: true, providers: { foreign: {} } }, foreign: false, anthropic: true },
    { block: { enabled: true, providers: { foreign: { interval_seconds: 240 } } }, foreign: false, anthropic: true },
    {
      block: { enabled: true, providers: { foreign: { enabled: true } } },
      foreign: true,
      anthropic: true,
      interval: 3_000_000,
    },
    {
      block: { enabled: true, providers: { foreign: { enabled: true, interval_seconds: 240 } } },
      foreign: true,
      anthropic: true,
      interval: 240_000,
    },
    { block: { enabled: true, providers: { anthropic: { enabled: false } } }, foreign: false, anthropic: false },
    // The strict lifetime rule applies to a provider's own interval: one hour is not longer than 3600 s.
    {
      block: { enabled: true, providers: { anthropic: { interval_seconds: 3600 } } },
      foreign: false,
      anthropic: false,
    },
    { block: { enabled: true, providers: { anthropic: "bad" } }, foreign: false, anthropic: false },
    { block: { enabled: true, providers: [] }, foreign: false, anthropic: true },
  ])
    it.effect(`service: ${JSON.stringify(cell.block)}`, () =>
      Effect.gen(function* () {
        const api = model("api")
        const service = yield* holds(resolve(cell.block).policy, catalog(api, foreign))
        const held = (resolved: ModelResolver.Resolved, session: string) =>
          Effect.gen(function* () {
            const attempt = yield* service.acquire(Session.ID.make(session))
            if (!attempt) return false
            attempt.observe(observation({ resolved }))
            return yield* attempt.accept(true, measured)
          })
        expect(yield* held(foreign, "ses_axis_foreign")).toBe(cell.foreign)
        expect(yield* held(api, "ses_axis_anthropic")).toBe(cell.anthropic)
        if (cell.interval !== undefined)
          expect(service.get(Session.ID.make("ses_axis_foreign"))?.interval).toBe(cell.interval)
      }),
    )
})

describe("agent axis (CP-ocp-116 §3.5)", () => {
  const off = { ...CacheHold.defaults }
  const on = { ...CacheHold.defaults, enabled: true }
  const invalid = resolve({ enabled: true, interval_seconds: 0 }).policy
  const held = (policy: CacheHold.Policy, setting: boolean | undefined, agent = "build") =>
    Effect.gen(function* () {
      yield* enroll("build", setting)
      const service = yield* CacheHold.make(policy).pipe(Effect.provide(catalogLayer(catalog(model("api")))))
      const attempt = yield* service.acquire(Session.ID.make("ses_agent_axis"))
      if (!attempt) return false
      attempt.observe(observation({ agent }))
      return yield* attempt.accept(true, measured)
    })
  for (const cell of [
    { global: "absent", policy: off, setting: undefined, held: false },
    { global: "absent", policy: off, setting: true, held: true },
    { global: "absent", policy: off, setting: false, held: false },
    { global: "true", policy: on, setting: undefined, held: true },
    { global: "true", policy: on, setting: true, held: true },
    { global: "true", policy: on, setting: false, held: false },
    { global: "invalid", policy: invalid, setting: undefined, held: false },
    { global: "invalid", policy: invalid, setting: true, held: false },
  ])
    it.effect(`global ${cell.global}, agent ${String(cell.setting)}: ${cell.held ? "held" : "not held"}`, () =>
      Effect.gen(function* () {
        expect(yield* held(cell.policy, cell.setting)).toBe(cell.held)
      }),
    )

  for (const policy of [off, on])
    it.effect(`an agent that is not selectable is off (global ${String(policy.enabled)})`, () =>
      Effect.gen(function* () {
        expect(yield* held(policy, true, "ghost")).toBe(false)
      }),
    )

  const role = {
    system: "The current role prompt.",
    cache_hold: true,
    model_profiles: [
      { alias: "opus-5-5", model: "test/opus-5-5#xhigh" },
      { alias: "gpt-6.2-sol", model: "test/gpt-6.2-sol#max" },
    ],
  }
  const install = (agents: Record<string, unknown>) =>
    Effect.gen(function* () {
      const normalized = ConfigNormalize.normalize({ experimental: { acf_role_profiles: true }, agents })
      if (normalized.type !== "normalized") return yield* Effect.die("expected normalized configuration")
      const documents = [new Document({ type: "document", info: Schema.decodeUnknownSync(Info)(normalized.encoded) })]
      const service = yield* AgentService.Service
      yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(service) }))
      yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(service) })).pipe(
        Effect.provide(Config.testLayer(documents)),
      )
    })

  it.effect(
    "real selection: a role keeps its setting; refused and superseded IDs are not held under their own ID",
    () =>
      Effect.gen(function* () {
        yield* install({
          principal: role,
          old: { unavailable: "Retired" },
          "principal-gpt": { superseded_by: "principal#gpt-6.2-sol" },
        })
        const service = yield* CacheHold.make(off).pipe(Effect.provide(catalogLayer(catalog(model("api")))))
        const held = (agent: string, session: string) =>
          Effect.gen(function* () {
            const attempt = yield* service.acquire(Session.ID.make(session))
            if (!attempt) return false
            attempt.observe(observation({ agent }))
            return yield* attempt.accept(true, measured)
          })
        // The runner hands Core the canonical ID; an alias or refused ID never stands for it.
        expect(yield* held("principal", "ses_role_principal")).toBe(true)
        expect(yield* held("principal-gpt", "ses_role_alias")).toBe(false)
        expect(yield* held("old", "ses_role_old")).toBe(false)
      }),
  )

  it.effect("an agent superseded at acceptance is not held", () =>
    Effect.gen(function* () {
      yield* install({ principal: role, worker: { mode: "subagent", cache_hold: true } })
      const service = yield* CacheHold.make(off).pipe(Effect.provide(catalogLayer(catalog(model("api")))))
      const attempt = yield* service.acquire(Session.ID.make("ses_role_worker"))
      if (!attempt) return yield* Effect.die("missing attempt")
      attempt.observe(observation({ agent: "worker" }))
      expect(service.stats().pending).toBe(1)
      yield* install({ principal: role, worker: { superseded_by: "principal#opus-5-5" } })
      expect(yield* attempt.accept(true, measured)).toBe(false)
    }),
  )

  it.effect("an agent removed while waiting is declined at its next hold: nothing sent, no circuit", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const remote = upstream()
      const service = yield* current.make({ ...CacheHold.defaults, enabled: true }).pipe(Effect.provide(remote.layer))
      expect(yield* capture(current, service, model(), current.root, remote.layer)).toBe(true)
      const jobs = yield* Job.Service
      yield* child(jobs, "removed-agent", current.root.id)
      const agents = yield* AgentService.Service
      yield* agents.transform((editor) => editor.remove(Agent.ID.make("build")))
      yield* TestClock.adjust("50 minutes")
      expect(yield* count("declined", 1)).toBe(true)
      expect((yield* events("declined"))[0]?.fields).toMatchObject({ reason: "agent", provider: "anthropic", holds: 1 })
      expect(remote.sent).toHaveLength(1)
      expect(service.status().circuit).toBe(false)
      expect(service.get(current.root.id)).toBeUndefined()
      yield* jobs.cancel("removed-agent")
    }),
  )

  it.effect("an agent turned off while a hold is inside a plugin hook makes the fence decline it", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const remote = upstream()
      const service = yield* current.make({ ...CacheHold.defaults, enabled: true }).pipe(Effect.provide(remote.layer))
      expect(yield* capture(current, service, model(), current.root, remote.layer)).toBe(true)
      const agents = yield* AgentService.Service
      const scope = yield* Scope.Scope
      // A Markdown edit lands as an agent update while the ping is in the hook chain.
      yield* current.hooks.register("session", "http.request", (event) =>
        Effect.gen(function* () {
          const text = yield* Effect.promise(() => event.request.clone().text())
          if (!text.includes(keepalive)) return
          yield* agents
            .transform((editor) =>
              editor.update(Agent.ID.make("build"), (agent) => {
                agent.cacheHold = false
              }),
            )
            // An agent transform lasts for its scope: keep it for the test, as a configuration edit would.
            .pipe(Effect.provideService(Scope.Scope, scope))
          const selected = yield* agents.select(Agent.ID.make("build"))
          expect(selected.info?.cacheHold).toBe(false)
        }),
      )
      const jobs = yield* Job.Service
      yield* child(jobs, "flip-agent", current.root.id)
      yield* TestClock.adjust("50 minutes")
      expect(yield* count("declined", 1)).toBe(true)
      expect((yield* events("declined"))[0]?.fields.reason).toBe("agent")
      expect(remote.sent).toHaveLength(1)
      expect(service.status().circuit).toBe(false)
      yield* jobs.cancel("flip-agent")
    }),
  )
})

describe("currency while a hold is inside a plugin hook (CP-ocp-116 test 12)", () => {
  /** A hook that holds the ping inside the chain until the test lets it continue. */
  const latched = (current: Current) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* current.hooks.register("session", "http.request", (event) =>
        Effect.gen(function* () {
          const text = yield* Effect.promise(() => event.request.clone().text())
          if (!text.includes(keepalive)) return
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(release)
        }),
      )
      return { entered, release }
    })

  it.effect("the clock passing the marker horizon makes the fence decline: nothing sent, no circuit", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const remote = upstream()
      // Due at 3500 s; the one-hour horizon falls 100 s later, inside the 120 s hold deadline.
      const policy = resolve({ enabled: true, interval_seconds: 3500 }).policy
      const service = yield* current.make(policy).pipe(Effect.provide(remote.layer))
      expect(yield* capture(current, service, model(), current.root, remote.layer)).toBe(true)
      const latch = yield* latched(current)
      const jobs = yield* Job.Service
      yield* child(jobs, "horizon-wait", current.root.id)
      yield* TestClock.adjust("3500 seconds")
      yield* Deferred.await(latch.entered)
      yield* TestClock.adjust("101 seconds")
      yield* Deferred.succeed(latch.release, undefined)
      expect(yield* count("declined", 1)).toBe(true)
      expect((yield* events("declined"))[0]?.fields.reason).toBe("horizon")
      expect(remote.sent).toHaveLength(1)
      expect(service.status().circuit).toBe(false)
      yield* jobs.cancel("horizon-wait")
    }),
  )

  for (const action of ["the last subagent ends", "a real attempt starts"] as const)
    it.effect(`${action} while the hold is in the hook: it is pre-empted and never dispatched`, () =>
      Effect.gen(function* () {
        const current = yield* setup
        const remote = upstream()
        const service = yield* current.make({ ...CacheHold.defaults, enabled: true }).pipe(Effect.provide(remote.layer))
        expect(yield* capture(current, service, model(), current.root, remote.layer)).toBe(true)
        const latch = yield* latched(current)
        const jobs = yield* Job.Service
        yield* child(jobs, "preempt-wait", current.root.id)
        yield* TestClock.adjust("50 minutes")
        yield* Deferred.await(latch.entered)
        if (action === "the last subagent ends") yield* jobs.cancel("preempt-wait")
        else yield* service.acquire(current.root.id)
        expect(yield* count("preempted", 1)).toBe(true)
        yield* Deferred.succeed(latch.release, undefined)
        yield* TestClock.adjust(0)
        expect(remote.sent).toHaveLength(1)
        expect((yield* events("read")).length + (yield* events("miss")).length).toBe(0)
        expect(service.status().circuit).toBe(false)
        expect(service.get(current.root.id)).toBeUndefined()
        if (action === "a real attempt starts") yield* jobs.cancel("preempt-wait")
      }),
    )

  // With global holding off, turning off the only opted-in agent leaves nothing that may hold: the hold in flight
  // is stopped at once, and a real attempt that follows does not run beside it.
  it.effect("the sole opted-in agent turned off while its hold is in the hook: pre-empted, never dispatched", () =>
    Effect.gen(function* () {
      const current = yield* setup
      yield* enroll("build", true)
      const remote = upstream()
      const service = yield* current.make({ ...CacheHold.defaults, enabled: false }).pipe(Effect.provide(remote.layer))
      expect(yield* capture(current, service, model(), current.root, remote.layer)).toBe(true)
      const latch = yield* latched(current)
      const jobs = yield* Job.Service
      yield* child(jobs, "sole-opt-in", current.root.id)
      yield* TestClock.adjust("50 minutes")
      yield* Deferred.await(latch.entered)
      yield* enroll("build", false)
      expect(yield* count("preempted", 1)).toBe(true)
      expect(yield* service.acquire(current.root.id)).toBeUndefined()
      yield* Deferred.succeed(latch.release, undefined)
      yield* TestClock.adjust(0)
      expect(remote.sent).toHaveLength(1)
      expect((yield* events("read")).length + (yield* events("miss")).length).toBe(0)
      expect(service.get(current.root.id)).toBeUndefined()
      expect(service.status().circuit).toBe(false)
      yield* jobs.cancel("sole-opt-in")
    }),
  )
})

describe("the hold's client admits only the approved request, while it is current (CP-ocp-116 audit 2 and 4)", () => {
  /**
   * Rebinds the hold's fresh resolution to a transport that keeps the middleware but runs `between` after the fence
   * approved the request and before the hold's client is handed it, the place an extension transport could act.
   */
  const handoff = (
    current: Current,
    between: (approved: HttpClientRequest.HttpClientRequest) => Effect.Effect<HttpClientRequest.HttpClientRequest>,
  ) => {
    const selected = model()
    const inner = selected.model.route.transport
    const transport = {
      ...inner,
      execute: (...args: Parameters<typeof inner.execute>) => {
        const prepared = args[0] as { readonly middleware?: HttpMiddleware }
        const middleware = prepared.middleware
        const wrapped: HttpMiddleware | undefined =
          middleware &&
          ((request, handler) => middleware(request, (approved) => between(approved).pipe(Effect.flatMap(handler))))
        return inner.execute(
          { ...args[0], middleware: wrapped } as Parameters<typeof inner.execute>[0],
          args[1],
          args[2],
          args[3],
        )
      },
    }
    const resolved = {
      ...selected,
      model: LanguageModel.update(selected.model, { route: selected.model.route.with({ transport }) }),
    }
    current.catalog.entries = [{ info: info(resolved), resolved }]
  }
  /** Arms the root with one original request and starts a wait; the hold falls due 50 minutes later. */
  const due = (current: Current, remote: ReturnType<typeof upstream>, id: string) =>
    Effect.gen(function* () {
      const service = yield* current.make({ ...CacheHold.defaults, enabled: true }).pipe(Effect.provide(remote.layer))
      expect(yield* capture(current, service, model(), current.root, remote.layer)).toBe(true)
      const jobs = yield* Job.Service
      yield* child(jobs, id, current.root.id)
      return { service, jobs }
    })
  const adjusted = (approved: HttpClientRequest.HttpClientRequest) =>
    Effect.gen(function* () {
      if (approved.body._tag !== "Uint8Array") return yield* Effect.die("unexpected body")
      const parsed = JSON.parse(new TextDecoder().decode(approved.body.body))
      return HttpClientRequest.bodyText(approved, JSON.stringify({ ...parsed, max_tokens: 1 }), "application/json")
    })

  for (const fixture of [
    { name: "a different body at the same destination", between: adjusted },
    {
      name: "a different header at the same destination",
      between: (approved: HttpClientRequest.HttpClientRequest) =>
        Effect.succeed(HttpClientRequest.setHeader(approved, "content-encoding", "gzip")),
    },
    {
      name: "a different method",
      between: (approved: HttpClientRequest.HttpClientRequest) =>
        Effect.succeed(HttpClientRequest.setMethod(approved, "PUT")),
    },
  ])
    it.effect(`${fixture.name} after the fence is refused at the handoff: nothing sent, no circuit, no re-anchor`, () =>
      Effect.gen(function* () {
        const current = yield* setup
        const remote = upstream()
        const run = yield* due(current, remote, "altered-handoff")
        handoff(current, fixture.between)
        yield* TestClock.adjust("50 minutes")
        expect(yield* count("declined", 1)).toBe(true)
        expect((yield* events("declined"))[0]?.fields).toMatchObject({
          reason: "fence",
          provider: "anthropic",
          holds: 1,
        })
        expect(remote.sent).toHaveLength(1)
        expect(run.service.status().circuit).toBe(false)
        expect(run.service.get(current.root.id)).toBeUndefined()
        expect((yield* events("read")).length + (yield* events("miss")).length).toBe(0)
        yield* run.jobs.cancel("altered-handoff")
      }),
    )

  it.effect("control: a transport that hands over the approved request unchanged is held in full", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const remote = upstream()
      const run = yield* due(current, remote, "faithful-handoff")
      handoff(current, (approved) => Effect.succeed(approved))
      yield* TestClock.adjust("50 minutes")
      expect(yield* count("read", 1)).toBe(true)
      expect((yield* events("read"))[0]?.fields).toMatchObject({ provider: "anthropic", read: 120, creation: 0 })
      expect(remote.sent).toHaveLength(2)
      yield* run.jobs.cancel("faithful-handoff")
    }),
  )

  // A real change between the fence and the handoff: the agent is turned off while global holding stays on, so
  // nothing pre-empts the hold. The client's own check is what stops it.
  it.effect("an agent turned off after the fence approved the request is declined at the handoff", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const remote = upstream()
      const run = yield* due(current, remote, "agent-at-handoff")
      const agents = yield* AgentService.Service
      const scope = yield* Scope.Scope
      handoff(current, (approved) =>
        agents
          .transform((editor) =>
            editor.update(Agent.ID.make("build"), (agent) => {
              agent.cacheHold = false
            }),
          )
          .pipe(Effect.provideService(Scope.Scope, scope), Effect.as(approved)),
      )
      yield* TestClock.adjust("50 minutes")
      expect(yield* count("declined", 1)).toBe(true)
      expect((yield* events("declined"))[0]?.fields.reason).toBe("agent")
      expect(yield* events("preempted")).toHaveLength(0)
      expect(remote.sent).toHaveLength(1)
      expect(run.service.status().circuit).toBe(false)
      yield* run.jobs.cancel("agent-at-handoff")
    }),
  )

  // Changes that land after the handoff's selection is read but before its verdict: the agents' own revision makes
  // that selection stale, and the wait is read from the committed job state at the verdict itself. Neither is
  // stopped by the job watcher, whose view of liveness does not move here.
  for (const change of ["the agent is turned off", "the wait ends"] as const)
    it.effect(`${change} just after the handoff reads the agent: declined, never sent`, () =>
      Effect.gen(function* () {
        const current = yield* setup
        const remote = upstream()
        const real = yield* AgentService.Service
        const jobs = yield* Job.Service
        const scope = yield* Scope.Scope
        const state = { handoff: false, landed: false, ended: false }
        const agents = AgentService.Service.of({
          ...real,
          select: (id) =>
            real.select(id).pipe(
              Effect.tap(() =>
                !state.handoff || state.landed
                  ? Effect.void
                  : Effect.gen(function* () {
                      state.landed = true
                      if (change === "the wait ends") {
                        state.ended = true
                        return
                      }
                      yield* real
                        .transform((editor) =>
                          editor.update(Agent.ID.make("build"), (agent) => {
                            agent.cacheHold = false
                          }),
                        )
                        .pipe(Effect.provideService(Scope.Scope, scope))
                    }),
              ),
            ),
        })
        const view = Job.Service.of({ ...jobs, liveNow: () => (state.ended ? [] : jobs.liveNow()) })
        const service = yield* current
          .make({ ...CacheHold.defaults, enabled: true })
          .pipe(
            Effect.provide(remote.layer),
            Effect.provideService(AgentService.Service, agents),
            Effect.provideService(Job.Service, view),
          )
        expect(yield* capture(current, service, model(), current.root, remote.layer)).toBe(true)
        yield* child(jobs, "decision-instant", current.root.id)
        handoff(current, (approved) =>
          Effect.sync(() => {
            state.handoff = true
            return approved
          }),
        )
        yield* TestClock.adjust("50 minutes")
        expect(yield* count("declined", 1)).toBe(true)
        expect((yield* events("declined"))[0]?.fields.reason).toBe(change === "the wait ends" ? "wait" : "agent")
        expect(state.landed).toBe(true)
        expect(remote.sent).toHaveLength(1)
        expect(service.status().circuit).toBe(false)
        yield* jobs.cancel("decision-instant")
      }),
    )
})

describe("A3 settings parity with today's production block", () => {
  it.effect("the literal block resolves to today's policy", () =>
    Effect.sync(() => {
      const settings = resolve(production)
      expect(settings.invalid).toBe(false)
      expect(settings.warnings).toEqual([])
      expect(settings.policy).toEqual({ ...CacheHold.defaults, enabled: true, source: "virtual-config" })
      expect(CacheHoldSettings.provider(settings.policy, "anthropic", "anthropic-messages")).toBe(3_000_000)
      expect(CacheHoldSettings.provider(settings.policy, "openai", "openai-responses")).toBeUndefined()
      // Global off, one agent set to true: that agent gets today's interval and cap.
      const opted = resolve({ interval_seconds: 3000, max_holds: 3 }).policy
      expect(opted).toMatchObject({ enabled: false, valid: true, interval: 3_000_000, maxHolds: 3 })
      expect(CacheHoldSettings.holds(opted, true)).toBe(true)
      expect(CacheHoldSettings.holds(opted, undefined)).toBe(false)
    }),
  )

  it.effect("the plugin route holds three times at 3000 s with full reads, then stops", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const remote = upstream()
      const service = yield* current.make(resolve(production).policy).pipe(Effect.provide(remote.layer))
      expect(yield* capture(current, service, model(), current.root, remote.layer)).toBe(true)
      const jobs = yield* Job.Service
      yield* child(jobs, "parity", current.root.id)
      for (const n of [1, 2, 3]) {
        yield* TestClock.adjust("50 minutes")
        expect(yield* count("read", n)).toBe(true)
        expect(service.wait(current.root.id)?.holds).toBe(n)
      }
      expect(service.wait(current.root.id)?.stopped).toBe(true)
      expect(service.get(current.root.id)).toBeUndefined()
      expect(remote.sent).toHaveLength(4)
      for (const line of yield* events("read"))
        expect(line.fields).toMatchObject({ provider: "anthropic", read: 120, creation: 0, expected: 120 })
      yield* TestClock.adjust("4 hours")
      expect(remote.sent).toHaveLength(4)
      yield* jobs.cancel("parity")
    }),
  )

  it.effect("the API-key route is now held under the same block; mixed lifetimes and other formats are not", () =>
    Effect.gen(function* () {
      const policy = resolve(production).policy
      const api = model("api")
      const service = yield* holds(policy, catalog(api))
      const held = (session: string, input: CacheHold.Observation) =>
        Effect.gen(function* () {
          const attempt = yield* service.acquire(Session.ID.make(session))
          if (!attempt) return false
          attempt.observe(input)
          return yield* attempt.accept(true, measured)
        })
      expect(yield* held("ses_parity_api", observation({ resolved: api }))).toBe(true)
      const mixed = body()
      mixed.messages.push({
        role: "user",
        content: [{ type: "text", text: "later", cache_control: { type: "ephemeral" } as never }],
      })
      expect(yield* held("ses_parity_mixed", observation({ resolved: api, body: mixed }))).toBe(false)
      const plain = observation({ resolved: api })
      const responses = {
        ...plain,
        compiled: { ...plain.compiled, route: { ...plain.compiled.route, protocol: "openai-responses" } },
      } as CacheHold.Observation
      expect(yield* held("ses_parity_openai", responses)).toBe(false)
    }),
  )
})

describe("per-provider circuit and the hold log lines (CP-ocp-116 test 13)", () => {
  it.effect("a miss opens only its provider's circuit across pending, installed and in-flight captures", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const foreign = model("foreign", "foreign-model")
      current.catalog.entries.push({ info: info(foreign), resolved: foreign })
      const entered = yield* Deferred.make<void>()
      const proceed = yield* Deferred.make<void>()
      const remote = upstream((name) =>
        name === "foreign-model"
          ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(proceed)), Effect.as(full))
          : Effect.succeed(cold),
      )
      const policy = resolve({ enabled: true, providers: { foreign: { enabled: true } } }).policy
      const service = yield* current.make(policy).pipe(Effect.provide(remote.layer))
      const sessions = yield* Session.Service
      const other = yield* sessions.create({ parentID: current.root.id, title: "foreign partner" })
      expect(yield* capture(current, service, model(), current.root, remote.layer)).toBe(true)
      expect(yield* capture(current, service, foreign, other, remote.layer)).toBe(true)
      // Pending observations on both providers.
      const pending = yield* service.acquire(Session.ID.make("ses_pending_foreign"))
      const dropped = yield* service.acquire(Session.ID.make("ses_pending_anthropic"))
      if (!pending || !dropped) return yield* Effect.die("missing pending attempts")
      pending.observe(observation({ resolved: foreign }))
      dropped.observe(observation({ resolved: model() }))
      expect(service.stats().pending).toBe(2)
      const jobs = yield* Job.Service
      yield* child(jobs, "anthropic-wait", current.root.id)
      yield* child(jobs, "foreign-wait", other.id)
      yield* TestClock.adjust("50 minutes")
      yield* Deferred.await(entered)
      expect(yield* count("circuit", 1)).toBe(true)
      expect(service.status()).toMatchObject({ circuit: true, providers: ["anthropic"] })
      expect(service.get(current.root.id)).toBeUndefined()
      expect(service.stats().pending).toBe(1)
      // The foreign hold was in flight across the miss and still completes as a full read.
      yield* Deferred.succeed(proceed, undefined)
      expect(yield* count("read", 1)).toBe(true)
      expect(service.get(other.id)).toBeDefined()
      expect(service.wait(other.id)?.holds).toBe(1)
      // A new anthropic observation is not kept while its circuit is open; the foreign one still accepts.
      const blocked = yield* service.acquire(Session.ID.make("ses_blocked_anthropic"))
      if (!blocked) return yield* Effect.die("missing attempt")
      blocked.observe(observation({ resolved: model() }))
      expect(service.stats().pending).toBe(1)
      expect(yield* pending.accept(true, measured)).toBe(true)

      // The lead's A2 check reads these fields: event, read, creation and expected, now with provider.
      const read = (yield* events("read"))[0]
      expect(read?.level).toContain("INFO")
      expect(Object.keys(read?.fields ?? {}).sort()).toEqual(
        ["creation", "event", "expected", "holds", "output", "provider", "read", "session", "wait"].sort(),
      )
      expect(read?.fields).toMatchObject({ provider: "foreign", read: 120, creation: 0, expected: 120, holds: 1 })
      const hold = (yield* events("hold")).find((line) => line.fields.provider === "foreign")
      expect(Object.keys(hold?.fields ?? {}).sort()).toEqual(
        ["event", "expected", "holds", "provider", "session", "wait"].sort(),
      )
      const miss = (yield* events("miss"))[0]
      expect(miss?.fields).toMatchObject({ provider: "anthropic", read: 0, creation: 120, expected: 120 })
      // The opened circuit is a warning that names the provider and the reason.
      const circuit = (yield* events("circuit"))[0]
      expect(circuit?.level).toContain("WARN")
      expect(circuit?.fields).toMatchObject({ provider: "anthropic", reason: "cold" })

      // Agent-only changes and an unchanged policy leave it open; a policy change resets it.
      yield* enroll("build", true)
      yield* TestClock.adjust(0)
      yield* service.configure(policy)
      expect(service.status().providers).toEqual(["anthropic"])
      yield* service.configure({ ...policy, maxHolds: 2 })
      expect(service.status()).toMatchObject({ circuit: false, providers: [] })
      yield* jobs.cancel("anthropic-wait")
      yield* jobs.cancel("foreign-wait")
    }),
  )

  it.effect("absent counters are logged as absent, not as zero", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const remote = upstream(() => Effect.succeed({ cache_read_input_tokens: 120, output_tokens: 1 }))
      const service = yield* current.make({ ...CacheHold.defaults, enabled: true }).pipe(Effect.provide(remote.layer))
      expect(yield* capture(current, service, model(), current.root, remote.layer)).toBe(true)
      const jobs = yield* Job.Service
      yield* child(jobs, "absent-counter", current.root.id)
      yield* TestClock.adjust("50 minutes")
      expect(yield* count("miss", 1)).toBe(true)
      const miss = (yield* events("miss"))[0]
      expect(miss?.fields.read).toBe(120)
      // The file logger writes every own field as key=value, so an unreported counter must not be a field at all.
      expect(Object.keys(miss?.fields ?? {})).not.toContain("creation")
      expect(Object.keys(miss?.fields ?? {})).toContain("output")
      expect((yield* events("circuit"))[0]?.fields).toMatchObject({ provider: "anthropic", reason: "usage" })
      yield* jobs.cancel("absent-counter")
    }),
  )
})

describe("partial miss (CP-ocp-116 amendment A1)", () => {
  // A partial read: the provider served the cached shared prefix but not this conversation's tail.
  const partial = { cache_read_input_tokens: 60, cache_creation_input_tokens: 60, output_tokens: 1 }
  const sse = { headers: { "content-type": "text/event-stream" } }
  const missKeys = ["creation", "event", "expected", "holds", "kind", "output", "provider", "read", "session", "wait"]

  it.effect("a partial miss releases only its session: no circuit, and the provider keeps holding", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const second = model("plugin", "second-model")
      current.catalog.entries.push({ info: info(second), resolved: second })
      const remote = upstream((name) => Effect.succeed(name === "second-model" ? full : partial))
      const service = yield* current.make(resolve(production).policy).pipe(Effect.provide(remote.layer))
      const sessions = yield* Session.Service
      const other = yield* sessions.create({ parentID: current.root.id, title: "second partner" })
      expect(yield* capture(current, service, model(), current.root, remote.layer)).toBe(true)
      expect(yield* capture(current, service, second, other, remote.layer)).toBe(true)
      // Armed before any wait: the line leaves the absent wait out instead of writing it as undefined.
      const armed = (yield* events("armed"))[0]
      expect(Object.keys(armed?.fields ?? {}).sort()).toEqual(["event", "expected", "provider", "session"])
      const jobs = yield* Job.Service
      yield* child(jobs, "partial-wait", current.root.id)
      yield* child(jobs, "second-wait", other.id)
      // An observation already pending on the provider when the partial miss happens.
      const fresh = yield* service.acquire(Session.ID.make("ses_after_partial"))
      if (!fresh) return yield* Effect.die("missing attempt")
      fresh.observe(observation({ resolved: model() }))
      expect(service.stats().pending).toBe(1)
      yield* TestClock.adjust("50 minutes")
      expect(yield* count("miss", 1)).toBe(true)
      expect(yield* count("read", 1)).toBe(true)

      // The miss is logged with its kind and every existing field; no circuit opens and no warning is written.
      const miss = (yield* events("miss"))[0]
      expect(miss?.level).toContain("INFO")
      expect(Object.keys(miss?.fields ?? {}).sort()).toEqual(missKeys)
      expect(miss?.fields).toMatchObject({
        session: current.root.id,
        provider: "anthropic",
        kind: "partial",
        read: 60,
        creation: 60,
        expected: 120,
        holds: 1,
      })
      expect(yield* events("circuit")).toHaveLength(0)
      expect(service.status()).toMatchObject({ circuit: false, providers: [] })
      // Only the missing session is released, with a reason that names it.
      expect(service.get(current.root.id)).toBeUndefined()
      const released = (yield* events("disarmed")).filter((line) => line.fields.session === current.root.id)
      expect(released.map((line) => line.fields.reason)).toEqual(["partial-miss"])
      expect(service.get(other.id)).toBeDefined()
      // The pending observation survives the partial miss and is still kept.
      expect(service.stats().pending).toBe(1)
      expect(yield* fresh.accept(true, measured)).toBe(true)
      // Released without a wait: that line too leaves the absent wait out.
      yield* service.endTurn(Session.ID.make("ses_after_partial"))
      const idle = (yield* events("disarmed")).find((line) => line.fields.session === "ses_after_partial")
      expect(Object.keys(idle?.fields ?? {}).sort()).toEqual(["event", "provider", "reason", "session"])
      // The other session keeps holding; the released one sends nothing more.
      const before = remote.sent.length
      yield* TestClock.adjust("50 minutes")
      expect(yield* count("read", 2)).toBe(true)
      expect(remote.sent).toHaveLength(before + 1)
      yield* jobs.cancel("partial-wait")
      yield* jobs.cancel("second-wait")
    }),
  )

  it.effect("repeated partial misses in one wait never open the circuit, and they count against max_holds", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const answers = [partial, partial, partial]
      const remote = upstream(() => Effect.succeed(answers.shift() ?? full))
      const service = yield* current.make(resolve(production).policy).pipe(Effect.provide(remote.layer))
      const jobs = yield* Job.Service
      expect(yield* capture(current, service, model(), current.root, remote.layer)).toBe(true)
      yield* child(jobs, "repeat-wait", current.root.id)
      for (const n of [1, 2]) {
        yield* TestClock.adjust("50 minutes")
        expect(yield* count("miss", n)).toBe(true)
        expect(service.get(current.root.id)).toBeUndefined()
        expect(service.status().circuit).toBe(false)
        // A later real request in the same wait arms again.
        expect(yield* capture(current, service, model(), current.root, remote.layer)).toBe(true)
      }
      yield* TestClock.adjust("50 minutes")
      expect(yield* count("miss", 3)).toBe(true)
      // Three holds in this wait, all partial: the cap is reached and the wait stops, so it takes no fourth capture.
      expect(service.wait(current.root.id)).toMatchObject({ holds: 3, stopped: true })
      expect(service.get(current.root.id)).toBeUndefined()
      expect(yield* capture(current, service, model(), current.root, remote.layer)).toBe(false)
      const pings = remote.sent.filter((text) => text.includes(keepalive))
      expect(pings).toHaveLength(3)
      yield* TestClock.adjust("4 hours")
      expect(remote.sent.filter((text) => text.includes(keepalive))).toHaveLength(3)
      expect(yield* events("circuit")).toHaveLength(0)
      yield* jobs.cancel("repeat-wait")
    }),
  )

  // Unchanged: anything other than a partial read is a provider-level signal and opens the circuit.
  for (const fault of [
    {
      name: "a cold miss",
      kind: "cold",
      reply: (input: Parameters<Parameters<typeof handlerLayer>[0]>[0]) => input.respond(frames("end_turn", cold), sse),
    },
    {
      name: "an HTTP error",
      kind: undefined,
      reply: (input: Parameters<Parameters<typeof handlerLayer>[0]>[0]) =>
        input.respond("upstream unavailable", { status: 500 }),
    },
    {
      name: "a refusal",
      kind: "finish",
      reply: (input: Parameters<Parameters<typeof handlerLayer>[0]>[0]) => input.respond(frames("refusal", full), sse),
    },
  ])
    it.effect(`${fault.name} still opens the provider's circuit`, () =>
      Effect.gen(function* () {
        const current = yield* setup
        const http = handlerLayer((input) =>
          Effect.sync(() =>
            input.text.includes(keepalive) ? fault.reply(input) : input.respond(frames("end_turn", full), sse),
          ),
        )
        const layer = Layer.fresh(runtimeLayer(http).pipe(Layer.provideMerge(http)))
        const service = yield* current.make(resolve(production).policy).pipe(Effect.provide(layer))
        expect(yield* capture(current, service, model(), current.root, layer)).toBe(true)
        const jobs = yield* Job.Service
        yield* child(jobs, "fault-wait", current.root.id)
        yield* TestClock.adjust("50 minutes")
        expect(yield* count("circuit", 1)).toBe(true)
        expect(service.status()).toMatchObject({ circuit: true, providers: ["anthropic"] })
        const circuit = (yield* events("circuit"))[0]
        expect(circuit?.level).toContain("WARN")
        const miss = (yield* events("miss"))[0]
        expect(miss?.fields.kind).toBe(circuit?.fields.reason)
        if (fault.kind) expect(miss?.fields.kind).toBe(fault.kind)
        expect((yield* events("disarmed")).map((line) => line.fields.reason)).toContain("circuit")
        yield* jobs.cancel("fault-wait")
      }),
    )
})
