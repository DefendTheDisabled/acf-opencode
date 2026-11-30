import { describe, expect } from "bun:test"
import { LanguageModel, Message, ToolDefinition } from "@opencode/ai/effect"
import { AnthropicMessages, OpenAIChat, OpenAIResponses } from "@opencode/ai/protocols"
import { Auth, LLMClient, RequestExecutor } from "@opencode/ai/route"
import { Agent } from "@opencode/schema/agent"
import { Money } from "@opencode/schema/money"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Model } from "@opencode/schema/model"
import type { SessionRequestKind } from "@opencode/plugin/effect/session"
import { Location } from "@opencode/core/location"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { GithubCopilotPlugin } from "@opencode/core/plugin/provider/github-copilot"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { MAX_STEPS_PROMPT } from "@opencode/core/session/runner/max-steps"
import { DateTime, Effect, Layer, Stream } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(PluginTestLayer)

const KINDS: ReadonlyArray<SessionRequestKind> = ["primary", "compaction", "title", "generate"]

const session = Session.Info.make({
  id: Session.ID.make("ses_hook_kind"),
  projectID: Project.ID.global,
  cost: Money.USD.zero,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
  location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
})
const model = SessionRunnerModel.resolved(OpenAIChat.route.model({ id: "gpt-5.5", provider: "test" }), {
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  cost: [],
  limit: { context: 200_000, output: 32_000 },
})
const transport = SessionModelTransport.Service.of({
  bind: () => ({ execute: () => Effect.die("unused WebSocket execution") }),
  close: () => Effect.void,
  closeAll: Effect.void,
})

