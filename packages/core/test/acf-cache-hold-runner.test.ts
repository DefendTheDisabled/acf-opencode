import { describe, expect } from "bun:test"
import { LLMClient } from "@opencode/ai/route"
import { Message, SystemPart } from "@opencode/ai"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Job } from "@opencode/core/job"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Session } from "@opencode/core/session"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionContentFilter } from "@opencode/core/session/content-filter"
import { SessionContext } from "@opencode/core/session/context"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Snapshot } from "@opencode/core/snapshot"
import { Tool } from "@opencode/core/tool"
import { ToolOutput } from "@opencode/core/tool-output"
import { Document, Event, Info } from "@opencode/schema/config"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { Context, Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { TestClock, TestConsole } from "effect/testing"
import { handlerLayer } from "../../ai/test/lib/http"
import { frames, info, model, outputs, setup } from "./fixture/cache-hold"
import { testEffect } from "./lib/effect"
import { makePluginRunnerTestLayer } from "./plugin/fixture"

const selected = model()
const fallback = model("plugin", "fallback")
// ACF: CP-ocp-116. Holds resolve the same available model afresh, so both models are in the catalog.
const available = [info(selected), info(fallback)]
const usage = { cache_read_input_tokens: 120, cache_creation_input_tokens: 0, output_tokens: 0 }
const state = Effect.gen(function* () {
  return {
    retry: false,
    refusal: false,
    compact: false,
    refusing: false,
    fail: false,
    cold: false,
    tool: false,
    called: false,
    calls: 0,
    acquisitions: [] as Session.ID[],
    wire: [] as Array<{ model: string; ping: boolean }>,
    inspect: (_id: Session.ID): number => 0,
    entered: yield* Deferred.make<void>(),
    release: yield* Deferred.make<void>(),
    holding: yield* Deferred.make<void>(),
    held: yield* Deferred.make<void>(),
  }
})
class Run extends Context.Service<Run, Effect.Success<typeof state>>()("test/cache-hold-runner") {}
const layer = Layer.unwrap(
  Effect.gen(function* () {
    const run = yield* state
    const http = handlerLayer((input) =>
      Effect.gen(function* () {
        const body: {
          model: string
          messages: Array<{ content: Array<{ text?: string }> }>
          tools?: Array<{ name: string }>
        } = JSON.parse(input.text)
        const ping =
          body.messages.at(-1)?.content.some((part) => part.text?.includes("keepalive session cache")) ?? false
        run.wire.push({ model: body.model, ping })
        if (ping) {
          yield* Deferred.succeed(run.holding, undefined)
          yield* Deferred.await(run.held)
        }
        if (!ping && run.retry) {
          run.retry = false
          return input.respond("busy", { status: 529 })
        }
        if (!ping && run.refusal) {
          run.refusal = false
          return input.respond(frames("refusal", usage), { headers: { "content-type": "text/event-stream" } })
        }
        const tool =
          !ping && run.tool && !run.called ? body.tools?.find((tool) => tool.name.includes("child"))?.name : undefined
        if (tool) run.called = true
        const measured =
          run.cold && !ping ? { ...usage, cache_read_input_tokens: 0, cache_creation_input_tokens: 120 } : usage
        return input.respond(frames(tool ? "tool_use" : "end_turn", measured, Boolean(tool)), {
          headers: { "content-type": "text/event-stream" },
        })
      }),
    )
    return makePluginRunnerTestLayer([
      LayerNodePlatform.httpClient.replace(http),
      Snapshot.node.replace(Snapshot.noopLayer),
      ToolOutput.node.replace(outputs),
      CacheHold.node.replace(
        CacheHold.node.mapLayer((base) =>
          Layer.effect(
            CacheHold.Service,
            Effect.map(CacheHold.Service, (holds) => ({
              ...holds,
              acquire: (id) =>
                Effect.sync(() => void run.acquisitions.push(id)).pipe(Effect.andThen(holds.acquire(id))),
            })),
          ).pipe(Layer.provide(base)),
        ),
      ),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, {
          // ACF: v2.4.3's runner model service also selects (context reads it); it selects as `resolve` resolves.
          select: (session) =>
            Effect.succeed({ info: info(session.model?.id === "fallback" ? fallback : selected), variant: undefined }),
          resolve: (session) =>
            Effect.succeed(
              session.model?.id === "fallback"
                ? fallback
                : run.refusing
                  ? { ...selected, notices: { default: "refuse" } }
                  : selected,
            ),
        }),
      ),
      Model.node.replace(Layer.mock(Model.Service, { available: () => Effect.succeed(available) })),
      ModelResolver.node.replace(
        Layer.mock(ModelResolver.Service, {
          resolveModel: (entry) => Effect.succeed(entry.id === "fallback" ? fallback : selected),
        }),
      ),
      SessionContext.node.replace(
        SessionContext.node.mapLayer((base) =>
          Layer.effect(
            SessionContext.Service,
            Effect.map(SessionContext.Service, (context) => ({
              ...context,
              select: (id) =>
                Effect.sync(() => {
                  if (run.fail) throw new Error("injected context failure")
                  expect(run.inspect(id)).toBe(1)
                }).pipe(Effect.andThen(context.select(id))),
            })),
          ).pipe(Layer.provide(base)),
        ),
      ),
      SessionCompaction.node.replace(
        SessionCompaction.node.mapLayer((base) =>
          Layer.effect(
            SessionCompaction.Service,
            Effect.map(SessionCompaction.Service, (compaction) => ({
              ...compaction,
              compact: (input) => {
                if (run.compact && input.reason === "auto") {
                  run.compact = false
                  return Effect.succeed({ status: "completed" as const })
                }
                return compaction.compact(input)
              },
            })),
          ).pipe(Layer.provide(base)),
        ),
      ),
    ]).pipe(Layer.provideMerge(Layer.succeed(Run, run)))
  }),
)
const it = testEffect(layer)
const ready = Effect.fnUntraced(function* (warmup = true, refusing = false) {
  const current = yield* setup
  const run = yield* Run
  run.refusing = refusing
  const holds = yield* CacheHold.Service
  run.inspect = holds.outstanding
  const agents = yield* Agent.Service
  yield* agents.transform((editor) =>
    editor.update(Agent.defaultID, (agent) => {
      agent.mode = "primary"
    }),
  )
  const config = yield* Config.Test
  yield* config.setEntries([new Document({ type: "document", info: new Info({ cache_hold: { enabled: true } }) })])
  const bus = yield* Bus.Service
  yield* bus.publish(Event.Updated, {})
  yield* TestClock.adjust(0)
  const sessions = yield* Session.Service
  const runner = yield* SessionRunner.Service
  const prompt = (text: string) =>
    sessions
      .prompt({ sessionID: current.root.id, text, resume: false })
      .pipe(Effect.andThen(runner.drain({ sessionID: current.root.id })))
  if (warmup) yield* prompt("warmup")
  const jobs = yield* Job.Service
  const child = yield* sessions.create({ parentID: current.root.id, title: "fixture child" })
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
          run.calls++
          expect(holds.get(current.root.id)).toBeDefined()
          expect(holds.outstanding(current.root.id)).toBe(0)
          yield* jobs.start({
            id: "runner-child",
            type: "subagent",
            recovery: {
              kind: "subagent",
              parentSessionID: current.root.id,
              childSessionID: child.id,
              agent: "build",
              description: "gated work",
            },
            run: Deferred.await(run.release).pipe(Effect.as("done")),
          })
          const live = (yield* jobs.live).find((job) => job.id === "runner-child")!
          yield* jobs.ready(live.id, live.generation, undefined)
          yield* Deferred.succeed(run.entered, undefined)
          yield* live.outcome
          return { output: {}, content: "done" }
        }),
    }),
  )
  return { ...current, run, holds, prompt, runner }
})

