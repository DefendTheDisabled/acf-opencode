// ACF: CP-ocp-116. The table rows over encoder-produced requests: markers and their lifetimes, allowed and declined
// fields, the ping's shape and position, and the whole observation gate per row.
import { describe, expect, test } from "bun:test"
import { ai, type LanguageModel, Message } from "@opencode/ai"
import { AnthropicMessages } from "@opencode/ai/protocols"
import { AmazonBedrock, GoogleVertexMessages, OpenRouter } from "@opencode/ai/providers"
import { Auth } from "@opencode/ai/route"
import { compileRequest } from "@opencode/ai/testing"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { CacheHoldCaches } from "@opencode/core/acf/cache-hold/caches"
import { CacheHoldReplay } from "@opencode/core/acf/cache-hold/replay"
import { CacheHoldSettings } from "@opencode/core/acf/cache-hold/settings"
import { Job } from "@opencode/core/job"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Effect, Layer } from "effect"
import { catalog, holds, measured, observation, pkg } from "./fixture/cache-hold"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(Layer.effect(Job.Service, Job.make).pipe(Layer.provideMerge(PluginTestLayer)))
const HOUR = 3_600_000
const tools = [{ name: "child", description: "child", inputSchema: { type: "object", properties: {} } }]
const conversation = [Message.user("first"), Message.assistant("reply"), Message.user("latest")]
const models = {
  "anthropic-messages": AnthropicMessages.route
    .with({ endpoint: { baseURL: "https://anthropic.test/v1/" }, auth: Auth.header("x-api-key", "invented") })
    .model({ id: "claude-opus-5-5" }),
  vertex: GoogleVertexMessages.configure({ accessToken: "invented", location: "global", project: "p" }).model(
    "claude-opus-4-5@20251101",
  ),
  "bedrock-converse": AmazonBedrock.configure({
    credentials: { region: "us-east-1", accessKeyId: "fixture", secretAccessKey: "fixture" },
  }).model("anthropic.claude-opus-4-5-20251101-v1:0"),
  "openrouter-chat": OpenRouter.model("anthropic/claude-opus-4.5", {
    apiKey: "invented",
    baseURL: "https://openrouter.test/api/v1",
  } as never),
} satisfies Record<string, LanguageModel>
type Name = keyof typeof models
const protocol = (name: Name) => (name === "vertex" ? "anthropic-messages" : name)
const compile = (name: Name, options: { cache?: unknown; messages?: Message[] } = {}) =>
  compileRequest(
    ai.request({
      model: models[name],
      system: "Sys",
      tools,
      messages: options.messages ?? conversation,
      cache: (options.cache ?? { ttl: "1h" }) as never,
    }),
  ).pipe(Effect.map((compiled) => compiled.body as Record<string, unknown>))
const row = (name: Name) => CacheHoldCaches.rows[protocol(name)]!
const strip = <T>(value: T): T => JSON.parse(JSON.stringify(value))
const resolved = (name: Name) => ({
  ...SessionRunnerModel.resolved(models[name], {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: [],
    limit: { context: 500_000, output: 10_000 },
  }),
  package: pkg,
})

describe("context management on Anthropic Messages", () => {
  // A context-management edit asks the provider to compact: remote work a hold must not start (§3.7).
  it.effect("an encoder-produced compaction edit declines; an explicit empty edit list does not", () =>
    Effect.gen(function* () {
      const compiled = yield* compileRequest(
        ai.request({
          model: models["anthropic-messages"],
          system: "Sys",
          tools,
          messages: conversation,
          cache: { ttl: "1h" } as never,
          providerOptions: {
            contextManagement: {
              edits: [{ type: "compact_20260112", trigger: { type: "input_tokens", value: 50000 } }],
            },
          },
        }),
      )
      const body = compiled.body as Record<string, unknown>
      expect(body.context_management).toBeDefined()
      expect(row("anthropic-messages").declined(CacheHoldCaches.wire(body))).toBe(true)
      expect(row("anthropic-messages").declined({ ...body, context_management: { edits: [] } })).toBe(false)
      expect(row("anthropic-messages").declined({ ...body, context_management: { edits: "bad" } })).toBe(true)
      const plain = yield* compile("anthropic-messages")
      expect(plain.context_management).toBeUndefined()
      expect(row("anthropic-messages").declined(plain)).toBe(false)
    }),
  )
})

