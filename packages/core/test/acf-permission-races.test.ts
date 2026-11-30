import { describe, expect } from "bun:test"
import { sql } from "drizzle-orm"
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
import { ProjectTable } from "@opencode/core/project/sql"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionTable } from "@opencode/core/session/sql"
import { Tool } from "@opencode/core/tool"
import { Document, Event } from "@opencode/schema/config"
import { CallID } from "@opencode/schema/tool"
import { Cause, Deferred, Effect, Exit, Fiber, Schema } from "effect"
import { TestClock } from "effect/testing"
import { testEffect } from "./lib/effect"
import { makePluginTestLayer } from "./plugin/fixture"

const it = testEffect(makePluginTestLayer(null))
const sessionID = Session.ID.make("ses_permission_races")
const agent = Agent.ID.make("build")
const messageID = SessionMessage.ID.make("msg_permission_races")
const responseFailure =
  "The permission response could not be completed. Retry the original operation; permissions will be checked again."

describe("ACF permission races through the native host", () => {
  it.effect("one Once grant runs exactly one of two concurrent matching calls; a superset spends nothing", () =>
    Effect.gen(function* () {
      const current = yield* setup(1)
      yield* grant("original", ["a"])
      expect(yield* attempt(run("near_miss", ["a", "b"]), "near_miss")).toBe("asked: a,b")

      // Holds both calls after public evaluation, so each reaches the final grant decision with the grant unspent.
      const arrivals = { count: 0 }
      const both = yield* Deferred.make<void>()
      yield* current.host.permission.hook("evaluate", (event) => {
        if (event.source?.id.startsWith("race_") !== true) return Effect.void
        arrivals.count++
        return arrivals.count === 2 ? Deferred.succeed(both, undefined).pipe(Effect.asVoid) : Deferred.await(both)
      })
      const raised = yield* askedBy((request) => request.source?.id.startsWith("race_") === true)
      const first = yield* run("race_1", ["a"]).pipe(Effect.forkScoped)
      const second = yield* run("race_2", ["a"]).pipe(Effect.forkScoped)
      const request = yield* raised
      const loser = request.source?.id === "race_1" ? first : second
      const winner = loser === first ? second : first

      expect((yield* Fiber.join(winner)).output).toBe("ran")
      expect(arrivals.count).toBe(2)
      expect(current.body.count).toBe(1)
      expect(request.resources).toEqual(["a"])
      expect((yield* current.permission.list()).map((item) => item.id)).toEqual([request.id])
      expect(loser.pollUnsafe()).toBeUndefined()
      yield* Fiber.interrupt(loser)
      expect(yield* attempt(run("after", ["a"]), "after")).toBe("asked: a")
      expect(current.body.count).toBe(1)
    }),
  )

  it.effect("a nonblocking ask and the native Always recheck never spend a one-shot grant", () =>
    Effect.gen(function* () {
      const current = yield* setup(1)
      const saved = yield* PermissionSaved.Service
      const original = yield* expired("original", ["a"])
      // Asked before the grant exists, so the later Always recheck re-evaluates a matching pending entry.
      const waiting = yield* asked(assertion("waiting", ["a"]), by("waiting"))
      const petition = yield* asked(access(original.id, "petition"), by("petition"))
      yield* current.permission.reply({ requestID: petition.request.id, reply: "once" })
      expect((yield* Fiber.join(petition.fiber)).output).toBe(AcfPermissionText.once)

      const nonblocking = yield* current.permission.ask({
        sessionID,
        agent,
        action: "probe",
        resources: ["a"],
        source: source("nonblocking"),
      })
      const always = yield* asked(assertion("always", ["y"], { save: ["y"] }), by("always"))
      yield* current.permission.reply({ requestID: always.request.id, reply: "always" })
      yield* Fiber.join(always.fiber)

      expect(nonblocking.effect).toBe("ask")
      expect((yield* saved.list()).map((item) => [item.action, item.resource])).toEqual([["probe", "y"]])
      expect(waiting.fiber.pollUnsafe()).toBeUndefined()
      expect((yield* current.permission.list()).map((item) => item.id)).toEqual([waiting.request.id, nonblocking.id])
      expect(yield* attempt(run("retry", ["a"]), "retry")).toBe("output: ran")
      expect(yield* attempt(run("again", ["a"]), "again")).toBe("asked: a")
      expect(current.body.count).toBe(1)
    }),
  )

  it.effect("only a final blocking Ask after every public evaluate hook may spend a grant, never for empty scope", () =>
    Effect.gen(function* () {
      const current = yield* setup(1)
      yield* grant("original", ["a"])
      // Registered after the ACF plugin, as a later or reloaded public plugin hook would be.
      yield* current.host.permission.hook("evaluate", (event) =>
        Effect.sync(() => {
          const call = event.source?.id ?? ""
          if (call.startsWith("deny_")) event.effect = "deny"
          if (call.startsWith("force_")) event.effect = "ask"
        }),
      )
      expect(yield* attempt(run("deny_exact", ["a"]), "deny_exact")).toBe("fail Tool.Error: Permission denied: probe")

      yield* rules([{ action: "probe", resource: "*", effect: "allow" }])
      expect(yield* attempt(run("allowed", ["a"]), "allowed")).toBe("output: ran")
      // A forced Ask over native Allow needs approval for its whole scope, not an empty native remainder.
      expect(yield* attempt(run("force_wide", ["a", "b"]), "force_wide")).toBe("asked: a,b")
      expect(yield* attempt(run("force_empty", []), "force_empty")).toBe("asked: ")
      expect(current.body.count).toBe(1)
      expect(yield* attempt(run("force_exact", ["a"]), "force_exact")).toBe("output: ran")
      expect(yield* attempt(run("force_again", ["a"]), "force_again")).toBe("asked: a")
      expect(current.body.count).toBe(2)
    }),
  )

  it.effect("only the owned petition waits indefinitely; forged metadata, call or stale record expire", () =>
    Effect.gen(function* () {
      const current = yield* setup(1)
      const stale = yield* expired("stale", ["s"])
      const original = yield* expired("original", ["a"])
      const petition = yield* asked(
        access(original.id, "petition"),
        (request) => request.source?.id === "petition" && reason(request) !== "forged",
      )
      const forged = (id: string) => ({ metadata: { petition: { originalRequestID: id, reason: "forged" } } })
      // Metadata names the live record but comes from another call.
      const loose = yield* asked(assertion("forged_call", ["a"], forged(original.id)), by("forged_call"))
      // Same record, call and scope as the owned petition, but not the raised native entry it is bound to.
      const exact = yield* asked(
        assertion("petition", ["a"], forged(original.id)),
        (request) => request.source?.id === "petition" && reason(request) === "forged",
      )
      // Names a record that is expired, not a pending petition.
      const old = yield* asked(assertion("stale_call", ["s"], forged(stale.id)), by("stale_call"))
      const spoofs = [loose, exact, old]
      const ids = [petition, ...spoofs].map((item) => item.request.id)
      expect(new Set(ids).size).toBe(4)
      expect((yield* current.permission.list()).map((item) => item.id).sort()).toEqual([...ids].sort())

      yield* TestClock.adjust(60_000)
      yield* settle
      for (const spoof of spoofs) expect(spoof.fiber.pollUnsafe()).toBeDefined()
      for (const spoof of spoofs) expect(settled(yield* Fiber.await(spoof.fiber))).toBe("die Permission.NoReplyError")
      yield* TestClock.adjust(600_000)
      yield* settle
      expect(petition.fiber.pollUnsafe()).toBeUndefined()
      expect((yield* current.permission.list()).map((item) => item.id)).toEqual([petition.request.id])
      yield* current.permission.reply({ requestID: petition.request.id, reply: "once" })
      expect((yield* Fiber.join(petition.fiber)).output).toBe(AcfPermissionText.once)
    }),
  )

  // ACF: upstream #66919 shows a nested call's request on the outer call's row; the petition must still bind to the
  // request_access call that asserted it, or it would get a deadline and its Once no grant.
  it.effect("request_access through a registered tool's nested call is still owned: no deadline, one Once grant", () =>
    Effect.gen(function* () {
      const current = yield* setup(1)
      const original = yield* expired("original", ["a"])
      const petition = yield* asked(wrapped(original.id, "wrap"), petitioned)
      // The public row shows the call the model made.
      expect(petition.request.source?.id).toBe(CallID.make("wrap"))
      yield* TestClock.adjust(600_000)
      yield* settle
      expect(petition.fiber.pollUnsafe()).toBeUndefined()
      yield* current.permission.reply({ requestID: petition.request.id, reply: "once" })
      expect((yield* Fiber.join(petition.fiber)).output).toBe(AcfPermissionText.once)
      expect(yield* attempt(run("retry", ["a"]), "retry")).toBe("output: ran")
      expect(yield* attempt(run("again", ["a"]), "again")).toBe("asked: a")
      expect(current.body.count).toBe(1)
    }),
  )

  it.effect("a human Reject of a nested petition is final, as a direct one's is", () =>
    Effect.gen(function* () {
      const current = yield* setup(1)
      const original = yield* expired("original", ["a"])
      const petition = yield* asked(wrapped(original.id, "wrap"), petitioned)
      yield* current.permission.reply({ requestID: petition.request.id, reply: "reject" })
      expect(settled(yield* Fiber.await(petition.fiber))).toBe("die Permission.DeclinedError")
      expect(yield* retry(original.id, "retry")).toBe(`fail Tool.Error: ${AcfPermissionText.declined(original.id)}`)
      expect(yield* attempt(run("after", ["a"]), "after")).toBe("asked: a")
      expect(current.body.count).toBe(0)
    }),
  )

  for (const claim of ["once", "always", "reject", "corrected", "cascade"] as const) {
    it.effect(`cancelling request_access after a native ${claim} claim keeps that actual settlement`, () =>
      Effect.gen(function* () {
        const current = yield* setup(1)
        const saved = yield* PermissionSaved.Service
        const original = yield* expired("original", ["a"], { save: ["a"] })
        const sibling = yield* asked(assertion("sibling", ["s"]), by("sibling"))
        const petition = yield* asked(access(original.id, "petition"), by("petition"))
        const gate = yield* pause(petition.request.id)

        const answering = yield* current.permission
          .reply(
            claim === "cascade"
              ? { requestID: sibling.request.id, reply: "reject" }
              : claim === "corrected"
                ? { requestID: petition.request.id, reply: "reject", message: "not that path" }
                : { requestID: petition.request.id, reply: claim },
          )
          .pipe(Effect.forkScoped)
        yield* gate.reached
        // The native reply owns the raised entry; cancel the actual request_access call before it settles.
        yield* Fiber.interrupt(petition.fiber)
        const cancelled = settled(yield* Fiber.await(petition.fiber))
        yield* gate.release
        yield* Fiber.join(answering)

        const approved = claim === "once" || claim === "always"
        const record = approved ? AcfPermissionText.missing(original.id) : AcfPermissionText.declined(original.id)
        expect(cancelled).toBe("interrupted")
        expect(yield* retry(original.id, "retry")).toBe(`fail Tool.Error: ${record}`)
        expect((yield* saved.list()).map((item) => [item.action, item.resource])).toEqual(
          claim === "always" ? [["probe", "a"]] : [],
        )
        expect(yield* attempt(run("after", ["a"]), "after")).toBe(approved ? "output: ran" : "asked: a")
        if (claim === "once") expect(yield* attempt(run("again", ["a"]), "again")).toBe("asked: a")
      }),
    )
  }

  it.effect("a petition reply whose publication defects restores the expired record without a grant", () =>
    Effect.gen(function* () {
      const current = yield* setup(1)
      const original = yield* expired("original", ["a"])
      const petition = yield* asked(access(original.id, "petition"), by("petition"))
      const fault = yield* defect(petition.request.id)

      const exit = yield* current.permission.reply({ requestID: petition.request.id, reply: "once" }).pipe(Effect.exit)

      expect(failure(exit)).toBe(fault)
      const tool = yield* Fiber.await(petition.fiber)
      expect(`${settled(tool)}: ${text(tool)}`).toBe(`die Permission.ResponseError: ${responseFailure}`)
      expect(yield* retry(original.id, "retry")).toBe("asked: a")
      expect(yield* attempt(run("after", ["a"]), "after")).toBe("asked: a")
      expect(current.body.count).toBe(0)
    }),
  )

  it.effect("a petition Always whose native save defects restores the expired record without approval", () =>
    Effect.gen(function* () {
      const current = yield* setup(1)
      const saved = yield* PermissionSaved.Service
      const database = yield* Database.Service
      const original = yield* expired("original", ["a"], { save: ["a"] })
      const petition = yield* asked(access(original.id, "petition"), by("petition"))
      // A real SQLite failure inside the captured PermissionSaved.add, which surfaces as its native orDie defect.
      yield* database.db
        .run(sql`CREATE TRIGGER fail_saved BEFORE INSERT ON permission BEGIN SELECT RAISE(ABORT, 'saved fault'); END`)
        .pipe(Effect.orDie)

      const exit = yield* current.permission
        .reply({ requestID: petition.request.id, reply: "always" })
        .pipe(Effect.exit)

      expect(settled(exit)).toMatch(/^die /)
      expect(exit._tag === "Failure" ? Cause.pretty(exit.cause) : "").toContain("saved fault")
      const tool = yield* Fiber.await(petition.fiber)
      expect(`${settled(tool)}: ${text(tool)}`).toBe(`die Permission.ResponseError: ${responseFailure}`)
      expect(yield* saved.list()).toEqual([])
      expect(yield* retry(original.id, "retry")).toBe("asked: a")
      expect(yield* attempt(run("after", ["a"]), "after")).toBe("asked: a")
    }),
  )

  it.effect("each wait keeps its starting timeout; reloads change only new waits, the catalog, never a petition", () =>
    Effect.gen(function* () {
      const current = yield* setup(1)
      const original = yield* expired("original", ["a"])
      const petition = yield* asked(access(original.id, "petition"), by("petition"))
      const oneMinute = yield* asked(assertion("one_minute", ["w1"]), by("one_minute"))
      yield* reconfigure(undefined, false)
      const untimed = yield* asked(assertion("untimed", ["w2"]), by("untimed"))
      yield* reconfigure(10, true)
      const tenMinutes = yield* asked(assertion("ten_minutes", ["w3"]), by("ten_minutes"))

      yield* TestClock.adjust(60_000)
      const first = yield* Fiber.await(oneMinute.fiber)
      expect(settled(first)).toBe("die Permission.NoReplyError")
      expect(text(first)).toContain("within 1 minute, so it was declined.")
      yield* settle
      expect([untimed, tenMinutes, petition].map((item) => item.fiber.pollUnsafe())).toEqual([
        undefined,
        undefined,
        undefined,
      ])

      yield* TestClock.adjust(540_000)
      const last = yield* Fiber.await(tenMinutes.fiber)
      expect(settled(last)).toBe("die Permission.NoReplyError")
      expect(text(last)).toContain("within 10 minutes, so it was declined.")
      yield* TestClock.adjust(6_000_000)
      yield* settle
      expect([untimed, petition].map((item) => item.fiber.pollUnsafe())).toEqual([undefined, undefined])
      expect((yield* current.permission.list()).map((item) => item.id)).toEqual([
        petition.request.id,
        untimed.request.id,
      ])
      yield* current.permission.reply({ requestID: petition.request.id, reply: "once" })
      expect((yield* Fiber.join(petition.fiber)).output).toBe(AcfPermissionText.once)
    }),
  )
})

