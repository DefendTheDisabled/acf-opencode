// CP-ocp-097 A7 PR09. Based on Associate-Opus's joined preRender capture/accept probe.
import { expect } from "bun:test"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Job } from "@opencode/core/job"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Session } from "@opencode/core/session"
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
import { advance } from "./lib/clock"
import { testEffect } from "./lib/effect"
import { makePluginRunnerTestLayer } from "./plugin/fixture"

const selected = model()
const usage = { cache_read_input_tokens: 120, cache_creation_input_tokens: 0, output_tokens: 0 }
const state = Effect.gen(function* () {
  return {
    tool: false,
    called: false,
    calls: 0,
    delegating: false,
    acquisitions: [] as Session.ID[],
    pings: [] as boolean[],
    release: yield* Deferred.make<void>(),
    holding: yield* Deferred.make<void>(),
    held: yield* Deferred.make<void>(),
  }
})
class Run extends Context.Service<Run, Effect.Success<typeof state>>()("test/prerender-hold") {}
const layer = Layer.unwrap(
  Effect.gen(function* () {
    const run = yield* state
    return makePluginRunnerTestLayer([
      LayerNodePlatform.httpClient.replace(
        handlerLayer((input) =>
          Effect.gen(function* () {
            const body: {
              messages: Array<{ content: Array<{ text?: string }> }>
              tools?: Array<{ name: string }>
            } = JSON.parse(input.text)
            const ping =
              body.messages.at(-1)?.content.some((part) => part.text?.includes("keepalive session cache")) ?? false
            run.pings.push(ping)
            if (ping) {
              yield* Deferred.succeed(run.holding, undefined)
              yield* Deferred.await(run.held)
            }
            const tool = !ping && run.tool && !run.called && body.tools?.some((tool) => tool.name.includes("child"))
            if (tool) run.called = true
            return input.respond(frames(tool ? "tool_use" : "end_turn", usage, Boolean(tool)), {
              headers: { "content-type": "text/event-stream" },
            })
          }),
        ),
      ),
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
        // ACF: v2.4.3's runner model service also selects (context reads it); it selects the one model resolved.
        Layer.succeed(SessionRunnerModel.Service, {
          select: () => Effect.succeed({ info: info(selected), variant: undefined }),
          resolve: () => Effect.succeed(selected),
        }),
      ),
      // ACF: CP-ocp-116. A hold resolves the same available model afresh.
      Model.node.replace(Layer.mock(Model.Service, { available: () => Effect.succeed([info(selected)]) })),
      ModelResolver.node.replace(Layer.mock(ModelResolver.Service, { resolveModel: () => Effect.succeed(selected) })),
    ]).pipe(Layer.provideMerge(Layer.succeed(Run, run)))
  }),
)
const it = testEffect(layer)

for (const kind of ["presentation", "state-only"] as const)
  it.effect(`A7 PR09 ${kind} preRender commit joins fresh hold capture and acceptance`, () =>
    Effect.gen(function* () {
      const current = yield* setup
      const run = yield* Run
      const holds = yield* CacheHold.Service
      const agents = yield* Agent.Service
      yield* agents.transform((editor) => editor.update(Agent.defaultID, (agent) => void (agent.mode = "primary")))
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
      yield* prompt("warmup")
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
                id: "prerender-child",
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
              const live = (yield* jobs.live).find((job) => job.id === "prerender-child")!
              yield* jobs.ready(live.id, live.generation, undefined)
              run.delegating = true
              yield* live.outcome
              return { output: {}, content: "done" }
            }),
        }),
      )
      const acquired = run.acquisitions.filter((id) => id === current.root.id).length
      const observed = { preRender: 0, project: 0, floor: 0, prepared: 0, committed: 0, before: -1, after: -1 }
      const original = yield* bus.publish(SessionEvent.Synthetic, {
        sessionID: current.root.id,
        text: "original prerender target",
      })
      const commits = yield* ContextCommit.make(holds.invalidate)
      const owners = yield* ContextOwners.Service
      yield* owners.register("icm", {
        owner: "icm",
        api: 1,
        owns: (id) => Effect.succeed(id === current.root.id),
        labels: null,
        hooks: {
          preRender: (facts) =>
            Effect.gen(function* () {
              observed.preRender++
              if (observed.preRender !== 1) return
              observed.before = holds.epoch(current.root.id) ?? -1
              const result = yield* commits.commit("icm", current.root.id, {
                base: facts.revision,
                author: { kind: "preparation" },
                records:
                  kind === "presentation"
                    ? [
                        {
                          id: "short",
                          kind: "replace",
                          field: "text",
                          target: { messageID: SessionMessage.ID.fromEvent(original.id) },
                          value: "short prerender replacement",
                        },
                      ]
                    : [],
                ...(kind === "state-only" ? { state: { version: 1, blob: "state only" } } : {}),
              })
              if (result.ok) observed.committed++
              observed.after = holds.epoch(current.root.id) ?? -1
            }),
          project: () => Effect.sync(() => ({ figure: (++observed.project, 100), overTrigger: false })),
          floor: () => Effect.sync(() => (observed.floor++, {})),
          prepared: () => Effect.sync(() => void observed.prepared++),
          lifecycle: () => Effect.void,
        },
      })
      run.tool = true
      const active = yield* prompt("delegate work").pipe(Effect.forkScoped)
      yield* Effect.raceFirst(
        advance(() => run.delegating),
        Fiber.join(active).pipe(Effect.andThen(Effect.die("runner ended before delegation"))),
      )
      const capture = holds.get(current.root.id)
      expect(observed.committed).toBe(1)
      expect(observed).toMatchObject({ preRender: 1, project: 1, floor: 0, prepared: 1 })
      expect(observed.after).toBe(observed.before + (kind === "presentation" ? 1 : 0))
      expect(run.acquisitions.filter((id) => id === current.root.id).length - acquired).toBe(
        kind === "presentation" ? 2 : 1,
      )
      expect(capture?.expected).toBe(120)
      expect(holds.outstanding(current.root.id)).toBe(0)
      // The observed request is the one actually sent: the hook received exactly these bytes.
      if (capture) {
        const body = new TextDecoder().decode(capture.body)
        expect(current.originals).toHaveLength(2)
        expect(body).toBe(current.originals.at(-1)!)
        if (kind === "presentation") {
          expect(body).toContain("short prerender replacement")
          expect(body).not.toContain("original prerender target")
        }
        if (kind === "state-only") expect(body).toContain("original prerender target")
      }
      expect(JSON.stringify(yield* TestConsole.logLines)).toContain('"event":"armed"')
      yield* TestClock.adjust("50 minutes")
      yield* Deferred.await(run.holding)
      expect(holds.wait(current.root.id)?.holds).toBe(1)
      yield* Deferred.succeed(run.held, undefined)
      yield* TestClock.adjust(0)
      expect(run.pings.filter(Boolean)).toHaveLength(1)
      yield* Deferred.succeed(run.release, undefined)
      yield* Fiber.join(active)
      expect(run.calls).toBe(1)
      expect(holds.get(current.root.id)).toBeUndefined()
      expect(holds.outstanding(current.root.id)).toBe(0)
    }),
  )
