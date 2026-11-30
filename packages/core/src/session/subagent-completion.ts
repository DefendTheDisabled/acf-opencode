export * as SubagentCompletion from "./subagent-completion.js"

import { DateTime, Effect } from "effect"
import { BackgroundResult } from "./background-result.js"
import type { Job } from "../job.js"
import type { SessionBackground } from "./background.js"
import { SessionMessage } from "./message.js"
import { SessionRecentText } from "./recent-text.js"
import type { SessionSchema } from "./schema.js"

type Recovery = Extract<Job.Recovery, { kind: "subagent" }>
type CommandRecovery = Extract<Job.Recovery, { kind: "shell" }>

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
export type Receipt = "started" | "released" | "joined-async" | "joined-sync"

export type RunningBackgroundItem = SessionBackground.OutstandingItem

/** A Session handle narrow enough for both Session.Service and SessionExecution to deliver a report. */
export interface SyntheticSession<E = never> {
  readonly synthetic: (input: {
    readonly id?: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly text: string
    readonly description?: string
    readonly metadata?: SessionSchema.Metadata
  }) => Effect.Effect<unknown, E>
}

export function text(message: SessionMessage.Info | undefined) {
  if (message?.type !== "assistant") return NO_TEXT
  return (
    message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      // Whitespace is no visible text (v1 `task-return.ts`; CP-ocp-065 slice-3 audit S2); visible text is kept as is.
      .filter((text) => text.trim().length > 0)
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
      message.type === "assistant"
        ? message.content.flatMap((part) => (launchOf(part) ?? commandOf(part))?.notificationID ?? [])
        : [],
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
      if (metadata?.source !== "shell" && (metadata?.source !== "subagent" || metadata.reply !== undefined)) continue
      const exact = pending.findIndex((launch) => launch.notificationID === message.id)
      const index =
        exact >= 0
          ? exact
          : metadata?.source === "subagent"
            ? pending.findIndex((launch) => launch.notificationID === undefined && launch.childID === metadata.childID)
            : -1
      if (index >= 0) pending.splice(index, 1)
      continue
    }
    if (message.type !== "assistant") continue
    if (final(message)) result.set(message.id, pending.length === 0)
    for (const part of message.content) {
      const launch = launchOf(part) ?? commandOf(part)
      if (launch !== undefined) pending.push(launch)
    }
  }
  return result
}

/** The launch an async receipt of the subagent tool records; joins are not launches. */
export function launchOf(part: SessionMessage.Assistant["content"][number]): Launch | undefined {
  if (part.type !== "tool" || part.name !== "subagent" || part.state.status !== "completed") return undefined
  const metadata = record(part.state.metadata)
  if (metadata?.status !== "running") return undefined
  if (metadata.receipt === "joined-async" || metadata.receipt === "joined-sync") return undefined
  return {
    ...(typeof metadata.notificationID === "string" ? { notificationID: metadata.notificationID } : {}),
    ...(typeof metadata.sessionID === "string" ? { childID: metadata.sessionID } : {}),
  }
}