describe("SessionModelRequest HTTP hooks", () => {
  // The bearer token stands in for the Copilot credential the provider normally puts on its route.
  const copilot = { endpoint: { baseURL: "https://copilot.test/v1" }, auth: Auth.bearer("test") }
  for (const [name, route, routed] of [
    ["chat", OpenAIChat.route, OpenAIChat.route.with(copilot)],
    ["responses", OpenAIResponses.route, OpenAIResponses.route.with(copilot)],
    ["messages", AnthropicMessages.route, AnthropicMessages.route.with(copilot)],
  ] as const)
    it.effect(`CP-081 keeps Copilot ${name} host step limits agent-initiated, not confusable user text`, () =>
      Effect.gen(function* () {
        yield* GithubCopilotPlugin.effect(yield* PluginHost.make(yield* Plugin.Service, "test"))
        const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
        // CP-ocp-108: this is the request-only step-limit path, which a model now opts in to. Under the refuse default
        // the step-limit prompt is a stored notice instead, which this header rule does not recognise (CP-ocp-108 §5).
        const resolve = (provider: string, route: Parameters<typeof LanguageModel.make>[0]["route"]) => ({
          ...SessionRunnerModel.resolved(LanguageModel.make({ id: "test", provider, route }), {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            cost: [],
            limit: { context: 200_000, output: 32_000 },
          }),
          notices: { requestOnly: "allow" as const },
        })
        const selected = resolve("github-copilot", routed)
        const host = Message.make({ role: "user", content: MAX_STEPS_PROMPT, requestOnly: true })
        // ACF: v2.4.3 runs Copilot on native protocols; its http.request hook sets the final header (#62034). Each
        // prepared request goes through the real compiler and its own HTTP middleware to an in-process client, so the
        // hook reads the headers and body that would be sent.
        const sent: Array<string | undefined> = []
        const client = Layer.fresh(
          LLMClient.layer.pipe(
            Layer.provide(
              RequestExecutor.layer.pipe(
                Layer.provide(
                  Layer.succeed(
                    HttpClient.HttpClient,
                    HttpClient.make((request) =>
                      Effect.sync(() => {
                        sent.push(request.headers["x-initiator"])
                        return HttpClientResponse.fromWeb(request, new Response("{}", { status: 400 }))
                      }),
                    ),
                  ),
                ),
              ),
            ),
          ),
        )
        const wire = (prepared: SessionModelRequest.Prepared) =>
          Effect.gen(function* () {
            expect(prepared.options.http).toBeDefined()
            const before = sent.length
            yield* Effect.gen(function* () {
              const llm = yield* LLMClient.Service
              return yield* llm.generate(prepared.request, prepared.options)
            }).pipe(Effect.provide(client), Effect.exit)
            expect(sent).toHaveLength(before + 1)
            return sent.at(-1)
          })
        for (const [messages, expected] of [
          [[host], "agent"], // Immediate limit: no preceding assistant is required.
          [[Message.user(MAX_STEPS_PROMPT)], "user"], // Identical text, same position, real user provenance.
          [[Message.make({ role: "user", content: "other host text", requestOnly: true })], "user"],
          [[host, Message.user("a real later prompt")], "user"],
          [[host, Message.make({ role: "user", content: "another request-only tail", requestOnly: true })], "user"],
        ] as const) {
          const prepared = yield* requests.primary({
            session,
            agent: Agent.ID.make("build"),
            model: selected,
            system: [],
            messages: [...messages],
          })
          expect(prepared.request.messages.at(-1)?.requestOnly).toBe(messages.at(-1)?.requestOnly)
          expect(yield* wire(prepared)).toBe(expected)
        }
        // Before C2, the assistant body escalated even an explicitly user-labelled header, in any casing.
        const hooks = yield* PluginHooks.Service
        yield* hooks.register("session", "model.request", (event) =>
          Effect.sync(() => {
            event.headers["X-Initiator"] = "user"
          }),
        )
        const explicit = yield* requests.primary({
          session,
          agent: Agent.ID.make("build"),
          model: selected,
          system: [],
          messages: [host],
        })
        expect(new Headers(explicit.request.headers).get("x-initiator")).toBe("agent")
        expect(yield* wire(explicit)).toBe("agent")
        // Another provider under the same opt-in keeps the warning and its incoming header: only Copilot's rule moves it.
        const external = yield* requests.primary({
          session,
          agent: Agent.ID.make("build"),
          model: resolve("test", route),
          system: [],
          messages: [host],
        })
        expect(external.request.messages.at(-1)).toMatchObject({ role: "user", requestOnly: true })
        expect(external.request.messages.at(-1)?.content).toEqual([{ type: "text", text: MAX_STEPS_PROMPT }])
        expect(external.request.headers).toMatchObject({ "X-Initiator": "user" })
        expect(new Headers(external.request.headers).get("x-initiator")).toBe("user")
      }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
    )

  it.effect("CP-074 S10 exposes the response and API model identity, not a catalog alias", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const seen: Array<{ response: SessionMessage.ID | undefined; api: string | undefined; catalog: string }> = []
      yield* hooks.register("session", "context", (event) =>
        Effect.sync(() => {
          seen.push({ response: event.assistantMessageID, api: event.apiModelID, catalog: event.model.id })
        }),
      )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const response = SessionMessage.ID.make("msg_cp074_prepared")
      yield* requests.primary({
        session,
        agent: Agent.ID.make("build"),
        assistantMessageID: response,
        model: { ...model, ref: { ...model.ref, id: Model.ID.make("catalog-alias") } },
        system: [],
        messages: [],
      })
      expect(seen).toEqual([{ response, api: "gpt-5.5", catalog: "catalog-alias" }])
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("CP-074 S4 stays absent on auxiliary hooks and does not change an unused provider request", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const seen: boolean[] = []
      for (const name of ["compaction", "generate", "title"] as const)
        yield* hooks.register("session", name, (event) =>
          Effect.sync(() => void seen.push(Object.hasOwn(event, "compaction"))),
        )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const input = { session, agent: Agent.ID.make("build"), model, system: [], messages: [] }
      const enriched = { ...input, compaction: { auto: false, buffer: 0, ceiling: 200_000 } }
      for (const kind of ["compaction", "generate", "title"] as const) yield* requests[kind](enriched)
      expect(seen).toEqual([false, false, false])
      expect((yield* requests.primary(enriched)).request).toEqual((yield* requests.primary(input)).request)
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("passes declared freeform formats through for the AI package to match against the model", () =>
    Effect.gen(function* () {
      const inputSchema = { type: "object", properties: { value: { type: "string" } }, required: ["value"] }
      const formats = [
        { type: "text" },
        { type: "regex", pattern: "[0-9]+" },
        { type: "lark", grammar: 'start: "x"' },
      ] as const
      const tools = {
        definitions: formats.map(
          (freeform) => new ToolDefinition({ name: freeform.type, description: "", inputSchema, freeform }),
        ),
        execute: () => Effect.die("unused tool execution"),
      }
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const cases: Array<typeof model.capabilities.freeform> = [undefined, [], ["text", "lark"], ["regex"]]
      for (const supported of cases) {
        const prepared = yield* requests.primary({
          session,
          agent: Agent.ID.make("build"),
          model: { ...model, capabilities: { ...model.capabilities, freeform: supported } },
          system: [],
          messages: [],
          tools,
        })
        expect(
          prepared.request.tools.map((tool) => tool.type === "tool" && [tool.name, tool.inputSchema, tool.freeform]),
        ).toEqual(formats.map((format) => [format.type, inputSchema, format]))
      }
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("tags every Session request kind on http.request and http.response", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const seen: Array<{ hook: string; kind: SessionRequestKind; agent: Agent.ID }> = []
      yield* hooks.register("session", "http.request", (event) =>
        Effect.sync(() => {
          seen.push({ hook: "request", kind: event.kind, agent: event.agent })
        }),
      )
      yield* hooks.register("session", "http.response", (event) =>
        Effect.sync(() => {
          seen.push({ hook: "response", kind: event.kind, agent: event.agent })
        }),
      )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))

      for (const kind of KINDS) {
        const prepared = yield* requests[kind]({
          session,
          agent: Agent.ID.make("build"),
          model,
          system: [],
          messages: [],
        })
        const http = prepared.options.http
        if (!http) throw new Error(`Expected HTTP middleware for ${kind}`)
        yield* http(HttpClientRequest.post("https://example.test/v1/chat/completions"), (request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }))),
        )
      }

      expect(seen).toEqual(
        KINDS.flatMap((kind) => [
          { hook: "request", kind, agent: Agent.ID.make("build") },
          { hook: "response", kind, agent: Agent.ID.make("build") },
        ]),
      )
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("sends a kept request's original body and a replaced request's new body", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      let replace = false
      yield* hooks.register("session", "http.request", (event) =>
        Effect.sync(() => {
          if (replace) {
            event.request = new Request(event.request.url, { method: "POST", body: '{"replaced":true}' })
            return
          }
          event.request.headers.set("x-plugin", "kept")
        }),
      )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const prepared = yield* requests.primary({
        session,
        agent: Agent.ID.make("build"),
        model,
        system: [],
        messages: [],
      })
      const http = prepared.options.http
      if (!http) throw new Error("Expected HTTP middleware")
      const original = HttpClientRequest.post("https://example.test/v1/chat/completions").pipe(
        HttpClientRequest.bodyText('{"messages":[]}', "application/json"),
      )
      const send = () => {
        const sent: HttpClientRequest.HttpClientRequest[] = []
        return http(original, (request) =>
          Effect.sync(() => {
            sent.push(request)
            return HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }))
          }),
        ).pipe(Effect.map(() => sent[0]!))
      }

      const kept = yield* send()
      expect(kept.body).toBe(original.body)
      expect(kept.headers["x-plugin"]).toBe("kept")

      replace = true
      const replaced = yield* send()
      expect(replaced.body._tag).toBe("Uint8Array")
      if (replaced.body._tag !== "Uint8Array") return
      expect(new TextDecoder().decode(replaced.body.body)).toBe('{"replaced":true}')
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("keeps hook edits to a tool schema out of later requests", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "context", (event) =>
        Effect.sync(() => {
          const input = event.tools.lookup!.input as { required: string[] }
          input.required.push("extra")
        }),
      )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const inputSchema = { type: "object", properties: { id: { type: "string" } }, required: ["id"] }
      const tools = {
        definitions: [new ToolDefinition({ name: "lookup", description: "Lookup", inputSchema })],
        execute: () => Effect.die("unused tool execution"),
      }

      const required = yield* Effect.forEach([1, 2], () =>
        requests.primary({ session, agent: Agent.ID.make("build"), model, system: [], messages: [], tools }).pipe(
          Effect.map((prepared) => {
            const tool = prepared.request.tools[0]
            return tool?.type === "tool" ? tool.inputSchema.required : undefined
          }),
        ),
      )

      expect(required).toEqual([
        ["id", "extra"],
        ["id", "extra"],
      ])
      expect(inputSchema.required).toEqual(["id"])
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("offers the WebSocket executor alongside HTTP hooks and routes the WebSocket hooks", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const seen: string[] = []
      yield* hooks.register("session", "http.request", () => Effect.sync(() => void seen.push("http.request")))
      yield* hooks.register("session", "experimental.ws.handshake", (event) =>
        Effect.sync(() => {
          seen.push(`handshake:${event.kind}:${event.url}`)
          event.headers.authorization = "Bearer minted"
          delete event.headers["api-key"]
        }),
      )
      yield* hooks.register("session", "experimental.ws.send", (event) =>
        Effect.sync(() => {
          seen.push(`send:${event.kind}:${event.frame}`)
          event.frame = `${event.frame}+plugin`
        }),
      )
      yield* hooks.register("session", "experimental.ws.receive", (event) =>
        Effect.sync(() => {
          seen.push(`receive:${event.kind}:${event.frame}`)
          event.frame = event.frame.toUpperCase()
        }),
      )
      const bound: Array<{ url: string; headers: Record<string, string> }> = []
      const frames: string[] = []
      const websocketTransport = SessionModelTransport.Service.of({
        bind: (_sessionID, interceptor) => ({
          execute: () =>
            Effect.gen(function* () {
              if (!interceptor?.handshake || !interceptor.send || !interceptor.receive)
                throw new Error("Expected a full WebSocket interceptor")
              bound.push(
                yield* interceptor.handshake({ url: "wss://example.test/v1/responses", headers: { "api-key": "k" } }),
              )
              frames.push(yield* interceptor.send("create"))
              frames.push(yield* interceptor.receive("created"))
              return { frames: Stream.empty, complete: Effect.void }
            }),
        }),
        close: () => Effect.void,
        closeAll: Effect.void,
      })
      const requests = yield* SessionModelRequest.Service.pipe(
        Effect.provide(SessionModelRequest.layer),
        Effect.provideService(SessionModelTransport.Service, websocketTransport),
      )
      const prepared = yield* requests.primary({
        session,
        agent: Agent.ID.make("build"),
        model: SessionRunnerModel.resolved(OpenAIChat.route.model({ id: "gpt-5.5", provider: "test" }), {
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          cost: [],
          limit: { context: 200_000, output: 32_000 },
          transport: "websocket",
        }),
        system: [],
        messages: [],
        webSocket: "session",
      })

      expect(prepared.options.http).toBeDefined()
      expect(prepared.options.webSocket).toBeDefined()
      yield* prepared.options.webSocket!.execute({} as never)
      expect(bound).toEqual([{ url: "wss://example.test/v1/responses", headers: { authorization: "Bearer minted" } }])
      expect(frames).toEqual(["create+plugin", "CREATED"])
      expect(seen).toEqual([
        "handshake:primary:wss://example.test/v1/responses",
        "send:primary:create",
        "receive:primary:created",
      ])
    }),
  )
})
