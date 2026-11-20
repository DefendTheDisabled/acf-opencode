// ACF: CP-ocp-116 §3.11 item 1 (acceptance A1 and A2). One offline run through the real session runner, the real model
// catalog and ModelResolver, a provider plugin that authenticates requests by replacing a placeholder credential, the
// hold scheduler and a fake upstream. The hold the scheduler sends must hand the plugin's hook exactly what the
// previous replay (07c901eb81) handed it for the same original request, with the same routing inputs, and the upstream
// must receive the same adapted request with only the ping added.
import { describe, expect } from "bun:test"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigProviderPlugin } from "@opencode/core/config/plugin/provider"
import { Job } from "@opencode/core/job"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { Snapshot } from "@opencode/core/snapshot"
import { Tool } from "@opencode/core/tool"
import { ToolOutput } from "@opencode/core/tool-output"
import { Model as ModelSchema } from "@opencode/schema/model"
import { Document, Event, Info } from "@opencode/schema/config"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { Context, Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { TestClock, TestConsole } from "effect/testing"
import { handlerLayer } from "../../ai/test/lib/http"
import { credential, frames, outputs, placeholder, setup, type HookInput } from "./fixture/cache-hold"
import { testEffect } from "./lib/effect"
import { makePluginRunnerTestLayer } from "./plugin/fixture"

/** The ping as 07c901eb81 sent it, frozen here: the candidate's own constant is not the reference. */
const PING =
  "This message is a ping meant to keepalive session cache — request you supply an immediate trivial response."
const full = { cache_read_input_tokens: 120, cache_creation_input_tokens: 0, output_tokens: 0 }
const isPing = (text: string) => text.includes(PING)

type Received = { readonly text: string; readonly headers: Readonly<Record<string, string>> }
const state = Effect.gen(function* () {
  return {
    upstream: [] as Received[],
    called: false,
    entered: yield* Deferred.make<void>(),
    release: yield* Deferred.make<void>(),
  }
})
class Run extends Context.Service<Run, Effect.Success<typeof state>>()("test/cache-hold-parity") {}
const layer = Layer.unwrap(
  Effect.gen(function* () {
    const run = yield* state
    const http = handlerLayer((input) =>
      Effect.sync(() => {
        run.upstream.push({ text: input.text, headers: input.request.headers })
        const body: { tools?: Array<{ name: string }> } = JSON.parse(input.text)
        const ping = isPing(input.text)
        const tool = !ping && !run.called ? body.tools?.find((tool) => tool.name.includes("child"))?.name : undefined
        if (tool) run.called = true
        return input.respond(frames(tool ? "tool_use" : "end_turn", full, Boolean(tool)), {
          headers: { "content-type": "text/event-stream" },
        })
      }),
    )
    // Catalog, resolver, runner model selection and the hold service are all Core's own.
    return makePluginRunnerTestLayer([
      LayerNodePlatform.httpClient.replace(http),
      Snapshot.node.replace(Snapshot.noopLayer),
      ToolOutput.node.replace(outputs),
    ]).pipe(Layer.provideMerge(Layer.succeed(Run, run)))
  }),
)
const it = testEffect(layer)

/** The provider in its production shape: the native Anthropic package, a placeholder key the plugin replaces. */
const install = Effect.fn(function* () {
  const host = yield* PluginHost.make(yield* Plugin.Service)
  const providers = {
    anthropic: {
      package: "aisdk:@ai-sdk/anthropic",
      settings: { apiKey: placeholder, baseURL: "https://anthropic.test/v1/" },
      models: {
        "claude-opus-5-5": {
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          limit: { context: 500_000, output: 10_000 },
        },
      },
    },
  }
  yield* ConfigProviderPlugin.Plugin.effect(host).pipe(
    Effect.provide(
      Config.testLayer([new Document({ type: "document", info: Schema.decodeUnknownSync(Info)({ providers }) })]),
    ),
  )
})

const until = (predicate: Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    for (const _ of Array.from({ length: 100 })) {
      if (yield* predicate) return true
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)))
      yield* TestClock.adjust(0)
    }
    return false
  })
const without = (headers: Readonly<Record<string, string>>) =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== "content-length"))

/** What 07c901eb81's replay handed the hook: the kept pre-hook request, minus content-length, with the ping appended. */
const reference = (original: HookInput) => {
  const parsed = JSON.parse(original.body)
  return {
    url: original.url,
    method: original.method,
    headers: without(original.headers),
    body: JSON.stringify({
      ...parsed,
      messages: [...parsed.messages, { role: "user", content: [{ type: "text", text: PING }] }],
    }),
  }
}

