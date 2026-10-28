import { Message, SystemPart, ToolDefinition, Usage } from "@opencode/ai"
import { AnthropicMessages } from "@opencode/ai/protocols"
import { Auth, type HttpMiddleware } from "@opencode/ai/route"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { Location } from "@opencode/core/location"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Session } from "@opencode/core/session"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { ToolOutput } from "@opencode/core/tool-output"
import { Agent } from "@opencode/schema/agent"
import { Effect, Layer } from "effect"
import { HttpClientRequest } from "effect/http"
import { handlerLayer, runtimeLayer } from "../../../ai/test/lib/http"
import { sseEvents } from "../../../ai/test/lib/sse"

export const placeholder = "not-a-secret-plugin-placeholder"
export const credential = "invented-oauth-token"
export const measured = new Usage({ cacheReadInputTokens: 100, cacheWriteInputTokens: 20 })
export const middleware: HttpMiddleware = (request, handler) => handler(request)
export const raw = HttpClientRequest.post("https://anthropic.test/v1/messages").pipe(
  HttpClientRequest.setHeader("x-api-key", placeholder),
  HttpClientRequest.bodyText(
    JSON.stringify({
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "original", cache_control: { type: "ephemeral", ttl: "1h" } }],
        },
      ],
    }),
    "application/json",
  ),
)
export const authenticated = new Headers({ authorization: `Bearer ${credential}` })
const transport = SessionModelTransport.Service.of({
  bind: () => ({ execute: () => Effect.die("unused socket") }),
  close: () => Effect.void,
  closeAll: Effect.void,
})
export const outputs = Layer.mock(ToolOutput.Service, { truncate: (result) => Effect.succeed(result) })
export const model = (route: "plugin" | "api" | "bearer" | "foreign" = "plugin") =>
  SessionRunnerModel.resolved(
    AnthropicMessages.route
      .with({
        provider: route === "foreign" ? "foreign" : "anthropic",
        endpoint: { baseURL: "https://anthropic.test/v1/" },
        auth:
          route === "bearer"
            ? Auth.bearer("invented-configured-bearer")
            : Auth.header("x-api-key", route === "plugin" || route === "foreign" ? placeholder : "invented-api-key"),
      })
      .model({ provider: route === "foreign" ? "foreign" : "anthropic", id: "claude-opus-5-5" }),
    {
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      cost: [],
      limit: { context: 500_000, output: 10_000 },
    },
  )

export const setup = Effect.gen(function* () {
  const holds = yield* CacheHold.make({ ...CacheHold.defaults, enabled: true })
  const sessions = yield* Session.Service
  const location = yield* Location.Service
  const root = yield* sessions.create({
    title: "cache-hold fixture",
    location: Location.Ref.make({ directory: location.directory, workspaceID: location.workspaceID }),
  })
  const hooks = yield* PluginHooks.Service
  const originals: string[] = []
  const sent: string[] = []
  yield* hooks.register("session", "context", (event) =>
    Effect.sync(() => {
      event.options.cacheControl = { type: "ephemeral", ttl: "1h" }
    }),
  )
  const httpHook = yield* hooks.register("session", "http.request", (event) =>
    Effect.gen(function* () {
      if (event.request.headers.get("x-api-key") !== placeholder) return
      const text = yield* Effect.promise(() => event.request.clone().text())
      originals.push(text)
      const body = JSON.parse(text)
      body.system = [{ type: "text", text: `billing:${body.messages[0].content[0].text}` }, ...(body.system ?? [])]
      const headers = new Headers(event.request.headers)
      headers.delete("x-api-key")
      headers.set("authorization", `Bearer ${credential}`)
      event.request = new Request(event.request, { headers, body: JSON.stringify(body) })
    }),
  )
  const requests = yield* SessionModelRequest.Service.pipe(
    Effect.provide(SessionModelRequest.layer),
    Effect.provideService(SessionModelTransport.Service, transport),
  )
  const prepare = (attempt: CacheHold.Attempt | undefined, selected = model(), target = root) =>
    requests.primary({
      session: target,
      agent: Agent.ID.make("build"),
      model: selected,
      system: [SystemPart.make("stable instructions")],
      messages: [Message.user("first user")],
      cacheHold: attempt,
      tools: {
        definitions: [
          new ToolDefinition({
            name: "child",
            description: "fixture child",
            inputSchema: { type: "object", properties: {} },
          }),
        ],
        execute: () => Effect.succeed({ content: [{ type: "text" as const, text: "done" }] }),
      },
    })
  const response = (
    finish: string | null = "end_turn",
    usage: Record<string, number | undefined> = {
      input_tokens: 2,
      output_tokens: 0,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 20,
    },
    tool = false,
    status = 200,
    output = 1,
  ) => {
    const http = handlerLayer((input) =>
      Effect.sync(() => {
        sent.push(input.text)
        return input.respond(
          sseEvents(
            {
              type: "message_start",
              message: {
                id: "msg_fixture",
                role: "assistant",
                type: "message",
                model: "claude-opus-5-5",
                content: [],
                usage,
              },
            },
            ...(tool
              ? [
                  {
                    type: "content_block_start",
                    index: 0,
                    content_block: { type: "tool_use", id: "call_child", name: "child", input: {} },
                  },
                  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
                  { type: "content_block_stop", index: 0 },
                ]
              : []),
            ...(finish === null
              ? []
              : [
                  { type: "message_delta", delta: { stop_reason: finish }, usage: { output_tokens: output } },
                  { type: "message_stop" },
                ]),
          ),
          { status, headers: { "content-type": "text/event-stream" } },
        )
      }),
    )
    return Layer.fresh(runtimeLayer(http).pipe(Layer.provideMerge(http)))
  }
  return { holds, root, hooks, httpHook, requests, originals, sent, prepare, response }
})