const source = (call: string): Permission.Source => ({ type: "tool", messageID, id: CallID.make(call) })
const by = (call: string) => (request: Permission.Request) => request.source?.id === call

const entries = (timeout: number | undefined) => [
  Schema.decodeUnknownSync(Document)({
    type: "document",
    info: timeout === undefined ? {} : { permission_timeout: timeout },
  }),
]

const rules = (value: Permission.Ruleset) =>
  Agent.Service.use((agents) =>
    agents.transform((editor) => editor.update(agent, (entry) => (entry.permissions = [...value]))).pipe(Effect.asVoid),
  )

const setup = (timeout: number | undefined) =>
  Effect.gen(function* () {
    const config = yield* Config.Test
    yield* config.setEntries(entries(timeout))
    const database = yield* Database.Service
    const location = yield* Location.Service
    yield* database.db
      .insert(ProjectTable)
      .values({ id: location.project.id, worktree: location.directory, sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* database.db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: location.project.id,
        slug: "permission",
        directory: location.directory,
        version: "test",
        agent,
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* rules([])
    const host = yield* PluginHost.make(yield* Plugin.Service, "test")
    yield* AcfPermission.Plugin.effect(host)
    // A native Effect tool whose body runs only after its permission assertion is allowed.
    const body = { count: 0 }
    yield* host.tool.transform((editor) =>
      editor.add({
        name: "probe_body",
        description: "Permission race fixture",
        options: { codemode: false },
        input: Schema.Struct({ resources: Schema.Array(Schema.String) }),
        output: Schema.String,
        execute: (input, context) =>
          host.permission
            .assert({
              sessionID: context.sessionID,
              agent: context.agent,
              action: "probe",
              resources: input.resources,
              source: { type: "tool", messageID: context.messageID, id: context.id },
            })
            .pipe(
              Effect.andThen(
                Effect.sync(() => {
                  body.count++
                  return { output: "ran", content: "ran" }
                }),
              ),
            ),
      }),
    )
    // A registered tool that reaches request_access through context.tool.call (upstream #66919).
    yield* host.tool.transform((editor) =>
      editor.add({
        name: "wrap_access",
        description: "Nested petition fixture",
        options: { codemode: false },
        input: Schema.Struct({ request_id: Schema.String }),
        output: Schema.String,
        execute: (input, context) =>
          context.tool
            .call("request_access", { request_id: input.request_id, reason: "Need this exact fixture scope." })
            .pipe(Effect.map((result) => ({ output: String(result.output), content: String(result.output) }))),
      }),
    )
    return { host, body, permission: yield* Permission.Service }
  })

// Config.Test does not emit; the plugin observer refreshes on config.updated, and its catalog reload marks completion.
const reconfigure = (timeout: number | undefined, available: boolean) =>
  Effect.gen(function* () {
    const config = yield* Config.Test
    const bus = yield* Bus.Service
    const tools = yield* Tool.Service
    yield* config.setEntries(entries(timeout))
    yield* bus.publish(Event.Updated, {})
    const deadline = performance.now() + 15_000
    while (performance.now() < deadline) {
      if ((yield* tools.list()).some((tool) => tool.name === "request_access") === available) return
      yield* settle
    }
    return yield* Effect.die(new Error("the configuration reload never reached the tool catalog"))
  })

// One real macrotask lets woken fibers finish without moving the TestClock that times the pending waits.
const settle = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)))

