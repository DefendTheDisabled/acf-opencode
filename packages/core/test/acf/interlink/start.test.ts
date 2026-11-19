// CP-ocp-103 §2.4, proofs 23 (start, first task under preparation) and 29 (subagent-mode and hidden agents).
import { beforeEach, describe, expect } from "bun:test"
import { Deferred, Effect, Fiber } from "effect"
import { AcfOrigin } from "@opencode/schema/acf-origin"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { Database } from "@opencode/core/database/database"
import { Project } from "@opencode/core/project"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Session } from "@opencode/core/session"
import { allow, call, configuration, enabled, execution, location, metadata, party, text, withDir } from "./harness"

const Table = InterlinkSql.InterlinkTable

beforeEach(() => {
  execution.running.clear()
  execution.wakes.length = 0
})

const rows = Effect.fn("InterlinkStartTest.rows")(function* () {
  const { db } = yield* Database.Service
  return yield* db.select().from(Table).all().pipe(Effect.orDie)
})

/** Principals that may start sessions in another project directory. */
const starting = {
  ...configuration,
  agents: {
    ...configuration.agents,
    principal: {
      ...configuration.agents.principal,
      permissions: [...allow, { action: "external_directory", resource: "*", effect: "allow" }],
    },
  },
}
const fenced = {
  ...configuration,
  agents: {
    ...configuration.agents,
    principal: {
      ...configuration.agents.principal,
      permissions: [...allow, { action: "external_directory", resource: "*", effect: "deny" }],
    },
  },
}

/** A prompt hook that holds a first task's preparation until released, as a slow start hook would. */
const gate = {
  held: undefined as Deferred.Deferred<void> | undefined,
  entered: undefined as Deferred.Deferred<void> | undefined,
}
const holdPreparation = Effect.fn("InterlinkStartTest.holdPreparation")(function* () {
  const sdk = yield* SdkPlugins.Service
  yield* sdk.register({
    id: "test.interlink.prompt-gate",
    effect: (host) =>
      host.session
        .hook("prompt", (event) =>
          Effect.gen(function* () {
            if (!event.prompt.text.includes("HOLD")) return
            if (gate.entered) yield* Deferred.succeed(gate.entered, undefined)
            if (gate.held) yield* Deferred.await(gate.held)
          }),
        )
        .pipe(Effect.asVoid),
  })
})

