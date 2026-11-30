// CP-ocp-075 T-3: the allow path keeps a context hook's changes exactly as upstream does.
// ACF: v2.4.3 merge. The native arm compares native-common requests with bytes captured at pure upstream v2.4.3
// (4e517ca498) by the capture copy of this file; the ACF arm locks the request-tail case at the merge (captured with
// CP075_ALLOW_CAPTURE). The earlier goldens (pre-barrier c851dd742d and upstream 9bbb) used the v2.2.5 request shape.
// Executable closures are not serialized; every request field and the complete lowered bodies are compared.
import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Message, SystemPart, ToolDefinition, UserMessage, type LLMRequest } from "@opencode/ai/effect"
import { Auth, Endpoint } from "@opencode/ai/route"
import { compileRequest } from "@opencode/ai/testing"
import { AnthropicMessages } from "@opencode/ai/protocols"
import { App } from "@opencode/core/app"
import { Bus } from "@opencode/core/bus"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionNotice } from "@opencode/core/session/notice"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import type { Tool } from "@opencode/core/tool"
import { Agent } from "@opencode/schema/agent"
import { Money } from "@opencode/schema/money"
import { Session } from "@opencode/schema/session"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { DateTime, Effect, Schema } from "effect"
import { tempGlobalLayer } from "./fixture/global"
import { testEffect } from "./lib/effect"