const assertion = (call: string, resources: ReadonlyArray<string>, extra: Partial<Permission.AssertInput> = {}) =>
  Permission.Service.use((permission) =>
    permission.assert({
      id: Permission.ID.create(),
      sessionID,
      agent,
      action: "probe",
      resources,
      source: source(call),
      ...extra,
    }),
  )

const run = (call: string, resources: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const tools = yield* Tool.Service
    const snapshot = yield* tools.snapshot()
    return yield* snapshot.execute({
      sessionID,
      agent,
      messageID,
      call: { type: "tool-call", id: call, name: "probe_body", input: { resources } },
    })
  })

const access = (id: string, call: string) =>
  Effect.gen(function* () {
    const tools = yield* Tool.Service
    const snapshot = yield* tools.snapshot()
    return yield* snapshot.execute({
      sessionID,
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

const wrapped = (id: string, call: string) =>
  Effect.gen(function* () {
    const tools = yield* Tool.Service
    const snapshot = yield* tools.snapshot()
    return yield* snapshot.execute({
      sessionID,
      agent,
      messageID,
      call: { type: "tool-call", id: call, name: "wrap_access", input: { request_id: id } },
    })
  })

// The public row and the wait hook name different calls for a nested petition, so match it by its metadata.
const petitioned = (request: Permission.Request) => request.metadata?.petition !== undefined

// A new listener can still see an earlier in-flight Asked, so every match names its own call.
const askedBy = (match: (request: Permission.Request) => boolean) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const ready = yield* Deferred.make<Permission.Request>()
    const stop = yield* bus.listen((event) => {
      if (event.type !== Permission.Event.Asked.type) return Effect.void
      const request = event.data as Permission.Request
      return match(request) ? Deferred.succeed(ready, request).pipe(Effect.asVoid) : Effect.void
    })
    yield* Effect.addFinalizer(() => stop)
    return Deferred.await(ready)
  })

// ACF snapshots a wait's policy at native wait entry, after Asked publication, so callers must wait for entry too.
const asked = <A, E, R>(effect: Effect.Effect<A, E, R>, match: (request: Permission.Request) => boolean) =>
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.Service
    const raised = yield* askedBy(match)
    const entered = yield* Deferred.make<Permission.ID>()
    // Signal-only and registered after the ACF plugin's hook; it never installs an observer or replaces the wait.
    yield* hooks.register("permission", "wait", (event) =>
      match(event.request) ? Deferred.succeed(entered, event.request.id).pipe(Effect.asVoid) : Effect.void,
    )
    const fiber = yield* effect.pipe(Effect.forkScoped)
    const request = yield* raised
    expect(yield* Deferred.await(entered)).toBe(request.id)
    return { fiber, request }
  })

