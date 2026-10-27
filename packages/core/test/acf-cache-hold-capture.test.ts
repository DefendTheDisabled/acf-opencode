import { describe, expect } from "bun:test"
import { Message, SystemPart, ToolDefinition, Usage } from "@opencode/ai"
import { AnthropicMessages } from "@opencode/ai/protocols"
import { Auth, LLMClient, type HttpMiddleware } from "@opencode/ai/route"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStep } from "@opencode/core/session/runner/step"
import { Snapshot } from "@opencode/core/snapshot"
import { ToolOutput } from "@opencode/core/tool-output"
import { Agent } from "@opencode/schema/agent"
import { Effect, Layer } from "effect"
import { HttpClientRequest } from "effect/http"
import { TestClock, TestConsole } from "effect/testing"
import { dynamicResponse } from "../../ai/test/lib/http"
import { sseEvents } from "../../ai/test/lib/sse"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(Layer.effect(Job.Service, Job.make).pipe(Layer.provideMerge(PluginTestLayer)))
const placeholder = "not-a-secret-plugin-placeholder"
const credential = "invented-oauth-token"
const measured = new Usage({ cacheReadInputTokens: 100, cacheWriteInputTokens: 20 })
const middleware: HttpMiddleware = (request, handler) => handler(request)
const raw = HttpClientRequest.post("https://anthropic.test/v1/messages").pipe(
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
const authenticated = new Headers({ authorization: `Bearer ${credential}` })
const transport = SessionModelTransport.Service.of({
  bind: () => ({ execute: () => Effect.die("unused socket") }),
  close: () => Effect.void,
  closeAll: Effect.void,
})
const outputs = Layer.mock(ToolOutput.Service, { truncate: (result) => Effect.succeed(result) })
const model = (route: "plugin" | "api" | "bearer" = "plugin") =>
  SessionRunnerModel.resolved(
    AnthropicMessages.route
      .with({
        endpoint: { baseURL: "https://anthropic.test/v1/" },
        auth:
          route === "bearer"
            ? Auth.bearer("invented-configured-bearer")
            : Auth.header("x-api-key", route === "plugin" ? placeholder : "invented-api-key"),
      })
      .model({ provider: "anthropic", id: "claude-opus-5-5" }),
    {
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      cost: [],
      limit: { context: 500_000, output: 10_000 },
    },
  )

const setup = Effect.gen(function* () {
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
      // Model the owning plugin's first-user billing prefix and repeatable body rewrite.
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
  const prepare = (attempt: CacheHold.Attempt | undefined, selected = model()) =>
    requests.primary({
      session: root,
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
  ) =>
    Layer.fresh(
      dynamicResponse((input) =>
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
                    { type: "message_delta", delta: { stop_reason: finish }, usage: { output_tokens: 1 } },
                    { type: "message_stop" },
                  ]),
            ),
            { status, headers: { "content-type": "text/event-stream" } },
          )
        }),
      ),
    )
  return { holds, root, hooks, httpHook, requests, originals, sent, prepare, response }
})

