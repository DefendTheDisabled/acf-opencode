import { describe, expect } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Queue } from "effect"
import { sql } from "drizzle-orm"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { PermissionSaved } from "@opencode/core/permission/saved"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"

const current = Layer.succeed(
  Location.Service,
  Location.Service.of(location({ directory: AbsolutePath.make("/project") })),
)
// PluginHooks is in the root so tests register on the same Location memo the native Permission service captured.
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionStore.node,
      PermissionSaved.node,
      Agent.node,
      PluginHooks.node,
      Permission.node,
    ]),
    [Location.node.replace(current)],
  ),
)

const main = Session.ID.make("ses_test")
const other = Session.ID.make("ses_other")
const id = {
  test: Permission.ID.create("per_test"),
  a: Permission.ID.create("per_a"),
  b: Permission.ID.create("per_b"),
  c: Permission.ID.create("per_c"),
  d: Permission.ID.create("per_d"),
  e: Permission.ID.create("per_e"),
}
const responseFailure =
  "The permission response could not be completed. Retry the original operation; permissions will be checked again."

type Payload = Parameters<Bus.Subscriber>[0]

interface Held {
  readonly wait: Permission.Wait
  readonly settlements: Permission.Settlement[]
}

describe("Permission native settlement", () => {
  it.effect("expires only its exact entry while a manual reject still settles its own Session's waiting batch", () =>
    Effect.gen(function* () {
      yield* setup()
      yield* setup(other)
      const permission = yield* harness
      const a = yield* permission.start({ id: id.a })
      const b = yield* permission.start({ id: id.b })
      const c = yield* permission.start({ id: id.c, sessionID: other })
      const d = yield* permission.start({ id: id.d })
      const built: string[] = []

      expect(yield* a.wait.expire(builder("a", built))).toBe(true)
      const expired = yield* Fiber.await(a.fiber)
      expect(settled(expired)).toBe("die Permission.NoReplyError")
      expect(text(expired)).toBe("No reply: a")
      expect(a.settlements).toEqual([{ type: "expired" }])
      expect(yield* permission.service.list()).toEqual([b.wait.request, c.wait.request, d.wait.request])
      expect([b.settlements, c.settlements, d.settlements]).toEqual([[], [], []])
      expect(yield* a.wait.expire(builder("again", built))).toBe(false)
      expect(yield* a.wait.withdraw).toBe(false)
      expect(settled(yield* permission.service.reply({ requestID: id.a, reply: "once" }).pipe(Effect.exit))).toBe(
        "fail Permission.NotFoundError",
      )
      expect(built).toEqual(["a"])

      yield* permission.service.reply({ requestID: id.b, reply: "reject", message: "use docs" })
      for (const item of [b, d]) {
        const exit = yield* Fiber.await(item.fiber)
        expect(settled(exit)).toBe("fail Permission.CorrectedError")
        expect(failure(exit)).toMatchObject({ feedback: "use docs" })
        expect(item.settlements).toEqual([{ type: "reply", reply: "reject" }])
      }
      expect(yield* permission.service.list()).toEqual([c.wait.request])
      expect(c.settlements).toEqual([])
      expect(permission.replies(id.a)).toEqual(["reject"])

      yield* permission.service.reply({ requestID: id.c, reply: "once" })
      expect(settled(yield* Fiber.await(c.fiber))).toBe("success")
      expect(c.settlements).toEqual([{ type: "reply", reply: "once" }])
    }),
  )

  it.effect("withdraws only an unclaimed entry and settles it as a decline", () =>
    Effect.gen(function* () {
      yield* setup()
      const permission = yield* harness
      const a = yield* permission.start({ id: id.a })

      expect(yield* a.wait.withdraw).toBe(true)
      expect(settled(yield* Fiber.await(a.fiber))).toBe("die Permission.DeclinedError")
      expect(a.settlements).toEqual([{ type: "withdrawn" }])
      expect(permission.replies(id.a)).toEqual(["reject"])
      expect(yield* a.wait.withdraw).toBe(false)
      expect(yield* a.wait.expire(() => "unused")).toBe(false)
      expect(yield* permission.service.list()).toEqual([])
    }),
  )

  it.effect("a claimed reply owns its entry while publication is paused; the reject cascade skips owned siblings", () =>
    Effect.gen(function* () {
      yield* setup()
      const permission = yield* harness
      const a = yield* permission.start({ id: id.a })
      const b = yield* permission.start({ id: id.b })
      const d = yield* permission.start({ id: id.d })
      const first = yield* permission.pause("replied", id.a)
      const second = yield* permission.pause("replied", id.b)
      const built: string[] = []

      const rejecting = yield* permission.service.reply({ requestID: id.a, reply: "reject" }).pipe(Effect.forkScoped)
      yield* first.reached
      const answering = yield* permission.service.reply({ requestID: id.b, reply: "once" }).pipe(Effect.forkScoped)
      yield* second.reached
      // Observations are collected while publication is paused and asserted after release, so a failure cannot hang.
      const during = {
        get: yield* permission.service.get(id.a),
        list: (yield* permission.service.list()).map((request) => request.id),
        settlements: [...a.settlements],
        duplicate: settled(yield* permission.service.reply({ requestID: id.a, reply: "once" }).pipe(Effect.exit)),
        expire: yield* a.wait.expire(builder("a", built)),
        withdraw: yield* a.wait.withdraw,
        claimed: [a.wait.claimed(), b.wait.claimed(), d.wait.claimed()],
        sibling: yield* d.wait.expire(builder("d", built)),
      }
      yield* first.release
      yield* Fiber.join(rejecting)
      const cascaded = [...b.settlements]
      yield* second.release
      yield* Fiber.join(answering)

      expect(during).toEqual({
        get: a.wait.request,
        list: [id.a, id.b, id.d],
        settlements: [],
        duplicate: "fail Permission.NotFoundError",
        expire: false,
        withdraw: false,
        claimed: [true, true, false],
        sibling: true,
      })
      expect(built).toEqual(["d"])
      expect(settled(yield* Fiber.await(a.fiber))).toBe("die Permission.DeclinedError")
      expect(a.settlements).toEqual([{ type: "reply", reply: "reject" }])
      const expired = yield* Fiber.await(d.fiber)
      expect(settled(expired)).toBe("die Permission.NoReplyError")
      expect(text(expired)).toBe("No reply: d")
      expect(d.settlements).toEqual([{ type: "expired" }])
      expect(permission.replies(id.d)).toEqual(["reject"])
      expect(cascaded).toEqual([])
      expect(settled(yield* Fiber.await(b.fiber))).toBe("success")
      expect(b.settlements).toEqual([{ type: "reply", reply: "once" }])
      expect(permission.replies(id.b)).toEqual(["once"])
      expect(permission.replies(id.a)).toEqual(["reject"])
      expect(yield* permission.service.list()).toEqual([])
    }),
  )

  it.effect("expiry removes and builds only its own entry before publication; a reused caller-chosen ID survives", () =>
    Effect.gen(function* () {
      yield* setup()
      const permission = yield* harness
      const old = yield* permission.start({ id: id.a, resources: ["src/old.ts"] })
      const gate = yield* permission.pause("replied", id.a)
      const built: string[] = []

      const expiring = yield* old.wait.expire(builder("old", built)).pipe(Effect.forkScoped)
      yield* gate.reached
      const during = {
        built: [...built],
        get: yield* permission.service.get(id.a),
        list: yield* permission.service.list(),
        settlements: [...old.settlements],
        claimed: old.wait.claimed(),
        late: settled(yield* permission.service.reply({ requestID: id.a, reply: "once" }).pipe(Effect.exit)),
      }
      // The old waiter's cleanup runs only after this replacement exists under the same caller-chosen ID.
      const replacement = yield* permission.start({ id: id.a, resources: ["src/new.ts"] })
      yield* gate.release

      expect(during).toEqual({
        built: ["old"],
        get: undefined,
        list: [],
        settlements: [],
        claimed: true,
        late: "fail Permission.NotFoundError",
      })
      expect(yield* Fiber.join(expiring)).toBe(true)
      const expired = yield* Fiber.await(old.fiber)
      expect(settled(expired)).toBe("die Permission.NoReplyError")
      expect(text(expired)).toBe("No reply: old")
      expect(old.settlements).toEqual([{ type: "expired" }])
      expect(yield* permission.service.get(id.a)).toEqual(replacement.wait.request)
      expect(yield* permission.service.list()).toEqual([replacement.wait.request])
      expect(replacement.wait.request.resources).toEqual(["src/new.ts"])
      expect(yield* old.wait.expire(builder("again", built))).toBe(false)
      expect(yield* old.wait.withdraw).toBe(false)
      expect(replacement.wait.claimed()).toBe(false)
      expect(built).toEqual(["old"])

      yield* permission.service.reply({ requestID: id.a, reply: "once" })
      expect(settled(yield* Fiber.await(replacement.fiber))).toBe("success")
      expect(replacement.settlements).toEqual([{ type: "reply", reply: "once" }])
      expect(permission.replies(id.a)).toEqual(["reject", "once"])
    }),
  )

  it.effect("cancellation after a claimed reply keeps the entry owned and still delivers the actual outcome", () =>
    Effect.gen(function* () {
      yield* setup()
      const permission = yield* harness
      const a = yield* permission.start({ id: id.a })
      const b = yield* permission.start({ id: id.b })
      const gate = yield* permission.pause("replied", id.a)

      const answering = yield* permission.service.reply({ requestID: id.a, reply: "once" }).pipe(Effect.forkScoped)
      yield* gate.reached
      yield* Fiber.interrupt(a.fiber)
      const during = {
        waiter: settled(yield* Fiber.await(a.fiber)),
        get: yield* permission.service.get(id.a),
        settlements: [...a.settlements],
        expire: yield* a.wait.expire(() => "unused"),
        withdraw: yield* a.wait.withdraw,
      }
      yield* gate.release
      yield* Fiber.join(answering)

      expect(during).toEqual({
        waiter: "interrupted",
        get: a.wait.request,
        settlements: [],
        expire: false,
        withdraw: false,
      })
      expect(a.settlements).toEqual([{ type: "reply", reply: "once" }])
      expect(permission.replies(id.a)).toEqual(["once"])
      expect(yield* permission.service.list()).toEqual([b.wait.request])

      // Paired control: cancelling an unclaimed wait removes it silently, with no settlement or publication.
      yield* Fiber.interrupt(b.fiber)
      expect(b.settlements).toEqual([])
      expect(yield* permission.service.list()).toEqual([])
      expect(yield* b.wait.withdraw).toBe(false)
      expect(yield* b.wait.expire(() => "unused")).toBe(false)
      expect(settled(yield* permission.service.reply({ requestID: id.b, reply: "once" }).pipe(Effect.exit))).toBe(
        "fail Permission.NotFoundError",
      )
      expect(permission.replies(id.b)).toEqual([])
    }),
  )

  it.effect("a reply that wins while Asked is still publishing reaches the wait observer exactly once", () =>
    Effect.gen(function* () {
      yield* setup()
      const permission = yield* harness
      const gate = yield* permission.pause("asked", id.a)

      const fiber = yield* permission.service.assert(assertion({ id: id.a })).pipe(Effect.forkScoped)
      yield* gate.reached
      const during = {
        get: (yield* permission.service.get(id.a))?.id,
        reply: settled(yield* permission.service.reply({ requestID: id.a, reply: "once" }).pipe(Effect.exit)),
        observed: permission.seen.length,
      }
      yield* gate.release
      const held = yield* permission.next

      expect(during).toEqual({ get: id.a, reply: "success", observed: 0 })
      expect(held.wait.request.id).toBe(id.a)
      expect(settled(yield* Fiber.await(fiber))).toBe("success")
      expect(held.settlements).toEqual([{ type: "reply", reply: "once" }])
      expect(held.wait.claimed()).toBe(true)
      expect(permission.replies(id.a)).toEqual(["once"])
      expect(yield* permission.service.list()).toEqual([])
    }),
  )

  it.effect("cancellation arriving while Asked is publishing still installs the wait hook before interrupting", () =>
    Effect.gen(function* () {
      yield* setup()
      const permission = yield* harness
      const gate = yield* permission.pause("asked", id.b)

      const fiber = yield* permission.service.assert(assertion({ id: id.b })).pipe(Effect.forkScoped)
      yield* gate.reached
      yield* Effect.sync(() => fiber.interruptUnsafe())
      yield* gate.release

      expect(settled(yield* Fiber.await(fiber))).toBe("interrupted")
      const held = permission.seen.find((item) => item.wait.request.id === id.b)
      expect(held?.settlements).toEqual([])
      expect(yield* permission.service.list()).toEqual([])
      expect(yield* held?.wait.withdraw ?? Effect.succeed(true)).toBe(false)
      expect(settled(yield* permission.service.reply({ requestID: id.b, reply: "once" }).pipe(Effect.exit))).toBe(
        "fail Permission.NotFoundError",
      )
      expect(permission.replies(id.b)).toEqual([])
    }),
  )

  it.effect("an Always recheck auto-allows a pending entry whose identity survives its evaluation yield", () =>
    Effect.gen(function* () {
      const recheck = yield* alwaysRecheck
      yield* recheck.release
      yield* Fiber.join(recheck.reply)

      expect(recheck.during).toEqual(recheck.expected)
      expect(recheck.a.settlements).toEqual([{ type: "reply", reply: "always" }])
      expect(settled(yield* Fiber.await(recheck.b.fiber))).toBe("success")
      expect(recheck.b.settlements).toEqual([{ type: "allowed" }])
      expect(recheck.permission.replies(id.b)).toEqual(["always"])
      expect(yield* recheck.permission.service.list()).toEqual([])
    }),
  )

  it.effect("an Always recheck skips an entry that expired during its evaluation yield", () =>
    Effect.gen(function* () {
      const recheck = yield* alwaysRecheck
      const expired = yield* recheck.b.wait.expire(() => "No reply: b")
      yield* recheck.release
      yield* Fiber.join(recheck.reply)

      expect(recheck.during).toEqual(recheck.expected)
      expect(expired).toBe(true)
      const exit = yield* Fiber.await(recheck.b.fiber)
      expect(settled(exit)).toBe("die Permission.NoReplyError")
      expect(text(exit)).toBe("No reply: b")
      expect(recheck.b.settlements).toEqual([{ type: "expired" }])
      expect(recheck.permission.replies(id.b)).toEqual(["reject"])
      expect(yield* recheck.permission.service.list()).toEqual([])
    }),
  )

  it.effect("an Always recheck does not settle a same-ID replacement created during its evaluation yield", () =>
    Effect.gen(function* () {
      const recheck = yield* alwaysRecheck
      yield* Fiber.interrupt(recheck.b.fiber)
      const replacement = yield* recheck.permission.start({ id: id.b, resources: ["docs/b.md"] })
      yield* recheck.release
      yield* Fiber.join(recheck.reply)

      expect(recheck.during).toEqual(recheck.expected)
      expect(settled(yield* Fiber.await(recheck.b.fiber))).toBe("interrupted")
      expect(recheck.b.settlements).toEqual([])
      expect(recheck.permission.replies(id.b)).toEqual([])
      expect(yield* recheck.permission.service.get(id.b)).toEqual(replacement.wait.request)
      expect(replacement.settlements).toEqual([])
      expect(replacement.wait.claimed()).toBe(false)

      yield* recheck.permission.service.reply({ requestID: id.b, reply: "once" })
      expect(settled(yield* Fiber.await(replacement.fiber))).toBe("success")
      expect(replacement.settlements).toEqual([{ type: "reply", reply: "once" }])
    }),
  )

  it.effect("close claims every unowned entry before publication yields; a claimed reply keeps its outcome", () =>
    Effect.gen(function* () {
      yield* setup()
      const permission = yield* harness
      const a = yield* permission.start({ id: id.a })
      const b = yield* permission.start({ id: id.b })
      const c = yield* permission.start({ id: id.c })
      const answered = yield* permission.pause("replied", id.c)
      const closing = yield* permission.pause("replied", id.a)
      const built: string[] = []

      const answering = yield* permission.service.reply({ requestID: id.c, reply: "once" }).pipe(Effect.forkScoped)
      yield* answered.reached
      const close = yield* permission.service.close.pipe(Effect.forkScoped)
      yield* closing.reached
      const during = {
        expire: [
          yield* a.wait.expire(builder("a", built)),
          yield* b.wait.expire(builder("b", built)),
          yield* c.wait.expire(builder("c", built)),
        ],
        withdraw: yield* b.wait.withdraw,
        claimed: [a.wait.claimed(), b.wait.claimed(), c.wait.claimed()],
        reply: settled(yield* permission.service.reply({ requestID: id.b, reply: "once" }).pipe(Effect.exit)),
        assert: settled(yield* permission.service.assert(assertion({ id: id.d })).pipe(Effect.exit)),
        ask: yield* permission.service.ask(assertion({ id: id.e })),
      }
      yield* closing.release
      yield* Fiber.join(close)
      yield* answered.release
      yield* Fiber.join(answering)

      expect(during).toEqual({
        expire: [false, false, false],
        withdraw: false,
        claimed: [true, true, true],
        reply: "fail Permission.NotFoundError",
        assert: "die Permission.DeclinedError",
        ask: { id: id.e, effect: "deny" },
      })
      expect(built).toEqual([])
      for (const item of [a, b]) {
        expect(settled(yield* Fiber.await(item.fiber))).toBe("die Permission.DeclinedError")
        expect(item.settlements).toEqual([{ type: "closed" }])
      }
      expect(settled(yield* Fiber.await(c.fiber))).toBe("success")
      expect(c.settlements).toEqual([{ type: "reply", reply: "once" }])
      expect(permission.replies(id.a)).toEqual(["reject"])
      expect(permission.replies(id.b)).toEqual(["reject"])
      expect(permission.replies(id.c)).toEqual(["once"])
      expect(yield* permission.service.list()).toEqual([])
    }),
  )

  it.effect("an assertion still evaluating when close starts settles as closed through observer catch-up", () =>
    Effect.gen(function* () {
      yield* setup()
      const permission = yield* harness
      const gate = yield* permission.pauseEvaluation("src/late.ts")

      const fiber = yield* permission.service
        .assert(assertion({ id: id.a, resources: ["src/late.ts"] }))
        .pipe(Effect.forkScoped)
      yield* gate.reached
      yield* permission.service.close
      yield* gate.release
      const held = yield* permission.next

      expect(held.wait.request.id).toBe(id.a)
      expect(held.settlements).toEqual([{ type: "closed" }])
      expect(held.wait.claimed()).toBe(true)
      expect(yield* held.wait.expire(() => "unused")).toBe(false)
      expect(settled(yield* Fiber.await(fiber))).toBe("die Permission.DeclinedError")
      expect(permission.replies(id.a)).toEqual([])
      expect(yield* permission.service.list()).toEqual([])
    }),
  )

  it.effect("close still settles every claimed entry as declined when a publication defects", () =>
    Effect.gen(function* () {
      yield* setup()
      const permission = yield* harness
      const a = yield* permission.start({ id: id.a })
      const b = yield* permission.start({ id: id.b })
      const fault = yield* permission.defect(id.a)

      const exit = yield* permission.service.close.pipe(Effect.exit)

      expect(failure(exit)).toBe(fault)
      // Settlement is synchronous, so a missing cause-level cleanup fails here instead of hanging the awaits below.
      expect([a.settlements, b.settlements]).toEqual([[{ type: "closed" }], [{ type: "closed" }]])
      for (const item of [a, b]) {
        expect(settled(yield* Fiber.await(item.fiber))).toBe("die Permission.DeclinedError")
        expect(yield* item.wait.expire(() => "unused")).toBe(false)
      }
      expect(yield* permission.service.list()).toEqual([])
    }),
  )

  it.effect("a reply whose publication defects gives its waiter ResponseError; the caller keeps the defect", () =>
    Effect.gen(function* () {
      yield* setup()
      const permission = yield* harness
      const a = yield* permission.start({ id: id.a })
      const b = yield* permission.start({ id: id.b })
      const fault = yield* permission.defect(id.a)

      const exit = yield* permission.service.reply({ requestID: id.a, reply: "once" }).pipe(Effect.exit)

      expect(failure(exit)).toBe(fault)
      expect(a.settlements).toEqual([{ type: "failed" }])
      const waited = yield* Fiber.await(a.fiber)
      expect(settled(waited)).toBe("die Permission.ResponseError")
      expect(text(waited)).toBe(responseFailure)
      expect(yield* permission.service.get(id.a)).toBeUndefined()
      expect(yield* permission.service.list()).toEqual([b.wait.request])
      expect(yield* a.wait.expire(() => "unused")).toBe(false)
      expect(settled(yield* permission.service.reply({ requestID: id.a, reply: "once" }).pipe(Effect.exit))).toBe(
        "fail Permission.NotFoundError",
      )

      // Paired control: the same injected listener does not touch another request's reply.
      yield* permission.service.reply({ requestID: id.b, reply: "once" })
      expect(settled(yield* Fiber.await(b.fiber))).toBe("success")
      expect(b.settlements).toEqual([{ type: "reply", reply: "once" }])
    }),
  )

  it.effect("a reject-cascade sibling whose publication defects gets ResponseError, not the human rejection", () =>
    Effect.gen(function* () {
      yield* setup()
      const permission = yield* harness
      const a = yield* permission.start({ id: id.a })
      const b = yield* permission.start({ id: id.b })
      const c = yield* permission.start({ id: id.c })
      const fault = yield* permission.defect(id.b)

      const exit = yield* permission.service
        .reply({ requestID: id.a, reply: "reject", message: "use docs" })
        .pipe(Effect.exit)

      expect(failure(exit)).toBe(fault)
      expect([a.settlements, b.settlements]).toEqual([[{ type: "reply", reply: "reject" }], [{ type: "failed" }]])
      const rejected = yield* Fiber.await(a.fiber)
      expect(settled(rejected)).toBe("fail Permission.CorrectedError")
      expect(failure(rejected)).toMatchObject({ feedback: "use docs" })
      const waited = yield* Fiber.await(b.fiber)
      expect(settled(waited)).toBe("die Permission.ResponseError")
      expect(text(waited)).toBe(responseFailure)
      expect(yield* permission.service.get(id.b)).toBeUndefined()

      // No orphan: the remaining sibling is either settled or still answerable, never claimed without an outcome.
      yield* permission.service.reply({ requestID: id.c, reply: "reject" }).pipe(Effect.exit)
      expect(c.settlements).toHaveLength(1)
      const remaining = settled(yield* Fiber.await(c.fiber))
      expect(["die Permission.DeclinedError", "fail Permission.CorrectedError"]).toContain(remaining)
      expect(yield* permission.service.list()).toEqual([])
    }),
  )

  it.effect("an Always whose native save defects releases its waiter with ResponseError and rechecks nothing", () =>
    Effect.gen(function* () {
      yield* setup()
      const permission = yield* harness
      const saved = yield* PermissionSaved.Service
      const a = yield* permission.start({ id: id.a, resources: ["src/a.ts"], save: ["src/*"] })
      const b = yield* permission.start({ id: id.b, resources: ["src/b.ts"] })
      const c = yield* permission.start({ id: id.c, resources: ["other.ts"] })
      const database = yield* Database.Service
      // A real SQLite failure inside the captured PermissionSaved.add, which surfaces as its native orDie defect.
      yield* database.db
        .run(sql`CREATE TRIGGER fail_saved BEFORE INSERT ON permission BEGIN SELECT RAISE(ABORT, 'saved fault'); END`)
        .pipe(Effect.orDie)

      // Paired control: Always without save resources performs no insert, so the same trigger cannot fail it.
      yield* permission.service.reply({ requestID: id.c, reply: "always" })
      expect(settled(yield* Fiber.await(c.fiber))).toBe("success")
      expect(c.settlements).toEqual([{ type: "reply", reply: "always" }])

      const exit = yield* permission.service.reply({ requestID: id.a, reply: "always" }).pipe(Effect.exit)

      expect(settled(exit)).toMatch(/^die /)
      expect(exit._tag === "Failure" ? Cause.pretty(exit.cause) : "").toContain("saved fault")
      expect(a.settlements).toEqual([{ type: "failed" }])
      const waited = yield* Fiber.await(a.fiber)
      expect(settled(waited)).toBe("die Permission.ResponseError")
      expect(text(waited)).toBe(responseFailure)
      expect(yield* saved.list()).toEqual([])
      expect(yield* permission.service.list()).toEqual([b.wait.request])
      expect(b.settlements).toEqual([])
      expect(b.wait.claimed()).toBe(false)
      expect(permission.replies(id.b)).toEqual([])
    }),
  )
})

