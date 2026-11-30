import { describe, expect, test } from "bun:test"
import { LanguageModel, Message, type LLMRequest } from "@opencode/ai"
import { LLMClient } from "@opencode/ai/route"
import { OpenAIResponses } from "@opencode/ai/protocols"
import { compileRequest } from "@opencode/ai/testing"
import { AcfSpeed } from "@opencode/core/acf/speed/plugin"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { EventTable } from "@opencode/core/event/sql"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Agent } from "@opencode/schema/agent"
import { Document } from "@opencode/schema/config"
import { Model } from "@opencode/schema/model"
import { Effect, Exit, Layer, Schema } from "effect"
import { and, eq } from "drizzle-orm"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"
import { dynamicResponse } from "../../ai/test/lib/http"
import { sseEvents } from "../../ai/test/lib/sse"

const it = testEffect(PluginTestLayer)
const transport = SessionModelTransport.Service.of({
  bind: () => ({ execute: () => Effect.die("unused socket") }),
  close: () => Effect.void,
  closeAll: Effect.void,
})
const setup = Effect.gen(function* () {
  const host = yield* PluginHost.make(yield* Plugin.Service, "test")
  yield* AcfSpeed.Plugin.effect(host)
  const root = yield* host.session.create({ metadata: { other: "preserved" } })
  const requests = yield* SessionModelRequest.Service.pipe(
    Effect.provide(SessionModelRequest.layer),
    Effect.provideService(SessionModelTransport.Service, transport),
  )
  return { host, root, requests }
})
const model = (provider = "openai", id = "gpt-6.1-sol", body?: Record<string, unknown>) =>
  SessionRunnerModel.resolved(
    LanguageModel.make({
      id,
      provider,
      route: OpenAIResponses.route.with({
        endpoint: { baseURL: "https://openai.test/v1/" },
        providerOptions: { serviceTier: "default", reasoningEffort: "high" },
        http: { body },
      }),
    }),
    {
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      cost: [],
      limit: { context: 628_000, input: 500_000, output: 128_000 },
    },
  )
const input = (session: Session.Info, selected = model()) => ({
  session,
  agent: Agent.ID.make("build"),
  model: { ...selected, ref: { ...selected.ref, variant: Model.VariantID.make("max") } },
  system: [],
  messages: [Message.user("hello")],
})
const wire = (request: LLMRequest) =>
  Effect.gen(function* () {
    const frames: Array<Record<string, unknown>> = []
    const bodies: Array<Record<string, unknown>> = []
    const response = yield* LLMClient.generate(request, {
      webSocket: {
        execute: (exchange) =>
          Effect.gen(function* () {
            frames.push(JSON.parse((yield* exchange.driver.create(undefined)).message))
            return { frames: exchange.fallback(), complete: Effect.void }
          }),
      },
    }).pipe(
      Effect.provide(
        Layer.fresh(
          dynamicResponse((request) => {
            bodies.push(JSON.parse(request.text))
            return Effect.succeed(
              request.respond(sseEvents({ type: "response.completed", response: { service_tier: "default" } }), {
                headers: { "content-type": "text/event-stream" },
              }),
            )
          }),
        ),
      ),
    )
    return { frames, bodies, response }
  })

