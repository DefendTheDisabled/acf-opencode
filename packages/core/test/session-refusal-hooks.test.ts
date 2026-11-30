// CP-ocp-075 T-18, T-20c and T-22: real activation/primary/lowering with fake plugins, no network or credentials.
import { describe, expect } from "bun:test"
import { Message } from "@opencode/ai"
import { Auth } from "@opencode/ai/route"
import { compileRequest } from "@opencode/ai/testing"
import { AnthropicMessages } from "@opencode/ai/protocols"
import { Agent } from "@opencode/schema/agent"
import { Money } from "@opencode/schema/money"
import { Session } from "@opencode/schema/session"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRefusal } from "@opencode/core/session/refusal"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { fromPromise } from "@opencode/plugin/promise/adapter"
import { Cause, DateTime, Effect, Exit, Logger, References } from "effect"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(PluginTestLayer)
const SLOW = 30_000

interface Probe {
  messages: Message[]
  tail?: Message[]
  readonly model: { readonly providerID: string }
  readonly notices?: { readonly requestOnly: string; readonly source: string }
  readonly declare?: (ids: ReadonlyArray<string>) => void
}
type Hook = (event: Probe) => void | Promise<void>
interface Wiring {
  readonly providerID?: string
  readonly source?: NonNullable<Plugin.Generation["source"]>
}
const filter = (wiring: Wiring) => (wiring.providerID === undefined ? undefined : { providerID: wiring.providerID })
const sourced = (wiring: Wiring) => (wiring.source === undefined ? {} : { source: wiring.source })
const effectPlugin = (id: string, hook: (event: Probe) => void, wiring: Wiring = {}): Plugin.Generation => ({
  id,
  revision: "1",
  ...sourced(wiring),
  effect: (ctx) =>
    ctx.session.hook("context", (event) => Effect.sync(() => hook(event)), filter(wiring)).pipe(Effect.asVoid),
})
const promisePlugin = (id: string, hook: Hook, wiring: Wiring = {}): Plugin.Generation => ({
  ...fromPromise({
    id,
    async setup(ctx) {
      await ctx.session.hook("context", (event) => hook(event), filter(wiring))
    },
  }),
  revision: "1",
  ...sourced(wiring),
})
const transport = SessionModelTransport.Service.of({
  bind: () => ({ execute: () => Effect.die("unused WebSocket execution") }),
  close: () => Effect.void,
  closeAll: Effect.void,
})
const sessionFor = (id: string) =>
  Session.Info.make({
    id: Session.ID.make(id),
    projectID: Project.ID.global,
    cost: Money.USD.zero,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
    location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
  })
const modelFor = (provider: string, policy: "allow" | "refuse") => {
  const resolved = SessionRunnerModel.resolved(
    AnthropicMessages.route
      .with({ endpoint: { baseURL: "https://api.anthropic.test/v1/" }, auth: Auth.header("x-api-key", "test") })
      .model({ id: "claude-sonnet-4-5", provider }),
    {
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      cost: [],
      limit: { context: 200_000, output: 32_000 },
      // CP-ocp-108: a plugin default can only tighten, so the allow case is the user's opt-in.
      notices: policy === "allow" ? { requestOnly: policy } : { default: policy },
    },
  )
  // Catalog aliases can differ from the route's physical provider; hooks filter the catalog identity.
  return { ...resolved, ref: Model.Ref.make({ ...resolved.ref, providerID: Provider.ID.make(provider) }) }
}
const history = () => [
  Message.make({ id: "msg_1", role: "user", content: "first question" }),
  Message.make({ id: "msg_2", role: "assistant", content: "first answer" }),
  Message.make({ id: "msg_3", role: "user", content: "second question" }),
]
interface Run {
  readonly messages?: Message[]
  readonly provider?: string
  readonly policy?: "allow" | "refuse"
  readonly session?: string
}
const prepare = (requests: SessionModelRequest.Interface, run: Run = {}) =>
  requests.primary({
    session: sessionFor(run.session ?? `ses_hooks_${crypto.randomUUID()}`),
    agent: Agent.ID.make("build"),
    model: modelFor(run.provider ?? "anthropic", run.policy ?? "refuse"),
    system: [{ type: "text" as const, text: "Base agent" }],
    messages: run.messages ?? history(),
  })
