export * as SubagentCompletion from "./subagent-completion.js"

import type { Job } from "../job.js"
import { SessionMessage } from "./message.js"

type Recovery = Extract<Job.Recovery, { kind: "subagent" }>

export const NO_TEXT = "Subagent completed without a text response."
/** Result of a run with no finished reply of its own (CP-ocp-065 C-2). */
export const NO_TEXT_RUN = "Subagent completed without a text response in this run."
export const EARLIER_HEADING = "Earlier answers in this run, not delivered before (oldest first):"
export const FINAL_HEADING = "Final answer:"
export const LAST_REPLY = "Last reply (written before that result could arrive):"
export const EARLY_HEADING =
  "Reply written before your follow-up was read. The subagent is still working on the follow-up; its reply will follow."
export const alreadySent = (id: string) =>
  `Subagent completed without a new answer in this run; its last answer (message ${id}) was already delivered.`

/** Tool metadata kinds of the subagent tool's receipts (CP-ocp-065 C-2; reworded by CP-ocp-066). */
export type Receipt = "started" | "joined-async" | "joined-sync"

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
 * A finished reply: a completed, error-free assistant message whose step ended (it has a finish; a step cut off by a
 * crash or interrupt is completed without one) and that is not a tool-call step, a refusal, an error stop or
 * truncated output (`length`, which the runner continues). An `unknown` finish still ends a reply.
 */