const BASE = "v2.4.3-merge"
const NATIVE = "4e517ca4987fd57daffef1b47dd16c31c165b114"
const capture = process.env.CP075_ALLOW_CAPTURE
const emitting = capture !== undefined
const filename = process.env.CP075_ALLOW_GOLDEN ?? path.join(import.meta.dir, "fixture", "session-refusal-allow.json")
const Fingerprint = Schema.Struct({ prepared: Schema.String, body: Schema.String })
const Golden = Schema.Struct({
  format: Schema.Literal(3),
  base: Schema.Literal(BASE),
  calibration: Schema.Struct({ policy: Schema.String, guarded: Schema.String }),
  cases: Schema.Array(Schema.Struct({ name: Schema.String, ...Fingerprint.fields })),
})
const NativeGolden = Schema.Struct({
  format: Schema.Literal(3),
  nativeSHA: Schema.Literal(NATIVE),
  calibration: Schema.Struct({
    guarded: Schema.Literal("undefined"),
    hookTail: Schema.Literal(false),
    hookNotices: Schema.Literal(false),
    hookDeclare: Schema.Literal(false),
    messageRequestOnly: Schema.Literal(false),
  }),
  cases: Schema.Array(Schema.Struct({ name: Schema.String, ...Fingerprint.fields })),
})
const samples = [
  { name: "explicit-user-allow", id: "claude-opus-5-5", user: true },
  { name: "default-allow", id: "claude-sonnet-4-5", user: false },
]
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([PluginHooks.node, Bus.node, App.node]), [
    Global.node.replace(tempGlobalLayer),
    App.node.replace(App.layer({ name: "allow-golden", version: "fixed", channel: "test" })),
  ]),
)
const transport = SessionModelTransport.Service.of({
  bind: () => ({ execute: () => Effect.die("golden must not execute WebSocket transport") }),
  close: () => Effect.void,
  closeAll: Effect.void,
})
const stringify = (input: unknown) => {
  const result = JSON.stringify(input, (_key, value: unknown) => {
    if (
      typeof value === "function" ||
      typeof value === "symbol" ||
      typeof value === "bigint" ||
      value instanceof Map ||
      value instanceof Set
    )
      throw new Error("Unexpected non-JSON golden data")
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Non-finite golden number")
    return value
  })
  if (result === undefined) throw new Error("Missing golden data")
  return result
}
const projection = (request: LLMRequest, body: unknown) => {
  const route = request.model.route
  expect(typeof route.endpoint.path).toBe("function")
  const resolved =
    typeof route.endpoint.path === "function" ? route.endpoint.path({ request, body }) : route.endpoint.path
  expect(resolved).toBe(`${AnthropicMessages.PATH}?beta=true`)
  return {
    ...Object.fromEntries(Object.entries(request).filter(([key]) => key !== "model" && key !== "fetch")),
    model: {
      ...Object.fromEntries(Object.entries(request.model).filter(([key]) => key !== "route")),
      route: {
        id: route.id,
        provider: route.provider,
        providerMetadataKey: route.providerMetadataKey,
        protocol: route.protocol,
        endpoint: { ...route.endpoint, path: { kind: typeof route.endpoint.path, value: resolved } },
        sanitizer: route.sanitizer,
        transport: route.transport.id,
        url: Endpoint.render(route.endpoint, { request, body }).href,
        headers: route.headers?.({ request }),
        effortUpdates: route.supportsEffortUpdates?.(request),
        compact: { endpoint: typeof route.compact?.endpoint, trigger: typeof route.compact?.trigger },
      },
    },
  }
}
const run = (sample: (typeof samples)[number], mutant: boolean, tails = true) =>
  Effect.scoped(
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const calls = { context: 0, model: 0 }
      const route = AnthropicMessages.route.with({
        endpoint: { baseURL: "https://invalid.test/v1/" },
        auth: Auth.header("x-fixture-key", "not-a-credential"),
        transport: {
          ...AnthropicMessages.route.transport,
          execute: () => Effect.die("golden must not execute HTTP transport"),
        },
      })
      const resolved = SessionRunnerModel.resolved(route.model({ id: sample.id, provider: "anthropic" }), {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        cost: [],
        limit: { context: 200_000, output: 8_000 },
      })
      // Base resolved() does not retain the new option; add the candidate resolved-model field explicitly.
      const notices: { requestOnly: "allow"; default: "refuse" } = { requestOnly: "allow", default: "refuse" }
      // CP-ocp-108: no setting now means refuse, so the recorded "default-allow" sample keeps its name and bytes but opts
      // in explicitly. The notices field never reaches the request, so its golden is unchanged.
      const model = sample.user ? { ...resolved, notices } : { ...resolved, notices: { requestOnly: "allow" as const } }
      expect(SessionNotice.policy(model)).toEqual({ requestOnly: "allow", source: "user" })
      yield* hooks.register(
        "session",
        "context",
        (event) =>
          Effect.sync(() => {
            calls.context++
            expect(event.notices).toEqual({ requestOnly: "allow", source: "user" })
            expect(typeof event.declare).toBe("function")
            event.declare?.([])
            const first = event.messages[0]!
            if (first.role !== "user") throw new Error("wrong fixture")
            event.messages[0] = new UserMessage({
              ...first,
              content: [...first.content, Message.text(mutant ? "CONTROL mutation" : "kept mutation")],
            })
            event.messages.push(Message.make({ id: "msg_plugin_added", role: "user", content: "plugin addition" }))
            if (tails) event.tail?.push(Message.make({ id: "msg_plugin_tail", role: "user", content: "plugin tail" }))
            event.system.push(SystemPart.make("plugin system"))
            event.tools.echo!.description = "plugin tool description"
            event.tools.echo!.input = {
              type: "object",
              properties: { text: { type: "string", description: "plugin schema" } },
              required: ["text"],
              additionalProperties: false,
            }
            event.options.maxTokens = 2_048
            event.options.temperature = 0.25
            event.options.stop = ["END"]
            event.options.metadata = { user_id: "golden-fixture" }
          }),
        { providerID: "anthropic" },
      )
      yield* hooks.register("session", "model.request", (event) =>
        Effect.sync(() => {
          calls.model++
          event.headers["x-golden"] = "model-hook"
        }),
      )
      const tools: Tool.Snapshot = {
        definitions: [
          new ToolDefinition({
            name: "echo",
            description: "original tool",
            inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
          }),
        ],
        execute: () => Effect.die("golden must not execute tools"),
      }
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const prepared = yield* requests.primary({
        session: Session.Info.make({
          id: Session.ID.make(`ses_allow_${sample.name}`),
          projectID: Project.ID.global,
          cost: Money.USD.zero,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
          location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
        }),
        agent: Agent.ID.make("build"),
        model,
        tools,
        toolChoice: "auto",
        system: [SystemPart.make("fixed agent"), SystemPart.make("fixed rules")],
        messages: [
          Message.make({ id: "msg_user", role: "user", content: "initial question" }),
          Message.make({ id: "msg_answer", role: "assistant", content: "prior answer" }),
          Message.make({ id: "msg_update", role: "system", content: "stored instruction update" }),
          Message.make({ id: "msg_last", role: "user", content: "later user input" }),
          Message.make({
            id: "msg_once",
            role: "user",
            content: "existing flagged input",
            requestOnly: tails ? true : undefined,
          }),
        ],
        tail: tails ? [Message.make({ id: "msg_core_tail", role: "user", content: "core tail" })] : undefined,
      })
      expect(calls).toEqual({ context: 1, model: 1 })
      expect(prepared.options).toEqual({})
      expect(prepared.request.messages.some((message) => message.id === "msg_plugin_added")).toBe(true)
      expect(prepared.request.messages.filter((message) => message.requestOnly).map((message) => message.id)).toEqual(
        tails ? ["msg_once", "msg_core_tail", "msg_plugin_tail"] : [],
      )
      const compiled = yield* compileRequest(prepared.request)
      const body = Schema.decodeUnknownSync(AnthropicMessages.AnthropicMessagesBody)(compiled.body)
      if (sample.user && tails) expect(body.messages.at(-1)?.role).toBe("system")
      return { prepared: stringify(projection(prepared.request, compiled.body)), body: stringify(compiled.body) }
    }),
  )
