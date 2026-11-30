import { expect } from "bun:test"
import { LanguageModel } from "@opencode/ai/effect"
import { AnthropicMessages } from "@opencode/ai/protocols"
import { CacheHoldReplay } from "@opencode/core/acf/cache-hold/replay"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextStore } from "@opencode/core/acf/context/store"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Location } from "@opencode/core/location"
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
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { Document, Event, Info } from "@opencode/schema/config"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { Context, Effect, Layer, Schema } from "effect"
import { HttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import { handlerLayer } from "../../../../ai/test/lib/http"
import { catalog, dependencies, frames, hour, info, model, outputs } from "../../fixture/cache-hold"
import { testEffect } from "../../lib/effect"
import { makePluginRunnerTestLayer } from "../../plugin/fixture"

const anchorText = "stable conversation anchor"
const priorText = "unmanaged suffix before application"
const revisedText = "managed suffix after application"
const usage = { input_tokens: 12, cache_read_input_tokens: 120, cache_creation_input_tokens: 0 }
const existing = model("api")
const selected: ModelResolver.Resolved = {
  ...existing,
  model: LanguageModel.update(existing.model, {
    route: existing.model.route.with({ endpoint: { baseURL: AnthropicMessages.DEFAULT_BASE_URL } }),
  }),
  cache: { ttl: "1h" },
}

type Block = { readonly text?: string; cache_control?: typeof hour }
type Body = {
  readonly system: readonly Block[]
  readonly messages: ReadonlyArray<{ readonly role: string; readonly content: readonly Block[] }>
  readonly cache_control?: unknown
}
const body = (bytes: string): Body => JSON.parse(bytes)
const blocks = (wire: Body) => wire.messages.flatMap((message) => message.content)
const block = (wire: Body, text: string) => {
  const matches = blocks(wire).filter((part) => part.text === text)
  expect(matches).toHaveLength(1)
  return matches[0]!
}

class Wire extends Context.Service<
  Wire,
  { readonly sent: string[]; readonly captures: CacheHold.Capture[]; primaries: number }
>()("test/cache-anchor-hold") {}
const layer = Layer.unwrap(
  Effect.sync(() => {
    const wire = { sent: [] as string[], captures: [] as CacheHold.Capture[], primaries: 0 }
    return makePluginRunnerTestLayer([
      LayerNodePlatform.httpClient.replace(
        handlerLayer((input) =>
          Effect.sync(() => {
            const request = body(input.text)
            const ping = request.messages.at(-1)?.content[0]?.text === CacheHoldReplay.text
            const tool = !ping && wire.primaries++ === 0
            wire.sent.push(input.text)
            return input.respond(frames(tool ? "tool_use" : "end_turn", usage, tool, ping ? 0 : 1), {
              headers: { "content-type": "text/event-stream" },
            })
          }),
        ),
      ),
      CacheHold.node.replace(
        CacheHold.node.mapLayer((base) =>
          Layer.effect(
            CacheHold.Service,
            Effect.map(CacheHold.Service, (holds) => ({
              ...holds,
              acquire: (id) =>
                holds.acquire(id).pipe(
                  Effect.map(
                    (attempt) =>
                      attempt && {
                        ...attempt,
                        accept: (accepted, usage) =>
                          attempt.accept(accepted, usage).pipe(
                            Effect.tap((installed) =>
                              Effect.sync(() => {
                                const capture = holds.get(id)
                                if (installed && capture) wire.captures.push(capture)
                              }),
                            ),
                          ),
                      },
                  ),
                ),
            })),
          ).pipe(Layer.provide(base)),
        ),
      ),
      Snapshot.node.replace(Snapshot.noopLayer),
      ToolOutput.node.replace(outputs),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, {
          select: () => Effect.succeed({ info: info(selected), variant: selected.ref.variant }),
          resolve: () => Effect.succeed(selected),
        }),
      ),
      Model.node.replace(Layer.mock(Model.Service, { available: () => Effect.succeed([info(selected)]) })),
      ModelResolver.node.replace(Layer.mock(ModelResolver.Service, { resolveModel: () => Effect.succeed(selected) })),
    ]).pipe(Layer.provideMerge(Layer.succeed(Wire, wire)))
  }),
)