const setup = Effect.fnUntraced(function* (generations: ReadonlyArray<Plugin.Generation>) {
  const plugins = yield* Plugin.Service
  yield* plugins.activate(generations)
  yield* plugins.awaitActivation
  return yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
})
interface Logged {
  readonly message: unknown
}
const capture = () => {
  const entries: Logged[] = []
  const logger = Logger.make((entry) => void entries.push({ message: entry.message }))
  return { entries, layer: Logger.layer([logger]) }
}
const UNDONE = "context hook: request-only changes undone"
const COST = "context hook: refusal barrier cost"
interface Undone {
  readonly plugin: string
  readonly counts: Readonly<Record<string, number>>
}
interface Cost {
  readonly session: string
  readonly messages: number
  readonly plugins: ReadonlyArray<{ readonly plugin: string; readonly copy: number; readonly apply: number }>
}
const payloads = <T>(entries: ReadonlyArray<Logged>, title: string) =>
  entries.flatMap((entry) =>
    Array.isArray(entry.message) && entry.message[0] === title ? [entry.message[1] as T] : [],
  )
const texts = (messages: ReadonlyArray<Message>) =>
  messages.map((message) => message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""))
const wireTexts = (body: unknown) =>
  (body as { messages: Array<{ content: Array<Record<string, unknown>> }> }).messages.flatMap((message) =>
    message.content.flatMap((part) => (typeof part.text === "string" ? [part.text] : [])),
  )
// The matching/nonmatching pair calibrates this uncopyable-data probe on the same primary path.
const uncopyable = () => [
  // The request message carries the stored message's `metadata` (see `withMetadata` in model-request.ts), which
  // `Message.make` does not take, so it is spread on the way that function does.
  {
    ...Message.make({ id: "msg_1", role: "user", content: "conversation holding data a guarded copy refuses" }),
    metadata: { opaque: new Map() },
  },
  Message.make({ id: "msg_2", role: "assistant", content: "ordinary answer" }),
]

