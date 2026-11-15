// CP-ocp-103 §2.5: a send's result says, as a fact, when its admission woke a recipient that had no running execution,
// so the sender knows its send started that session. Controls: a busy recipient is woken without the line; a recipient
// the user is stopping is not woken and gets no line.
import { beforeEach, describe, expect } from "bun:test"
import { Effect } from "effect"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { allow, call, configuration, enabled, execution, location, metadata, party, text, withDir } from "./harness"

beforeEach(() => {
  execution.running.clear()
  execution.wakes.length = 0
})

const started = InterlinkText.receipt.started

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

describe("native Interlink, a send that starts its recipient (2.5)", () => {
  enabled.live("to an idle recipient, a task, a message and a return each say they started it", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const task = yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "do the work" })
        expect(task.status).toBe("completed")
        expect(text(task)).toContain(started)
        expect(execution.wakes).toEqual([b.session.id])
        const message = yield* call(a, "interlink", { sessionID: b.session.id, prompt: "one more thing" })
        expect(text(message)).toContain(started)
        const answer = yield* call(b, "interlink", { kind: "return", task: metadata(task).id, prompt: "done" })
        expect(text(answer)).toContain(InterlinkText.receipt.closed(metadata(task).id))
        expect(text(answer)).toContain(started)
        expect(execution.wakes).toEqual([b.session.id, b.session.id, a.session.id])
      }),
    ),
  )

  enabled.live("to a busy recipient, the send wakes it without saying it started it (control)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        execution.running.add(b.session.id)
        execution.running.add(a.session.id)
        const task = yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "do the work" })
        const message = yield* call(a, "interlink", { sessionID: b.session.id, prompt: "one more thing" })
        const answer = yield* call(b, "interlink", { kind: "return", task: metadata(task).id, prompt: "done" })
        // Woken all the same: the wake rule does not depend on the line.
        expect(execution.wakes).toEqual([b.session.id, b.session.id, a.session.id])
        for (const result of [task, message, answer]) {
          expect(result.status).toBe("completed")
          expect(text(result)).not.toContain(started)
        }
      }),
    ),
  )

  enabled.live("to a recipient the user is stopping, a message is not woken and gets no line (control)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const service = yield* AcfInterlink.Service
        yield* service.order({
          stopped: (sessionID) => Effect.succeed(sessionID === b.session.id),
          withLock: (effect) => effect,
        })
        const message = yield* call(a, "interlink", { sessionID: b.session.id, prompt: "while it stops" })
        yield* service.order({ stopped: () => Effect.succeed(false), withLock: (effect) => effect })
        expect(message.status).toBe("completed")
        expect(text(message)).not.toContain(started)
        expect(execution.wakes).toEqual([])
      }),
    ),
  )

  enabled.live("a task that starts a new session says it started it", () =>
    withDir((home) =>
      withDir((other) =>
        Effect.gen(function* () {
          const a = yield* party(yield* location(home, starting), "principal")
          yield* party(yield* location(other, starting), "principal")
          const result = yield* call(a, "interlink", {
            kind: "task",
            target_project: other,
            agent: "principal",
            prompt: "start here",
          })
          expect(result.status).toBe("completed")
          expect(text(result)).toContain(started)
          expect(execution.wakes).toEqual([metadata(result).recipient])
        }),
      ),
    ),
  )
})
