// ACF: review CR-04. Full Code Mode's opencode.session.interrupt stops a session as Stop does (SubagentJob's branch
// Stop), not by cancelling the session's jobs, which deleted their durable records.
import { describe, expect } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Flag } from "@opencode/core/flag"
import { Job } from "@opencode/core/job"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import type { Tool } from "@opencode/core/tool"
import { SessionInterruptTool } from "@opencode/core/tool/plugin/session-interrupt"
import type { Context } from "@opencode/plugin/effect/plugin"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Effect, Exit, Layer } from "effect"
import { testEffect } from "./lib/effect"

const caller = Session.ID.make("ses_interrupt_caller")
const target = Session.ID.make("ses_interrupt_target")
const helper = Session.ID.make("ses_interrupt_helper")
const parents = new Map<Session.ID, Session.ID | undefined>([
  [caller, undefined],
  [target, caller],
  [helper, target],
])

const stops: Session.ID[] = []
const interrupts: Session.ID[] = []

const it = testEffect(
  Layer.mergeAll(
    AppNodeBuilder.build(LayerNode.group([Job.node, Database.node, Global.node, Bus.node])),
    Flag.testLayer([], { overrides: "full_codemode" }),
    Layer.mock(Session.Service, {
      get: (id) => Effect.succeed({ id, parentID: parents.get(id) } as Session.Info),
      // Upstream's verb interrupted each session and walked its children itself.
      interrupt: (id) => Effect.sync(() => void interrupts.push(id)).pipe(Effect.as(true)),
      list: (input) =>
        Effect.succeed({
          data: [...parents].flatMap(([id, parent]) =>
            parent !== undefined && parent === input?.parentID ? [{ id } as Session.Info] : [],
          ),
        } as never),
      revert: {
        stage: () => Effect.die(new Error("unused")),
        clear: () => Effect.die(new Error("unused")),
        commit: () => Effect.die(new Error("unused")),
      },
    }),
    Layer.mock(SubagentJob.Service, {
      stop: (id) => Effect.sync(() => void stops.push(id)).pipe(Effect.as(true)),
    }),
  ),
)

type Definition = {
  readonly name: string
  readonly execute: (input: { sessionID: Session.ID }, context: Tool.Context) => Effect.Effect<{ output: string }, unknown>
}

// The verb as the plugin registers it, through a tool editor that keeps what is added.
const register = Effect.gen(function* () {
  const added: Definition[] = []
  const ctx = {
    tool: {
      transform: (build: (editor: { add: (definition: Definition) => void }) => void) =>
        Effect.sync(() => build({ add: (definition) => void added.push(definition) })),
    },
  } as unknown as Context
  yield* SessionInterruptTool.Plugin.effect(ctx)
  const verb = added.find((definition) => definition.name === "interrupt")
  if (verb === undefined) return yield* Effect.die("the interrupt verb was not registered")
  return verb
})

const context = (sessionID: Session.ID) =>
  ({ sessionID, agent: Agent.ID.make("build"), messageID: SessionMessage.ID.make("msg_interrupt") }) as Tool.Context

describe("Code Mode opencode.session.interrupt", () => {
  it.live("stops the session as Stop does and deletes no job record", () =>
    Effect.gen(function* () {
      stops.length = 0
      interrupts.length = 0
      const jobs = yield* Job.Service
      // The target's own detached command and the subagent it started, each with a durable record.
      yield* jobs.start({
        id: "sh_interrupt_target",
        type: "shell",
        recovery: { kind: "shell", sessionID: target, shellID: "sh_interrupt_target", command: "bun dev" },
        run: Effect.never,
      })
      yield* jobs.background("sh_interrupt_target")
      yield* jobs.start({
        id: helper,
        type: "subagent",
        recovery: { kind: "subagent", parentSessionID: target, childSessionID: helper, agent: "explore", description: "Helper" },
        run: Effect.never,
      })
      yield* jobs.background(helper)
      const before = (yield* jobs.pendingBackground).map((record) => record.notificationID).sort()
      expect(before).toHaveLength(2)

      const verb = yield* register
      const result = yield* verb.execute({ sessionID: target }, context(caller))

      expect({
        records: (yield* jobs.pendingBackground).map((record) => record.notificationID).sort(),
        command: (yield* jobs.get("sh_interrupt_target"))?.status,
        helper: (yield* jobs.get(helper))?.status,
      }).toEqual({ records: before, command: "running", helper: "running" })
      expect({ stops, interrupts }).toEqual({ stops: [target], interrupts: [] })
      expect(result.output).toBe(`Stopped session ${target}.`)
    }),
  )

  it.live("refuses to stop the calling session or one above it", () =>
    Effect.gen(function* () {
      stops.length = 0
      const verb = yield* register
      for (const sessionID of [helper, target]) {
        const exit = yield* Effect.exit(verb.execute({ sessionID }, context(helper)))
        expect(Exit.isFailure(exit)).toBe(true)
      }
      expect(stops).toEqual([])
    }),
  )
})