// The call either finishes or raises its native ask, which is then cancelled, so a wrong outcome fails without hanging.
const attempt = <E, R>(effect: Effect.Effect<{ readonly output?: unknown }, E, R>, call: string) =>
  Effect.gen(function* () {
    const raised = yield* askedBy(by(call))
    return yield* Effect.raceFirst(
      effect.pipe(
        Effect.exit,
        Effect.map((exit) =>
          exit._tag === "Success" ? `output: ${String(exit.value.output)}` : `${settled(exit)}: ${text(exit)}`,
        ),
      ),
      raised.pipe(Effect.map((request) => `asked: ${request.resources.join(",")}`)),
    )
  })

const retry = (id: string, call: string) => attempt(access(id, call), call)

const expired = (call: string, resources: ReadonlyArray<string>, extra: Partial<Permission.AssertInput> = {}) =>
  Effect.gen(function* () {
    const pending = yield* asked(assertion(call, resources, extra), by(call))
    yield* TestClock.adjust(60_000)
    expect(settled(yield* Fiber.await(pending.fiber))).toBe("die Permission.NoReplyError")
    return pending.request
  })

const grant = (call: string, resources: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    const original = yield* expired(call, resources)
    const petition = yield* asked(access(original.id, `${call}_petition`), by(`${call}_petition`))
    yield* permission.reply({ requestID: petition.request.id, reply: "once" })
    expect((yield* Fiber.join(petition.fiber)).output).toBe(AcfPermissionText.once)
  })

