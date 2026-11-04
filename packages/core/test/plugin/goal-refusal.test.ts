// CP-ocp-075 / M0: the native Goal reminder remains request-only on allow routes only.
import { describe, expect } from "bun:test"
import { Message } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionContext } from "@opencode/plugin/effect/session"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { Effect, Stream } from "effect"
import { GoalPlugin } from "@opencode/core/plugin/goal"
import { testEffect } from "../lib/effect"
import { nativeContext } from "../fixture/context-gate"

const it = testEffect(nativeContext)
const objective = "Make CI green"
const visible = `<untrusted_objective>\n${objective}\n</untrusted_objective>`
const reminder = "A goal is active for this session. Keep working toward it."

const hook = Effect.fnUntraced(function* () {
  const callbacks: Array<(event: SessionContext) => Effect.Effect<void>> = []
  // Only the boundaries this actual plugin initializer uses are provided. No Core runtime or Session store is acquired.
  const context = {
    rpc: {
      register: () => Effect.succeed({ events: { emit: () => Effect.void } }),
    },
    session: {
      hook: (name: string, callback: unknown) => {
        if (name === "context") callbacks.push(callback as (event: SessionContext) => Effect.Effect<void>)
        return Effect.succeed({ dispose: Effect.void })
      },
    },
    storage: {
      get: () =>
        Effect.succeed({
          id: "goal-policy",
          objective,
          status: "active",
          rounds: 2,
          maxRounds: 50,
          boot: "fixture",
          updatedAt: 0,
        }),
      // Startup has no stale goals to settle; the context callback still reads the active saved goal above.
      scan: () => Effect.succeed({ entries: [], next: undefined }),
    },
    event: { subscribe: () => Stream.empty },
    command: { transform: () => Effect.succeed({ dispose: Effect.void }) },
  } as unknown as Context
  yield* GoalPlugin.Plugin.effect(context)
  expect(callbacks).toHaveLength(1)
  return callbacks[0]!
})

describe("Goal reminder on refusing routes", () => {
  for (const policy of ["allow", "refuse"] as const)
    for (const present of [false, true])
      for (const last of ["user", "assistant"] as const)
        it.effect(`${policy}, objective ${present ? "visible" : "absent"}, final ${last}`, () =>
          Effect.gen(function* () {
            const run = yield* hook()
            const messages = [
              ...(present ? [Message.user(visible)] : []),
              Message.user("Carry on"),
              ...(last === "assistant" ? [Message.assistant("Checking the result")] : []),
            ]
            const before = JSON.stringify(messages)
            const event: SessionContext = {
              sessionID: Session.ID.make("ses_goal_policy"),
              agent: Agent.ID.make("build"),
              model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("goal") }),
              notices: { requestOnly: policy, source: "user" },
              system: [],
              messages,
              tools: {},
              options: {},
            }
            yield* run(event)
            const injected = policy === "allow" && !present
            expect(event.messages).toBe(messages)
            expect(messages).toHaveLength(JSON.parse(before).length + Number(injected))
            if (!injected) {
              expect(JSON.stringify(messages)).toBe(before)
              return
            }
            const index = last === "user" ? messages.length - 2 : messages.length - 1
            const text = messages[index]!.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
            expect(text).toContain(reminder)
            expect(text).toContain(visible)
            expect(JSON.stringify(messages.toSpliced(index, 1))).toBe(before)
          }),
        )
})
