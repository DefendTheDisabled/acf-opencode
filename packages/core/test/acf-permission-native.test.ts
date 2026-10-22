import { expect } from "bun:test"
import { AcfPermission } from "@opencode/core/acf/permission/plugin"
import { AcfPermissionText } from "@opencode/core/acf/permission/text"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { PermissionSaved } from "@opencode/core/permission/saved"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { PluginPromise } from "@opencode/core/plugin/promise"
import { ProjectTable } from "@opencode/core/project/sql"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionTable } from "@opencode/core/session/sql"
import { Tool } from "@opencode/core/tool"
import { Document } from "@opencode/schema/config"
import { CallID } from "@opencode/schema/tool"
import { Cause, Deferred, Effect, Exit, Fiber, Schema } from "effect"
import { TestClock } from "effect/testing"
import { testEffect } from "./lib/effect"
import { makePluginTestLayer } from "./plugin/fixture"

const it = testEffect(makePluginTestLayer(null))
const sessionID = Session.ID.make("ses_permission_native")
const foreign = Session.ID.make("ses_permission_foreign")
const agent = Agent.ID.make("build")
const messageID = SessionMessage.ID.make("msg_permission_native")
const source: Permission.Source = { type: "tool", messageID, id: CallID.make("call_original") }

const rules = (value: Permission.Ruleset) =>
  Agent.Service.use((agents) =>
    agents.transform((editor) => editor.update(agent, (entry) => (entry.permissions = [...value]))).pipe(Effect.asVoid),
  )

