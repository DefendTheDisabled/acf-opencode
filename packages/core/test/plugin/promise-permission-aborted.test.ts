// ACF: CP-ocp-061 C-5. A Promise plugin's `permission.assert` is bound to the invoking call's signal. When that call
// was already stopped, the assertion must reject without reaching the host's permission evaluation: Effect's runner
// evaluates synchronously before it consults the signal, so passing the signal alone is not enough.
import { expect } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { PluginPromise } from "@opencode/core/plugin/promise"
import { ProjectTable } from "@opencode/core/project/sql"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionTable } from "@opencode/core/session/sql"
import { Tool } from "@opencode/core/tool"
import { Effect, Fiber } from "effect"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer } from "./fixture"

const it = testEffect(makePluginTestLayer(null))
const sessionID = Session.ID.make("ses_promise_permission_aborted")
const agent = Agent.ID.make("build")
const messageID = SessionMessage.ID.make("msg_promise_permission_aborted")

const setup = Effect.gen(function* () {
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
  yield* Agent.Service.use((agents) =>
    agents.transform((editor) => editor.update(agent, (entry) => (entry.permissions = []))),
  )
})

it.effect("CP-061 C-5 a stopped Promise call's late permission assertion never enters the host", () =>
  Effect.gen(function* () {
    yield* setup
    const host = yield* PluginHost.make(yield* Plugin.Service, "test")
    const evaluated: string[] = []
    const outcomes = new Map<string, "allowed" | "rejected">()
    const settled = new Map<string, () => void>()
    const done = (id: string) => new Promise<void>((resolve) => settled.set(id, resolve))
    const started = { resolve: () => {} }
    const running = new Promise<void>((resolve) => (started.resolve = resolve))
    yield* PluginPromise.fromPromise({
      id: "late-assert-fixture",
      async setup(context) {
        // A synchronous allow: without the check, a stopped call's assertion would even succeed.
        await context.permission.hook("evaluate", (event) => {
          evaluated.push(String(event.source?.id))
          event.effect = "allow"
        })
        await context.tool.transform((editor) =>
          editor.add({
            name: "late_probe",
            description: "Late permission assertion fixture",
            options: { codemode: false },
            input: { type: "object", properties: {}, additionalProperties: false },
            async execute(_input, tool) {
              if (tool.id === "late_stopped") {
                const signal = tool.signal
                started.resolve()
                await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))
              }
              const outcome = await context.permission
                .assert({
                  sessionID: tool.sessionID,
                  agent: tool.agent,
                  action: "probe",
                  resources: [tool.id],
                  source: { type: "tool", messageID: tool.messageID, id: tool.id },
                })
                .then(
                  () => "allowed" as const,
                  () => "rejected" as const,
                )
              outcomes.set(tool.id, outcome)
              settled.get(tool.id)?.()
              return { content: outcome }
            },
          }),
        )
      },
    }).effect(host)
    const snapshot = yield* (yield* Tool.Service).snapshot()
    const execute = (id: string) =>
      snapshot.execute({ sessionID, agent, messageID, call: { type: "tool-call", id, name: "late_probe", input: {} } })

    const stopped = done("late_stopped")
    const fiber = yield* execute("late_stopped").pipe(Effect.forkScoped)
    yield* Effect.promise(() => running)
    yield* Fiber.interrupt(fiber)
    // The body keeps running after the interruption and asserts late, with its signal already aborted.
    yield* Effect.promise(() => stopped)
    expect(outcomes.get("late_stopped")).toBe("rejected")
    expect(evaluated).toEqual([])

    // The same assertion from a live call enters the host once.
    const live = done("late_live")
    yield* execute("late_live")
    yield* Effect.promise(() => live)
    expect(outcomes.get("late_live")).toBe("allowed")
    expect(evaluated).toEqual(["late_live"])
  }),
)