// Ephemeral permission events reach Bus listeners inside publish, so this pauses the real publication.
const pause = (requestID: Permission.ID) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const reached = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const armed = { value: true }
    const stop = yield* bus.listen((event) => {
      if (!armed.value || !replied(event, requestID)) return Effect.void
      armed.value = false
      return Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)))
    })
    yield* Effect.addFinalizer(() => stop)
    return { reached: Deferred.await(reached), release: Deferred.succeed(release, undefined) }
  })

// A listener defect propagates from the actual publish as a die, matching Bus.publish's native failure mode.
const defect = (requestID: Permission.ID) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const fault = new Error(`injected permission.replied publication defect for ${requestID}`)
    const stop = yield* bus.listen((event) => (replied(event, requestID) ? Effect.die(fault) : Effect.void))
    yield* Effect.addFinalizer(() => stop)
    return fault
  })

function replied(event: Parameters<Bus.Subscriber>[0], requestID: Permission.ID) {
  return (
    event.type === Permission.Event.Replied.type &&
    (event.data as { readonly requestID: string }).requestID === requestID
  )
}

function reason(request: Permission.Request) {
  const petition = request.metadata?.petition
  return typeof petition === "object" && petition !== null && "reason" in petition ? petition.reason : undefined
}

function settled(exit: Exit.Exit<unknown, unknown>) {
  if (exit._tag === "Success") return "success"
  // One interruption can record several Interrupt reasons in Effect v4.
  if (Cause.hasInterruptsOnly(exit.cause)) return "interrupted"
  const [first, ...rest] = exit.cause.reasons
  if (first === undefined || rest.length > 0) return `${exit.cause.reasons.length} reasons`
  if (Cause.isInterruptReason(first)) return "interrupted"
  return Cause.isDieReason(first) ? `die ${tag(first.defect)}` : `fail ${tag(first.error)}`
}

function failure(exit: Exit.Exit<unknown, unknown>) {
  if (exit._tag === "Success") return undefined
  const first = exit.cause.reasons[0]
  if (first === undefined || Cause.isInterruptReason(first)) return undefined
  return Cause.isDieReason(first) ? first.defect : first.error
}

function text(exit: Exit.Exit<unknown, unknown>) {
  const error = failure(exit)
  return error instanceof Error ? error.message : undefined
}

function tag(value: unknown) {
  if (typeof value === "object" && value !== null && "_tag" in value) return String(value._tag)
  return value instanceof Error ? value.name : typeof value
}