const session = (id = sessionID) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const location = yield* Location.Service
    yield* db
      .insert(ProjectTable)
      .values({ id: location.project.id, worktree: location.directory, sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({
        id,
        project_id: location.project.id,
        slug: "permission",
        directory: location.directory,
        version: "test",
        agent,
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
  })

const setup = (input: { timeout?: number; continued?: boolean } = { timeout: 1 }) =>
  Effect.gen(function* () {
    const config = yield* Config.Test
    yield* config.setEntries([
      Schema.decodeUnknownSync(Document)({
        type: "document",
        info: {
          experimental: {
            ...(input.timeout === undefined ? {} : { permission_timeout: input.timeout }),
            ...(input.continued === undefined ? {} : { continue_loop_on_deny: input.continued }),
          },
        },
      }),
    ])
    yield* session()
    yield* rules([])
    const host = yield* PluginHost.make(yield* Plugin.Service)
    yield* AcfPermission.Plugin.effect(host)
    return { host, permission: yield* Permission.Service, tools: yield* Tool.Service }
  })

function asked<A, E, R>(effect: Effect.Effect<A, E, R>, match: (request: Permission.Request) => boolean = () => true) {
  return Effect.gen(function* () {
    const bus = yield* Bus.Service
    const ready = yield* Deferred.make<Permission.Request>()
    const stop = yield* bus.listen((event) => {
      if (event.type !== Permission.Event.Asked.type) return Effect.void
      const request = event.data as Permission.Request
      return match(request) ? Deferred.succeed(ready, request).pipe(Effect.asVoid) : Effect.void
    })
    yield* Effect.addFinalizer(() => stop)
    const fiber = yield* effect.pipe(Effect.forkScoped)
    return { fiber, request: yield* Deferred.await(ready) }
  })
}

const assertion = (input: Partial<Permission.AssertInput> = {}) =>
  Permission.Service.use((permission) =>
    permission.assert({
      id: Permission.ID.create(),
      sessionID,
      agent,
      action: "probe",
      resources: ["a"],
      source,
      ...input,
    }),
  )

const access = (id: string, call = "call_petition", target = sessionID) =>
  Effect.gen(function* () {
    const tools = yield* Tool.Service
    const snapshot = yield* tools.snapshot()
    return yield* snapshot.execute({
      sessionID: target,
      agent,
      messageID,
      call: {
        type: "tool-call",
        id: call,
        name: "request_access",
        input: { request_id: id, reason: "Need this exact fixture scope." },
      },
    })
  })

const expired = (input: Partial<Permission.AssertInput> = {}) =>
  Effect.gen(function* () {
    const pending = yield* asked(assertion(input))
    yield* TestClock.adjust(60_000)
    const exit = yield* Fiber.await(pending.fiber)
    expect(
      Exit.isFailure(exit) &&
        exit.cause.reasons.some(
          (reason) => Cause.isDieReason(reason) && reason.defect instanceof Permission.NoReplyError,
        ),
    ).toBe(true)
    return pending.request
  })

it.effect("actual ACF clocks are independent and nonblocking native asks stay untimed", () =>
  Effect.gen(function* () {
    const current = yield* setup()
    const first = yield* asked(assertion())
    yield* TestClock.adjust(30_000)
    const second = yield* asked(assertion({ resources: ["b"] }))
    yield* TestClock.adjust(30_000)
    expect(Exit.isFailure(yield* Fiber.await(first.fiber))).toBe(true)
    expect(second.fiber.pollUnsafe()).toBeUndefined()
    expect((yield* current.permission.list()).map((item) => item.id)).toEqual([second.request.id])
    yield* current.permission.reply({ requestID: second.request.id, reply: "once" })
    yield* Fiber.join(second.fiber)
    const request = yield* current.permission.ask({ sessionID, agent, action: "probe", resources: ["nonblocking"] })
    yield* TestClock.adjust(180_000)
    expect(yield* current.permission.get(request.id)).toBeDefined()
    yield* current.permission.reply({ requestID: request.id, reply: "once" })
  }),
)

it.effect("timeout unset leaves the actual assertion indefinite and omits request_access", () =>
  Effect.gen(function* () {
    const current = yield* setup({})
    expect((yield* current.tools.list()).some((tool) => tool.name === "request_access")).toBe(false)
    const pending = yield* asked(assertion())
    yield* TestClock.adjust(600_000)
    expect(pending.fiber.pollUnsafe()).toBeUndefined()
    yield* Fiber.interrupt(pending.fiber)
    expect(yield* current.permission.list()).toEqual([])
  }),
)

it.effect("a real petition preserves scope and source, waits indefinitely, then grants exactly one retry", () =>
  Effect.gen(function* () {
    const current = yield* setup()
    const original = yield* expired({
      resources: ["a", "b"],
      save: ["a", "b"],
      metadata: { operation: "READ", nested: { safe: true } },
    })
    const pending = yield* asked(access(original.id))
    expect(pending.request).toMatchObject({
      action: original.action,
      resources: original.resources,
      save: original.save,
      source: { type: "tool", messageID, id: "call_petition" },
    })
    expect(pending.request.metadata).toMatchObject({
      operation: "READ",
      nested: { safe: true },
      petition: { originalRequestID: original.id, reason: "Need this exact fixture scope.", originalSource: source },
    })
    expect(JSON.stringify(pending.request)).not.toContain("undefined")
    yield* TestClock.adjust(180_000)
    expect(pending.fiber.pollUnsafe()).toBeUndefined()
    yield* current.permission.reply({ requestID: pending.request.id, reply: "once" })
    expect((yield* Fiber.join(pending.fiber)).output).toBe(AcfPermissionText.once)
    yield* assertion({ resources: ["a", "b"] })
    expect(yield* current.permission.list()).toEqual([])
    const next = yield* asked(assertion({ resources: ["a", "b"] }))
    yield* Fiber.interrupt(next.fiber)
  }),
)

it.effect("foreign, missing, duplicate and human-rejected petitions reach the native tool error path", () =>
  Effect.gen(function* () {
    const current = yield* setup()
    yield* session(foreign)
    const original = yield* expired()
    expect((yield* access(original.id, "foreign", foreign).pipe(Effect.flip)).message).toBe(
      AcfPermissionText.missing(original.id),
    )
    expect((yield* access("per_missing").pipe(Effect.flip)).message).toBe(AcfPermissionText.missing("per_missing"))
    const pending = yield* asked(access(original.id))
    expect((yield* access(original.id, "duplicate").pipe(Effect.flip)).message).toBe(
      AcfPermissionText.pending(original.id),
    )
    yield* current.permission.reply({ requestID: pending.request.id, reply: "reject" })
    expect(Exit.isFailure(yield* Fiber.await(pending.fiber))).toBe(true)
    expect((yield* access(original.id).pipe(Effect.flip)).message).toBe(AcfPermissionText.declined(original.id))
  }),
)

it.effect("fresh native Deny wins at petition and retry, and configured Allow needs no token", () =>
  Effect.gen(function* () {
    const current = yield* setup()
    const original = yield* expired()
    yield* rules([{ action: "probe", resource: "*", effect: "deny" }])
    expect((yield* access(original.id).pipe(Effect.flip)).message).toBe("Permission denied: probe")
    yield* rules([])
    const pending = yield* asked(access(original.id))
    yield* current.permission.reply({ requestID: pending.request.id, reply: "once" })
    yield* Fiber.join(pending.fiber)
    yield* rules([{ action: "probe", resource: "*", effect: "deny" }])
    expect(yield* assertion().pipe(Effect.flip)).toBeInstanceOf(Permission.BlockedError)
    yield* rules([{ action: "probe", resource: "*", effect: "allow" }])
    yield* assertion()
    yield* rules([])
    yield* assertion()
    const next = yield* asked(assertion())
    yield* Fiber.interrupt(next.fiber)
  }),
)

it.effect("API Always with no save is a one-shot result rather than a false saved approval", () =>
  Effect.gen(function* () {
    const current = yield* setup()
    const original = yield* expired()
    const pending = yield* asked(access(original.id))
    expect(pending.request.save).toBeUndefined()
    yield* current.permission.reply({ requestID: pending.request.id, reply: "always" })
    expect((yield* Fiber.join(pending.fiber)).output).toBe(AcfPermissionText.once)
    const saved = yield* PermissionSaved.Service
    expect(yield* saved.list()).toEqual([])
    yield* assertion()
  }),
)

it.effect("a petition auto-allowed by another native Always reports Already allowed, not another grant", () =>
  Effect.gen(function* () {
    const current = yield* setup()
    const original = yield* expired({ save: ["a"] })
    const petition = yield* asked(access(original.id), (request) => request.source?.id === "call_petition")
    const other = yield* current.permission.ask({ sessionID, agent, action: "probe", resources: ["a"], save: ["a"] })
    yield* current.permission.reply({ requestID: other.id, reply: "always" })
    expect((yield* Fiber.join(petition.fiber)).output).toBe(AcfPermissionText.allowed(petition.request))
    expect((yield* access(original.id).pipe(Effect.flip)).message).toBe(AcfPermissionText.missing(original.id))
    const saved = yield* PermissionSaved.Service
    expect((yield* saved.list()).map((entry) => [entry.action, entry.resource])).toEqual([["probe", "a"]])
    yield* assertion()
  }),
)

it.effect("cancelling a petition before claim withdraws its native request before making the record retryable", () =>
  Effect.gen(function* () {
    const current = yield* setup()
    const original = yield* expired()
    const petition = yield* asked(access(original.id), (request) => request.source?.id === "call_petition")
    yield* Fiber.interrupt(petition.fiber)
    expect(yield* current.permission.get(petition.request.id)).toBeUndefined()
    expect(
      yield* current.permission.reply({ requestID: petition.request.id, reply: "once" }).pipe(Effect.flip),
    ).toBeInstanceOf(Permission.NotFoundError)
    const retry = yield* asked(access(original.id, "call_retry"), (request) => request.source?.id === "call_retry")
    expect(retry.request.id).not.toBe(petition.request.id)
    expect(retry.request.resources).toEqual(original.resources)
    yield* current.permission.reply({ requestID: retry.request.id, reply: "reject" })
    expect(Exit.isFailure(yield* Fiber.await(retry.fiber))).toBe(true)
  }),
)

for (const phase of ["asked", "hook"] as const) {
  it.effect(`a petition cancelled during ${phase} publication/setup replies before the native wait can start`, () =>
    Effect.gen(function* () {
      const current = yield* setup()
      const original = yield* expired()
      const bus = yield* Bus.Service
      const hooks = yield* PluginHooks.Service
      const reached = yield* Deferred.make<Permission.Request>()
      const release = yield* Deferred.make<void>()
      const replies: string[] = []
      const call = `call_cancel_${phase}`
      const hold = (request: Permission.Request) =>
        request.source?.id === call
          ? Deferred.succeed(reached, request).pipe(Effect.andThen(Deferred.await(release)), Effect.asVoid)
          : Effect.void
      const stop = yield* bus.listen((event) => {
        if (event.type === Permission.Event.Replied.type) {
          replies.push((event.data as { requestID: string }).requestID)
          return Effect.void
        }
        return phase === "asked" && event.type === Permission.Event.Asked.type
          ? hold(event.data as Permission.Request)
          : Effect.void
      })
      yield* Effect.addFinalizer(() => stop)
      if (phase === "hook") yield* hooks.register("permission", "wait", (event) => hold(event.request))
      const fiber = yield* access(original.id, call).pipe(Effect.forkScoped)
      const request = yield* Deferred.await(reached)
      expect(request.resources).toEqual(original.resources)
      expect((yield* current.permission.list()).map((entry) => entry.id)).toEqual([request.id])
      // The native announcement/setup is uninterruptible. Queue cancellation before letting it reach restore(wait).
      yield* Effect.sync(() => fiber.interruptUnsafe())
      yield* Deferred.succeed(release, undefined)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
      expect(replies).toEqual([request.id])
      expect(yield* current.permission.get(request.id)).toBeUndefined()
      expect(
        yield* current.permission.reply({ requestID: request.id, reply: "once" }).pipe(Effect.flip),
      ).toBeInstanceOf(Permission.NotFoundError)
      const retry = yield* asked(access(original.id, "call_retry"), (entry) => entry.source?.id === "call_retry")
      expect(retry.request.resources).toEqual(original.resources)
      yield* current.permission.reply({ requestID: retry.request.id, reply: "reject" })
      expect(Exit.isFailure(yield* Fiber.await(retry.fiber))).toBe(true)
    }),
  )
}

for (const timeout of [undefined, 1]) {
  it.effect(`Promise call cancellation is isolated with timeout ${timeout ?? "unset"}`, () =>
    Effect.gen(function* () {
      const current = yield* setup({ timeout })
      let effects = 0
      yield* PluginPromise.fromPromise({
        id: "permission-signal-fixture",
        async setup(context) {
          await context.tool.transform((editor) =>
            editor.add({
              name: "promise_probe",
              description: "Permission cancellation fixture",
              options: { codemode: false },
              input: { type: "object", properties: {}, additionalProperties: false },
              async execute(_input, tool) {
                await context.permission.assert({
                  sessionID: tool.sessionID,
                  agent: tool.agent,
                  action: "probe",
                  resources: [tool.id],
                  source: { type: "tool", messageID: tool.messageID, id: tool.id },
                })
                effects++
                return { content: "effect" }
              },
            }),
          )
        },
      }).effect(current.host)
      const snapshot = yield* current.tools.snapshot()
      const execute = (id: string) =>
        snapshot.execute({
          sessionID,
          agent,
          messageID,
          call: { type: "tool-call", id, name: "promise_probe", input: {} },
        })
      const first = yield* asked(execute("signal_first"), (request) => request.source?.id === "signal_first")
      const second = yield* asked(execute("signal_second"), (request) => request.source?.id === "signal_second")
      expect(first.request.resources).toEqual(["signal_first"])
      expect(second.request.resources).toEqual(["signal_second"])
      expect(first.request.id).not.toBe(second.request.id)
      expect((yield* current.permission.list()).map((item) => item.id)).toEqual([first.request.id, second.request.id])
      expect(first.fiber.pollUnsafe()).toBeUndefined()
      expect(second.fiber.pollUnsafe()).toBeUndefined()
      yield* Fiber.interrupt(first.fiber)
      expect((yield* current.permission.list()).map((item) => item.id)).toEqual([second.request.id])
      expect(
        yield* current.permission.reply({ requestID: first.request.id, reply: "once" }).pipe(Effect.flip),
      ).toBeInstanceOf(Permission.NotFoundError)
      expect(effects).toBe(0)
      yield* current.permission.reply({ requestID: second.request.id, reply: "once" })
      yield* Fiber.join(second.fiber)
      yield* TestClock.adjust(600_000)
      expect(effects).toBe(1)
      expect(yield* current.permission.list()).toEqual([])
      if (timeout !== undefined)
        expect((yield* access(first.request.id).pipe(Effect.flip)).message).toBe(
          AcfPermissionText.missing(first.request.id),
        )
    }),
  )
}
