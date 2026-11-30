import { Job } from "@opencode/core/job"
import { Session } from "@opencode/core/session"
import { SessionBackground } from "@opencode/core/session/background"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import type { ListQuery } from "@opencode/protocol/groups/job"
import { Effect, Option } from "effect"
import { missingSession } from "./session-error"

/** `job.*` in the `server.experimental` group. */
export const makeJob = Effect.gen(function* () {
  const jobs = yield* Job.Service
  const sessions = yield* Session.Service
  const subagents = yield* SubagentJob.Service
  const lookup = {
    get: (sessionID: Session.ID) => sessions.get(sessionID).pipe(Effect.option, Effect.map(Option.getOrUndefined)),
  }

  return {
    list: Effect.fn("JobHandler.list")(function* (query: ListQuery) {
      if (query.sessionID !== undefined) {
        yield* sessions.get(query.sessionID).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
      }
      return {
        data: yield* SessionBackground.list(jobs, lookup, query),
      }
    }),
    // ACF: CP-ocp-065 C-3. A running helper's job is its branch: cancelling it stops the branch as the Stop endpoint
    // does (its execution, the subagents and attached commands under it, and one cancelled notice to its caller).
    // Every other job is cancelled as upstream cancels it.
    cancel: Effect.fn("JobHandler.cancel")(function* (id: string) {
      yield* subagents.cancel(id)
    }),
  }
})
