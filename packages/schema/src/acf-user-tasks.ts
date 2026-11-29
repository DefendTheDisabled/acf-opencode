export * as AcfUserTasks from "./acf-user-tasks.js"

import { Effect, Schema } from "effect"
import { AcfAgentIdentity } from "./acf-agent-identity.js"
import { Event } from "./event.js"
import { Form } from "./form.js"
import { Project } from "./project.js"
import { NonNegativeInt, optional } from "./schema.js"
import { SessionID } from "./session-id.js"
import { SessionMessage } from "./session-message.js"

// CP-ocp-121: User Tasks, Interlink tasks whose recipient is the user.

/** CP-ocp-121 P14: the longest stored subject, in code points. */
export const subjectLimit = 200

/**
 * CP-ocp-121 §14.3: the subject a User Task is listed by, from its call's input. `description` when it has text,
 * otherwise the first line of `prompt` that has text; whitespace runs collapsed, and cut at the limit with "…" rather
 * than refused. The explanation itself stays in the call's stored input. Core stores this; a terminal shows the same
 * subject on the call's row once the call runs.
 */
export const subject = (input: { readonly prompt?: string; readonly description?: string }) => {
  const source =
    input.description !== undefined && input.description.trim().length > 0
      ? input.description
      : ((input.prompt ?? "").split(/\r?\n/).find((line) => line.trim().length > 0) ?? "")
  const points = [...source.replace(/\s+/g, " ").trim()]
  return points.length > subjectLimit ? points.slice(0, subjectLimit - 1).join("") + "…" : points.join("")
}

const QuestionOption = Schema.Struct({
  label: Schema.String.annotate({ description: "Display text (1-5 words, concise)" }),
  description: Schema.String.annotate({ description: "Explanation of choice" }),
})

/**
 * CP-ocp-123 4.1: one question of a User Task the call waits on. Upstream's `Question.Prompt` (`question.ts`) with
 * `header` optional, which upstream's schema requires; its annotations are upstream's word for word, except `header`'s.
 * The optional keys are annotated on `optionalKey` itself, as `interlink`'s own fields are, so their text reaches the
 * tool definition: upstream's `optional(...).annotate` emits no description for its `multiple`.
 */
export const Question = Schema.Struct({
  question: Schema.String.annotate({ description: "Complete question" }),
  header: Schema.optionalKey(Schema.String).annotate({ description: "Optional very short label (max 30 chars)" }),
  options: Schema.Array(QuestionOption).annotate({ description: "Available choices" }),
  multiple: Schema.optionalKey(Schema.Boolean).annotate({ description: "Allow selecting multiple choices" }),
}).annotate({ identifier: "AcfUserTasks.Question" })
export interface Question extends Schema.Schema.Type<typeof Question> {}

/** CP-ocp-123 4.2: the longest field title taken from a question's text, in code points (upstream's header guidance). */
export const titleLimit = 30

const title = (question: Question) => {
  if (question.header !== undefined) return question.header
  const points = [...question.question.replace(/\s+/g, " ").trim()]
  return points.length > titleLimit ? points.slice(0, titleLimit - 1).join("") + "…" : points.join("")
}

/**
 * CP-ocp-123 4.2: the form of a User Task the call waits on, built alike by Core and the terminal's call row. Each
 * question takes upstream's field shape (`core/src/tool/plugin/question.ts`, `toField`): key `q<i>`, its question as
 * the description, its options, and a typed answer of the user's own. `prompt`, the agent's explanation, goes once on
 * the form, where every client shows it: the first question's description, ahead of its own text, or the one text
 * field's when there are no questions.
 */
export const fields = (input: {
  readonly questions?: ReadonlyArray<Question>
  readonly subject: string
  readonly prompt: string
}): readonly [Form.Field, ...Form.Field[]] => {
  const questions = input.questions ?? []
  if (questions.length === 0)
    return [{ key: "answer", type: "string", title: input.subject, description: input.prompt, required: true }]
  const field = (question: Question, index: number): Form.Field => ({
    key: `q${index}`,
    title: title(question),
    description: index === 0 ? `${input.prompt}\n\n${question.question}` : question.question,
    type: question.multiple === true ? "multiselect" : "string",
    options: question.options.map((option) => ({
      value: option.label,
      label: option.label,
      description: option.description,
    })),
    custom: true,
  })
  return [field(questions[0], 0), ...questions.slice(1).map((question, index) => field(question, index + 1))]
}

