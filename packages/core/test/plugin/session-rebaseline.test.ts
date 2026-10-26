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
import { Effect, Layer } from "effect"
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

it.live("CP-074 S2 Effect and Promise methods reject missing/not-ready sessions, then resolve without waking", () =>
  Effect.gen(function* () {
    calls.wake = 0
    calls.resume = 0
    const plugins = yield* Plugin.Service
    const context = yield* PluginHost.make(plugins)
    const bus = yield* Bus.Service
    const database = yield* Database.Service
    const session = yield* context.session.create({ title: "Rebaseline API" })
    const read = context.session.rebaselineInstructions!
    expect(typeof read).toBe("function")
    expect(yield* read({ sessionID: session.id }).pipe(Effect.flip)).toBeInstanceOf(Session.InstructionsNotReadyError)
    expect(yield* read({ sessionID: Session.ID.make("ses_missing") }).pipe(Effect.flip)).toBeInstanceOf(
      Session.NotFoundError,
    )
    yield* InstructionState.prepare(database.db, bus, Instructions.empty, session.id)
    yield* read({ sessionID: session.id })
    yield* PluginPromise.fromPromise({
      id: "test.cp074-rebaseline",
      async setup(ctx) {
        expect(typeof ctx.session.rebaselineInstructions).toBe("function")
        await ctx.session.rebaselineInstructions!({ sessionID: session.id })
        await expect(ctx.session.rebaselineInstructions!({ sessionID: "ses_missing" })).rejects.toThrow()
      },
    }).effect(context)
    expect(calls).toEqual({ wake: 0, resume: 0 })
    expect(yield* context.session.context({ sessionID: session.id })).toEqual([])
  }),
)

it.live("T14.11 S14 Effect decoded / Promise encoded snapshots and malformed-cursor reset", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const context = yield* PluginHost.make(plugins)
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
    yield* context.session.rebaselineInstructions!({ sessionID: session.id })
    const after = yield* context.session.changes!({ sessionID: session.id, after: before.revision })
    expect(after.reset).toBe(false)
  }),
)