const harness = Effect.gen(function* () {
  const service = yield* Permission.Service
  const hooks = yield* PluginHooks.Service
  const bus = yield* Bus.Service
  const queue = yield* Queue.unbounded<Held>()
  const seen: Held[] = []
  const replied: Array<{ readonly requestID: string; readonly reply: string }> = []

  const listen = (listener: Bus.Subscriber) =>
    Effect.gen(function* () {
      const unsubscribe = yield* bus.listen(listener)
      yield* Effect.addFinalizer(() => unsubscribe)
    })

  // Observes from the private wait hook, the same position the ACF plugin uses, without replacing the native wait.
  yield* hooks.register("permission", "wait", (event) => {
    const held: Held = { wait: event, settlements: [] }
    event.observe((settlement) => held.settlements.push(settlement))
    seen.push(held)
    return Queue.offer(queue, held).pipe(Effect.asVoid)
  })
  // Registered before any pause or defect listener, so it records every attempted publication.
  yield* listen((event) => {
    if (event.type === Permission.Event.Replied.type)
      replied.push(event.data as { readonly requestID: string; readonly reply: string })
    return Effect.void
  })

  const start = (input: Partial<Permission.AssertInput>) =>
    Effect.gen(function* () {
      const fiber = yield* service.assert(assertion(input)).pipe(Effect.forkScoped)
      const held = yield* Queue.take(queue)
      expect(held.wait.request.id).toBe(assertion(input).id)
      return { fiber, wait: held.wait, settlements: held.settlements }
    })

  // Ephemeral permission events reach Bus listeners inside publish, so this pauses the real publication.
  const pause = (type: "asked" | "replied", requestID: Permission.ID) =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const armed = { value: true }
      yield* listen((event) => {
        if (!armed.value || !matches(event, type, requestID)) return Effect.void
        armed.value = false
        return Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)))
      })
      return { reached: Deferred.await(reached), release: Deferred.succeed(release, undefined) }
    })

  // A listener defect propagates from the actual publish as a die, matching Bus.publish's native failure mode.
  const defect = (requestID: Permission.ID) =>
    Effect.gen(function* () {
      const fault = new Error(`injected permission.replied publication defect for ${requestID}`)
      yield* listen((event) => (matches(event, "replied", requestID) ? Effect.die(fault) : Effect.void))
      return fault
    })

  const pauseEvaluation = (resource: string) =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const armed = { value: true }
      yield* hooks.register("permission", "evaluate", (event) => {
        if (!armed.value || !event.resources.includes(resource)) return Effect.void
        armed.value = false
        return Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)))
      })
      return { reached: Deferred.await(reached), release: Deferred.succeed(release, undefined) }
    })

  return {
    service,
    start,
    next: Queue.take(queue),
    seen,
    pause,
    defect,
    pauseEvaluation,
    replies: (requestID: Permission.ID) =>
      replied.filter((event) => event.requestID === requestID).map((event) => event.reply),
  }
})