describe("table rows over encoder-produced requests", () => {
  for (const name of Object.keys(models) as Name[]) {
    it.effect(`${name}: one-hour markers in every real slot, allowed fields only, nothing declined`, () =>
      Effect.gen(function* () {
        const body = yield* compile(name)
        const wire = CacheHoldCaches.wire(body)
        expect(Object.keys(wire).filter((key) => !row(name).allowed.has(key))).toEqual([])
        expect(row(name).declined(wire)).toBe(false)
        const lifetimes = row(name).lifetimes(wire)
        // System, tool and conversation-tail markers.
        expect(lifetimes?.length).toBeGreaterThanOrEqual(3)
        expect(lifetimes?.every((lifetime) => lifetime === HOUR)).toBe(true)
      }),
    )

    it.effect(`${name}: the ping is the only change to the logical body`, () =>
      Effect.gen(function* () {
        const body = strip(yield* compile(name))
        const pinged = row(name).ping(body, CacheHoldReplay.text)
        if (!pinged) return yield* Effect.die("no ping")
        const messages = pinged.messages as Array<Record<string, unknown>>
        const original = body.messages as Array<Record<string, unknown>>
        if (name === "bedrock-converse") {
          // The encoder merges a trailing user turn, so the ping joins it after the conversation-tail cache point.
          expect(messages).toHaveLength(original.length)
          const last = messages.at(-1)!.content as unknown[]
          expect(last.at(-1)).toEqual({ text: CacheHoldReplay.text })
          expect<unknown>({
            ...pinged,
            messages: [...messages.slice(0, -1), { ...messages.at(-1), content: last.slice(0, -1) }],
          }).toEqual(body)
        } else {
          expect(messages).toHaveLength(original.length + 1)
          expect(JSON.stringify(messages.at(-1))).toContain(CacheHoldReplay.text)
          expect<unknown>({ ...pinged, messages: messages.slice(0, -1) }).toEqual(body)
        }
        // The kept body is never changed.
        expect(body.messages).toEqual(original)
      }),
    )

    it.effect(`${name}: strict lifetime rule at 3000 s and 3600 s; five-minute markers are not held`, () =>
      Effect.gen(function* () {
        const hour = row(name).lifetimes(CacheHoldCaches.wire(yield* compile(name)))!
        expect(hour.every((lifetime) => lifetime > 3_000_000)).toBe(true)
        expect(hour.every((lifetime) => lifetime > 3_600_000)).toBe(false)
        const short = row(name).lifetimes(CacheHoldCaches.wire(yield* compile(name, { cache: "auto" })))!
        expect(short.length).toBeGreaterThan(0)
        expect(short.every((lifetime) => lifetime > 3_000_000)).toBe(false)
        expect(short.every((lifetime) => lifetime > 240_000)).toBe(true)
      }),
    )
  }

  it.effect(
    "bedrock-converse: a separate ping turn after an assistant tail; the automatic field and unknown keys decline",
    () =>
      Effect.gen(function* () {
        const body = strip(
          yield* compile("bedrock-converse", { messages: [Message.user("first"), Message.assistant("reply")] }),
        )
        const pinged = row("bedrock-converse").ping(body, CacheHoldReplay.text)!
        const messages = pinged.messages as unknown[]
        expect(messages.at(-1)).toEqual({ role: "user", content: [{ text: CacheHoldReplay.text }] })
        expect<unknown>({ ...pinged, messages: messages.slice(0, -1) }).toEqual(body)
        const declined = (fields: unknown) =>
          row("bedrock-converse").declined({ ...body, additionalModelRequestFields: fields })
        expect(declined({ cache_control: { type: "ephemeral" } })).toBe(true)
        expect(declined({ unknown_field: 1 })).toBe(true)
        expect(declined("text")).toBe(true)
        expect(declined({ thinking: { type: "enabled", budget_tokens: 1024 }, top_k: 5 })).toBe(false)
        expect(declined({ unknown_field: undefined })).toBe(false)
        const toolConfig = body.toolConfig as { tools: unknown[] }
        expect(
          row("bedrock-converse").declined({
            ...body,
            toolConfig: { tools: [...toolConfig.tools, { systemTool: { name: "web" } }] },
          }),
        ).toBe(true)
      }),
  )

  it.effect("openrouter-chat: remote-work fields, routed models and non-function tools decline", () =>
    Effect.gen(function* () {
      const body = strip(yield* compile("openrouter-chat"))
      const declined = (patch: Record<string, unknown>) => row("openrouter-chat").declined({ ...body, ...patch })
      expect(declined({ store: true })).toBe(true)
      expect(declined({ store: false })).toBe(false)
      for (const key of ["models", "plugins", "preset", "web_search_options"])
        expect(declined({ [key]: [] })).toBe(true)
      for (const model of ["anthropic/claude@preset/x", "anthropic/claude-opus-4.5:online", "openrouter/auto"])
        expect(declined({ model })).toBe(true)
      expect(declined({ model: "anthropic/claude-opus-4.5" })).toBe(false)
      expect(declined({ tools: [{ type: "web_search" }] })).toBe(true)
      const model = models["openrouter-chat"]
      expect(row("openrouter-chat").model?.(model)).toBe(true)
      expect(
        row("openrouter-chat").model?.({
          ...model,
          compatibility: { ...model.compatibility, requireFinishReason: false },
        } as never),
      ).toBe(false)
    }),
  )

  it.effect("anthropic-messages: server tools, containers and request-level markers decline; custom tools do not", () =>
    Effect.gen(function* () {
      const body = strip(yield* compile("anthropic-messages"))
      const declined = (patch: Record<string, unknown>) => row("anthropic-messages").declined({ ...body, ...patch })
      expect(declined({ container: null })).toBe(true)
      expect(declined({ container: "c" })).toBe(true)
      expect(declined({ mcp_servers: [] })).toBe(true)
      expect(declined({ cache_control: { type: "ephemeral" } })).toBe(true)
      expect(declined({ tools: [{ type: "web_search_20250305", name: "web_search" }] })).toBe(true)
      expect(declined({ tools: [{ type: "custom", name: "child", input_schema: {} }] })).toBe(false)
      expect(declined({ tools: [{ name: "child", input_schema: {} }] })).toBe(false)
    }),
  )

  // The whole observation gate, per row, with the provider enabled where the default does not qualify it.
  for (const name of Object.keys(models) as Name[])
    it.effect(`${name}: an encoder-produced observation arms once its provider qualifies`, () =>
      Effect.gen(function* () {
        const target = resolved(name)
        const provider = target.ref.providerID
        const body = yield* compile(name)
        const url = `https://${name}.test/v1/send`
        const qualifies = provider === "anthropic" && protocol(name) === "anthropic-messages"
        const arm = (policy: CacheHold.Policy, session: string) =>
          Effect.gen(function* () {
            const service = yield* holds(policy, catalog(target))
            const attempt = yield* service.acquire(Session.ID.make(session))
            if (!attempt) return false
            attempt.observe(observation({ resolved: target, body, url }))
            return yield* attempt.accept(true, measured)
          })
        const enabled = { ...CacheHold.defaults, enabled: true }
        expect(CacheHoldSettings.provider(enabled, provider, protocol(name)) !== undefined).toBe(qualifies)
        expect(yield* arm(enabled, `ses_row_default_${name}`)).toBe(qualifies)
        expect(yield* arm({ ...enabled, providers: { [provider]: { enabled: true } } }, `ses_row_on_${name}`)).toBe(
          true,
        )
      }),
    )
})

