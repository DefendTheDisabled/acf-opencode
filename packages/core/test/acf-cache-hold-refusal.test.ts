// CP-ocp-082 B/M1: discarded transport-only holds do not relax CP-ocp-075's real-turn barrier.
import { describe, expect } from "bun:test"
import { Message, SystemPart, ToolDefinition } from "@opencode/ai"
import { LLMClient } from "@opencode/ai/route"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { CacheHoldReplay } from "@opencode/core/acf/cache-hold/replay"
import { Bus } from "@opencode/core/bus"
import { Job } from "@opencode/core/job"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionEvent } from "@opencode/schema/session-event"
import { TuiEvent } from "@opencode/schema/tui-event"
import { Agent } from "@opencode/schema/agent"
import { Effect, Layer } from "effect"
import { TestClock, TestConsole } from "effect/testing"
import { model, setup } from "./fixture/cache-hold"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(Layer.effect(Job.Service, Job.make).pipe(Layer.provideMerge(PluginTestLayer)))
const full = { cache_read_input_tokens: 120, cache_creation_input_tokens: 0, output_tokens: 0 }

describe("refuse-policy delegation cache holds (CP-ocp-082 M1)", () => {
  for (const requestOnly of ["refuse", "allow"] as const)
    it.effect(`${requestOnly}: three holds leave history, hooks and the next real request unchanged`, () =>
      Effect.gen(function* () {
        const current = yield* setup
        const holds = yield* CacheHold.make({ ...CacheHold.defaults, enabled: true }).pipe(
          Effect.provide(current.response("end_turn", full)),
        )
        const sessions = yield* Session.Service
        const bus = yield* Bus.Service
        const jobs = yield* Job.Service
        const toasts: unknown[] = []
        yield* bus.listen((event) =>
          Effect.sync(() => {
            if (event.type === TuiEvent.ToastShow.type) toasts.push(event.data)
          }),
        )
        const stored = yield* bus.publish(SessionEvent.Synthetic, {
          sessionID: current.root.id,
          text: "stable stored prefix",
        })
        const messages = yield* sessions.messages({ sessionID: current.root.id })
        const presented = yield* sessions.context(current.root.id)
        expect(messages).toHaveLength(1)
        expect(presented).toHaveLength(1)
        const calls = { context: 0, model: 0 }
        yield* current.hooks.register("session", "context", (event) =>
          Effect.sync(() => {
            calls.context++
            expect(event.notices?.requestOnly).toBe(requestOnly)
            expect(JSON.stringify(event.messages)).not.toContain("keepalive session cache")
          }),
        )
        yield* current.hooks.register("session", "model.request", () => Effect.sync(() => void calls.model++))
        const input = {
          session: current.root,
          agent: Agent.ID.make("build"),
          // CP-ocp-108: a plugin default can only tighten, so the allow arm is the user's opt-in.
          model: { ...model(), notices: requestOnly === "allow" ? { requestOnly } : { default: requestOnly } },
          system: [SystemPart.make("stable agent"), SystemPart.make("stable instructions")],
          messages: [
            Message.make({
              id: SessionMessage.ID.fromEvent(stored.id),
              role: "user",
              content: "stable stored prefix",
            }),
          ],
          tools: {
            definitions: [
              new ToolDefinition({ name: "child", description: "fixture", inputSchema: { type: "object" } }),
            ],
            execute: () => Effect.die("hold output must never execute a tool"),
          },
        }
        const next = { ...input, messages: [...input.messages, Message.user("next real request")] }
        // Lower the same next-turn input before and after the holds, with the same Session identity and HTTP hooks.
        const control = yield* current.requests.primary(next)
        yield* LLMClient.generate(control.request, control.options).pipe(Effect.provide(current.response()))
        const expected = current.sent[0]
        const attempt = yield* holds.acquire(current.root.id)
        if (!attempt) return yield* Effect.die("missing attempt")
        const prepared = yield* current.requests.primary({ ...input, cacheHold: attempt })
        const result = yield* LLMClient.generate(prepared.request, prepared.options).pipe(
          Effect.provide(current.response()),
        )
        expect(yield* attempt.accept(true, result.usage)).toBe(true)
        expect(holds.get(current.root.id)).toBeDefined()
        const hooks = { ...calls }
        yield* jobs.start({
          id: "compact-partner",
          type: "subagent",
          recovery: {
            kind: "subagent",
            parentSessionID: current.root.id,
            childSessionID: Session.ID.make("ses_compact_partner"),
            agent: "partner-opus",
            description: "delegated wait",
          },
          run: Effect.never,
        })
        for (const count of [1, 2, 3]) {
          yield* TestClock.adjust("50 minutes")
          expect(holds.wait(current.root.id)?.holds).toBe(count)
          expect(current.sent).toHaveLength(2 + count)
          expect(calls).toEqual(hooks)
          const held = current.sent.at(-1)!
          const ping = `,${JSON.stringify(CacheHoldReplay.ping)}`
          const at = held.lastIndexOf(ping)
          expect(at).toBeGreaterThan(0)
          expect(held.slice(0, at) + held.slice(at + ping.length)).toBe(current.sent[1])
        }
        expect(holds.wait(current.root.id)?.stopped).toBe(true)
        expect(holds.get(current.root.id)).toBeUndefined()
        expect(holds.status().circuit).toBe(false)
        yield* TestClock.adjust("4 hours")
        expect(current.sent).toHaveLength(5)
        expect(yield* sessions.messages({ sessionID: current.root.id })).toEqual(messages)
        expect(yield* sessions.context(current.root.id)).toEqual(presented)
        const resumed = yield* holds.acquire(current.root.id)
        if (!resumed) return yield* Effect.die("missing resumed attempt")
        const following = yield* current.requests.primary({ ...next, cacheHold: resumed })
        yield* LLMClient.generate(following.request, following.options).pipe(Effect.provide(current.response()))
        yield* resumed.close
        expect(current.sent.at(-1)).toBe(expected)
        expect(calls).toEqual({ context: hooks.context + 1, model: hooks.model + 1 })
        yield* TestClock.adjust(0)
        expect(toasts).toEqual([])
        expect(JSON.stringify(yield* TestConsole.logLines)).not.toContain("request-only changes undone")
        expect(holds.outstanding(current.root.id)).toBe(0)
        yield* jobs.cancel("compact-partner")
      }),
    )

  for (const id of ["claude-opus-5-5", "fable-5-1", "fable-5-2", "claude-sonnet-5-5", "claude-haiku-5-5"])
    it.effect(`compact model default permits capture: ${id}`, () =>
      Effect.gen(function* () {
        const current = yield* setup
        const attempt = yield* current.holds.acquire(current.root.id)
        if (!attempt) return yield* Effect.die("missing attempt")
        const prepared = yield* current.prepare(attempt, { ...model("plugin", id), notices: { default: "refuse" } })
        const result = yield* LLMClient.generate(prepared.request, prepared.options).pipe(
          Effect.provide(current.response()),
        )
        expect(yield* attempt.accept(true, result.usage)).toBe(true)
      }),
    )

  it.effect("a real refusing request still removes a volatile tail and reports its warning/toast", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const bus = yield* Bus.Service
      const toasts: unknown[] = []
      yield* bus.listen((event) =>
        Effect.sync(() => {
          if (event.type === TuiEvent.ToastShow.type) toasts.push(event.data)
        }),
      )
      yield* current.hooks.register("session", "context", (event) =>
        Effect.sync(() => {
          event.tail = [Message.user("undeclared request-only addition")]
        }),
      )
      const attempt = yield* current.holds.acquire(current.root.id)
      if (!attempt) return yield* Effect.die("missing attempt")
      const prepared = yield* current.prepare(attempt, { ...model(), notices: { default: "refuse" } })
      expect(prepared.event.tail).toEqual([])
      expect(JSON.stringify(prepared.request.messages)).not.toContain("undeclared request-only addition")
      const result = yield* LLMClient.generate(prepared.request, prepared.options).pipe(
        Effect.provide(current.response()),
      )
      expect(yield* attempt.accept(true, result.usage)).toBe(true)
      const capture = current.holds.get(current.root.id)
      expect(capture?.request.body._tag).toBe("Uint8Array")
      if (capture?.request.body._tag === "Uint8Array")
        expect(new TextDecoder().decode(capture.request.body.body)).not.toContain("undeclared request-only addition")
      yield* TestClock.adjust(0)
      expect(toasts).toContainEqual(expect.objectContaining({ title: "Request-only content" }))
      expect(JSON.stringify(yield* TestConsole.logLines)).toContain("request-only changes undone")
    }),
  )
})
