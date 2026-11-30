import { describe, expect } from "bun:test"
import { ai, Message, ToolFailure } from "@opencode/ai/effect"
import { AnthropicMessages } from "@opencode/ai/protocols"
import { Auth } from "@opencode/ai/route"
import { compileRequest } from "@opencode/ai/testing"
import { DateTime, Deferred, Effect, Option, Stream, Types } from "effect"
import type { SessionContext } from "@opencode/plugin/effect/session"
import type { ToolHooks } from "@opencode/plugin/effect/tool"
import { Agent } from "@opencode/core/agent"
import { Environment } from "@opencode/core/environment/index"
import { Event } from "@opencode/schema/event"
import { Model } from "@opencode/schema/model"
import { PlanPlugin } from "@opencode/core/plugin/plan"
import { Permission } from "@opencode/core/permission"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { Tool } from "@opencode/schema/tool"
import { Global } from "@opencode/util/global"
import path from "path"
import { it } from "../lib/effect"
import { host } from "./host"

const sessionID = Session.ID.make("ses_plan_test")
const plan = Agent.ID.make("plan")
const build = Agent.ID.make("build")
const home = "/home/plan-test"
const planDirectory = path.join(home, ".opencode", "plan")

const agentSelected = (agent: Agent.ID, previous: Agent.ID): SessionEvent.AgentSelected => ({
  id: Event.ID.create(),
  created: 0,
  durable: { aggregateID: sessionID, seq: Event.Seq.make(0), version: Event.Version.make(1) },
  type: "session.agent.selected",
  data: { sessionID, agent, previous },
})

/** ACF: capture the Plan conversation notices; the built-in agent has no second copy in the system prefix. */
const run = Effect.fnUntraced(function* (
  events: ReadonlyArray<SessionEvent.AgentSelected> = [],
  permissions: Agent.Info["permissions"] = [],
) {
  const persisted: string[] = []
  const delivered = yield* Deferred.make<void>()
  let contextHook: ((input: SessionContext) => Effect.Effect<void>) | undefined
  let toolHook: ((input: ToolHooks["execute.after"]) => Effect.Effect<void>) | undefined
  const defaults = Agent.Info.default(plan)
  const planAgent: Types.DeepMutable<Agent.Info> = {
    ...defaults,
    permissions: [...defaults.permissions, ...permissions],
  }
  const driver = Environment.makeMemoryDriver()
  yield* PlanPlugin.Plugin.effect(
    host({
      agent: {
        get: () => Effect.die("unused agent.get"),
        list: () => Effect.die("unused agent.list"),
        reload: () => Effect.die("unused agent.reload"),
        transform: (callback) => {
          callback({
            list: () => [planAgent],
            get: (id) => (id === plan ? planAgent : undefined),
            default: () => {},
            update: (id, update) => {
              if (id === plan) update(planAgent)
            },
            remove: () => {},
          })
          return Effect.succeed({ dispose: Effect.void })
        },
      },
      tool: {
        transform: () => Effect.die("unused tool.transform"),
        reload: () => Effect.die("unused tool.reload"),
        list: () => Effect.die("unused tool.list"),
        hook: (name, callback) => {
          if (name === "execute.after") {
            // Hook names and callbacks are correlated, but TypeScript does not narrow this generic registration API.
            // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
            toolHook = callback as unknown as (input: ToolHooks["execute.after"]) => Effect.Effect<void>
          }
          return Effect.succeed({ dispose: Effect.void })
        },
      },
      event: { subscribe: () => Stream.fromIterable(events) },
      session: {
        hook: (name, callback) => {
          if (name === "context") contextHook = callback as (input: SessionContext) => Effect.Effect<void>
          return Effect.succeed({ dispose: Effect.void })
        },
        synthetic: (input) =>
          Effect.gen(function* () {
            persisted.push(input.text)
            if (events.length > 0 && persisted.length === events.length) yield* Deferred.succeed(delivered, undefined)
            return SessionInbox.Synthetic.make({
              id: SessionMessage.ID.make("msg_plan_test"),
              sessionID,
              time: { created: DateTime.makeUnsafe(0) },
              type: "synthetic",
              payload: { text: input.text },
              delivery: "steer",
            })
          }),
      },
    }),
  ).pipe(
    Effect.provideService(Global.Service, Global.Service.of({ ...Global.make(), home })),
    Effect.provideService(Environment.Service, Environment.make(Environment.localID, driver)),
  )
  if (!contextHook) return yield* Effect.die("plan plugin did not register a context hook")
  if (!toolHook) return yield* Effect.die("plan plugin did not register a tool hook")
  return {
    persisted,
    delivered: Deferred.await(delivered),
    contextHook,
    toolHook,
    files: Environment.makeFiles(driver),
    planAgent,
  }
})