describe("cache-hold request seal (CP-ocp-116 audit 2)", () => {
  const bytes = (text: string) => ({ _tag: "Uint8Array", body: new TextEncoder().encode(text) })
  const request = (
    headers: Record<string, string>,
    body = bytes("{}"),
    url = "https://anthropic.test/v1/messages",
  ) => ({
    method: "POST",
    url,
    headers,
    body,
  })

  test("a header value carrying a line break cannot stand in for two headers", () => {
    const one = CacheHoldCaches.seal(request({ a: "x\nb: y" }))
    const two = CacheHoldCaches.seal(request({ a: "x", b: "y" }))
    expect(one).toBeDefined()
    expect(two).toBeDefined()
    expect(one).not.toBe(two)
  })

  test("the same request seals alike regardless of header order; a changed field or body does not", () => {
    const base = CacheHoldCaches.seal(request({ a: "x", b: "y" }))
    expect(CacheHoldCaches.seal(request({ b: "y", a: "x" }))).toBe(base)
    expect(CacheHoldCaches.seal(request({ a: "x", b: "z" }))).not.toBe(base)
    expect(CacheHoldCaches.seal(request({ a: "x", b: "y" }, bytes("{ }")))).not.toBe(base)
    expect(CacheHoldCaches.seal(request({ a: "x", b: "y" }, bytes("{}"), "https://anthropic.test/v1/other"))).not.toBe(
      base,
    )
    expect(CacheHoldCaches.seal({ ...request({}), body: { _tag: "Stream" } })).toBeUndefined()
  })
})