describe("ACF conversation speed (CP-ocp-082 A)", () => {
  test("the built-in list holds the OpenAI models documented with Fast", () => {
    expect([...AcfSpeed.defaults].sort()).toEqual(["gpt-6-astra", "gpt-6.1-sol", "gpt-6.2-astra", "gpt-6.2-sol"])
  })

  it.effect("all four hooks are scoped by provider/model and alter only the tier", () =>
    Effect.gen(function* () {
      const current = yield* setup
      yield* current.host.session.update({ sessionID: current.root.id, metadata: { acf_speed: "fast" } })
      for (const kind of ["primary", "compaction", "generate", "title"] as const) {
        for (const selected of [
          model(),
          model("openai", "gpt-6-astra"),
          model("openai", "gpt-6.2-sol"),
          model("openai", "gpt-6.2-astra"),
          model("anthropic"),
          model("openai", "small"),
        ]) {
          const given = input(current.root, selected)
          const before = JSON.stringify(given.model)
          const prepared = yield* current.requests[kind](given)
          const eligible = selected.ref.providerID === "openai" && AcfSpeed.defaults.includes(selected.ref.id)
          expect(prepared.request.providerOptions).toEqual(eligible ? { serviceTier: "priority" } : undefined)
          expect(JSON.stringify(given.model)).toBe(before)
          expect(prepared.request.model.id).toBe(selected.model.id)
          expect(prepared.event.model).toEqual(given.model.ref)
          expect(prepared.event.options.maxTokens).toBe(
            kind === "primary" || kind === "compaction" ? 128_000 : undefined,
          )
          const body = (yield* compileRequest(prepared.request)).body
          expect(body).toMatchObject({ service_tier: eligible ? "priority" : "default", reasoning: { effort: "high" } })
        }
      }
    }),
  )

  it.effect("a third-level child follows fresh root metadata, not its stale copy; missing lookups retry", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const child = yield* current.host.session.create({ parentID: current.root.id })
      const deep = yield* current.host.session.create({ parentID: child.id })
      for (const fast of [false, true, false, true]) {
        yield* current.host.session.update({ sessionID: current.root.id, metadata: fast ? { acf_speed: "fast" } : {} })
        expect((yield* current.requests.primary(input(deep))).event.options.serviceTier).toBe(
          fast ? "priority" : undefined,
        )
      }
      const missing = { ...current.root, id: Session.ID.make("ses_speed_missing") }
      expect((yield* current.requests.primary(input(missing))).event.options.serviceTier).toBeUndefined()
      yield* current.host.session.create({ id: missing.id, metadata: { acf_speed: "fast" } })
      expect((yield* current.requests.primary(input(missing))).event.options.serviceTier).toBe("priority")
    }),
  )

  it.effect("the last configured fast_models key wins; empty disables without erasing other settings", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const config = yield* Config.Test
      yield* current.host.session.update({ sessionID: current.root.id, metadata: { acf_speed: "fast" } })
      for (const list of [["small"], []]) {
        yield* config.setEntries([
          Schema.decodeUnknownSync(Document)({ type: "document", info: { experimental: { fast_models: ["wrong"] } } }),
          Schema.decodeUnknownSync(Document)({ type: "document", info: { experimental: { fast_models: list } } }),
          Schema.decodeUnknownSync(Document)({ type: "document", info: { experimental: { todo: false } } }),
        ])
        for (const id of ["gpt-6.1-sol", "small", "wrong"])
          expect(
            (yield* current.requests.primary(input(current.root, model("openai", id)))).event.options.serviceTier,
          ).toBe(list.includes(id) ? "priority" : undefined)
      }
    }),
  )

  it.effect("forks correct stale root/child copies in both directions and preserve other metadata", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const child = yield* current.host.session.create({ parentID: current.root.id })
      const hooks = yield* PluginHooks.Service
      for (const fast of [true, false]) {
        yield* current.host.session.update({ sessionID: current.root.id, metadata: fast ? { acf_speed: "fast" } : {} })
        for (const source of [current.root, child]) {
          const fork = yield* current.host.session.create({
            metadata: { ...(fast ? {} : { acf_speed: "fast" }), other: 42 },
          })
          yield* hooks.trigger("session", "fork", { parentID: source.id, sessionID: fork.id, rows: [] })
          expect((yield* current.host.session.get({ sessionID: fork.id })).metadata).toEqual({
            other: 42,
            ...(fast ? { acf_speed: "fast" } : {}),
          })
        }
      }
    }),
  )

  it.effect("stock forks and already-correct Fast forks do not write metadata or emit an update", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const hooks = yield* PluginHooks.Service
      const database = yield* Database.Service
      for (const fast of [false, true]) {
        if (fast) yield* current.host.session.update({ sessionID: current.root.id, metadata: { acf_speed: "fast" } })
        const fork = yield* current.host.session.create(fast ? { metadata: { acf_speed: "fast", other: 42 } } : {})
        yield* hooks.trigger("session", "fork", { parentID: current.root.id, sessionID: fork.id, rows: [] })
        expect(yield* current.host.session.get({ sessionID: fork.id })).toEqual(fork)
        expect(
          yield* database.db
            .select()
            .from(EventTable)
            .where(
              and(
                eq(EventTable.aggregate_id, fork.id),
                eq(EventTable.type, Bus.versionedType(SessionEvent.MetadataUpdated.type, 1)),
              ),
            )
            .get()
            .pipe(Effect.orDie),
        ).toBeUndefined()
      }
    }),
  )

  it.effect("a failed fork correction logs and keeps the copy without failing the fork", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const hooks = yield* PluginHooks.Service
      const fork = yield* current.host.session.create({ metadata: { acf_speed: "fast", other: 42 } })
      const outcome = yield* hooks
        .trigger("session", "fork", {
          parentID: Session.ID.make("ses_missing_fork_source"),
          sessionID: fork.id,
          rows: [],
        })
        .pipe(Effect.exit)
      expect(Exit.isSuccess(outcome)).toBe(true)
      expect((yield* current.host.session.get({ sessionID: fork.id })).metadata).toEqual(fork.metadata)
    }),
  )

  it.effect("provider defaults lose, explicit/variant body overlays and later hooks win", () =>
    Effect.gen(function* () {
      const current = yield* setup
      yield* current.host.session.update({ sessionID: current.root.id, metadata: { acf_speed: "fast" } })
      const selected = model("openai", "gpt-6.1-sol", { service_tier: "flex" })
      const prepared = yield* current.requests.primary(input(current.root, selected))
      expect(prepared.event.options.serviceTier).toBe("priority")
      const sent = yield* wire(prepared.request)
      expect(sent.bodies[0]).toMatchObject({ service_tier: "flex" })
      expect(sent.frames[0]).toMatchObject({ service_tier: "flex" })
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "context", (event) =>
        Effect.sync(() => {
          event.options.serviceTier = "auto"
        }),
      )
      expect(
        (yield* compileRequest((yield* current.requests.primary(input(current.root))).request)).body,
      ).toMatchObject({ service_tier: "auto" })
    }),
  )

  it.effect(
    "prepared requests send priority on HTTP and real response.create, absent on an unconfigured Standard root",
    () =>
      Effect.gen(function* () {
        const current = yield* setup
        const plain = SessionRunnerModel.resolved(
          OpenAIResponses.route
            .with({ endpoint: { baseURL: "https://openai.test/v1/" } })
            .model({ id: "gpt-6.1-sol", provider: "openai" }),
          {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            cost: [],
            limit: { context: 628_000, output: 128_000 },
          },
        )
        for (const fast of [true, false]) {
          yield* current.host.session.update({
            sessionID: current.root.id,
            metadata: fast ? { acf_speed: "fast" } : {},
          })
          const prepared = yield* current.requests.primary(input(current.root, plain))
          const sent = yield* wire(prepared.request)
          expect(sent.frames[0]?.type).toBe("response.create")
          expect(sent.frames[0]?.service_tier).toBe(fast ? "priority" : undefined)
          expect(sent.bodies[0]?.service_tier).toBe(fast ? "priority" : undefined)
          expect(
            sent.response.events.find((event) => event.type === "step-finish")?.providerMetadata?.openai?.serviceTier,
          ).toBe("default")
        }
      }),
  )
})
