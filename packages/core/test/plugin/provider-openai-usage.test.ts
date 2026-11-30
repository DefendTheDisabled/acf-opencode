// CP-ocp-109: ChatGPT usage figures through Core's own sign-in, against a fake usage address on loopback.
import { describe, expect } from "bun:test"
import { App } from "@opencode/core/app"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { OpenAIUsage } from "@opencode/core/plugin/provider/openai-usage"
import { Cause, Deferred, Effect, Exit, Fiber, Logger, Tracer } from "effect"
import { TestClock } from "effect/testing"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

const secret = {
  token: "tok-SECRET-1a2b", // gitleaks:allow (a fake credential this test checks is never exposed)
  refresh: "rt-SECRET-3c4d",
  account: "acct-SECRET-5e6f",
  user: "user-SECRET-7a8b",
  email: "person.secret@example.com",
}
const leaks = Object.values(secret)

const reply = (overrides: Record<string, unknown> = {}) => ({
  plan_type: "plus",
  account_id: secret.account,
  user_id: secret.user,
  email: secret.email,
  rate_limit: {
    allowed: true,
    limit_reached: false,
    // Weekly first on purpose: windows are mapped by length, not by position.
    primary_window: {
      used_percent: 30,
      limit_window_seconds: 604_800,
      reset_after_seconds: 9,
      reset_at: 1_800_000_000,
    },
    secondary_window: {
      used_percent: 12,
      limit_window_seconds: 18_000,
      reset_after_seconds: 9,
      reset_at: 1_700_000_000,
    },
  },
  ...overrides,
})

const serve = (handler: (request: Request) => Response | Promise<Response>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const seen: { authorization: string | null; account: string | null; agent: string | null }[] = []
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (request) => {
          seen.push({
            authorization: request.headers.get("authorization"),
            account: request.headers.get("chatgpt-account-id"),
            agent: request.headers.get("user-agent"),
          })
          return handler(request)
        },
      })
      return { seen, url: new URL("/backend-api/wham/usage", server.url).toString(), server }
    }),
    (item) => Effect.sync(() => item.server.stop(true)),
  )

const oauth = (methodID: string, expires = 9_000_000_000_000, access = secret.token) =>
  Credential.OAuth.make({
    type: "oauth",
    methodID: Integration.MethodID.make(methodID),
    access,
    refresh: secret.refresh,
    expires,
    metadata: { accountID: secret.account },
  })

const signIn = Effect.fn(function* (value: Credential.Value) {
  const credentials = yield* Credential.Service
  return yield* credentials.create({ integrationID: Integration.ID.make("openai"), value })
})

const read = Effect.fn(function* (url: string, refresh?: boolean) {
  const integration = yield* Integration.Service
  return yield* OpenAIUsage.read({ integration, app: App.make({ version: "9.9.9" }), refresh, url })
})