// A pending Always recheck paused inside its yielding evaluation of B, after A's reply and save completed.
const alwaysRecheck = Effect.gen(function* () {
  yield* setup()
  const permission = yield* harness
  const saved = yield* PermissionSaved.Service
  const a = yield* permission.start({ id: id.a, resources: ["src/a.ts"], save: ["src/*"] })
  const b = yield* permission.start({ id: id.b, resources: ["src/b.ts"] })
  const gate = yield* permission.pauseEvaluation("src/b.ts")
  const reply = yield* permission.service.reply({ requestID: id.a, reply: "always" }).pipe(Effect.forkScoped)
  yield* gate.reached
  const during = {
    a: settled(yield* Fiber.await(a.fiber)),
    saved: (yield* saved.list()).map((item) => [item.action, item.resource]),
    b: [...b.settlements],
    claimed: b.wait.claimed(),
  }
  return {
    permission,
    a,
    b,
    reply,
    release: gate.release,
    during,
    expected: { a: "success", saved: [["read", "src/*"]], b: [], claimed: false },
  }
})

function setup(sessionID = main) {
  return Effect.gen(function* () {
    const database = yield* Database.Service
    yield* database.db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* database.db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "test",
        directory: "/project",
        title: "test",
        version: "test",
        agent: Agent.ID.make("test"),
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    const agents = yield* Agent.Service
    yield* agents.transform((editor) =>
      editor.update(Agent.ID.make("test"), (agent) => {
        agent.permissions = []
      }),
    )
  })
}