const request = (agent: Agent.ID, messages: Message[]): SessionContext => ({
  sessionID,
  agent,
  model: { id: Model.ID.make("test-model"), providerID: Provider.ID.make("test") },
  system: [],
  messages,
  tools: {},
  options: {},
})

type ToolErrorEvent = Extract<ToolHooks["execute.after"], { readonly status: "error" }>

const toolError = (tool: "edit" | "write" | "patch", error: Tool.Error): ToolErrorEvent => ({
  tool,
  codemode: false,
  input: {},
  sessionID,
  agent: plan,
  messageID: SessionMessage.ID.make("msg_plan_tool"),
  id: Tool.CallID.make("call_plan_tool"),
  status: "error",
  error,
})

/** The exact reminder texts, derived from plugin behavior rather than duplicated here. */
const reminders = Effect.gen(function* () {
  const planRun = yield* run()
  yield* planRun.contextHook(request(plan, []))
  const buildRun = yield* run()
  yield* buildRun.contextHook(request(build, [Message.user(planRun.persisted[0]!)]))
  return { enter: planRun.persisted[0]!, leave: buildRun.persisted[0]! }
})

describe("plan plugin reminders", () => {
  it.effect("CP-075 T-8 refuse withholds only the splice, never the stored Plan reminder", () =>
    Effect.gen(function* () {
      const f = yield* run()
      const messages = [Message.user("Plan after compaction")]
      const event = { ...request(plan, messages), notices: { requestOnly: "refuse", source: "user" } as const }
      yield* f.contextHook(event)
      expect(messages).toHaveLength(1)
      expect(f.persisted).toHaveLength(1)
      expect(f.persisted[0]).toContain("You are in Plan mode")
      // Once an ordinary boundary delivers that copy, the plugin neither splices nor writes another one.
      yield* f.contextHook({ ...event, messages: [Message.user(f.persisted[0]!), ...messages] })
      expect(f.persisted).toHaveLength(1)
    }),
  )

  it.effect("injects enter and leave reminders on agent switches", () =>
    Effect.gen(function* () {
      const { persisted, delivered, planAgent } = yield* run([agentSelected(plan, build), agentSelected(build, plan)])
      yield* delivered
      expect(persisted).toHaveLength(2)
      expect(persisted[0]).toContain("You are in Plan mode")
      expect(persisted[0]).toContain("Do not create or update plan files unless the user explicitly asks you to")
      expect(persisted[0]).toContain(planDirectory)
      expect(persisted[0]).toContain("Do not modify any other files")
      expect(persisted[1]).toContain("NO LONGER in Plan mode")
      expect(planAgent.system).toBeUndefined()
      expect(planAgent.instructions).toBeUndefined()
    }),
  )

  it.effect("reconciles a missing enter reminder into the request and persists it", () =>
    Effect.gen(function* () {
      const { persisted, contextHook } = yield* run()
      const messages = [Message.user("what agent are you?")]
      yield* contextHook(request(plan, messages))
      expect(messages).toHaveLength(2)
      // Inserted before the user's prompt, matching where agent-switch reminders land.
      const first = messages[0]?.content[0]
      expect(first?.type === "text" && first.text).toContain("You are in Plan mode")
      expect(persisted).toHaveLength(1)
    }),
  )

  it.effect("does nothing when the transcript already has a live enter reminder", () =>
    Effect.gen(function* () {
      const { enter } = yield* reminders
      const { persisted, contextHook } = yield* run()
      const messages = [Message.user(enter), Message.user("hello")]
      yield* contextHook(request(plan, messages))
      expect(messages).toHaveLength(2)
      expect(persisted).toHaveLength(0)
    }),
  )

  it.effect("reconciles a stale enter reminder with a leave reminder", () =>
    Effect.gen(function* () {
      const { enter } = yield* reminders
      const { persisted, contextHook } = yield* run()
      const messages = [Message.user(enter), Message.user("ok implement it")]
      yield* contextHook(request(build, messages))
      expect(messages).toHaveLength(3)
      const middle = messages[1]?.content[0]
      expect(middle?.type === "text" && middle.text).toContain("NO LONGER in Plan mode")
      expect(persisted).toHaveLength(1)
    }),
  )

  it.effect("does nothing for non-plan sessions without plan history", () =>
    Effect.gen(function* () {
      const { persisted, contextHook } = yield* run()
      const messages = [Message.user("hello")]
      yield* contextHook(request(build, messages))
      expect(messages).toHaveLength(1)
      expect(persisted).toHaveLength(0)
    }),
  )

  it.effect("does nothing when a leave reminder already follows the enter reminder", () =>
    Effect.gen(function* () {
      const { enter, leave } = yield* reminders
      const { persisted, contextHook } = yield* run()
      const messages = [Message.user(enter), Message.user(leave), Message.user("continue")]
      yield* contextHook(request(build, messages))
      expect(messages).toHaveLength(3)
      expect(persisted).toHaveLength(0)
    }),
  )

  it.effect("treats reminder text quoted inside a larger message as not live", () =>
    Effect.gen(function* () {
      const { enter } = yield* reminders
      const { persisted, contextHook } = yield* run()
      // Mirrors a compaction checkpoint quoting the reminder inside <recent-context>.
      const messages = [Message.user(`<conversation-checkpoint>\n${enter}\n</conversation-checkpoint>`)]
      yield* contextHook(request(plan, messages))
      expect(messages).toHaveLength(2)
      expect(persisted).toHaveLength(1)
    }),
  )
})

