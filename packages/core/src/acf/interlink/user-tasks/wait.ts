export * as InterlinkUserTaskWait from "./wait.js"

import { Effect } from "effect"
import { AcfUserTasks } from "@opencode/schema/acf-user-tasks"
import { Form } from "../../../form.js"
import { SessionMessage } from "../../../session/message.js"
import type { InterlinkUserTasks } from "./user-tasks.js"

// CP-ocp-123 4.2: a User Task the call waits on (`async: false`). It is upstream's question flow on an upstream Form,
// for a durable task: the row is written first, the form asks, and the answer is recorded on the row while the call
// still waits. The sync path is isolated here and in the waiting set (4.3), so dropping it later is a small change.

type ID = SessionMessage.ID

export type Outcome =
  /** The send did not start a wait: refused, or a repeat of a call already sent, which never waits again. */
  | InterlinkUserTasks.Sent
  | { readonly type: "answered"; readonly id: ID; readonly answer: ReadonlyArray<ReadonlyArray<string>> }
  /** The form was cancelled (Esc, a client that can't show forms, shutdown): nothing is written; the task stays open. */
  | { readonly type: "waited"; readonly id: ID }

/**
 * Each field's answer in order, as upstream's question gathers them: a choice list as given, a typed value as one
 * entry, nothing for a field left unanswered.
 */
const answers = (fields: ReadonlyArray<Form.Field>, answer: Form.Answer) =>
  fields.map((field): readonly string[] => {
    const value = answer[field.key]
    if (value === undefined) return []
    if (Array.isArray(value)) return Array.from(value)
    return [String(value)]
  })

export const wait = (input: {
  readonly userTasks: InterlinkUserTasks.Interface
  readonly forms: Form.Interface
  readonly send: Omit<Parameters<InterlinkUserTasks.Interface["send"]>[0], "id">
  readonly prompt: string
  readonly questions: ReadonlyArray<AcfUserTasks.Question>
  /** The calling tool part, as upstream's question links its form (`tool/plugin/question.ts`). */
  readonly tool: { readonly messageID: SessionMessage.ID; readonly id: string }
}): Effect.Effect<Outcome> =>
  Effect.suspend(() => {
    const sessionID = input.send.ref.sessionID
    // The task's ID exists before its row, so the waiting phase begins before the send's changed event: the first
    // observer of the row already reads it waiting (review M4).
    const taskID = SessionMessage.ID.create()
    const formID = Form.ID.create()
    // Whether the release has nothing to announce: the send wrote no row of this ID, or `settle` changed the row and
    // published itself. An interrupt that leaves this unknown (one deferred past the send's commit) announces.
    const phase = { quiet: false }
    const fields = AcfUserTasks.fields({
      questions: input.questions,
      subject: input.send.subject,
      prompt: input.prompt,
    })
    return Effect.acquireUseRelease(
      input.userTasks.waiting.begin(taskID, sessionID),
      () =>
        Effect.gen(function* () {
          const sent = yield* input.userTasks.send({ ...input.send, id: taskID })
          if (sent.type !== "sent" || sent.repeated) {
            phase.quiet = true
            return sent as Outcome
          }
          const state = yield* input.forms
            .ask({
              id: formID,
              sessionID,
              title: input.send.subject,
              metadata: {
                kind: "question",
                tool: input.tool,
                user_task: taskID,
                // The first question's own text, so a terminal can split it from the explanation; no client shows it.
                ...(input.questions[0] === undefined ? {} : { user_task_question: input.questions[0].question }),
              },
              fields,
            })
            .pipe(Effect.orDie)
          if (state.status !== "answered") return { type: "waited", id: taskID } as Outcome
          // Written while the call still waits, so the answer route keeps refusing `waiting` until the row reads
          // answered. A task the agent closed meanwhile changes nothing, and the answer is still returned.
          phase.quiet = yield* input.userTasks.settle(taskID, formID)
          return { type: "answered", id: taskID, answer: answers(fields, state.answer) } as Outcome
        }),
      // Released on every exit. A wait that ended without changing the row publishes, so every client re-reads; a
      // settle that changed it already published through its own write ("changed", not "attempted": review M4).
      () => input.userTasks.waiting.end(taskID, { publish: !phase.quiet }),
    )
  })