describe("CP-ocp-075 hook fixtures: owners, provider-filtered callbacks, cost line", () => {
  it.effect(
    "T-18 real activation attributes Effect, Promise, SDK and source-less plugins",
    () =>
      Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        const original = history()
        const before = texts(original)
        const ran: string[] = []
        const entered: Record<string, string[]> = {}
        const shared: Record<string, boolean> = {}
        const observe = (name: string, event: Probe) => {
          ran.push(name)
          entered[name] = texts(event.messages)
          shared[name] = event.messages[0] === original[0]
        }
        const stray = (name: string) => (event: Probe) => {
          observe(name, event)
          event.messages.push(Message.user(`stray from ${name}`))
        }
        yield* hooks.register("session", "context", (event) => Effect.sync(() => stray("unowned")(event)))
        const requests = yield* setup([
          effectPlugin("effect-external", stray("effect-external"), {
            source: { type: "package", target: "fixture-effect" },
          }),
          promisePlugin(
            "promise-external",
            async (event) => {
              await Promise.resolve()
              stray("promise-external")(event)
            },
            { source: { type: "local", path: "/fixture/promise-external.ts" } },
          ),
          effectPlugin(
            "builtin-fixture",
            (event) => {
              observe("builtin-fixture", event)
              event.messages.push(Message.user("builtin marker"))
            },
            { source: { type: "builtin" } },
          ),
          effectPlugin("sdk-instance", stray("sdk-instance"), { source: { type: "sdk" } }),
          effectPlugin("sourceless", stray("sourceless")),
          effectPlugin("filtered-out", stray("filtered-out"), {
            providerID: "not-anthropic",
            source: { type: "package", target: "fixture-filtered" },
          }),
          effectPlugin("filtered-in", stray("filtered-in"), {
            providerID: "anthropic",
            source: { type: "package", target: "fixture-filtered" },
          }),
        ])
        const log = capture()
        const prepared = yield* prepare(requests, { messages: original }).pipe(Effect.provide(log.layer))
        expect(ran).toEqual([
          "unowned",
          "effect-external",
          "promise-external",
          "builtin-fixture",
          "sdk-instance",
          "sourceless",
          "filtered-in",
        ])
        expect(shared).toEqual({
          unowned: false,
          "effect-external": false,
          "promise-external": false,
          "builtin-fixture": true,
          "sdk-instance": false,
          sourceless: false,
          "filtered-in": false,
        })
        expect(entered["effect-external"]).toEqual(before)
        expect(entered["promise-external"]).toEqual(before)
        expect(entered["sdk-instance"]).toEqual([...before, "builtin marker"])
        expect(entered["filtered-in"]).toEqual([...before, "builtin marker"])
        expect(texts(prepared.request.messages)).toEqual([...before, "builtin marker"])
        const undone = payloads<Undone>(log.entries, UNDONE)
        expect(undone.map((item) => item.plugin)).toEqual([
          "unknown plugin",
          "effect-external",
          "promise-external",
          "sdk-instance",
          "sourceless",
          "filtered-in",
        ])
        for (const item of undone) expect(item.counts.added).toBe(1)
      }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
    SLOW,
  )

  it.effect("T-18 nonmatching external callback neither runs nor incurs a guarded copy", () =>
    Effect.gen(function* () {
      const ran: string[] = []
      const requests = yield* setup([
        effectPlugin("filtered-out", () => void ran.push("filtered-out"), {
          providerID: "not-anthropic",
          source: { type: "package", target: "fixture-filtered" },
        }),
      ])
      const messages = uncopyable()
      const prepared = yield* prepare(requests, { messages })
      expect(ran).toEqual([])
      expect(texts(prepared.request.messages)).toEqual(texts(messages))
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("T-18 matching external callback copies the confusable uncopyable conversation", () =>
    Effect.gen(function* () {
      const ran: string[] = []
      const requests = yield* setup([
        effectPlugin("matching", () => void ran.push("matching"), {
          providerID: "anthropic",
          source: { type: "package", target: "fixture-matching" },
        }),
      ])
      const exit = yield* prepare(requests, { messages: uncopyable() }).pipe(Effect.exit)
      expect(ran).toEqual([])
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(SessionRefusal.CopyError)
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("T-18 matching builtin runs on the shared event and copies nothing", () =>
    Effect.gen(function* () {
      const ran: string[] = []
      const requests = yield* setup([
        effectPlugin("builtin-matching", () => void ran.push("builtin-matching"), {
          providerID: "anthropic",
          source: { type: "builtin" },
        }),
      ])
      const messages = uncopyable()
      const prepared = yield* prepare(requests, { messages })
      expect(ran).toEqual(["builtin-matching"])
      expect(texts(prepared.request.messages)).toEqual(texts(messages))
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect(
    "T-20c filtered roster executes under logical anthropic, not a generic provider on the same route",
    () =>
      Effect.gen(function* () {
        const before = texts(history())
        const ran: string[] = []
        const seen: Record<string, unknown> = {}
        const observe = (name: string, event: Probe) => {
          ran.push(name)
          seen[name] = { provider: event.model.providerID, notices: event.notices, declare: typeof event.declare }
        }
        const requests = yield* setup([
          effectPlugin("provider-auth-like", (event) => observe("provider-auth-like", event), {
            providerID: "anthropic",
            source: { type: "package", target: "fixture-provider-auth" },
          }),
          effectPlugin(
            "icm-like",
            (event) => {
              observe("icm-like", event)
              const row = event.messages.find((message) => message.id === "msg_3")!
              Object.assign(row, { content: [...row.content, Message.text("[icm-like tag]")] })
              event.declare?.(["msg_3"])
            },
            { providerID: "anthropic", source: { type: "package", target: "fixture-icm" } },
          ),
          promisePlugin("sams-like", (event) => observe("sams-like", event), {
            providerID: "anthropic",
            source: { type: "package", target: "fixture-sams" },
          }),
          effectPlugin("unfiltered-control", (event) => observe("unfiltered-control", event), {
            source: { type: "package", target: "fixture-control" },
          }),
        ])
        const run = Effect.fnUntraced(function* (provider: string) {
          ran.length = 0
          for (const key of Object.keys(seen)) delete seen[key]
          const log = capture()
          const prepared = yield* prepare(requests, { provider }).pipe(Effect.provide(log.layer))
          const body = (yield* compileRequest(prepared.request)).body
          return { ran: [...ran], seen: { ...seen }, prepared, body, undone: payloads<Undone>(log.entries, UNDONE) }
        })
        const policy = { requestOnly: "refuse", source: "plugin" }
        const anthropic = yield* run("anthropic")
        expect(anthropic.ran).toEqual(["provider-auth-like", "icm-like", "sams-like", "unfiltered-control"])
        for (const name of anthropic.ran)
          expect(anthropic.seen[name]).toEqual({ provider: "anthropic", notices: policy, declare: "function" })
        expect(anthropic.undone).toEqual([])
        expect(texts(anthropic.prepared.request.messages)).toEqual([
          before[0],
          before[1],
          "second question[icm-like tag]",
        ])
        expect(anthropic.prepared.request.messages.some((message) => message.requestOnly === true)).toBe(false)
        expect(wireTexts(anthropic.body).join("\n")).toContain("[icm-like tag]")
        const generic = yield* run("acme-gateway")
        expect(generic.ran).toEqual(["unfiltered-control"])
        expect(generic.seen["unfiltered-control"]).toEqual({
          provider: "acme-gateway",
          notices: policy,
          declare: "function",
        })
        expect(generic.undone).toEqual([])
        expect(texts(generic.prepared.request.messages)).toEqual(before)
        expect(wireTexts(generic.body).join("\n")).not.toContain("[icm-like tag]")
      }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
    SLOW,
  )

  it.effect(
    "T-22 debug cost line counts guarded plugins; quiet logging and allow change no request",
    () =>
      Effect.gen(function* () {
        const requests = yield* setup([
          effectPlugin("cost-effect", () => {}, { source: { type: "package", target: "fixture-cost-effect" } }),
          promisePlugin("cost-promise", () => {}, { source: { type: "local", path: "/fixture/cost-promise.ts" } }),
          effectPlugin("cost-builtin", () => {}, { source: { type: "builtin" } }),
        ])
        const run = Effect.fnUntraced(function* (policy: "allow" | "refuse", level: "Debug" | "Info") {
          const log = capture()
          const prepared = yield* prepare(requests, { policy, session: "ses_hooks_cost" }).pipe(
            Effect.provide(log.layer),
            Effect.provideService(References.MinimumLogLevel, level),
          )
          return {
            prepared,
            body: (yield* compileRequest(prepared.request)).body,
            cost: payloads<Cost>(log.entries, COST),
            undone: payloads<Undone>(log.entries, UNDONE),
          }
        })
        const loud = yield* run("refuse", "Debug")
        expect(loud.cost).toHaveLength(1)
        const line = loud.cost[0]!
        expect(line.session).toBe("ses_hooks_cost")
        expect(line.messages).toBe(3)
        expect(line.plugins.map((item) => item.plugin)).toEqual(["cost-effect", "cost-promise"])
        for (const item of line.plugins) {
          expect(Number.isFinite(item.copy) && item.copy >= 0).toBe(true)
          expect(Number.isFinite(item.apply) && item.apply >= 0).toBe(true)
        }
        expect(loud.undone).toEqual([])
        const quiet = yield* run("refuse", "Info")
        expect(quiet.cost).toEqual([])
        expect(texts(quiet.prepared.request.messages)).toEqual(texts(loud.prepared.request.messages))
        expect(quiet.body).toEqual(loud.body)
        const allowed = yield* run("allow", "Debug")
        expect(allowed.cost).toEqual([])
        expect(allowed.undone).toEqual([])
      }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
    SLOW,
  )
})