describe("CP-ocp-109 OpenAI usage", () => {
  it.effect("reads the plan and both windows by length through the active Codex sign-in", () =>
    Effect.gen(function* () {
      const fake = yield* serve(() => Response.json(reply()))
      yield* signIn(oauth("chatgpt-headless"))
      yield* TestClock.adjust("5 seconds")

      const usage = yield* read(fake.url, true)

      expect(usage).toEqual({
        state: "ok",
        plan: "Plus",
        windows: [
          { key: "5h", usedPercent: 12, resetAt: 1_700_000_000_000 },
          { key: "7d", usedPercent: 30, resetAt: 1_800_000_000_000 },
        ],
        sampledAt: 5_000,
      })
      expect(fake.seen).toEqual([
        {
          authorization: `Bearer ${secret.token}`,
          account: secret.account,
          agent: App.useragent(App.make({ version: "9.9.9" })),
        },
      ])
    }),
  )

  it.effect("never asks without refresh, asks on refresh at most once a minute, and shares one ask", () =>
    Effect.gen(function* () {
      const fake = yield* serve(() => Response.json(reply()))
      yield* signIn(oauth("chatgpt-browser"))

      // Nothing held yet: a cache-only read says so rather than asking.
      yield* TestClock.adjust("1 second")
      expect(yield* read(fake.url)).toEqual({ state: "unavailable", windows: [], sampledAt: 0 })
      expect(fake.seen).toHaveLength(0)

      const [first, second] = yield* Effect.all([read(fake.url, true), read(fake.url, true)], { concurrency: 2 })
      expect(fake.seen).toHaveLength(1)
      expect(first).toMatchObject({ state: "ok", sampledAt: 1_000 })
      expect(second).toEqual(first)

      yield* TestClock.adjust("30 seconds")
      expect(yield* read(fake.url)).toEqual(first)
      expect(yield* read(fake.url, true)).toEqual(first)
      expect(fake.seen).toHaveLength(1)

      yield* TestClock.adjust("31 seconds")
      expect(yield* read(fake.url)).toEqual(first)
      expect(fake.seen).toHaveLength(1)
      expect((yield* read(fake.url, true)).sampledAt).toBe(62_000)
      expect(fake.seen).toHaveLength(2)
    }),
  )

  it.effect("keeps the current sign-in's figures on failure and forgets them when the sign-in changes", () =>
    Effect.gen(function* () {
      let fail = false
      const fake = yield* serve(() => (fail ? new Response("nope", { status: 500 }) : Response.json(reply())))
      yield* signIn(oauth("chatgpt-headless"))
      const good = yield* read(fake.url, true)

      fail = true
      yield* TestClock.adjust("61 seconds")
      expect(yield* read(fake.url, true)).toEqual({ ...good, state: "unavailable" })
      // The floor counts the failed ask too.
      expect(yield* read(fake.url, true)).toEqual({ ...good, state: "unavailable" })
      expect(yield* read(fake.url)).toEqual({ ...good, state: "unavailable" })
      expect(fake.seen).toHaveLength(2)

      yield* signIn(oauth("chatgpt-headless", undefined, "tok-other"))
      expect(yield* read(fake.url)).toEqual({ state: "unavailable", windows: [], sampledAt: 0 })
      expect(fake.seen).toHaveLength(2)
      // The new sign-in's own first ask fails: nothing of the old sign-in comes back.
      expect(yield* read(fake.url, true)).toEqual({ state: "unavailable", windows: [], sampledAt: 0 })
      expect(fake.seen).toHaveLength(3)
      expect(fake.seen[2].authorization).toBe("Bearer tok-other")
    }),
  )

  it.effect("does not bring back a sign-in's figures after another sign-in was read", () =>
    Effect.gen(function* () {
      const fake = yield* serve(() => Response.json(reply()))
      const first = yield* signIn(oauth("chatgpt-headless"))
      const credentials = yield* Credential.Service
      yield* TestClock.adjust("1 second")
      expect(yield* read(fake.url, true)).toMatchObject({ state: "ok", sampledAt: 1_000 })

      // A cache-only read with another sign-in active forgets the first sign-in's figures, even without asking.
      yield* signIn(oauth("chatgpt-headless", undefined, "tok-other"))
      expect(yield* read(fake.url)).toEqual({ state: "unavailable", windows: [], sampledAt: 0 })
      yield* credentials.activate(first.id)
      expect(yield* read(fake.url)).toEqual({ state: "unavailable", windows: [], sampledAt: 0 })
      expect(fake.seen).toHaveLength(1)

      // So does a read finding an unsupported sign-in.
      expect((yield* read(fake.url, true)).state).toBe("ok")
      yield* signIn(oauth("chatgpt-token-sharing"))
      expect((yield* read(fake.url)).state).toBe("unsupported")
      yield* credentials.activate(first.id)
      expect(yield* read(fake.url)).toEqual({ state: "unavailable", windows: [], sampledAt: 0 })
      expect(fake.seen).toHaveLength(2)
    }),
  )

  it.live("answers a cache-only read at once while an ask is in flight; a refresh then shares the ask", () =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>()
      const release = Promise.withResolvers<void>()
      const fake = yield* serve(async () => {
        Effect.runSync(Deferred.succeed(reached, undefined))
        await release.promise
        return Response.json(reply())
      })
      yield* signIn(oauth("chatgpt-headless"))

      const asking = yield* read(fake.url, true).pipe(Effect.forkChild)
      yield* Deferred.await(reached)
      // The Usage view's poll must not wait behind the ask.
      expect(yield* read(fake.url).pipe(Effect.timeout("1 second"))).toEqual({
        state: "unavailable",
        windows: [],
        sampledAt: 0,
      })
      const joining = yield* read(fake.url, true).pipe(Effect.forkChild)
      release.resolve()
      const first = yield* Fiber.join(asking)
      expect(first.state).toBe("ok")
      expect(yield* Fiber.join(joining)).toEqual(first)
      expect(fake.seen).toHaveLength(1)
    }),
  )

  it.live("drops an ask's figures when the sign-in changed before it ended, and does not bring them back", () =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>()
      const release = Promise.withResolvers<void>()
      const fake = yield* serve(async () => {
        Effect.runSync(Deferred.succeed(reached, undefined))
        await release.promise
        return Response.json(reply())
      })
      const first = yield* signIn(oauth("chatgpt-headless"))
      const credentials = yield* Credential.Service

      const asking = yield* read(fake.url, true).pipe(Effect.forkChild)
      yield* Deferred.await(reached)
      yield* signIn(oauth("chatgpt-headless", undefined, "tok-other"))
      expect(yield* read(fake.url)).toEqual({ state: "unavailable", windows: [], sampledAt: 0 })
      release.resolve()
      expect(yield* Fiber.join(asking)).toEqual({ state: "unavailable", windows: [], sampledAt: 0 })

      yield* credentials.activate(first.id)
      expect(yield* read(fake.url)).toEqual({ state: "unavailable", windows: [], sampledAt: 0 })
      expect(fake.seen).toHaveLength(1)
    }),
  )

  it.effect("answers unavailable rather than failing when the credential store fails", () =>
    Effect.gen(function* () {
      const broken = {
        connection: { active: () => Effect.die(new Error("credential store unreadable")) },
      } as unknown as Integration.Interface
      for (const refresh of [false, true])
        expect(yield* OpenAIUsage.read({ integration: broken, app: App.make(), refresh })).toEqual({
          state: "unavailable",
          windows: [],
          sampledAt: 0,
        })
    }),
  )

  it.effect("accepts only a usage reply and maps only known window lengths", () =>
    Effect.gen(function* () {
      const bodies: unknown[] = [
        reply({ rate_limit: null }),
        reply({
          plan_type: "Plus Pro!",
          rate_limit: {
            primary_window: { used_percent: 1, limit_window_seconds: 3_600, reset_at: 1 },
            secondary_window: null,
          },
        }),
        // Pro plans have a weekly window only (a real read, 2026-11-12, plan "promax").
        reply({ plan_type: "promax", rate_limit: { primary_window: reply().rate_limit.primary_window } }),
        reply({ plan_type: "constructor" }),
        reply({ plan_type: "self_serve_business" }),
        {},
        { plan_type: "plus", rate_limit: { primary_window: { used_percent: "x" } } },
        "not json",
      ]
      let index = 0
      const fake = yield* serve(() => {
        const body = bodies[index++]
        return typeof body === "string" ? new Response(body) : Response.json(body)
      })
      yield* signIn(oauth("chatgpt-headless"))

      const results = []
      for (const _ of bodies) {
        results.push(yield* read(fake.url, true))
        yield* TestClock.adjust("61 seconds")
      }
      expect(results.map((item) => [item.state, item.plan, item.windows.length])).toEqual([
        ["ok", "Plus", 0],
        ["ok", undefined, 0],
        ["ok", "Pro 500", 1],
        ["ok", "Constructor", 2],
        ["ok", "Self Serve Business", 2],
        ["unavailable", "Self Serve Business", 2],
        ["unavailable", "Self Serve Business", 2],
        ["unavailable", "Self Serve Business", 2],
      ])
    }),
  )

  it.effect("refuses redirects, so a second address receives nothing", () =>
    Effect.gen(function* () {
      const elsewhere = yield* serve(() => Response.json(reply()))
      const fake = yield* serve(() => Response.redirect(elsewhere.url, 302))
      yield* signIn(oauth("chatgpt-headless"))

      expect((yield* read(fake.url, true)).state).toBe("unavailable")
      expect(fake.seen).toHaveLength(1)
      expect(elsewhere.seen).toHaveLength(0)
    }),
  )

  it.effect("settles a stalled reply or body at the deadline and ignores what arrives later", () =>
    Effect.gen(function* () {
      for (const stall of ["reply", "body"] as const) {
        const reached = yield* Deferred.make<void>()
        const release = Promise.withResolvers<void>()
        const fake = yield* serve(async () => {
          Effect.runSync(Deferred.succeed(reached, undefined))
          if (stall === "reply") {
            await release.promise
            return Response.json(reply())
          }
          const stream = new ReadableStream({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode('{"plan_type":"plus"'))
              await release.promise
              // The reader was aborted at the deadline; finishing the body may find the stream already cancelled.
              await Promise.resolve()
                .then(() => {
                  controller.enqueue(new TextEncoder().encode("}"))
                  controller.close()
                })
                .catch(() => undefined)
            },
          })
          return new Response(stream, { headers: { "content-type": "application/json" } })
        })
        yield* signIn(oauth("chatgpt-headless"))

        const fiber = yield* read(fake.url, true).pipe(Effect.forkChild)
        yield* Deferred.await(reached)
        yield* TestClock.adjust(OpenAIUsage.deadline)
        const usage = yield* Fiber.join(fiber)
        expect(usage.state).toBe("unavailable")

        release.resolve()
        yield* Effect.promise(() => Bun.sleep(50))
        expect(yield* read(fake.url)).toEqual(usage)
        expect(fake.seen).toHaveLength(1)
      }
    }),
  )

  it.effect("bounds the wait for plugins by the same deadline", () =>
    Effect.gen(function* () {
      const fake = yield* serve(() => Response.json(reply()))
      yield* signIn(oauth("chatgpt-headless"))
      const started = yield* Deferred.make<void>()
      const integration = yield* Integration.Service

      const fiber = yield* OpenAIUsage.read({
        integration,
        app: App.make(),
        refresh: true,
        url: fake.url,
        ready: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      }).pipe(Effect.forkChild)
      yield* Deferred.await(started)
      yield* TestClock.adjust(OpenAIUsage.deadline)
      expect(yield* Fiber.join(fiber)).toEqual({ state: "unavailable", windows: [], sampledAt: 0 })
      expect(fake.seen).toHaveLength(0)
    }),
  )

  it.effect("refreshes an expiring Codex token only through Core's resolver", () =>
    Effect.gen(function* () {
      const fake = yield* serve(() => Response.json(reply()))
      const plugin = yield* Plugin.Service
      const host = yield* PluginHost.make(plugin, "test")
      const refreshed: string[] = []
      yield* host.integration.transform((editor) => {
        for (const id of ["chatgpt-headless", "chatgpt-token-sharing"])
          editor.method.update({
            integrationID: "openai",
            method: { id, type: "oauth", label: id },
            authorize: () => Effect.die(new Error("unused")),
            refresh: (value) =>
              Effect.sync(() => {
                refreshed.push(id)
                return Credential.OAuth.make({ ...value, access: "tok-renewed", expires: 9_000_000_000_000 })
              }),
          })
      })

      const sharing = yield* signIn(oauth("chatgpt-token-sharing", 60_000))
      expect((yield* read(fake.url, true)).state).toBe("unsupported")
      expect(refreshed).toEqual([])

      const codex = yield* signIn(oauth("chatgpt-headless", 60_000))
      // A cache-only read neither asks nor refreshes.
      expect((yield* read(fake.url)).state).toBe("unavailable")
      expect(refreshed).toEqual([])
      expect((yield* read(fake.url, true)).state).toBe("ok")
      expect(refreshed).toEqual(["chatgpt-headless"])
      expect(fake.seen.map((item) => item.authorization)).toEqual(["Bearer tok-renewed"])
      const credentials = yield* Credential.Service
      expect((yield* credentials.get(codex.id))?.value).toMatchObject({ access: "tok-renewed" })
      expect((yield* credentials.get(sharing.id))?.value).toMatchObject({ access: secret.token })
    }),
  )

  it.effect("reports no sign-in, an API key or an unsupported sign-in method without asking", () =>
    Effect.gen(function* () {
      const fake = yield* serve(() => Response.json(reply()))

      expect(yield* read(fake.url, true)).toEqual({ state: "not_signed_in", windows: [], sampledAt: 0 })
      yield* signIn(Credential.Key.make({ type: "key", key: "sk-test" }))
      expect((yield* read(fake.url, true)).state).toBe("not_signed_in")
      // Token sharing signs in to api.openai.com, which has no ChatGPT usage figures.
      yield* signIn(oauth("chatgpt-token-sharing"))
      expect((yield* read(fake.url, true)).state).toBe("unsupported")
      expect((yield* read(fake.url)).state).toBe("unsupported")
      expect(fake.seen).toHaveLength(0)
    }),
  )

  it.effect("puts no token, account id or email in any answer, log, span or credential write", () =>
    Effect.gen(function* () {
      const logs: string[] = []
      const spans: Tracer.NativeSpan[] = []
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options)
          spans.push(span)
          return span
        },
      })
      const answers: unknown[] = []
      let mode = 0
      const fake = yield* serve(async () => {
        const current = mode++
        if (current === 0) return Response.json(reply())
        if (current === 1) return new Response(JSON.stringify(reply()), { status: 401 })
        if (current === 2) return new Response(`{"plan_type": "${secret.email}"`)
        return Response.redirect(`http://127.0.0.1:1/${secret.account}`, 302)
      })
      const credentials = yield* Credential.Service
      const created = yield* signIn(oauth("chatgpt-headless"))
      const before = yield* credentials.get(created.id)

      yield* Effect.gen(function* () {
        for (const _ of [0, 1, 2, 3]) {
          answers.push(yield* read(fake.url, true))
          yield* TestClock.adjust("61 seconds")
        }
      }).pipe(
        Effect.provide(
          Logger.layer([
            Logger.make((options) => logs.push(`${String(options.message)} ${Cause.pretty(options.cause)}`)),
          ]),
        ),
        Effect.provideService(Tracer.Tracer, tracer),
      )

      const traced = spans.map((span) =>
        JSON.stringify(
          {
            name: span.name,
            attributes: [...span.attributes],
            events: span.events,
            // What a tracer reports: names, attributes, events and failure causes. A span's success value stays
            // in memory; Core's existing credential spans (Credential.list, connection.resolve) hold the credential
            // there for every model request too, and this change adds no span of its own.
            failure:
              span.status._tag === "Ended" && Exit.isFailure(span.status.exit)
                ? Cause.pretty(span.status.exit.cause)
                : "",
          },
          (_, value) => (typeof value === "bigint" ? String(value) : value),
        ),
      )
      const everything = JSON.stringify(answers) + logs.join("\n") + traced.join("\n")
      for (const value of leaks) expect(everything).not.toContain(value)
      expect(answers.map((item) => (item as { state: string }).state)).toEqual([
        "ok",
        "unavailable",
        "unavailable",
        "unavailable",
      ])
      expect(yield* credentials.get(created.id)).toEqual(before)
    }),
  )
})