testEffect(layer).effect(
  "CP126 lead 2: an anchor adds no cache-hold invalidation; replay keeps the captured points",
  () =>
    Effect.gen(function* () {
      const wire = yield* Wire
      const holds = yield* CacheHold.Service
      const owners = yield* ContextOwners.Service
      const store = yield* ContextStore.Service
      const sessions = yield* Session.Service
      const runner = yield* SessionRunner.Service
      const bus = yield* Bus.Service
      const location = yield* Location.Service
      const http = yield* HttpClient.HttpClient
      yield* (yield* Agent.Service).transform((editor) =>
        editor.update(Agent.defaultID, (agent) => void (agent.mode = "primary")),
      )
      yield* (yield* Config.Test).setEntries([
        new Document({ type: "document", info: new Info({ cache_hold: { enabled: true } }) }),
      ])
      yield* bus.publish(Event.Updated, {})
      yield* TestClock.adjust(0)
      const invalidations: string[] = []
      const commits = yield* ContextCommit.make((id, reason) =>
        Effect.sync(() => void invalidations.push(reason)).pipe(Effect.andThen(holds.invalidate(id, reason))),
      )
      const seed = Effect.fnUntraced(function* (declare: boolean) {
        const session = yield* sessions.create({
          title: "cache-anchor application",
          location: Location.Ref.make({ directory: location.directory, workspaceID: location.workspaceID }),
        })
        const row = (text: string) =>
          bus
            .publish(SessionEvent.Synthetic, { sessionID: session.id, text })
            .pipe(Effect.map((event) => SessionMessage.ID.fromEvent(event.id)))
        const anchor = yield* row(anchorText)
        const target = yield* row(priorText)
        return { session, anchor, target, declare, projected: [] as number[] }
      })
      const control = yield* seed(false)
      const declaring = yield* seed(true)
      const cases = new Map([control, declaring].map((trial) => [trial.session.id, trial]))
      yield* owners.register("anchor-test", {
        owner: "anchor-test",
        api: 1,
        labels: null,
        owns: (id) => Effect.succeed(cases.has(id)),
        hooks: {
          preRender: () => Effect.void,
          project: (input) =>
            Effect.sync(() => {
              const trial = cases.get(input.sessionID)!
              expect([...input.sources.values()].some((source) => source.row === trial.anchor)).toBe(true)
              trial.projected.push(holds.epoch(input.sessionID) ?? -1)
              return {
                figure: 100,
                overTrigger: false,
                ...(trial.declare ? { cacheAnchor: { row: trial.anchor } } : {}),
              }
            }),
          floor: () => Effect.die("no floor expected"),
          prepared: () => Effect.void,
          lifecycle: () => Effect.void,
        },
      })
      yield* (yield* Tool.Service).transform((editor) =>
        editor.add({
          name: "child", // The shared SSE fixture's call drives the real tool-call author path for the application.
          description: "Apply a prepared context edit",
          input: Schema.Struct({}),
          output: Schema.Struct({}),
          options: { codemode: false },
          execute: (_, context) =>
            Effect.gen(function* () {
              const id = context.sessionID
              const trial = cases.get(id)!
              const capture = holds.get(id)
              if (!capture) return yield* Effect.die("the first accepted primary installed no hold capture")
              expect(capture).toMatchObject({ expected: 120, lifetime: 3_600_000, interval: 3_000_000 })
              expect(trial.projected).toEqual([capture.epoch])
              const original = new TextDecoder().decode(capture.body)
              expect(original).toBe(wire.sent[0]!)
              const sent = body(original)
              expect(sent.cache_control).toBeUndefined()

              const replay = yield* CacheHoldReplay.send(
                capture,
                dependencies(
                  catalog(selected),
                  Effect.sync(() => (holds.get(id) === capture ? undefined : "replaced")),
                ),
              ).pipe(Effect.provideService(HttpClient.HttpClient, http))
              expect(replay).toMatchObject({ type: "full", read: 120, creation: 0 })
              expect(body(wire.sent[1]!)).toEqual({ ...sent, messages: [...sent.messages, CacheHoldReplay.ping] })
              expect(trial.projected).toEqual([capture.epoch])
              expect(holds.get(id)).toBe(capture)
              expect(holds.epoch(id)).toBe(capture.epoch)

              const state = yield* store.session(id)
              if (!state) return yield* Effect.die("owner not enrolled")
              const applied = yield* commits.commit("anchor-test", id, {
                base: state.revision,
                author: { kind: "tool-call", messageID: context.messageID, callID: context.id },
                records: [
                  {
                    kind: "replace",
                    id: "application",
                    field: "text",
                    target: { messageID: trial.target },
                    value: revisedText,
                  },
                ],
              })
              expect(applied).toMatchObject({ ok: true })
              expect(holds.epoch(id)).toBe(capture.epoch + 1)
              expect(holds.get(id)).toBeUndefined()
              return { output: {}, content: "context edit applied" }
            }),
        }),
      )
      const drive = Effect.fnUntraced(function* (trial: typeof control) {
        wire.sent.length = 0
        wire.captures.length = 0
        wire.primaries = 0
        invalidations.length = 0
        const id = trial.session.id
        yield* sessions.prompt({ sessionID: id, text: "Apply the context edit", resume: false })
        yield* runner.drain({ sessionID: id })
        expect(wire.primaries).toBe(2)
        expect(wire.sent).toHaveLength(3)
        expect(invalidations).toEqual([AcfContextEvent.Committed.type])
        const [before, after] = trial.projected
        expect(trial.projected).toEqual([before, before! + 1])
        expect(holds.epoch(id)).toBe(after!)
        expect(wire.captures.map((capture) => capture.epoch)).toEqual(trial.projected)
        expect(wire.captures.map((capture) => new TextDecoder().decode(capture.body))).toEqual([
          wire.sent[0],
          wire.sent[2],
        ])
        for (const capture of wire.captures)
          expect(capture).toMatchObject({ expected: 120, lifetime: 3_600_000, interval: 3_000_000 })
        const first = body(wire.sent[0]!)
        const second = body(wire.sent[2]!)
        expect(block(first, priorText)).toBeDefined()
        expect(block(second, revisedText)).toBeDefined()
        for (const sent of [first, second]) {
          expect(sent.cache_control).toBeUndefined()
          expect(sent.system[0]!.cache_control).toEqual(trial.declare ? undefined : hour)
          const endpoint = block(sent, anchorText)
          expect(endpoint.cache_control).toEqual(trial.declare ? hour : undefined)
          delete sent.system[0]!.cache_control
          delete endpoint.cache_control
        }
        return { first: JSON.stringify(first), second: JSON.stringify(second), invalidations: invalidations.slice() }
      })
      const ordinary = yield* drive(control)
      expect(yield* drive(declaring)).toEqual(ordinary)
    }),
)