describe("enabled native runner cache-hold wiring", () => {
  for (const mode of ["fresh", "initial", "retry", "fallback", "compacted", "context-floor", "refuse-context"] as const)
    it.effect(`runner ${mode} owns the held attempt and its cleanup`, () =>
      Effect.gen(function* () {
        const current = yield* ready(mode !== "fresh", mode === "refuse-context")
        const run = current.run
        const acquired = run.acquisitions.filter((id) => id === current.root.id).length
        const observed = { preRender: 0, project: 0, floor: 0, prepared: 0 }
        if (mode === "context-floor" || mode === "refuse-context") {
          const original = yield* (yield* Bus.Service).publish(SessionEvent.Synthetic, {
            sessionID: current.root.id,
            text: "original context-floor target",
          })
          yield* (yield* ContextOwners.Service).register("icm", {
            owner: "icm",
            api: 1,
            owns: (id) => Effect.succeed(id === current.root.id),
            labels: null,
            hooks: {
              preRender: () => Effect.sync(() => void observed.preRender++),
              project: () => Effect.sync(() => ({ figure: (++observed.project, 100), overTrigger: true })),
              floor: (facts) =>
                Effect.sync(() => {
                  observed.floor++
                  return {
                    commit: {
                      base: facts.revision,
                      records: [
                        {
                          id: "short",
                          kind: "replace",
                          field: "text",
                          target: { messageID: SessionMessage.ID.fromEvent(original.id) },
                          value: "short context-floor replacement",
                        },
                      ],
                    },
                  }
                }),
              prepared: (facts) =>
                Effect.sync(() => {
                  observed.prepared++
                  expect(facts.floor).toEqual({ mode: "prepare", accepted: "commit" })
                }),
              lifecycle: () => Effect.void,
            },
          })
        }
        run.cold = mode === "fresh"
        run.tool = true
        run.retry = mode === "retry" || mode === "fallback"
        run.refusal = mode === "fallback"
        run.compact = mode === "compacted"
        if (mode === "fallback") {
          const filter = yield* SessionContentFilter.Service
          yield* filter.transform((editor) =>
            editor.configure({ models: { "anthropic/claude-opus-5-5": "anthropic/fallback" }, repeat: 1 }),
          )
        }
        const active = yield* current.prompt("delegate work").pipe(Effect.forkScoped)
        yield* TestClock.adjust("10 seconds")
        // A retry schedules its backoff only once the failed request returns, which can follow any single clock
        // adjustment; keep advancing until the child starts (CP-ocp-094 preparation reads a little more first).
        for (const _ of Array.from({ length: 60 })) {
          if (yield* Deferred.isDone(run.entered)) break
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)))
          if (yield* Deferred.isDone(run.entered)) break
          yield* TestClock.adjust("1 second")
        }
        yield* Effect.raceFirst(
          Deferred.await(run.entered),
          Fiber.join(active).pipe(Effect.andThen(Effect.die("runner ended before delegation"))),
        )
        const capture = current.holds.get(current.root.id)
        expect(capture?.expected).toBe(120)
        expect(current.holds.outstanding(current.root.id)).toBe(0)
        if (mode === "context-floor" || mode === "refuse-context") {
          expect(observed).toEqual({ preRender: 2, project: 2, floor: 1, prepared: 1 })
          expect(run.acquisitions.filter((id) => id === current.root.id).length - acquired).toBe(2)
          if (capture) {
            const body = new TextDecoder().decode(capture.body)
            expect(current.originals).toHaveLength(2)
            expect(body).toBe(current.originals.at(-1)!)
            expect(body).toContain("short context-floor replacement")
            expect(body).not.toContain("original context-floor target")
          }
          expect(JSON.stringify(yield* TestConsole.logLines)).toContain('"event":"armed"')
        }
        expect(run.wire.at(-1)?.model).toBe(mode === "fallback" ? "fallback" : "claude-opus-5-5")
        yield* TestClock.adjust("50 minutes")
        yield* Deferred.await(run.holding)
        expect(current.holds.wait(current.root.id)?.holds).toBe(1)
        if (mode === "initial") {
          const summary = yield* current.requests.compaction({
            session: current.root,
            agent: Agent.defaultID,
            model: selected,
            system: [SystemPart.make("background summary")],
            messages: [Message.user("summary")],
          })
          yield* LLMClient.generate(summary.request, summary.options).pipe(Effect.provide(current.response()))
          expect(current.holds.get(current.root.id)).toBe(capture)
          expect(current.holds.status().circuit).toBe(false)
        }
        yield* Deferred.succeed(run.held, undefined)
        yield* TestClock.adjust(0)
        // The hold's outcome follows the upstream response through the stream drain; wait for its log line.
        const outcome = /"event":"(read|miss|declined)"/
        for (const _ of Array.from({ length: 50 })) {
          if (outcome.test(JSON.stringify(yield* TestConsole.logLines))) break
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)))
          yield* TestClock.adjust(0)
        }
        if (mode === "context-floor" || mode === "refuse-context")
          expect(observed).toEqual({ preRender: 2, project: 2, floor: 1, prepared: 1 })
        // Every mode's single hold is a full read; a miss or decline here would hide behind the ping count.
        expect(JSON.stringify(yield* TestConsole.logLines).match(outcome)?.[1]).toBe("read")
        if (mode === "fresh") {
          expect(JSON.stringify(yield* TestConsole.logLines)).toContain('"event":"armed"')
          expect(current.holds.status().circuit).toBe(false)
        }
        expect(run.wire.filter((call) => call.ping)).toHaveLength(1)
        yield* Deferred.succeed(run.release, undefined)
        yield* Fiber.join(active)
        expect(run.calls).toBe(1)
        expect(current.holds.get(current.root.id)).toBeUndefined()
        expect(current.holds.outstanding(current.root.id)).toBe(0)
      }),
    )
  it.effect("runner endTurn releases a stable no-delegation capture", () =>
    Effect.gen(function* () {
      const current = yield* ready()
      yield* current.prompt("no delegation")
      expect(current.run.wire).toHaveLength(2)
      expect(current.holds.get(current.root.id)).toBeUndefined()
      expect(current.holds.outstanding(current.root.id)).toBe(0)
    }),
  )
  it.effect("runner scope closes its attempt after failed context preparation", () =>
    Effect.gen(function* () {
      const current = yield* ready()
      current.run.fail = true
      expect((yield* current.prompt("fail").pipe(Effect.exit))._tag).toBe("Failure")
      expect(current.holds.outstanding(current.root.id)).toBe(0)
    }),
  )
})