describe("native Interlink, new sessions (§2.4)", () => {
  enabled.live(
    "a task with target_project starts a top-level session whose first task is a queued prompt (proof 23)",
    () =>
      withDir((home) =>
        withDir((other) =>
          Effect.gen(function* () {
            const a = yield* party(yield* location(home, starting), "principal")
            // The target project exists because a session ran there.
            const peer = yield* party(yield* location(other, starting), "principal")
            const sessions = yield* Session.Service
            const before = (yield* sessions.list({ limit: 50 })).data.length
            const result = yield* call(a, "interlink", {
              kind: "task",
              target_project: other,
              agent: "principal",
              prompt: "start here",
            })
            expect(result.status).toBe("completed")
            const receipt = metadata(result)
            const created = yield* sessions.get(receipt.recipient as Session.ID)
            expect(created.parentID).toBeUndefined()
            expect(created.agent).toBe("principal" as never)
            expect(created.projectID).toBe(peer.session.projectID)
            expect((yield* sessions.list({ limit: 50 })).data.length).toBe(before + 1)
            const [first] = yield* sessions.inbox(created.id)
            expect(first.type).toBe("user")
            expect(first.delivery).toBe("queue")
            if (first.type !== "user") throw new Error("expected the first task as a prompt")
            expect(first.payload.text).toStartWith("[Interlink task · from principal:parent@")
            expect(first.payload.text).toEndWith("start here")
            expect(AcfOrigin.read(first.payload.metadata)?.relation?.kind).toBe("task")
            const [row] = yield* rows()
            expect(row.created).toBe(true)
            expect(row.created_at).toBeNumber()
            expect(row.admitted).toBe("admitted")
            expect(row.state).toBe("open")
            expect(execution.wakes).toEqual([created.id])
          }),
        ),
      ),
  )

  enabled.live(
    "a subagent-mode agent may run in a new top-level session; a hidden agent is neither listed nor started (proof 29)",
    () =>
      withDir((home) =>
        withDir((other) =>
          Effect.gen(function* () {
            const a = yield* party(yield* location(home, starting), "principal")
            yield* party(yield* location(other, starting), "principal")
            const worker = yield* call(a, "interlink", {
              kind: "task",
              target_project: other,
              agent: "worker",
              prompt: "w",
            })
            expect(worker.status).toBe("completed")
            const created = yield* Session.Service.use((sessions) =>
              sessions.get(metadata(worker).recipient as Session.ID),
            )
            expect(created.parentID).toBeUndefined()
            expect(created.agent).toBe("worker" as never)
            const hidden = yield* call(a, "interlink", {
              kind: "task",
              target_project: other,
              agent: "secret",
              prompt: "h",
            })
            expect(text(hidden)).toContain("not offered for new sessions")
            const missing = yield* call(a, "interlink", {
              kind: "task",
              target_project: other,
              agent: "ghost",
              prompt: "g",
            })
            expect(text(missing)).toContain('No agent "ghost"')
            // A new session never runs an agent that could not return the task.
            const plain = yield* call(a, "interlink", {
              kind: "task",
              target_project: other,
              agent: "plain",
              prompt: "p",
            })
            expect(text(plain)).toContain("could never return a task")
            expect((yield* rows()).length).toBe(1)
          }),
        ),
      ),
  )

  enabled.live("an unknown project and a refused directory write no project, session or row (proof 23)", () =>
    withDir((home) =>
      withDir((other) =>
        Effect.gen(function* () {
          const a = yield* party(yield* location(home, fenced), "principal")
          yield* party(yield* location(other, fenced), "principal")
          const projects = yield* Project.Service
          const sessions = yield* Session.Service
          const known = (yield* projects.list()).length
          const count = (yield* sessions.list({ limit: 50 })).data.length
          const unknown = yield* call(a, "interlink", {
            kind: "task",
            target_project: "no-such-project",
            agent: "principal",
            prompt: "x",
          })
          expect(text(unknown)).toContain('No project matches "no-such-project"')
          const denied = yield* call(a, "interlink", {
            kind: "task",
            target_project: other,
            agent: "principal",
            prompt: "x",
          })
          expect(denied.status).toBe("error")
          expect((yield* projects.list()).length).toBe(known)
          expect((yield* sessions.list({ limit: 50 })).data.length).toBe(count)
          const { db } = yield* Database.Service
          expect(yield* InterlinkSql.exists(db)).toBe(false)
        }),
      ),
    ),
  )

  enabled.live(
    "a cancel during the first task's preparation decides the task; presence settles the input (proof 23 a)",
    () =>
      withDir((home) =>
        withDir((other) =>
          Effect.gen(function* () {
            yield* holdPreparation()
            const a = yield* party(yield* location(home, starting), "principal")
            yield* party(yield* location(other, starting), "principal")
            gate.held = yield* Deferred.make<void>()
            gate.entered = yield* Deferred.make<void>()
            const sending = yield* call(a, "interlink", {
              kind: "task",
              target_project: other,
              agent: "principal",
              prompt: "HOLD then cancel",
            }).pipe(Effect.forkChild)
            yield* Deferred.await(gate.entered)
            const [pending] = yield* rows()
            expect(pending.admitted).toBe("pending")
            const cancelled = yield* call(a, "interlink", { cancel: pending.id })
            expect(cancelled.status).toBe("completed")
            expect((yield* rows())[0].state).toBe("cancelled")
            // The input is not touched while the prompt may still admit it.
            expect((yield* rows())[0].admitted).toBe("pending")
            yield* Deferred.succeed(gate.held, undefined)
            gate.held = undefined
            yield* Fiber.join(sending)
            const [settled] = yield* rows()
            expect(settled.state).toBe("cancelled")
            expect(settled.admitted).toBe("withdrawn")
            expect(yield* Session.Service.use((sessions) => sessions.inbox(settled.recipient_session))).toHaveLength(0)
            expect(execution.wakes).toEqual([])
          }),
        ),
      ),
  )

  enabled.live("a first task sent with delivery steer is stored as queued (proof 23)", () =>
    withDir((home) =>
      withDir((other) =>
        Effect.gen(function* () {
          const a = yield* party(yield* location(home, starting), "principal")
          yield* party(yield* location(other, starting), "principal")
          const result = yield* call(a, "interlink", {
            kind: "task",
            target_project: other,
            agent: "principal",
            delivery: "steer",
            prompt: "steer me",
          })
          const [first] = yield* Session.Service.use((sessions) =>
            sessions.inbox(metadata(result).recipient as Session.ID),
          )
          expect(first.delivery).toBe("queue")
        }),
      ),
    ),
  )
})