/** A running attached shell receipt is launch debt too; only its exact notice can clear it (CP-ocp-083). */
export function commandOf(part: SessionMessage.Assistant["content"][number]): Launch | undefined {
  if (part.type !== "tool" || part.name !== "shell" || part.state.status !== "completed") return undefined
  const metadata = record(part.state.metadata)
  if (metadata?.status !== "running" || metadata.attach !== true || typeof metadata.notificationID !== "string") return
  return { notificationID: metadata.notificationID }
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
  /** Whether the result is itself an answer (a failed run owes it in full; C-5). */
  const answer = result !== undefined && answers.get(result.id) === true
  return { result, earlier, answer }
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
  readonly undelivered: ReadonlyArray<Recovery | CommandRecovery>
  readonly sessionID: string
  /** An unclean step of this run, kept as evidence when the final reply has no text (C-5). */
  readonly failure?: SessionMessage.Assistant
}) {
  const plain =
    input.result === undefined ? NO_TEXT_RUN : input.sent === true ? alreadySent(input.result.id) : text(input.result)
  const reply =
    input.failure !== undefined && (plain === NO_TEXT || plain === NO_TEXT_RUN)
      ? [plain, `${EARLIER_FAILURE} ${evidenceLine(input.failure)}`].join("\n")
      : plain
  const head = input.undelivered.map((recovery) => incomplete(recovery, input.sessionID))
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

export const EARLIER_WORK = "Earlier work in this run (partial, not the failure above):"
export const EARLIER_FAILURE = "Earlier failure in this run:"
const failedHeader = (sessionID: string) => `Subagent failed (sessionID: ${sessionID}).`

/**
 * A step that ended without a clean answer: an error, a refusal, an error stop or truncated output (CP-ocp-065 C-5).
 * A tool-call step, or one a crash cut off (no finish), is neither an answer nor a failure.
 */
export function unclean(message: SessionMessage.Info): message is SessionMessage.Assistant {
  return (
    message.type === "assistant" &&
    message.time.completed !== undefined &&
    (message.error !== undefined ||
      message.finish === "content-filter" ||
      message.finish === "error" ||
      message.finish === "length")
  )
}

/** The run's controlling failure (v1 CP-028 precedence): its newest unclean step, unless a finished reply follows. */
export function controlling(messages: ReadonlyArray<SessionMessage.Info>) {
  const last = messages.findLast((message) => final(message) || unclean(message))
  return last !== undefined && unclean(last) ? last : undefined
}

/**
 * A step the provider refused: by its normalized finish, or by the typed content-policy error a stream fails with
 * (finish `error`, error `provider.content-filter`; slice-3 audit M1). Its content is never put in a report. This is
 * CP-ocp-053's one check, which request conversion, kept text and titles also use, so a report can never count as
 * refused a different set of steps than the model's own history leaves out.
 */
export const refused: (message: SessionMessage.Assistant) => boolean = SessionRecentText.refused

/** The cause a step's own record states. */
export function stepCause(message: SessionMessage.Assistant) {
  if (message.error !== undefined) return message.error.message
  if (message.finish === "length") return "the response reached its output limit"
  if (message.finish === "content-filter") return "the provider refused the response (content filter)"
  return "the response ended with an error"
}

/**
 * Facts of one step for a failure report (C-5; v1 CP-028's evidence line, from v2's records): message ID, finish,
 * typed error, time, output tokens of a truncated step, each tool part's ID, name and status, and bounded head and
 * tail excerpts of its text, reasoning and last tool output.
 */
export function evidence(message: SessionMessage.Assistant) {
  // A refused step's content is never replayed (CP-ocp-053): its record keeps only facts, no excerpts.
  const excerpts = !refused(message)
  const texts = message.content.flatMap((part) =>
    excerpts && part.type === "text" && part.text.length > 0 ? [part.text] : [],
  )
  const reasoning = message.content.findLast((part) => part.type === "reasoning" && part.text.length > 0)
  const tool = message.content.findLast((part) => part.type === "tool")
  const output =
    tool?.type !== "tool"
      ? undefined
      : tool.state.status === "error"
        ? tool.state.error.message
        : tool.state.status === "completed"
          ? tool.state.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n")
          : undefined
  return {
    messageID: message.id,
    ...(message.finish === undefined ? {} : { finish: message.finish }),
    ...(message.error === undefined
      ? {}
      : { error: { type: message.error.type, message: clip(message.error.message, 1_024, 768) } }),
    time: {
      created: DateTime.toEpochMillis(message.time.created),
      ...(message.time.completed === undefined ? {} : { completed: DateTime.toEpochMillis(message.time.completed) }),
    },
    ...(message.finish === "length" && message.tokens !== undefined
      ? { tokens: { output: message.tokens.output, reasoning: message.tokens.reasoning } }
      : {}),
    tools: message.content.flatMap((part) =>
      part.type === "tool" ? [{ id: part.id, tool: part.name, status: part.state.status }] : [],
    ),
    ...(texts.length === 0 ? {} : { text: clip(texts.join("\n\n"), 512, 256) }),
    ...(excerpts && reasoning?.type === "reasoning" ? { reasoning: clip(reasoning.text, 512, 256) } : {}),
    ...(!excerpts || output === undefined || output.length === 0 ? {} : { tool_output: clip(output, 512, 256) }),
  }
}

/** One evidence line; `<` is escaped so excerpts cannot open or close a notice envelope (v1 `evidenceLine`). */
export const evidenceLine = (message: SessionMessage.Assistant) =>
  JSON.stringify(evidence(message)).replaceAll("<", "\\u003c")

/**
 * The failed result (C-5): the cause, the failing or last-attempt step's evidence, undelivered-result headers, any
 * answers of this run not delivered before (oldest first), then the last finished reply when it is not among them,
 * as partial work. `answers` and `partial` come from run-bounded selection; refused content is never replayed
 * because selection takes only finished replies (CP-ocp-053).
 */
export function failure(input: {
  readonly sessionID: string
  readonly cause: string
  readonly messages: ReadonlyArray<SessionMessage.Info>
  readonly answers?: ReadonlyArray<SessionMessage.Assistant>
  readonly partial?: SessionMessage.Assistant
  readonly undelivered?: ReadonlyArray<Recovery | CommandRecovery>
}) {
  const last = input.messages.findLast((message) => message.type === "assistant")
  // The last attempt when it did not finish cleanly; else the newest unclean step (a follow-up drained after the
  // failure can have answered; slice-3 audit M2).
  const failing = last !== undefined && !final(last) ? last : input.messages.findLast(unclean)
  const answers = input.answers ?? []
  return [
    failedHeader(input.sessionID),
    `Cause: ${input.cause}`,
    ...(failing === undefined ? [] : [`Failure evidence: ${evidenceLine(failing)}`]),
    ...(input.undelivered ?? []).map((recovery) => incomplete(recovery, input.sessionID)),
    ...(answers.length === 0
      ? []
      : [
          EARLIER_HEADING,
          ...answers.map((message, index) => `${index + 1}. Message ${message.id}:\n${text(message)}`),
        ]),
    ...(input.partial === undefined
      ? []
      : [
          EARLIER_WORK,
          ...(input.undelivered?.some((recovery) => recovery.kind === "shell") ? [LAST_REPLY] : []),
          clip(text(input.partial), 2_000, 1_500),
        ]),
  ].join("\n")
}

/** A foreground failure's message: the formatted failure, or one built from a plain error (C-5). */
export function failed(sessionID: string, error: string | undefined) {
  if (error?.startsWith(failedHeader(sessionID))) return error
  return [failedHeader(sessionID), `Cause: ${error ?? "unknown"}`].join("\n")
}

const incomplete = (recovery: Recovery | CommandRecovery, sessionID: string) =>
  recovery.kind === "shell"
    ? `Incomplete: the result of attached command \`${recovery.command}\` (shell ${recovery.shellID}) could not be delivered to this agent. To recover it, continue this agent (sessionID ${sessionID}) and ask it to check that command's outcome.`
    : `Incomplete: the result of async subagent ${recovery.description} (sessionID ${recovery.childSessionID}) could not be delivered to this agent. To recover it, continue this agent (sessionID ${sessionID}) and ask it to continue ${recovery.childSessionID}.`

/** Head and tail of `value` within `max` code points (v1 `truncate`). */
function clip(value: string, max: number, head: number) {
  const points = Array.from(value)
  if (points.length <= max) return value
  return [
    points.slice(0, head).join(""),
    `…[${points.length - max} code points omitted]…`,
    points.slice(points.length - (max - head)).join(""),
  ].join("")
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

// Upstream's report helpers. `clean`, `truncate` and `line` also serve the compaction checkpoint's subagent and
// background lists. ACF: CP-ocp-065. `formatBody` and `deliver` serve upstream's per-idle report path
// (`execution/subagent-report.ts`), which ACF's subagent protocol does not wire; ACF delivers through
// `SubagentJob.deliver` with the `notice` wrapper above.

/** `value` on one line, with runs of whitespace collapsed. */
export const clean = (value: string) => value.replace(/\s+/g, " ").trim()

/** `value` cut to at most `max` characters, ending with an ellipsis when cut, never splitting a surrogate pair. */
export const truncate = (value: string, max: number) => {
  const chars = Array.from(value)
  return chars.length <= max ? value : `${chars.slice(0, max - 1).join("")}…`
}

const STILL_RUNNING = "\n\nBackground work still running:\n"

export function formatBody(
  body: string,
  childSessionID: SessionSchema.ID,
  background?: ReadonlyArray<RunningBackgroundItem>,
): string {
  if (!background || background.length === 0) return body
  return `${body}${STILL_RUNNING}${background.map((item) => line(item, childSessionID)).join("\n")}`
}

/** One running background item as a list line, naming the session it runs in when that is not `owner`. */
export function line(item: RunningBackgroundItem, owner: SessionSchema.ID) {
  const location = item.sessionID !== owner ? `, in ${item.sessionID}` : ""
  if (item.kind === "codemode") return `- Code Mode script (${item.jobID}${location})`
  if (item.kind === "shell") return `- shell (${item.shellID}${location}): ${clean(item.command)}`
  if (item.kind === "image") return `- image (${item.model}${location}): ${item.path}`
  if (item.kind === "video") return `- video (${item.path}${location})`
  return `- subagent (${item.agent}, sessionID: ${item.childSessionID}): ${clean(item.description)}`
}

export const deliver = Effect.fnUntraced(function* <E>(
  sessions: SyntheticSession<E>,
  jobs: Pick<Job.Interface, "completeBackground">,
  input: Pick<Job.Info, "status" | "output" | "error" | "notificationID"> & {
    recovery: Extract<Job.Recovery, { kind: "subagent" }>
  },
) {
  if (input.status === "running") return
  const recovery = input.recovery
  const body =
    input.status === "completed"
      ? (input.output ?? NO_TEXT)
      : input.status === "error"
        ? (input.error ?? "Subagent failed")
        : (input.output ?? input.error ?? "Subagent cancelled")
  // Older rows lack the snapshot. Replay their recorded job status and preserve the full report body.
  const state = input.status === "completed" && recovery.outstanding?.length ? "running" : input.status
  const formatted = formatBody(body, recovery.childSessionID, recovery.outstanding)
  yield* sessions.synthetic({
    ...(input.notificationID ? { id: input.notificationID } : {}),
    sessionID: recovery.parentSessionID,
    description: recovery.description,
    text: BackgroundResult.render(
      `kind="subagent" sessionID="${recovery.childSessionID}" state="${state}" description="${recovery.description}"`,
      formatted,
    ),
    metadata: { source: "subagent", childID: recovery.childSessionID, agent: recovery.agent, state: input.status },
  })
  if (input.notificationID) yield* jobs.completeBackground(input.notificationID)
})