describe("cache-hold capture boundaries (CP-ocp-082 B)", () => {
  for (const route of ["plugin", "api", "bearer"] as const)
    it.effect(`retains only the rewritten placeholder route: ${route}`, () =>
      Effect.gen(function* () {
        const current = yield* setup
        const attempt = yield* current.holds.acquire(current.root.id)
        expect(attempt).toBeDefined()
        if (!attempt) return
        const prepared = yield* current.prepare(attempt, model(route))
        const generated = yield* LLMClient.generate(prepared.request, prepared.options).pipe(
          Effect.provide(current.response()),
        )
        expect(current.holds.stats()).toEqual({ captures: 0, pending: route === "plugin" ? 1 : 0 })
        expect(yield* attempt.accept(true, generated.usage)).toBe(route === "plugin")
        const capture = current.holds.get(current.root.id)
        expect(capture !== undefined).toBe(route === "plugin")
        if (capture) {
          expect(capture.request.headers["x-api-key"]).toBe(placeholder)
          expect(capture.request.headers.authorization).toBeUndefined()
          expect(capture.request.body._tag).toBe("Uint8Array")
          if (capture.request.body._tag === "Uint8Array")
            expect(new TextDecoder().decode(capture.request.body.body)).toBe(current.originals[0])
          expect(capture.expected).toBe(120)
          expect(capture.dispatched).toBe(0)
          expect(JSON.stringify(capture)).not.toContain(credential)
        }
        expect(JSON.stringify(yield* TestConsole.logLines)).not.toContain(credential)
        expect(JSON.stringify(yield* TestConsole.logLines)).not.toContain("invented-api-key")
        expect(JSON.stringify(yield* TestConsole.logLines)).not.toContain("invented-configured-bearer")
      }),
    )

  for (const fixture of [
    { name: "single bearer placeholder", headers: { authorization: `Bearer ${placeholder}` }, eligible: true },
    {
      name: "mixed placeholder bearer and real key",
      headers: { authorization: `Bearer ${placeholder}`, "x-api-key": "invented-real-key" },
      eligible: false,
    },
    {
      name: "mixed placeholder key and configured bearer",
      headers: { authorization: "Bearer invented-real-bearer", "x-api-key": placeholder },
      eligible: false,
    },
  ])
    it.effect(`single-credential provenance (M1): ${fixture.name}`, () =>
      Effect.gen(function* () {
        const holds = yield* CacheHold.make({ ...CacheHold.defaults, enabled: true })
        const session = Session.ID.make("ses_hold_mixed_credentials")
        const attempt = yield* holds.acquire(session)
        expect(attempt).toBeDefined()
        if (!attempt) return
        const request = HttpClientRequest.removeHeader(raw, "x-api-key").pipe(
          HttpClientRequest.setHeaders(fixture.headers),
        )
        yield* attempt.capture(request, authenticated, middleware, 0)
        expect(holds.stats().pending).toBe(fixture.eligible ? 1 : 0)
        expect(yield* attempt.accept(true, measured)).toBe(fixture.eligible)
        expect(holds.get(session) !== undefined).toBe(fixture.eligible)
        expect(JSON.stringify(yield* TestConsole.logLines)).not.toMatch(/invented-real-(?:key|bearer)/)
      }),
    )

  for (const fixture of [
    {
      name: "accepted",
      finish: "end_turn",
      usage: { cache_read_input_tokens: 100, cache_creation_input_tokens: 20 },
      accepted: true,
    },
    {
      name: "refused",
      finish: "refusal",
      usage: { cache_read_input_tokens: 100, cache_creation_input_tokens: 20 },
      accepted: false,
    },
    {
      name: "unknown finish",
      finish: "future-stop",
      usage: { cache_read_input_tokens: 100, cache_creation_input_tokens: 20 },
      accepted: false,
    },
    {
      name: "missing finish",
      finish: null,
      usage: { cache_read_input_tokens: 100, cache_creation_input_tokens: 20 },
      accepted: false,
    },
    { name: "absent cache usage", finish: "end_turn", usage: {}, accepted: false },
    { name: "one absent counter", finish: "end_turn", usage: { cache_read_input_tokens: 100 }, accepted: false },
    {
      name: "measured zero",
      finish: "end_turn",
      usage: { cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      accepted: false,
    },
    {
      name: "HTTP failure",
      finish: "end_turn",
      usage: { cache_read_input_tokens: 100, cache_creation_input_tokens: 20 },
      status: 503,
      accepted: false,
    },
  ])
    it.effect(`accepted-response boundary: ${fixture.name}`, () =>
      Effect.gen(function* () {
        const current = yield* setup
        const outcome = yield* Effect.gen(function* () {
          const attempt = yield* current.holds.acquire(current.root.id)
          const prepared = yield* current.prepare(attempt)
          const steps = yield* SessionStep.make.pipe(
            Effect.provide(
              current.response(
                fixture.finish,
                { input_tokens: 2, output_tokens: 0, ...fixture.usage },
                false,
                "status" in fixture ? fixture.status : 200,
              ),
            ),
            Effect.provide(Snapshot.noopLayer),
            Effect.provide(outputs),
          )
          return yield* steps
            .attempt({
              isLocationClosed: () => false,
              sessionID: current.root.id,
              assistantMessageID: SessionMessage.ID.create(),
              agent: Agent.ID.make("build"),
              model: model(),
              prepared,
              retry: () => Effect.succeed({ retry: false }),
              recoverContinuation: false,
              recoverOverflow: Effect.succeed(false),
            })
            .pipe(Effect.exit)
        }).pipe(Effect.scoped)
        expect(current.sent).toHaveLength(1)
        expect(current.holds.get(current.root.id) !== undefined).toBe(fixture.accepted)
        expect(current.holds.stats().pending).toBe(0)
        expect(current.holds.outstanding(current.root.id)).toBe(0)
        if (fixture.accepted) expect(outcome._tag).toBe("Success")
      }),
    )

  it.effect("installs the measured capture before a local child tool can start", () =>
    Effect.gen(function* () {
      const current = yield* setup
      const attempt = yield* current.holds.acquire(current.root.id)
      const prepared = yield* current.prepare(attempt)
      const child = { entered: false }
      const steps = yield* SessionStep.make.pipe(
        Effect.provide(current.response("tool_use", undefined, true)),
        Effect.provide(Snapshot.noopLayer),
        Effect.provide(outputs),
      )
      yield* steps.attempt({
        isLocationClosed: () => false,
        sessionID: current.root.id,
        assistantMessageID: SessionMessage.ID.create(),
        agent: Agent.ID.make("build"),
        model: model(),
        prepared: {
          ...prepared,
          executeTool: () =>
            Effect.sync(() => {
              child.entered = true
              expect(current.holds.get(current.root.id)?.expected).toBe(120)
              expect(current.holds.outstanding(current.root.id)).toBe(0)
              return { content: [{ type: "text" as const, text: "child done" }] }
            }),
        },
        retry: () => Effect.succeed({ retry: false }),
        recoverContinuation: false,
        recoverOverflow: Effect.succeed(false),
      })
      expect(child.entered).toBe(true)
    }),
  )

  it.effect("context epochs, supersession, consumed candidates, and overlapping tokens are independent", () =>
    Effect.gen(function* () {
      const holds = yield* CacheHold.make({ ...CacheHold.defaults, enabled: true })
      const session = Session.ID.make("ses_hold_tokens")
      const first = yield* holds.acquire(session)
      if (!first) return
      yield* first.capture(raw, authenticated, middleware, 10)
      expect(yield* first.accept(true, measured)).toBe(true)
      expect(yield* first.accept(true, measured)).toBe(false)
      const second = yield* holds.acquire(session)
      if (!second) return
      expect(holds.get(session)).toBeUndefined()
      yield* holds.invalidate(session)
      yield* second.capture(raw, authenticated, middleware, 20)
      expect(holds.stats().pending).toBe(0)
      expect(yield* second.accept(true, measured)).toBe(false)
      const third = yield* holds.acquire(session)
      if (!third) return
      yield* third.capture(raw, authenticated, middleware, 30)
      yield* holds.invalidate(session)
      expect(yield* third.accept(true, measured)).toBe(false)
      const older = yield* holds.acquire(session)
      const latest = yield* holds.acquire(session)
      if (!older || !latest) return
      expect(holds.outstanding(session)).toBe(2)
      yield* older.capture(raw, authenticated, middleware, 40)
      expect(holds.stats().pending).toBe(0)
      yield* older.close
      expect(holds.outstanding(session)).toBe(1)
      yield* latest.capture(raw, authenticated, middleware, 50)
      expect(yield* latest.accept(true, measured)).toBe(true)
      expect(holds.get(session)?.dispatched).toBe(50)
      // A newer ineligible attempt releases the old capture even though it installs nothing.
      const ineligible = yield* holds.acquire(session)
      if (!ineligible) return
      expect(yield* ineligible.accept(true, measured)).toBe(false)
      expect(holds.get(session)).toBeUndefined()
    }),
  )

  it.effect("off retains nothing; refusal and auxiliary requests never capture", () =>
    Effect.gen(function* () {
      const off = yield* CacheHold.make()
      const current = yield* setup
      expect(yield* off.acquire(current.root.id)).toBeUndefined()
      const attempt = yield* current.holds.acquire(current.root.id)
      for (const kind of ["primary", "generate", "compaction", "title"] as const) {
        const prepared = yield* current.requests[kind]({
          session: current.root,
          agent: Agent.ID.make("build"),
          model: model(),
          system: [SystemPart.make("stable")],
          messages: [Message.user("first user")],
          notices: { requestOnly: "refuse", source: "user" },
          cacheHold: attempt,
        })
        yield* LLMClient.generate(prepared.request, prepared.options).pipe(Effect.provide(current.response()))
        expect(current.holds.stats().pending).toBe(0)
      }
      expect(off.stats()).toEqual({ captures: 0, pending: 0 })
      yield* TestClock.adjust("1 hour")
      expect(current.sent).toHaveLength(4)
    }),
  )

  it.effect("missing HTTP hooks fail closed even with a one-hour body", () =>
    Effect.gen(function* () {
      const current = yield* setup
      yield* current.httpHook.dispose
      const attempt = yield* current.holds.acquire(current.root.id)
      if (!attempt) return
      const prepared = yield* current.prepare(attempt)
      expect(prepared.options.http).toBeUndefined()
      const generated = yield* LLMClient.generate(prepared.request, prepared.options).pipe(
        Effect.provide(current.response()),
      )
      expect(yield* attempt.accept(true, generated.usage)).toBe(false)
      expect(current.holds.stats()).toEqual({ captures: 0, pending: 0 })
    }),
  )

  it.effect("an interrupted attempt clears its pending bytes in its own scope", () =>
    Effect.gen(function* () {
      const current = yield* setup
      yield* current.hooks.register("session", "http.response", () => Effect.interrupt)
      yield* Effect.gen(function* () {
        const attempt = yield* current.holds.acquire(current.root.id)
        const prepared = yield* current.prepare(attempt)
        const steps = yield* SessionStep.make.pipe(
          Effect.provide(current.response()),
          Effect.provide(Snapshot.noopLayer),
          Effect.provide(outputs),
        )
        const outcome = yield* steps
          .attempt({
            isLocationClosed: () => false,
            sessionID: current.root.id,
            assistantMessageID: SessionMessage.ID.create(),
            agent: Agent.ID.make("build"),
            model: model(),
            prepared,
            retry: () => Effect.succeed({ retry: false }),
            recoverContinuation: false,
            recoverOverflow: Effect.succeed(false),
          })
          .pipe(Effect.exit)
        expect(outcome._tag).toBe("Failure")
      }).pipe(Effect.scoped)
      expect(current.sent).toHaveLength(1)
      expect(current.holds.stats()).toEqual({ captures: 0, pending: 0 })
      expect(current.holds.outstanding(current.root.id)).toBe(0)
    }),
  )

  it.effect("copies bytes independently and refuses absent/five-minute markers", () =>
    Effect.gen(function* () {
      const holds = yield* CacheHold.make({ ...CacheHold.defaults, enabled: true })
      const session = Session.ID.make("ses_hold_bytes")
      for (const control of [
        undefined,
        { type: "ephemeral" },
        { type: "ephemeral", ttl: "5m" },
        { type: "ephemeral", ttl: "1h" },
      ]) {
        const original = JSON.stringify({
          messages: [{ role: "user", content: [{ type: "text", text: "prefix", cache_control: control }] }],
        })
        const bytes = new TextEncoder().encode(original)
        const request = HttpClientRequest.bodyUint8Array(raw, bytes, "application/json")
        const attempt = yield* holds.acquire(session)
        if (!attempt) return
        yield* attempt.capture(request, authenticated, middleware, 0)
        bytes.fill(0)
        const installed = yield* attempt.accept(true, measured)
        expect(installed).toBe(control?.ttl === "1h")
        const body = holds.get(session)?.request.body
        if (body?._tag === "Uint8Array") expect(new TextDecoder().decode(body.body)).toBe(original)
      }
    }),
  )

  it.effect("preparation failure before capture B releases only its own attempt", () =>
    Effect.gen(function* () {
      const holds = yield* CacheHold.make({ ...CacheHold.defaults, enabled: true })
      const session = Session.ID.make("ses_hold_prepare_failure")
      const other = yield* holds.acquire(session)
      if (!other) return
      yield* Effect.gen(function* () {
        const attempt = yield* holds.acquire(session)
        if (!attempt) return
        yield* attempt.capture(raw, authenticated, middleware, 0)
        expect(holds.stats().pending).toBe(1)
        yield* Effect.fail("preparation failed before B")
      }).pipe(Effect.scoped, Effect.exit)
      expect(holds.stats().pending).toBe(0)
      expect(holds.outstanding(session)).toBe(1)
      yield* other.close
      expect(holds.outstanding(session)).toBe(0)
    }),
  )
})