function assertion(input: Partial<Permission.AssertInput> = {}) {
  return {
    id: id.test,
    sessionID: main,
    action: "read",
    resources: ["src/index.ts"],
    ...input,
  } satisfies Permission.AssertInput
}

function matches(event: Payload, type: "asked" | "replied", requestID: Permission.ID) {
  if (type === "asked")
    return event.type === Permission.Event.Asked.type && (event.data as Permission.Request).id === requestID
  return (
    event.type === Permission.Event.Replied.type &&
    (event.data as { readonly requestID: string }).requestID === requestID
  )
}

function builder(name: string, calls: string[]) {
  return () => {
    calls.push(name)
    return `No reply: ${name}`
  }
}

function settled(exit: Exit.Exit<unknown, unknown>) {
  if (exit._tag === "Success") return "success"
  // One interruption can record several Interrupt reasons in Effect v4.
  if (Cause.hasInterruptsOnly(exit.cause)) return "interrupted"
  const [reason, ...rest] = exit.cause.reasons
  if (reason === undefined || rest.length > 0) return `${exit.cause.reasons.length} reasons`
  if (Cause.isInterruptReason(reason)) return "interrupted"
  return Cause.isDieReason(reason) ? `die ${tag(reason.defect)}` : `fail ${tag(reason.error)}`
}

function failure(exit: Exit.Exit<unknown, unknown>) {
  if (exit._tag === "Success") return undefined
  const reason = exit.cause.reasons[0]
  if (reason === undefined || Cause.isInterruptReason(reason)) return undefined
  return Cause.isDieReason(reason) ? reason.defect : reason.error
}

function text(exit: Exit.Exit<unknown, unknown>) {
  const error = failure(exit)
  return error instanceof Error ? error.message : undefined
}

function tag(value: unknown) {
  if (typeof value === "object" && value !== null && "_tag" in value) return String(value._tag)
  return value instanceof Error ? value.name : typeof value
}
