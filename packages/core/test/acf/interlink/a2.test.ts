// CP-ocp-103 slice A2 (§2.13): the per-pair limit and its reset ask, the per-turn limit, and the reset at user input,
// through the real graph and the real permission service.
import { beforeEach, describe, expect } from "bun:test"
import { Effect, Exit, Fiber } from "effect"
import { AcfOrigin } from "@opencode/schema/acf-origin"
import { Agent } from "@opencode/core/agent"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import {
  allow,
  asked,
  call,
  configuration,
  execution,
  idle,
  location,
  metadata,
  party,
  pendingAsks,
  ref,
  reply,
  text,
  withDir,
  withSettings,
  type Party,
} from "./harness"

const limited = withSettings({ pairLimit: 3, perTurn: 5 })

beforeEach(() => {
  execution.running.clear()
  execution.wakes.length = 0
})

const send = (from: Party, to: Party, prompt = "hello") => call(from, "interlink", { sessionID: to.session.id, prompt })

const withReset = (effect: "allow" | "deny") => ({
  agents: {
    ...configuration.agents,
    principal: {
      ...configuration.agents.principal,
      permissions: [...allow, { action: "interlink_reset", resource: "*", effect }],
    },
  },
})

describe("native Interlink, slice A2 limits", () => {
  limited.live(
    "at the pair limit one reset ask is raised; while it waits the pair is refused; Allow once restarts",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir)
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          expect((yield* send(a, b, "\n  m1 first line  \nsecond line")).status).toBe("completed")
          expect((yield* send(b, a, `${"x".repeat(130)}`)).status).toBe("completed")
          expect((yield* send(a, b, "m3")).status).toBe("completed")
          const fourth = yield* send(a, b, "m4").pipe(Effect.forkChild)
          const ask = yield* asked(a.scoped, "interlink_reset")
          const info = (
            ask.metadata as {
              interlink_reset: {
                count: number
                limit: number
                pair: string[]
                recent: { from: string; first: string; kind: string }[]
              }
            }
          ).interlink_reset
          expect(info.count).toBe(3)
          expect(info.limit).toBe(3)
          // Allow once or Reject only (maintainer, CP-104 5.1): no save patterns, so no "Always" or "until restart".
          expect(ask.save ?? []).toEqual([])
          expect([...info.pair].sort()).toEqual([a.session.id, b.session.id].sort())
          // CP-104's ask body shows what the pair has been sending: each exchange's first non-blank line, trimmed and
          // cut to 120 characters, with its sender, oldest first.
          expect(info.recent.map((item) => [item.from, item.kind, item.first])).toEqual([
            [a.session.id, "message", "m1 first line"],
            [b.session.id, "message", `${"x".repeat(119)}…`],
            [a.session.id, "message", "m3"],
          ])
          // Either direction of the pair is refused at once while the ask is with the user.
          const meanwhile = yield* send(b, a, "reply")
          expect(text(meanwhile)).toContain("waiting on the user's answer")
          expect((yield* pendingAsks(a.scoped)).filter((item) => item.action === "interlink_reset")).toHaveLength(1)
          yield* reply(a.scoped, ask.id, "once")
          expect((yield* Fiber.join(fourth)).status).toBe("completed")
          // The waiting send was the first of the new run: two more pass, then the next one asks again. (A new turn,
          // so the per-turn limit of 5 stays out of the way.)
          yield* idle(a.session.id)
          expect((yield* send(a, b, "m5")).status).toBe("completed")
          expect((yield* send(b, a, "m6")).status).toBe("completed")
          const again = yield* send(a, b, "m7").pipe(Effect.forkChild)
          const second = yield* asked(a.scoped, "interlink_reset")
          yield* reply(a.scoped, second.id, "once")
          expect((yield* Fiber.join(again)).status).toBe("completed")
        }),
      ),
  )

  limited.live("an explicit Reject latches the pair for the rest of the sender turn, with no new ask", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        for (const index of [1, 2, 3]) yield* send(a, b, `m${index}`)
        const fourth = yield* send(a, b, "m4").pipe(Effect.forkChild)
        const ask = yield* asked(a.scoped, "interlink_reset")
        yield* reply(a.scoped, ask.id, "reject")
        // A plain rejection is the native decline: it ends the step.
        expect(Exit.isFailure(yield* Fiber.await(fourth))).toBe(true)
        const latched = yield* send(a, b, "m5")
        expect(text(latched)).toContain("declined to reset the exchange limit")
        expect(yield* pendingAsks(a.scoped)).toHaveLength(0)
        // A new turn: the next send asks again.
        yield* idle(a.session.id)
        const next = yield* send(a, b, "m6").pipe(Effect.forkChild)
        const fresh = yield* asked(a.scoped, "interlink_reset")
        yield* reply(a.scoped, fresh.id, "once")
        expect((yield* Fiber.join(next)).status).toBe("completed")
      }),
    ),
  )

  limited.live(
    "a reset ask is an ask: a target whose profile moved while it waited is refused; an unmoved one is admitted (§2.11)",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, {
            agents: {
              ...configuration.agents,
              profiled: {
                mode: "primary",
                permissions: allow,
                model_profiles: [
                  { alias: "one", model: "test/parent" },
                  { alias: "two", model: "test/other" },
                ],
              },
            },
          })
          const a = yield* party(where, "principal")
          const sessions = yield* Session.Service
          const target = yield* sessions.create({
            location: where,
            agent: Agent.ID.make("profiled"),
            model: ref("test/parent"),
          })
          const to = (prompt: string) => call(a, "interlink", { sessionID: target.id, prompt })
          // The `interlink` rule allows, so only the reset ask can make the send wait.
          for (const index of [1, 2, 3]) expect((yield* to(`m${index}`)).status).toBe("completed")
          const steady = yield* to("steady").pipe(Effect.forkChild)
          yield* reply(a.scoped, (yield* asked(a.scoped, "interlink_reset")).id, "once")
          expect((yield* Fiber.join(steady)).status).toBe("completed")
          yield* idle(a.session.id)
          for (const index of [5, 6]) expect((yield* to(`m${index}`)).status).toBe("completed")
          const moving = yield* to("moving").pipe(Effect.forkChild)
          const ask = yield* asked(a.scoped, "interlink_reset")
          yield* sessions.switchModel({ sessionID: target.id, model: ref("test/other") })
          yield* reply(a.scoped, ask.id, "once")
          expect(text(yield* Fiber.join(moving))).toBe(
            "The target's agent or profile changed while waiting for your answer; send again.",
          )
          expect((yield* sessions.inbox(target.id)).map((item) => item.id)).toHaveLength(6)
        }),
      ),
  )

  limited.live("a configured allow resets without asking; a configured deny is a plain refusal with no latch", () =>
    withDir((open) =>
      withDir((closed) =>
        Effect.gen(function* () {
          const free = yield* location(open, withReset("allow"))
          const a = yield* party(free, "principal")
          const b = yield* party(free, "principal")
          for (const index of [1, 2, 3, 4, 5]) expect((yield* send(a, b, `m${index}`)).status).toBe("completed")
          expect(yield* pendingAsks(a.scoped)).toHaveLength(0)

          const shut = yield* location(closed, withReset("deny"))
          const c = yield* party(shut, "principal")
          const d = yield* party(shut, "principal")
          for (const index of [1, 2, 3]) yield* send(c, d, `m${index}`)
          const denied = yield* send(c, d, "m4")
          expect(denied.status).toBe("error")
          expect(text(denied)).not.toContain("declined to reset")
          // No latch: the next one is evaluated again, and refused again by the rule.
          const again = yield* send(c, d, "m5")
          expect(again.status).toBe("error")
          expect(text(again)).not.toContain("declined to reset")
          expect(yield* pendingAsks(c.scoped)).toHaveLength(0)
        }),
      ),
    ),
  )

  limited.live("a closing return and a closing cancel bypass every gate; a converted return is counted", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const tasks: string[] = []
        for (const index of [1, 2, 3])
          tasks.push(
            metadata(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: `t${index}` })).id,
          )
        // The pair is at its limit; closing effects still pass, with no ask.
        expect((yield* call(b, "interlink", { kind: "return", task: tasks[0], prompt: "done" })).status).toBe(
          "completed",
        )
        expect((yield* call(a, "interlink", { cancel: tasks[1] })).status).toBe("completed")
        expect(yield* pendingAsks(b.scoped)).toHaveLength(0)
        // A second return is a counted message, and meets the gate.
        const converted = yield* call(b, "interlink", { kind: "return", task: tasks[0], prompt: "more" }).pipe(
          Effect.forkChild,
        )
        const ask = yield* asked(b.scoped, "interlink_reset")
        yield* reply(b.scoped, ask.id, "once")
        const result = yield* Fiber.join(converted)
        expect(result.status).toBe("completed")
        expect(text(result)).toContain("delivered as a message")
      }),
    ),
  )

  limited.live(
    "the per-turn limit refuses the next counted send in one turn, naming the setting; a new turn clears it",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir)
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          const c = yield* party(where, "principal")
          for (const target of [b, b, b, c, c]) expect((yield* send(a, target)).status).toBe("completed")
          const sixth = yield* send(a, c)
          expect(sixth.status).toBe("error")
          expect(text(sixth)).toContain("experimental.interlink.per_turn")
          // A refused send was not counted, and a closing return never is: b can still return in its own turn.
          yield* idle(a.session.id)
          expect((yield* send(a, c)).status).toBe("completed")
        }),
      ),
  )

  limited.live("user-channel input resets the pair; native input and a retried admission do not", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const sessions = yield* Session.Service
        const user = (id: SessionMessage.ID) =>
          sessions.prompt({
            sessionID: b.session.id,
            id,
            text: "from the person",
            metadata: {
              [AcfOrigin.NAMESPACE]: {
                [AcfOrigin.ORIGIN]: { kind: "user", channel: AcfOrigin.channels.tui, at: Date.now() },
              },
            },
            resume: false,
          })
        for (const index of [1, 2, 3]) yield* send(a, b, `m${index}`)
        // An ordinary prompt with no user-channel origin resets nothing.
        yield* sessions.prompt({ sessionID: b.session.id, text: "api input", resume: false })
        yield* Effect.sleep("50 millis")
        const blocked = yield* send(a, b, "m4").pipe(Effect.forkChild)
        const ask = yield* asked(a.scoped, "interlink_reset")
        yield* reply(a.scoped, ask.id, "reject")
        yield* Fiber.await(blocked)
        // The user's own input in b clears the count and the latch. (A new turn for the per-turn limit of 5.)
        yield* idle(a.session.id)
        const typed = SessionMessage.ID.create()
        yield* user(typed)
        yield* Effect.sleep("50 millis")
        for (const index of [5, 6, 7]) expect((yield* send(a, b, `m${index}`)).status).toBe("completed")
        // A retried admission of the same input publishes nothing, so it resets nothing.
        yield* user(typed)
        yield* Effect.sleep("50 millis")
        const capped = yield* send(a, b, "m8").pipe(Effect.forkChild)
        const next = yield* asked(a.scoped, "interlink_reset")
        yield* reply(a.scoped, next.id, "once")
        expect((yield* Fiber.join(capped)).status).toBe("completed")
      }),
    ),
  )
})
