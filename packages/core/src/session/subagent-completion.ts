export * as SubagentCompletion from "./subagent-completion.js"

import type { Job } from "../job.js"
import { SessionMessage } from "./message.js"

type Recovery = Extract<Job.Recovery, { kind: "subagent" }>

export const NO_TEXT = "Subagent completed without a text response."
/** Result of a run with no finished reply of its own (CP-ocp-065 C-2). */
export const NO_TEXT_RUN = "Subagent completed without a text response in this run."
export const EARLIER_HEADING = "Earlier replies in this run (read together with the reply above):"
export const LAST_REPLY = "Last reply (written before that result could arrive):"
export const EARLY_HEADING =
  "Reply written before your follow-up was read. The subagent is still working on the follow-up; its reply will follow."

export function text(message: SessionMessage.Info | undefined) {
  if (message?.type !== "assistant") return NO_TEXT
  return (
    message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .filter((text) => text.length > 0)
      .join("\n\n") || NO_TEXT
  )
}

/**
 * A finished reply: a completed, error-free assistant message that is not a tool-call step, a refusal or an error
 * stop. A `length` or `unknown` finish still ends a reply (some providers report `unknown` for a normal end).
 */
export function final(message: SessionMessage.Info): message is SessionMessage.Assistant {
  return (
    message.type === "assistant" &&
    message.time.completed !== undefined &&
    message.error === undefined &&
    message.finish !== "tool-calls" &&
    message.finish !== "content-filter" &&
    message.finish !== "error"
  )
}

/**
 * Run-bounded selection (CP-ocp-065 C-2) over one run's messages in stored order: the result is the last finished
 * reply; earlier candidates are finished replies followed by a user message (a follow-up), latest first.
 */
export function select(messages: ReadonlyArray<SessionMessage.Info>) {
  const finals = messages.flatMap((message, index) => (final(message) ? [{ message, index }] : []))
  const result = finals.at(-1)
  const earlier = finals
    .slice(0, -1)
    .filter((entry) => messages.slice(entry.index + 1).some((message) => message.type === "user"))
    .map((entry) => entry.message)
    .toReversed()
  return { result: result?.message, earlier }
}

/** Messages of a run with no stored mark: everything after the child's last user message (older records). */
export function legacyRun(messages: ReadonlyArray<SessionMessage.Info>) {
  const last = messages.findLastIndex((message) => message.type === "user")
  return last < 0 ? messages : messages.slice(last + 1)
}

/** Stable id of an earlier reply's early notice in the caller (DD-2 B); its presence means the reply was sent. */
export const earlyID = (replyID: SessionMessage.ID) => SessionMessage.ID.make(`${replyID}-early`)

const body = (message: SessionMessage.Info | undefined) => (message === undefined ? NO_TEXT_RUN : text(message))

/** The completed result: the run's reply, any undelivered-result headers, then any earlier replies. */
export function compose(input: {
  readonly result: SessionMessage.Info | undefined
  readonly earlier: ReadonlyArray<SessionMessage.Assistant>
  readonly undelivered: ReadonlyArray<Recovery>
  readonly sessionID: string
}) {
  const reply = body(input.result)
  const head = input.undelivered.map(
    (recovery) =>
      `Incomplete: the result of async subagent ${recovery.description} (sessionID ${recovery.childSessionID}) could not be delivered to this agent. To recover it, continue this agent (sessionID ${input.sessionID}) and ask it to continue ${recovery.childSessionID}.`,
  )
  const main = head.length === 0 ? reply : [...head, "", LAST_REPLY, reply].join("\n")
  if (input.earlier.length === 0) return main
  return [
    main,
    "",
    EARLIER_HEADING,
    ...input.earlier.map((message, index) => `${index + 1}. Message ${message.id}:\n${text(message)}`),
  ].join("\n")
}

/** The notice wrapper shared by completion, recovery and early replies. */
export function notice(recovery: Recovery, state: Job.Status, content: string) {
  return `<subagent sessionID="${recovery.childSessionID}" state="${state}" description="${recovery.description}">\n${content}\n</subagent>`
}

/** Body of a settled generation's notice. */
export function outcome(input: Pick<Job.Info, "status" | "output" | "error"> & { readonly cause?: string }) {
  if (input.status === "completed") return input.output ?? NO_TEXT
  if (input.status === "error") return input.error ?? "Subagent failed"
  return input.cause === undefined ? "Subagent cancelled" : `Subagent cancelled: ${input.cause}`
}
