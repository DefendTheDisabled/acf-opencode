import { expect } from "bun:test"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { PluginPromise } from "@opencode/core/plugin/promise"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Instructions } from "@opencode/core/instructions/index"
import { InstructionState } from "@opencode/core/session/instruction-state"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Agent } from "@opencode/schema/agent"
import { Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer } from "./fixture"

const calls = { wake: 0, resume: 0 }
const execution = Layer.effect(
  SessionExecution.Service,
  Effect.gen(function* () {
    const noop = yield* SessionExecution.Service.pipe(Effect.provide(SessionExecution.noopLayer))
    return SessionExecution.Service.of({
      ...noop,
      wake: () => {
        calls.wake++
        return Effect.void
      },
      resume: () => {
        calls.resume++
        return Effect.void
      },
    })
  }),
)
const it = testEffect(
  makePluginTestLayer(undefined, [
    Bus.node.replace(Bus.configured({ persist: true })),
    SessionExecution.node.replace(execution),
  ]),
)

it.live("CP-ocp-094 Effect and Promise refreshInstructions: missing/not-ready, unchanged, refreshed, no wake", () =>
  Effect.gen(function* () {
    calls.wake = 0
    calls.resume = 0
    const plugins = yield* Plugin.Service
    const context = yield* PluginHost.make(plugins, "test")
    const bus = yield* Bus.Service
    const database = yield* Database.Service
    const session = yield* context.session.create({ title: "Refresh API" })
    const refresh = context.session.refreshInstructions!
    expect(typeof refresh).toBe("function")
    expect(context.session).not.toHaveProperty("rebaselineInstructions")
    expect(yield* refresh({ sessionID: session.id }).pipe(Effect.flip)).toBeInstanceOf(
      Session.InstructionsNotReadyError,
    )
    expect(yield* refresh({ sessionID: Session.ID.make("ses_missing") }).pipe(Effect.flip)).toBeInstanceOf(
      Session.NotFoundError,
    )
    const value = { current: "first" }
    const list = Instructions.make({
      key: Instructions.Key.make("test/api"),
      codec: Schema.toCodecJson(Schema.String),
      read: Effect.sync(() => value.current),
      render: { initial: String, changed: (_previous, current) => current },
    })
    yield* InstructionState.prepare(database.db, bus, list, session.id)
    expect(yield* refresh({ sessionID: session.id })).toEqual({ status: "unchanged" })
    value.current = "second"
    yield* InstructionState.prepare(database.db, bus, list, session.id)
    expect(yield* refresh({ sessionID: session.id })).toEqual({ status: "refreshed", retired: 1 })
    value.current = "third"
    yield* InstructionState.prepare(database.db, bus, list, session.id)
    yield* PluginPromise.fromPromise({
      id: "test.cp094-refresh",
      async setup(ctx) {
        expect(ctx.session).not.toHaveProperty("rebaselineInstructions")
        expect(await ctx.session.refreshInstructions!({ sessionID: session.id })).toEqual({
          status: "refreshed",
          retired: 1,
        })
        expect(await ctx.session.refreshInstructions!({ sessionID: session.id })).toEqual({ status: "unchanged" })
        await expect(ctx.session.refreshInstructions!({ sessionID: "ses_missing" })).rejects.toThrow()
      },
    }).effect(context)
    // A host without the capability offers no Promise method, so a plugin can detect it.
    yield* PluginPromise.fromPromise({
      id: "test.cp094-absent",
      async setup(ctx) {
        expect(ctx.session.refreshInstructions).toBeUndefined()
      },
    }).effect({ ...context, session: { ...context.session, refreshInstructions: undefined } })
    expect(calls).toEqual({ wake: 0, resume: 0 })
  }),
)

it.live("Promise cache invalidation is optional, forwards decoded input and awaits the host", () =>
  Effect.gen(function* () {
    const context = yield* PluginHost.make(yield* Plugin.Service, "test")
    const started = yield* Deferred.make<void>()
    const released = yield* Deferred.make<void>()
    const seen: Array<{ sessionID: Session.ID; reason: string }> = []
    const completion = { settled: false }
    const input = { sessionID: Session.ID.make("ses_cache_invalidate"), reason: "context rewrite" }
    const fiber = yield* PluginPromise.fromPromise({
      id: "test.cache-invalidation",
      async setup(ctx) {
        expect(typeof ctx.session.invalidateCachePrefix).toBe("function")
        await ctx.session.invalidateCachePrefix!(input)
        completion.settled = true
      },
    })
      .effect({
        ...context,
        session: {
          ...context.session,
          invalidateCachePrefix: (value) =>
            Effect.gen(function* () {
              seen.push(value)
              yield* Deferred.succeed(started, undefined)
              yield* Deferred.await(released)
            }),
        },
      })
      .pipe(Effect.forkScoped)
    yield* Deferred.await(started)
    expect(seen).toEqual([input])
    expect(completion.settled).toBe(false)
    yield* Deferred.succeed(released, undefined)
    yield* Fiber.join(fiber)
    expect(completion.settled).toBe(true)
    yield* PluginPromise.fromPromise({
      id: "test.cache-invalidation-absent",
      async setup(ctx) {
        expect(ctx.session.invalidateCachePrefix).toBeUndefined()
      },
    }).effect({ ...context, session: { ...context.session, invalidateCachePrefix: undefined } })
  }),
)

it.live("T14.11 S14 Effect decoded / Promise encoded snapshots and malformed-cursor reset", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const context = yield* PluginHost.make(plugins, "test")
    const bus = yield* Bus.Service
    const session = yield* context.session.create({ title: "S14 API" })
    yield* bus.publish(SessionEvent.Step.Started, {
      sessionID: session.id,
      assistantMessageID: SessionMessage.ID.make("msg_api"),
      started: 0,
      agent: Agent.ID.make("build"),
      model: { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") },
    })
    const decoded = yield* context.session.changes!({ sessionID: session.id })
    expect(decoded.entries).toHaveLength(1)
    expect(typeof decoded.entries[0].message.time.created).toBe("object")
    yield* PluginPromise.fromPromise({
      id: "test.cp079",
      async setup(ctx) {
        const encoded = await ctx.session.changes!({ sessionID: session.id })
        expect(typeof encoded.entries[0].message.time.created).toBe("number")
        expect(encoded.revision).toBe(decoded.revision)
        expect((await ctx.session.changes!({ sessionID: session.id, after: encoded.revision })).entries).toEqual([])
        expect((await ctx.session.changes!({ sessionID: session.id, after: "malformed" })).reset).toBe(true)
        await expect(ctx.session.changes!({ sessionID: "ses_missing" })).rejects.toThrow()
      },
    }).effect(context)
    yield* InstructionState.prepare((yield* Database.Service).db, bus, Instructions.empty, session.id)
    const before = yield* context.session.changes!({ sessionID: session.id })
    yield* context.session.refreshInstructions!({ sessionID: session.id })
    const after = yield* context.session.changes!({ sessionID: session.id, after: before.revision })
    expect(after.reset).toBe(false)
  }),
)