/**
 * A User Task changed: sent, closed, answered, reopened, or its wait began or ended. Live observation only, so a
 * client that missed one refreshes on reconnect. `sessionID` is the session that sent the task.
 */
export const Changed = Event.ephemeral({
  type: "interlink.user_tasks.changed",
  schema: { sessionID: SessionID },
})

/**
 * One open User Task whose session exists unarchived and whose message exists. `messageID` is the assistant message
 * the agent asks the user to review, and `callID` the call in it that sent the task (its tool part's ID), which a
 * message can hold more than one of; `sender` is the agent's identity frozen when it sent the task.
 */
export const Task = Schema.Struct({
  id: SessionMessage.ID,
  sessionID: SessionID,
  projectID: Project.ID,
  title: Schema.String.pipe(optional),
  sender: AcfAgentIdentity.Info.pipe(optional),
  messageID: SessionMessage.ID,
  callID: Schema.String.pipe(optional),
  subject: Schema.String,
  created: NonNegativeInt,
  /** CP-ocp-123 4.3: the call that sent it is waiting for the answer on a form. */
  waiting: Schema.Literal(true).pipe(optional),
}).annotate({ identifier: "AcfUserTasks.Task" })
export interface Task extends Schema.Schema.Type<typeof Task> {}

/** CP-ocp-125 4.2: the most History lists. */
export const recentLimit = 10

/**
 * CP-ocp-125 4.1: one ended User Task, as History lists it. `answered`: by a message, delivered or still `queued` (or
 * a v0.8 reply), or on its form; `cancelled`: closed by the agent; `gone`: its call was undone, so it has no time and
 * nothing to open. `at` is when it ended: the settle or close time, an answer's delivery, or a queued answer's
 * admission.
 */
export const Ended = Schema.Struct({
  task: Task,
  ended: Schema.Literals(["answered", "cancelled", "gone"]),
  by: Schema.Literals(["message", "form"]).pipe(optional),
  queued: Schema.Literal(true).pipe(optional),
  at: NonNegativeInt.pipe(optional),
}).annotate({ identifier: "AcfUserTasks.Ended" })
export interface Ended extends Schema.Schema.Type<typeof Ended> {}

/**
 * Open User Tasks across the service, newest first. `enabled` is false while Interlink is disabled or before any User
 * Task has been sent on this service; a client then offers nothing. CP-ocp-125: `recent`, at most `recentLimit` ended
 * tasks, newest first and then gone ones; a response without it, from an older server, reads as none.
 */
export const List = Schema.Struct({
  enabled: Schema.Boolean,
  tasks: Schema.Array(Task),
  recent: Schema.Array(Ended).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
}).annotate({ identifier: "AcfUserTasks.List" })
export interface List extends Schema.Schema.Type<typeof List> {}

/**
 * CP-ocp-123 4.4: why an answer was not admitted. `waiting`: the call waits on the task's form, the one place to answer
 * it then; `undone`: a staged undo would remove the task's call; `conflict`: the submission's ID already belongs to
 * another message.
 */
export const AnswerReason = Schema.Literals([
  "disabled",
  "gone",
  "archived",
  "closed",
  "answered",
  "waiting",
  "undone",
  "empty",
  "conflict",
])
export type AnswerReason = typeof AnswerReason.Type

/** An answer's outcome; `reason` is present exactly when `answered` is false. */
export const Answered = Schema.Struct({
  answered: Schema.Boolean,
  reason: AnswerReason.pipe(optional),
}).annotate({ identifier: "AcfUserTasks.Answered" })
export interface Answered extends Schema.Schema.Type<typeof Answered> {}