describe("A1/A2 parity through the runner, the real catalog and resolver, and the scheduler", () => {
  it.effect("the scheduled hold hands the plugin's hook what today's replay did, and reads in full", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const run = yield* Run
      yield* install()
      const agents = yield* Agent.Service
      yield* agents.transform((editor) =>
        editor.update(Agent.defaultID, (agent) => {
          agent.mode = "primary"
          agent.model = ModelSchema.Ref.make({
            providerID: Provider.ID.make("anthropic"),
            id: ModelSchema.ID.make("claude-opus-5-5"),
          })
        }),
      )
      // Today's production block, literally.
      const config = yield* Config.Test
      yield* config.setEntries([
        new Document({
          type: "document",
          info: new Info({ experimental: { cache_hold: { enabled: true, interval_seconds: 3000, max_holds: 3 } } }),
        }),
      ])
      yield* (yield* Bus.Service).publish(Event.Updated, {})
      yield* TestClock.adjust(0)
      const holds = yield* CacheHold.Service
      const sessions = yield* Session.Service
      const runner = yield* SessionRunner.Service
      const jobs = yield* Job.Service
      const child = yield* sessions.create({ parentID: current.root.id, title: "parity child" })
      const tools = yield* Tool.Service
      yield* tools.transform((editor) =>
        editor.add({
          name: "child",
          description: "gated child",
          input: Schema.Struct({}),
          output: Schema.Struct({}),
          options: { codemode: false },
          execute: () =>
            Effect.gen(function* () {
              yield* jobs.start({
                id: "parity-child",
                type: "subagent",
                recovery: {
                  kind: "subagent",
                  parentSessionID: current.root.id,
                  childSessionID: child.id,
                  agent: "build",
                  description: "parity wait",
                },
                run: Deferred.await(run.release).pipe(Effect.as("done")),
              })
              const live = (yield* jobs.live).find((job) => job.id === "parity-child")!
              yield* jobs.ready(live.id, live.generation, undefined)
              yield* Deferred.succeed(run.entered, undefined)
              yield* live.outcome
              return { output: {}, content: "done" }
            }),
        }),
      )
      const active = yield* sessions
        .prompt({ sessionID: current.root.id, text: "delegate work", resume: false })
        .pipe(Effect.andThen(runner.drain({ sessionID: current.root.id, force: false })), Effect.forkScoped)
      for (const _ of Array.from({ length: 60 })) {
        if (yield* Deferred.isDone(run.entered)) break
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)))
        yield* TestClock.adjust("1 second")
      }
      yield* Deferred.await(run.entered)

      // Armed from the real request, which went through the real resolver to the native route.
      const capture = holds.get(current.root.id)
      expect(capture).toBeDefined()
      expect(capture?.stamp.package).toBe("@opencode/ai/providers/anthropic")
      const primaries = current.inputs.filter((input) => input.kind === "primary" && !isPing(input.body))
      const original = primaries.at(-1)!
      expect(original.headers["x-api-key"]).toBe(placeholder)
      const originalUpstream = run.upstream.filter((request) => !isPing(request.text)).at(-1)!

      // Due at 3000 s: the scheduler sends one hold.
      yield* TestClock.adjust("50 minutes")
      expect(yield* until(Effect.sync(() => current.inputs.some((input) => isPing(input.body))))).toBe(true)
      expect(yield* until(Effect.sync(() => run.upstream.some((request) => isPing(request.text))))).toBe(true)
      expect(
        yield* until(
          TestConsole.logLines.pipe(Effect.map((lines) => JSON.stringify(lines).includes('"event":"read"'))),
        ),
      ).toBe(true)
      const pings = current.inputs.filter((input) => isPing(input.body))
      expect(pings).toHaveLength(1)
      const held = pings[0]!

      // A1: the hook is called with the original request's routing inputs.
      expect({ sessionID: held.sessionID, agent: held.agent, model: held.model, kind: held.kind }).toEqual({
        sessionID: original.sessionID,
        agent: original.agent,
        model: original.model,
        kind: original.kind,
      })
      // A2: the hook's input equals today's replay of the original request, byte for byte.
      const expected = reference(original)
      expect({ url: held.url, method: held.method, headers: without(held.headers), body: held.body }).toEqual(expected)
      if (held.headers["content-length"] !== undefined)
        expect(Number(held.headers["content-length"])).toBe(new TextEncoder().encode(held.body).byteLength)
      // The plugin's adaptation reaches the upstream unchanged: same headers, same body with the ping added.
      const heldUpstream = run.upstream.filter((request) => isPing(request.text))
      expect(heldUpstream).toHaveLength(1)
      // Trace propagation gives every request its own trace headers after the hooks; everything else is equal.
      const untraced = (headers: Readonly<Record<string, string>>) =>
        Object.fromEntries(
          Object.entries(without(headers)).filter(([name]) => !["b3", "traceparent", "tracestate"].includes(name)),
        )
      expect(untraced(heldUpstream[0]!.headers)).toEqual(untraced(originalUpstream.headers))
      expect(Object.keys(untraced(originalUpstream.headers))).toContain("authorization")
      expect(heldUpstream[0]!.headers.authorization).toBe(`Bearer ${credential}`)
      const sentOriginal = JSON.parse(originalUpstream.text)
      expect(JSON.parse(heldUpstream[0]!.text)).toEqual({
        ...sentOriginal,
        messages: [...sentOriginal.messages, { role: "user", content: [{ type: "text", text: PING }] }],
      })
      // And it reads in full, logged in the form the post-deployment check reads.
      const lines = (yield* TestConsole.logLines) as ReadonlyArray<unknown>
      const read = lines.find(
        (line): line is Record<string, unknown> =>
          typeof line === "object" && line !== null && (line as Record<string, unknown>).event === "read",
      )
      expect(read).toMatchObject({ event: "read", provider: "anthropic", read: 120, creation: 0, expected: 120 })

      yield* Deferred.succeed(run.release, undefined)
      yield* Fiber.join(active)
    }),
  )
})
