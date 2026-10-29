import { describe, expect } from "bun:test"
import { Message, SystemPart, ToolDefinition } from "@opencode/ai"
import { LLMClient } from "@opencode/ai/route"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { Job } from "@opencode/core/job"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionStep } from "@opencode/core/session/runner/step"
import { Snapshot } from "@opencode/core/snapshot"
import { Agent } from "@opencode/schema/agent"
import { Effect, Layer } from "effect"
import { HttpClientRequest } from "effect/http"
import { TestClock, TestConsole } from "effect/testing"
import {
  authenticated,
  credential,
  measured,
  middleware,
  model,
  outputs,
  placeholder,
  raw,
  setup,
} from "./fixture/cache-hold"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(Layer.effect(Job.Service, Job.make).pipe(Layer.provideMerge(PluginTestLayer)))

describe("cache-hold capture boundaries (CP-ocp-082 B)", () => {
  for (const automatic of [false, true])
    it.effect(`explicit-hour body is capturable only without root automatic caching: ${automatic}`, () =>
      Effect.gen(function* () {
        const holds = yield* CacheHold.make({ ...CacheHold.defaults, enabled: true })
        const session = Session.ID.make("ses_hold_automatic")
        const control = { type: "ephemeral", ttl: "1h" }
        const bytes = new TextEncoder().encode(
          JSON.stringify({
            messages: [{ role: "user", content: [{ type: "text", text: "prefix", cache_control: control }] }],
            ...(automatic ? { cache_control: control } : {}),
          }),
        )
        const attempt = yield* holds.acquire(session)
        if (!attempt) return yield* Effect.die("missing attempt")
        yield* attempt.capture(
          HttpClientRequest.bodyUint8Array(raw, bytes, "application/json"),
          authenticated,
          middleware,
          0,
        )
        expect(holds.stats().pending).toBe(automatic ? 0 : 1)
        expect(yield* attempt.accept(true, measured)).toBe(!automatic)
        expect(holds.get(session) !== undefined).toBe(!automatic)
        expect(holds.status().circuit).toBe(false)
      }),
    )

  it.effect("a changed credential must become a bearer, never an absent or Basic credential", () =>
    Effect.gen(function* () {
      const current = yield* setup
      for (const authorization of [undefined, "Basic invented-value"]) {
        const attempt = yield* current.holds.acquire(current.root.id)
        if (!attempt) return yield* Effect.die("missing attempt")
        yield* attempt.capture(raw, new Headers(authorization ? { authorization } : {}), middleware, 0)
        expect(current.holds.stats().pending).toBe(0)
        expect(yield* attempt.accept(true, measured)).toBe(false)
      }
    }),
  )

  for (const route of ["plugin", "api", "bearer", "foreign"] as const)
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
      for (const name of ["generate", "compaction", "title"] as const)
        yield* current.hooks.register("session", name, (event) =>
          Effect.sync(() => {
            event.options.cacheControl = { type: "ephemeral", ttl: "1h" }
          }),
        )
      const attempt = yield* current.holds.acquire(current.root.id)
      for (const kind of ["primary", "generate", "compaction", "title"] as const) {
        const prepared = yield* current.requests[kind]({
          session: current.root,
          agent: Agent.ID.make("build"),
          model: model(),
          system: [SystemPart.make("stable agent"), SystemPart.make("stable project")],
          messages: [Message.user("first user")],
          tools: {
            definitions: [
              new ToolDefinition({ name: "child", description: "fixture", inputSchema: { type: "object" } }),
            ],
            execute: () => Effect.succeed({ content: [] }),
          },
          notices: kind === "primary" ? { requestOnly: "refuse", source: "user" } : undefined,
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
