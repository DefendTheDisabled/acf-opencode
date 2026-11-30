// CP-ocp-075 / M0: the native Goal reminder remains request-only on allow routes only.
// CP-ocp-108: on refusing routes (the ACF default) the same reminder is stored as a notice instead of being skipped.
import { describe, expect } from "bun:test"
import { Message } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionContext } from "@opencode/plugin/effect/session"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/core/session/message"
import { Effect, Stream } from "effect"
import { GoalPlugin } from "@opencode/core/plugin/goal"
import { testEffect } from "../lib/effect"
import { nativeContext } from "../fixture/context-gate"

const it = testEffect(nativeContext)
const objective = "Make CI green"
const visible = `<untrusted_objective>\n${objective}\n</untrusted_objective>`
const reminder = "A goal is active for this session. Keep working toward it."

type Write = { sessionID: string; text: string; description?: string; metadata?: Record<string, unknown> }

const hook = Effect.fnUntraced(function* (writes: Write[] = []) {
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
      synthetic: (input: Write) => Effect.sync(() => void writes.push(input)),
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
            const writes: Write[] = []
            const run = yield* hook(writes)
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
              assistantMessageID: SessionMessage.ID.make("msg_goal_next"),
              system: [],
              messages,
              tools: {},
              options: {},
            }
            yield* run(event)
            const injected = policy === "allow" && !present
            const stored = policy === "refuse" && !present
            expect(event.messages).toBe(messages)
            expect(messages).toHaveLength(JSON.parse(before).length + Number(injected))
            // Under refuse nothing request-only is added; the reminder goes to a stored notice, once, in its place.
            expect(writes).toHaveLength(Number(stored))
            if (stored) {
              expect(writes[0]).toMatchObject({
                sessionID: "ses_goal_policy",
                metadata: {
                  stored_notice: {
                    producer: "opencode.goal",
                    key: "reminder:goal-policy:msg_goal_next",
                    kind: "event",
                  },
                },
              })
              expect(writes[0]?.text).toContain(reminder)
              expect(writes[0]?.text).toContain(visible)
              expect(writes[0]?.description).toBeUndefined()
            }
            if (!injected) {
              expect(JSON.stringify(messages)).toBe(before)
              return
            }
            // ACF: upstream v2.4.3's placement (#65788): right after the first message (the compaction summary in a
            // real request). B put it before a final user prompt, else at the end; both differ from index 1 here.
            const index = 1
            const text = messages[index]!.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
            expect(text).toContain(reminder)
            expect(text).toContain(visible)
            expect(JSON.stringify(messages.toSpliced(index, 1))).toBe(before)
          }),
        )
})