const emit = async (file: string, value: unknown) => {
  const input = process.env.CP075_ALLOW_ROOT
  if (!input || !path.isAbsolute(input) || !path.isAbsolute(file))
    throw new Error("Absolute owned capture root/path required")
  const root = await fs.realpath(input)
  const repo = await fs.realpath(path.resolve(import.meta.dir, "../../.."))
  const relative = path.relative(repo, root)
  expect(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)).toBe(true)
  expect(await fs.realpath(path.dirname(file))).toBe(root)
  expect(path.extname(file)).toBe(".json")
  expect(path.basename(file)).not.toBe("test-root-owner.json")
  const owner = Schema.decodeUnknownSync(
    Schema.Struct({
      purpose: Schema.Literal("cp075-allow-golden"),
      owner: Schema.String,
    }),
  )(JSON.parse(await fs.readFile(path.join(root, "test-root-owner.json"), "utf8")))
  expect(owner.owner.length).toBeGreaterThan(0)
  await fs.writeFile(file, `${stringify(value)}\n`, { flag: "wx" })
}
it.effect(
  "T-3 allow primary requests match the physically captured pre-barrier base",
  () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const calibration = { policy: typeof SessionNotice.policy, guarded: typeof hooks.triggerGuarded }
      expect(calibration).toEqual({ policy: "function", guarded: "function" })
      const cases: Array<{ name: string; prepared: string; body: string }> = []
      for (const sample of samples) {
        const first = yield* run(sample, false)
        expect(yield* run(sample, false)).toEqual(first)
        const negative = yield* run(sample, true)
        expect(negative.prepared).not.toBe(first.prepared)
        expect(negative.body).not.toBe(first.body)
        cases.push({ name: sample.name, ...first })
      }
      if (capture !== undefined) {
        yield* Effect.promise(() => emit(capture, { format: 3, base: BASE, calibration, cases }))
        return
      }
      expect(path.isAbsolute(filename)).toBe(true)
      const golden = Schema.decodeUnknownSync(Golden)(
        JSON.parse(yield* Effect.promise(() => fs.readFile(filename, "utf8"))),
      )
      expect(golden.calibration).toEqual({ policy: "function", guarded: "function" })
      expect(cases).toEqual([...golden.cases])
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  30_000,
)

// Pure upstream v2.4.3 has neither Input.tail / context.tail nor a requestOnly field on its messages. This arm uses
// their actual common input surface: msg_once stays ordinary and neither tail producer runs. Nothing is removed from
// the OUTPUT. The test above still runs with tails=true and compares its ENTIRE ACF golden, including all three
// request-only IDs, both tails, the lowered body and the changed-plugin opposites.
it.effect(
  "T-3 allow native-common primary requests match physically captured pure upstream v2.4.3 bytes",
  () =>
    Effect.gen(function* () {
      expect(emitting).toBe(false)
      const hooks = yield* PluginHooks.Service
      expect({ policy: typeof SessionNotice.policy, guarded: typeof hooks.triggerGuarded }).toEqual({
        policy: "function",
        guarded: "function",
      })
      const native = Schema.decodeUnknownSync(NativeGolden)(
        JSON.parse(
          yield* Effect.promise(() =>
            fs.readFile(path.join(import.meta.dir, "fixture", "session-refusal-allow-native.json"), "utf8"),
          ),
        ),
      )
      const cases: Array<{ name: string; prepared: string; body: string }> = []
      for (const sample of samples) {
        const first = yield* run(sample, false, false)
        expect(yield* run(sample, false, false)).toEqual(first)
        const negative = yield* run(sample, true, false)
        expect(negative.prepared).not.toBe(first.prepared)
        expect(negative.body).not.toBe(first.body)
        cases.push({ name: sample.name, ...first })
      }
      expect(cases).toEqual([...native.cases])
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  30_000,
)