describe("plan plugin mutations", () => {
  it.effect("does not create the Plan directory during activation", () =>
    Effect.gen(function* () {
      const { files } = yield* run()
      expect(Option.isNone(yield* files.stat(planDirectory).pipe(Effect.option))).toBe(true)
    }),
  )

  it.effect("allows edits only inside the Plan directory", () =>
    Effect.gen(function* () {
      const { planAgent } = yield* run()
      expect(Permission.evaluate("edit", path.join(planDirectory, "work.md"), planAgent.permissions).effect).toBe(
        "allow",
      )
      expect(Permission.evaluate("edit", "/workspace/source.ts", planAgent.permissions).effect).toBe("deny")
      expect(Permission.evaluate("edit", "source.ts", planAgent.permissions).effect).toBe("deny")
    }),
  )

  it.effect("keeps the host's external-directory Ask in Plan mode", () =>
    Effect.gen(function* () {
      // Place the host Ask after default agent rules but before Plan's edits, so even a later Plan allow fails this check.
      const { planAgent } = yield* run([], [{ action: "external_directory", resource: "*", effect: "ask" }])
      expect(
        Permission.evaluate("external_directory", path.join(planDirectory, "work.md"), planAgent.permissions).effect,
      ).toBe("ask")
      expect(Permission.evaluate("external_directory", "/outside/work.md", planAgent.permissions).effect).toBe("ask")
    }),
  )

  it.effect("rewrites blocked mutation failures with the Plan directory", () =>
    Effect.gen(function* () {
      const { toolHook } = yield* run()
      for (const tool of ["edit", "write", "patch"] as const) {
        const event = toolError(
          tool,
          new ToolFailure({
            message: "Unable to modify file",
            error: new Permission.BlockedError({
              rules: [],
              permission: "edit",
              resources: ["source.ts"],
            }),
          }),
        )
        yield* toolHook(event)
        expect(event.error.message).toContain("outside the Plan directory")
        expect(event.error.message).toContain(planDirectory)
      }
    }),
  )

  it.effect("preserves mutation failures unrelated to permissions", () =>
    Effect.gen(function* () {
      const { toolHook } = yield* run()
      const error = new ToolFailure({ message: "oldString was not found" })
      const event = toolError("edit", error)
      yield* toolHook(event)
      expect(event.error).toBe(error)
    }),
  )
})

describe("plan reminder cache placement (ACF CP-ocp-063)", () => {
  // CP-ocp-081: the warning is a user instruction. Plan inserts before it, keeping the marker on the reminder.
  it.effect("a reminder before a user-role request-only step-limit warning keeps the cache breakpoint before it", () =>
    Effect.gen(function* () {
      const { persisted, contextHook } = yield* run()
      const warning = Message.make({ role: "user", content: "MAXIMUM STEPS REACHED", requestOnly: true })
      const messages = [Message.user("durable question"), Message.assistant("durable reply"), warning]
      yield* contextHook(request(plan, messages))
      expect(persisted).toHaveLength(1)
      expect(messages.map((message) => message.requestOnly === true)).toEqual([false, false, false, true])
      const model = AnthropicMessages.route
        .with({ endpoint: { baseURL: "https://api.anthropic.test/v1/" }, auth: Auth.header("x-api-key", "test") })
        .model({ id: "claude-opus-5-5" })
      const compiled = yield* compileRequest(ai.request({ model, system: "Base agent", messages }))
      const blocks = (
        compiled.body as { messages: Array<{ content: Array<{ text?: string; cache_control?: unknown }> }> }
      ).messages.flatMap((message) => message.content)
      const marked = blocks.flatMap((block, index) => (block.cache_control === undefined ? [] : [index]))
      const warned = blocks.findIndex((block) => block.text === "MAXIMUM STEPS REACHED")
      expect(marked).toHaveLength(1)
      expect(blocks[marked[0]!]?.text).toBe(persisted[0])
      expect(marked[0]!).toBe(warned - 1)
      expect(marked[0]!).toBeLessThan(warned)
    }),
  )
})