export function final(message: SessionMessage.Info): message is SessionMessage.Assistant {
  return (
    message.type === "assistant" &&
    message.time.completed !== undefined &&
    message.error === undefined &&
    message.finish !== undefined &&
    message.finish !== "tool-calls" &&
    message.finish !== "content-filter" &&
    message.finish !== "error" &&
    message.finish !== "length"
  )
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

/** An async launch still owed its result: its notice id, or (older receipts) its child. */
export type Launch = { readonly notificationID?: string; readonly childID?: string }

/**
 * Answer or yield (CP-ocp-065 C-2, v1 CP-032): a finished reply is an answer when every async subagent the child
 * launched before it has its result in the transcript before it. A launch is an async receipt of the subagent tool;
 * its result is the message whose ID is the receipt's notificationID (receipts without one match the first unmatched
 * completion notice of that child). `debt` holds launches made before these messages and still owed at their start
 * (audit F2); a debt entry whose receipt is among the messages counts from that receipt, never earlier (confirmation
 * N2). `recovered` holds launches a recovered run still owes whose receipt a crash lost: they count from the run's
 * first restart notice, which follows every such launch made before the first crash. After several crashes in one run
 * that errs toward treating a reply as a yield, never a yield as an answer (second confirmation R1). Returns, per
 * finished reply in order, whether it is an answer.
 */
export function eligibility(
  messages: ReadonlyArray<SessionMessage.Info>,
  debt: ReadonlyArray<Launch> = [],
  recovered: ReadonlyArray<Launch> = [],
) {
  const receipts = new Set(
    messages.flatMap((message) =>
      message.type === "assistant" ? message.content.flatMap((part) => launchOf(part)?.notificationID ?? []) : [],
    ),
  )
  const unseen = (launch: Launch) => launch.notificationID === undefined || !receipts.has(launch.notificationID)
  const pending: Launch[] = debt.filter(unseen)
  const restart = messages.findIndex(
    (message) => message.type === "synthetic" && record(message.metadata)?.notice === "restart",
  )
  const result = new Map<SessionMessage.ID, boolean>()
  for (const [index, message] of messages.entries()) {
    if (index === restart) pending.push(...recovered.filter(unseen))
    if (message.type === "synthetic") {
      const metadata = record(message.metadata)
      if (metadata?.source !== "subagent" || metadata.reply !== undefined) continue
      const exact = pending.findIndex((launch) => launch.notificationID === message.id)
      const index =
        exact >= 0
          ? exact
          : pending.findIndex((launch) => launch.notificationID === undefined && launch.childID === metadata.childID)
      if (index >= 0) pending.splice(index, 1)
      continue
    }
    if (message.type !== "assistant") continue
    if (final(message)) result.set(message.id, pending.length === 0)
    for (const part of message.content) {
      const launch = launchOf(part)
      if (launch !== undefined) pending.push(launch)
    }
  }
  return result
}

/** The launch an async receipt of the subagent tool records; joins are not launches. */
function launchOf(part: SessionMessage.Assistant["content"][number]): Launch | undefined {
  if (part.type !== "tool" || part.name !== "subagent" || part.state.status !== "completed") return undefined
  const metadata = record(part.state.metadata)
  if (metadata?.status !== "running") return undefined
  if (metadata.receipt === "joined-async" || metadata.receipt === "joined-sync") return undefined
  return {
    ...(typeof metadata.notificationID === "string" ? { notificationID: metadata.notificationID } : {}),
    ...(typeof metadata.sessionID === "string" ? { childID: metadata.sessionID } : {}),
  }
}

/**
 * Run-bounded selection (CP-ocp-065 C-2) over one run's messages in stored order: the result is the last finished
 * reply; earlier answers are the other finished replies that are answers, oldest first. Yields never appear.
 */
export function select(
  messages: ReadonlyArray<SessionMessage.Info>,
  debt: ReadonlyArray<Launch> = [],
  recovered: ReadonlyArray<Launch> = [],
) {
  const answers = eligibility(messages, debt, recovered)
  const finals = messages.filter(final)
  const result = finals.at(-1)
  const earlier = finals.slice(0, -1).filter((message) => answers.get(message.id) === true)
  return { result, earlier }
}

/** Messages of a run with no stored mark: everything after the child's last user message (older records). */
export function legacyRun(messages: ReadonlyArray<SessionMessage.Info>) {
  const last = messages.findLastIndex((message) => message.type === "user")
  return last < 0 ? messages : messages.slice(last + 1)
}

/** Stable id of an earlier answer's early notice in the caller (DD-2 B); its presence means the answer was sent. */
export const earlyID = (replyID: SessionMessage.ID) => SessionMessage.ID.make(`${replyID}-early`)

/**
 * The completed result: undelivered-result headers, then any earlier answers not delivered before (oldest first),
 * then the run's final answer. With no earlier answers the body is the reply alone.
 */
export function compose(input: {
  readonly result: SessionMessage.Info | undefined
  readonly sent?: boolean
  readonly earlier: ReadonlyArray<SessionMessage.Assistant>
  readonly undelivered: ReadonlyArray<Recovery>
  readonly sessionID: string
}) {
  const reply =
    input.result === undefined ? NO_TEXT_RUN : input.sent === true ? alreadySent(input.result.id) : text(input.result)
  const head = input.undelivered.map(
    (recovery) =>
      `Incomplete: the result of async subagent ${recovery.description} (sessionID ${recovery.childSessionID}) could not be delivered to this agent. To recover it, continue this agent (sessionID ${input.sessionID}) and ask it to continue ${recovery.childSessionID}.`,
  )
  const earlier =
    input.earlier.length === 0
      ? []
      : [
          EARLIER_HEADING,
          ...input.earlier.map((message, index) => `${index + 1}. Message ${message.id}:\n${text(message)}`),
          "",
          FINAL_HEADING,
        ]
  const body = [...earlier, reply].join("\n")
  return head.length === 0 ? body : [...head, "", LAST_REPLY, body].join("\n")
}

/** The notice wrapper shared by completion, recovery and early answers. */
export function notice(recovery: Recovery, state: Job.Status, content: string) {
  return `<subagent sessionID="${recovery.childSessionID}" state="${state}" description="${recovery.description}">\n${content}\n</subagent>`
}

/** Body of a settled generation's notice. */
export function outcome(input: Pick<Job.Info, "status" | "output" | "error"> & { readonly cause?: string }) {
  if (input.status === "completed") return input.output ?? NO_TEXT
  if (input.status === "error") return input.error ?? "Subagent failed"
  return input.cause === undefined ? "Subagent cancelled" : `Subagent cancelled: ${input.cause}`
}
