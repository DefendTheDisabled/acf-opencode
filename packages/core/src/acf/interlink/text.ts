export * as InterlinkText from "./text.js"

// Model-facing text for native Interlink (CP-ocp-103 §2.2). It defines the system and does not coach, and names no
// configuration-specific tool or role. Reviewed under CP-ocp-105 D1 (v0.10.22).

import type { CancelInputFate, CancelResult, FinalDecision } from "./network/contract.js"
import type { InterlinkPeerScope } from "./peer/scope.js"

export const name = "interlink"
export const statusName = "session_status"
/** The permission action both tools register under, and the pair-limit reset ask's action. */
export const action = "interlink"
export const resetAction = "interlink_reset"
/**
 * CP-ocp-111: the subagent's message to its parent. The tool registers under the `subagent` permission key, so it is
 * present exactly where the subagent tool is; its own action is the off switch and the per-parent rule.
 */
export const parentName = "interlink_parent"
export const parentAction = "interlink_parent"

export const description = [
  "Send tasks, returns and messages between top-level OpenCode sessions on this service; subagent sessions take no part.",
  "",
  'A "task" asks the recipient for work and an answer. The call returns at once with the task\'s ID; it never waits for the work. The recipient may do it, delegate it or decline it, and answers with a "return" citing the task.',
  'Every task you hold is answered with kind "return": your final text is not delivered to an Interlink caller. The first return closes the task.',
  'A "message" (the default kind) sends text without asking for work. A message citing a task goes to that task\'s other party.',
  'To withdraw a task you sent, give its ID as "cancel".',
  'A send to an idle recipient wakes it; "delivery" says how a send reaches a busy one.',
  "session_status shows the sessions you may contact and your open tasks.",
].join("\n")

/** The description with the agents the caller is not denied: the agents a new session may run (§2.2). */
export const withCatalog = (
  entries: ReadonlyArray<{ readonly id: string; readonly description?: string; readonly profiles: readonly string[] }>,
) =>
  entries.length === 0
    ? description
    : [
        description,
        "",
        "Agents you may contact or start a session with:",
        ...entries.map(
          (entry) =>
            `- ${entry.id}${entry.profiles.length === 0 ? "" : ` (profiles: ${entry.profiles.join(", ")})`}${entry.description ? `: ${entry.description}` : ""}`,
        ),
      ].join("\n")

export const field = {
  kind: 'What to send: "message" (default), "task" or "return".',
  sessionID:
    "The recipient: an existing top-level session other than yours. Omit it for a return, for a message citing a task, and when starting a new session.",
  target_project:
    'Task only: start a new top-level session in this project (its ID, name or directory) instead of contacting an existing one. Requires "agent".',
  agent: "Task only, with target_project: the agent the new session runs.",
  model_profile: "Task only, with target_project: the agent's model profile alias for the new session.",
  model:
    "Task only, with target_project: a provider/model reference for an agent without model profiles. Use only when the user explicitly asked for that model.",
  task: "The task this concerns. Required for a return; optional for a message.",
  prompt: "The body, delivered in full. For a cancel, an optional reason.",
  delivery:
    '"steer" enters the recipient\'s ongoing work between its model steps; "queue" waits until its current turn ends. Default: queue for a task, steer for a message or return.',
  description:
    "Optional short title for this input, shown in some lists and clients; it is not sent to the recipient's model.",
  cancel: "Cancel a task you sent, by its ID. Use it alone; prompt may give a reason.",
}

/** CP-ocp-111 §2.8: the subagent's tool. It states the contract; it names no role or configuration. */
export const parent = {
  description: [
    "Interlink for a subagent that may delegate: send a message to your parent, the session that started you.",
    "",
    "The call does not wait for your parent to read or answer the message. The message enters your parent's work between its model steps; if your parent is in a synchronous call to you, it can read the message only after you return. A reply, if your parent sends one, arrives in this session as a follow-up.",
    "",
    "It sends messages only: your answer to your parent is still your final response.",
  ].join("\n"),
  field: {
    prompt: "The message, delivered to your parent in full.",
    description:
      "Optional short title for this input, shown in some lists and clients; it is not sent to your parent's model.",
  },
  refusal: {
    noParent: "This session has no parent session; interlink_parent is for subagents.",
    notDelegating:
      "Messaging your parent requires permission to use the subagent tool, which this session no longer has; nothing was sent.",
    parentDenied: "Permission denied: messages to your parent session are turned off for this agent.",
    parentClosed:
      "Your parent is a subagent whose current run does not wait on you: it has finished, it is being stopped, or it does not wait for subagents it started in the background. The message was not sent; put what it needs in your final response.",
  },
  receipt: {
    waitingForYou:
      "Your parent is in a synchronous call to you; it can read this message only after that call returns.",
    waitingOnOther:
      "Your parent is in a synchronous call to another subagent; it can read this message only after that call returns.",
  },
}

export const status = {
  description: [
    "Live state of sessions and their Interlink tasks, not history; an older session is shown when named by its ID.",
    "",
    "With no mode: your open tasks, held and sent, your running subagent work, and your 10 most recently finished tasks and subagent sessions.",
    '"session": the same for the sessions you name, where you may see them, with the tasks they sent as a count.',
    '"active": contactable top-level sessions with a turn in progress, then the 10 most recently active idle ones.',
    '"task": one Interlink task\'s record, prompt and return, for its two parties only; or one of your subagent calls, by call or notification ID, with its exact prompt.',
    '"report": how often tasks were returned or left unreturned, by the recipient\'s model.',
  ].join("\n"),
  field: {
    mode: 'One of "session", "active", "task" or "report". Omit for your own view.',
    sessionIDs: 'For "session": the sessions to show.',
    project: 'For "active": only sessions in this project (its ID, name or directory).',
    task: 'For "task": an Interlink task or return ID, or a subagent call or notification ID from your session.',
  },
}

export const refusal = {
  subagentSender:
    "Interlink connects top-level sessions. This session is a subagent: report to your parent session, which can contact peers.",
  subagentRecipient: (sessionID: string) =>
    `${sessionID} is a subagent session. Interlink connects top-level sessions. To reach a subagent of yours, send it a follow-up with the subagent tool; otherwise contact the top-level session it belongs to.`,
  self: "A session cannot send Interlink input to itself.",
  unknown: (sessionID: string) =>
    `No session ${sessionID} exists. Use session_status to find sessions you may contact.`,
  unknownAgent: (sessionID: string, agent: string) =>
    `${sessionID} runs agent "${agent}", which no longer exists in its project; new contact with it is refused.`,
  noDefaultAgent: (sessionID: string) =>
    `${sessionID} has no agent of its own, and its project resolves no default agent; contact with it is refused.`,
  denied: (sessionID: string) => `Permission denied: you may not contact ${sessionID}.`,
  noReturnTool: (sessionID: string) =>
    `${sessionID} cannot use Interlink, so it could never return a task. Send a message instead, or contact another session.`,
  profileUnknown: (sessionID: string, reason: string) =>
    reason === "catalog-unavailable"
      ? `The model profile of ${sessionID} cannot be verified: its project's plugins or configuration have not loaded completely (catalog-unavailable). Try again shortly, or check that project's configuration.`
      : `The model profile of ${sessionID} is not known (${reason}), so profile-qualified contact is refused.`,
  changed: "The target's agent or profile changed while waiting for your answer; send again.",
  evidence: (reason: string) => `This call's sender cannot be identified: ${reason}.`,
  target: "Give exactly one of sessionID and target_project.",
  creationFields: (fields: readonly string[]) =>
    `${fields.join(", ")} apply only when starting a new session with target_project; contacting an existing session never selects or switches its agent, profile or model.`,
  taskOnly: (fields: readonly string[]) => `${fields.join(", ")} apply only to a task that starts a new session.`,
  returnTask: 'A return needs "task", the task it answers.',
  notParty: (task: string) => `You are not a party to task ${task}.`,
  notHolder: (task: string) => `Task ${task} is not held by you, so you cannot return it.`,
  notCaller: (task: string) => `Task ${task} was not sent by you, so you cannot cancel it.`,
  unknownTask: (task: string) => `No Interlink task ${task} exists.`,
  cancelAlone: "Cancel is used alone: give only cancel, and optionally prompt as a reason.",
  callerDeleted: (task: string) => `The caller of task ${task} no longer exists; the return was not delivered.`,
  /** ACF: CP-ocp-113 (K 3.4 step 8, 3.5, 2.8.3 item 7): a return on a peer task that wrote nothing, and why. */
  remoteReturn: (
    task: string,
    why: "ended" | "not-accepted" | "start-pending" | "earlier-close" | "busy",
    what: "return" | "message" = "return",
  ) =>
    ({
      ended: `Your ${what} about task ${task} cannot be delivered: the relationship with its caller's service ended. Nothing was sent.`,
      "not-accepted": `Task ${task}'s start was not accepted here: its first prompt never reached this session before the task was closed. Nothing can be sent to its caller about that task; send a new message instead.`,
      "start-pending": `Your ${what} about task ${task} cannot be recorded yet: this session's start is still being recorded on this service. Send it again in a moment.`,
      "earlier-close": `Task ${task}'s earlier close is still being recorded on this service, so your ${what} cannot be sent yet. Nothing was sent. Send it again in a moment.`,
      busy: `Your ${what} about task ${task} cannot be recorded yet: this service's links to other services are not ready. Nothing was sent. Send it again in a moment.`,
    })[why],
  /** ACF: CP-ocp-113 (K 3.1 step 7, 3.3): a caller's message citing its own remote task that wrote nothing, and why. */
  remoteCitation: (task: string, why: "ended" | "older-lifetime" | "links-off" | "busy" | "too-large" | "no-port") =>
    ({
      ended: `Your message about task ${task} cannot be delivered: the relationship with its service ended. Nothing was sent.`,
      "older-lifetime": `Your message about task ${task} cannot be delivered: that task belongs to an earlier relationship with its service, which has ended. Nothing was sent.`,
      "links-off": `This service's links to other services are off, so your message about task ${task} was not recorded. Nothing was sent.`,
      busy: `Your message about task ${task} cannot be recorded yet: this service's links to other services are not ready. Nothing was sent. Send it again in a moment.`,
      "too-large": `Your message about task ${task} is too large to send to another service. Nothing was sent; shorten it and send it again.`,
      "no-port": `This service is not joined to other services now, so your message about task ${task} was not recorded. Nothing was sent.`,
    })[why],
  /**
   * ACF: CP-ocp-113 (the co-owner's C1 amendment): a tool call on a task from another service, while K cannot act on
   * cross-service work, refused with K's state; it never takes a native path.
   */
  peerUnready: (task: string, state: InterlinkPeerScope.Unready) => {
    switch (state.type) {
      case "starting":
        return `Task ${task} came from another service, and this service's links to other services are still starting (since ${localTime(state.since)}). Nothing was sent. Try again shortly.`
      case "failed":
        return `Task ${task} came from another service, and this service's links to other services did not start: ${state.cause}. Nothing was sent. Restarting this service tries again.`
      case "links-off":
        return `Task ${task} came from another service, and this service's links to other services are off since ${localTime(state.since)}: ${state.cause}. Nothing was sent.`
      case "not-joined":
        return `Task ${task} came from another service, but this service is not joined to other services now. Nothing was sent.`
    }
  },
  /** ACF: CP-ocp-113 (the co-owner's C1 SHOULD): a task native does not know, while K's own records cannot be read. */
  unknownYet: (task: string, state: InterlinkPeerScope.Unready) =>
    state.type === "failed"
      ? `Task ${task} is not known here, and this service's links to other services did not start (${state.cause}), so a task sent to another service cannot be read. Nothing was sent. Restarting this service tries again.`
      : `Task ${task} is not known here yet: this service's links to other services are still starting${state.type === "starting" ? ` (since ${localTime(state.since)})` : ""}, and it may be a task sent to another service. Nothing was sent. Try again shortly.`,
  off: (sessionID: string) =>
    `Interlink is turned off in the project of ${sessionID}, so it cannot receive Interlink tasks or messages.`,
  projectOff: (project: string) => `Interlink is turned off in project ${project}, so no session can be started there.`,
  senderOff: "Interlink is turned off in this session's project, so nothing was sent.",
  recipientGone: (sessionID: string) => `${sessionID} no longer exists.`,
  withdrawn: (id: string, sessionID: string) =>
    `${id} to ${sessionID} was withdrawn before it was read (cancelled, stopped or withdrawn by the user); it is not delivered.`,
  unavailable: (sessionID: string) => `The project of ${sessionID} cannot be loaded; Interlink cannot reach it now.`,
  stopping: "The recipient is being stopped by the user; send again in a moment.",
  prompt: "A task, return or message needs a prompt.",
  disabled: "Interlink is not enabled on this service.",
  firstFailed: (sessionID: string) =>
    `The new session ${sessionID} was created, but its first task could not be admitted; the task is closed.`,
  noProject: (target: string) => `No project matches "${target}". Use a known project's ID, name or directory.`,
  manyProjects: (target: string, matches: readonly string[]) =>
    `"${target}" matches more than one project: ${matches.join(", ")}. Use its ID.`,
  ownership: (directory: string) => `${directory} does not belong to the selected project now; no session was created.`,
  agentMissing: (agent: string) => `No agent "${agent}" exists in the target project.`,
  hiddenAgent: (agent: string) =>
    `Agent "${agent}" is not offered for new sessions: it is an internal agent or a retained legacy one.`,
  noAgent: "A task that starts a new session needs agent.",
  noProfile: (agent: string, alias: string, aliases: readonly string[]) =>
    `Agent "${agent}" has no model profile "${alias}". Its profiles: ${aliases.join(", ")}.`,
  rawModel: (agent: string, aliases: readonly string[]) =>
    `Agent "${agent}" has model profiles (${aliases.join(", ")}); choose one with model_profile, not model.`,
  unprofiled: (agent: string) => `Agent "${agent}" has no model profiles; model_profile does not apply.`,
  unavailableModel: (model: string) => `Model ${model} is not available in the target project.`,
  perTurn: (limit: number) =>
    `You have sent ${limit} Interlink tasks and messages in this turn, the most allowed (interlink.per_turn or the agent's interlink_per_turn). The count starts again when this turn ends.`,
  resetPending: (sessionID: string) =>
    `The exchange limit with ${sessionID} is waiting on the user's answer to a reset request; nothing more can be sent to it until then.`,
  resetRejected: (sessionID: string) =>
    `The user declined to reset the exchange limit with ${sessionID}; nothing more can be sent to it in this turn.`,
}

/** The kind word in a label line. */
type LabelKind = "task" | "return" | "message" | "notice"

/** Local date and time with the machine's UTC offset, e.g. `2026-11-07 20:15 -06:00`. */
export const localTime = (at: number) => {
  const date = new Date(at)
  const pad = (value: number) => String(value).padStart(2, "0")
  const offset = -date.getTimezoneOffset()
  const sign = offset >= 0 ? "+" : "-"
  const hours = pad(Math.floor(Math.abs(offset) / 60))
  const minutes = pad(Math.abs(offset) % 60)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())} ${sign}${hours}:${minutes}`
}

/** A text's first non-blank line, trimmed and cut to 120 characters: the reset ask's view of one exchange (2.13). */
export const firstLine = (text: string | undefined) => {
  const line = (text ?? "")
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => item.length > 0)
  if (line === undefined) return ""
  return line.length > 120 ? `${line.slice(0, 119)}…` : line
}

/**
 * The harness-written first line of every Interlink input (§2.6): stored text, written once at admission and never
 * rendered per request. A plain message omits the task unless it cites one. A message from the recipient's own
 * subagent says so (CP-ocp-111 §2.2), so the parent knows to reply with the subagent tool.
 */
export const label = (input: { kind: LabelKind; from: string; task?: string; child?: boolean; at: number }) =>
  `[Interlink ${input.kind} · from ${input.from}${input.child ? " · your subagent" : ""}${input.task === undefined ? "" : ` · task ${input.task}`} · ${localTime(input.at)}]`

export const notice = {
  label: (task: string | undefined, at: number) =>
    `[Interlink notice${task === undefined ? "" : ` · task ${task}`} · ${localTime(at)}]`,
  returnedAsMessage: (task: string) => `Task ${task} was already closed, so this return was delivered as a message.`,
  cancelled: (task: string, reason?: string) =>
    `Task ${task} was cancelled by its caller; no answer is needed.${reason ? ` Reason: ${reason}` : ""}`,
  undeliverable: (task: string) => `Task ${task} could not be delivered: its recipient no longer exists.`,
  stopped: (task: string, at: number) =>
    `Task ${task} was stopped by the user at ${localTime(at)}. No reply comes with this notice; its recipient may still report back when it next runs.`,
  stoppedTasks: (tasks: readonly string[]) =>
    `The user stopped this session. These Interlink tasks you held are now closed as stopped: ${tasks.join(", ")}. Each caller was told. You may still return any of them; a return reaches its caller.`,
  recipientDeleted: (task: string) => `Task ${task} is closed: its recipient session was deleted.`,
  callerDeleted: (task: string) =>
    `Task ${task} is cancelled: the session that sent it was deleted. No answer is needed.`,
  undone: (task: string) => `Task ${task} is closed: the user undid it in the recipient's session.`,
  /** With `model`, the selected model the holder's model rules were judged on (ISC 551 C3); without it, native text. */
  noReturnTool: (task: string, agent?: string, model?: { readonly providerID: string; readonly id: string }) =>
    agent === undefined
      ? `Task ${task} is closed: its recipient can no longer use Interlink, so it cannot return it.`
      : model === undefined
        ? `Task ${task} is closed: its recipient session now runs agent "${agent}", which cannot use Interlink, so it cannot return the task.`
        : `Task ${task} is closed: its recipient session now runs agent "${agent}" on ${model.providerID}/${model.id}, which cannot use Interlink, so it cannot return the task.`,
  withdrawn: (task: string) => `Task ${task} was withdrawn by the user before its recipient read it.`,
  /**
   * ACF: CP-ocp-113 (K 3.7, terminal-evidence rule): a close in an ended relationship, recorded and never sent. The
   * peer's label comes through N's formatter in slice 4; until then its ServiceID.
   */
  reportEnded: (task: string, peer: string, at: number) =>
    `${peer} was not told that task ${task} closed here: the relationship ended at ${localTime(at)}. Its task there closes when ${peer}'s own network records show that end.`,
  /** ACF: CP-ocp-113 (K 3.8): a peer task closed because the relationship with its caller's service ended. */
  relationshipEnded: (task: string) =>
    `Task ${task} is closed: the relationship with its caller's service ended. No answer is needed.`,
  /** ACF: CP-ocp-113 (K 3.8): the holder's cancel notice from the end's sweep, by the end's cause. */
  endedBy: (task: string, peer: string, at: number, cause: "peer" | "copy" | "other") =>
    cause === "peer"
      ? `Task ${task} was cancelled: its caller ${peer} left at ${localTime(at)}.`
      : cause === "copy"
        ? `Task ${task} was closed: this home is a copy of another, or was re-enrolled, and the task belongs to the home that accepted it. Nothing was sent to ${peer}.`
        : `Task ${task} was cancelled: the relationship with its caller ${peer} ended at ${localTime(at)}. ${peer} could not be told from here; its task there closes when its own records show that end.`,
  /**
   * A recipient's turn ended in failure (ISC 517): one notice to each sender with open tasks there, or messages that
   * turn read or left waiting. Tasks stay open.
   */
  failed: (input: {
    readonly recipient: string
    readonly error: string
    readonly tasks: readonly string[]
    readonly messages: readonly string[]
  }) =>
    [
      `A turn of session ${input.recipient} ended with an error: "${input.error}".`,
      ...(input.tasks.length === 0
        ? []
        : input.tasks.length === 1
          ? [
              `Your task ${input.tasks[0]} stays open with it: that session takes it up when it next runs, and you may cancel it or send it elsewhere.`,
            ]
          : [
              `Your tasks ${input.tasks.join(", ")} stay open with it: that session takes them up when it next runs, and you may cancel them or send them elsewhere.`,
            ]),
      ...(input.messages.length === 0
        ? []
        : input.messages.length === 1
          ? [`Your message ${input.messages[0]} reached that turn or is waiting for it.`]
          : [`Your messages ${input.messages.join(", ")} reached that turn or are waiting for it.`]),
    ].join(" "),
}

/** A stored provider error as shown to a model: its status and message on one line, cut to 300 characters. */
export const providerError = (error: { readonly message: string; readonly status?: number }) => {
  const line = `${error.status === undefined ? "" : `${error.status} `}${error.message}`.replace(/\s+/g, " ").trim()
  return line.length > 300 ? `${line.slice(0, 299)}…` : line
}

/** What `session_status` says of a session the provider is troubling (2.7, ISC 517). */
export const trouble = {
  retrying: (attempt: number, at: number, error: string) =>
    `retrying after a provider error (attempt ${attempt}, next try at ${localTime(at)}): "${error}"`,
  failed: (error: string) => `failed: its last turn ended with an error: "${error}"`,
}

/**
 * ACF: CP-ocp-113 (K 3.2-3.6, 6.2, 9; slice 4). What B answers a peer's item, in K's own words: an observation or a
 * refusal's reason and how to revisit. A refusal names who decided in its typed `decidedBy`, never in free text.
 */
export const peer = {
  /** K 6.2: an input from another service, labelled with the receiver's verified view of its sender. */
  label: (input: { kind: LabelKind; from: string; task?: string; at: number; sentAt?: number; server: string }) =>
    `[Interlink ${input.kind} · from ${input.from}${input.task === undefined ? "" : ` · task ${input.task}`} · ${localTime(input.at)}${
      input.sentAt === undefined || input.at - input.sentAt <= 60_000
        ? ""
        : ` · sent ${localTime(input.sentAt)} (${input.server}'s clock)`
    }]`,
  starting: "this service's links to other services are not open yet; nothing was decided",
  stale: (context: string) => `sent under an earlier admission in ${context}; nothing was decided, retry`,
  held: (context: string) => `the relationship in ${context} is on hold here; nothing was decided`,
  busy: "this service's link records are busy; nothing was decided, retry",
  loading: (project: string) => `loading project ${project}; nothing was decided yet, retry`,
  loadsBusy: "this service is loading other projects for remote items; nothing was decided, retry",
  stopping: "the session is being stopped by its user; nothing was decided, retry",
  /** Names the configuration only when the generation check is what failed; any other cause stays in the log. */
  roles: (target: string, configuration: boolean) =>
    configuration
      ? `this service cannot read its agent roles for ${target}: its role configuration is incompatible; nothing was decided, try again later`
      : `this service could not read its agent roles for ${target} right now; nothing was decided, try again later`,
  /** K 3.2 step 3: one wording for a session that does not exist and one this context may not reach. */
  nonexistent: (sessionID: string, context: string) =>
    `No session reachable from ${context} matches ${sessionID}: it does not exist here, or this context may not reach it.`,
  nonexistentRevisit: "Its owner can change what is exposed.",
  notTopLevel: (sessionID: string) =>
    `Session ${sessionID} is a subagent session; only top-level sessions are reached.`,
  off: (sessionID: string) => `Interlink is off in the project of session ${sessionID}.`,
  offRevisit: "Its owner can turn Interlink on there.",
  noAgent: (sessionID: string) => `The agent of session ${sessionID} does not resolve here.`,
  noReturnTool: (sessionID: string) =>
    `Session ${sessionID} cannot use Interlink, so it could not return a task; send a message instead.`,
  profileUnknown: (sessionID: string) => `The profile of session ${sessionID} could not be verified here.`,
  changed: "Its agent or profile changed since you were allowed to contact it.",
  changedRevisit: "Look the session up again, then send again; your own rule decides the new resources.",
  conflicting: (id: string) => `Item ID ${id} is already used here by different content.`,
  conflictingRevisit: "Send it again under a new ID.",
  otherHost: "An item from another host cannot use this host's local context.",
  unsupported: (kind: string) => `This service's build does not accept ${kind} items from other services.`,
  unsupportedRevisit: "Update this service's build, or send what it supports.",
  tooLarge: "The item is over 1 MiB.",
  notParty: (task: string) => `Task ${task} here was not sent by that session.`,
  holderGone: (task: string) => `The session that holds task ${task} was deleted.`,
  revisitNew: "Send a new message or task instead.",
  defaultRevisit: "Retry later, or ask this service's owner.",
  /** K 3.4 step 1, 7-H1: a reservation's non-final answers. */
  preparing: "the new session is being prepared here; nothing is final yet, retry",
  cancelling: "the cancel is being carried out here; its outcome is not known yet, retry",
  waiting: (context: string) => `reserved here, and waiting while the relationship in ${context} is on hold`,
  /** K 3.4 steps 2-4: a remote start refused in B's terms. A project this context may not reach reads as absent. */
  noProject: (target: string, context: string) =>
    `No project reachable from ${context} matches "${target}": it does not exist here, or this context may not reach it.`,
  manyProjects: (target: string) => `"${target}" matches more than one project here.`,
  manyProjectsRevisit: "Name the project by its ID.",
  ownership: (target: string) =>
    `The directory of project "${target}" does not belong to it now; no session was created.`,
  projectOff: (project: string) => `Interlink is off in project ${project}, so no session is started there.`,
  agentMissing: (agent: string, project: string) =>
    `No agent "${agent}" is offered for new sessions in project ${project}.`,
  catalogUnknown: (agent: string) => `The model profiles of agent "${agent}" could not be verified here.`,
  rawModel: (agent: string, aliases: readonly string[]) =>
    `Agent "${agent}" has model profiles (${aliases.join(", ")}); a start names one with model_profile, not model.`,
  unprofiled: (agent: string) => `Agent "${agent}" has no model profiles; model_profile does not apply.`,
  /** K 3.4 step 4 (F3 M7): the typed refusal of a start that names no profile for a profiled agent. */
  aliasRequired: (agent: string, project: string, server: string, alias: string, aliases: readonly string[]) => {
    const others = aliases.filter((item) => item !== alias)
    return `Agent ${agent} in project ${project} has model profiles, so a start must name one. The one ${server} would select is \`${alias}\`${
      others.length === 0 ? "" : `; it also offers ${others.map((item) => `\`${item}\``).join(", ")}`
    }.`
  },
  aliasUnknown: (agent: string, alias: string, aliases: readonly string[]) =>
    `Agent ${agent} here has no model profile \`${alias}\`; its profiles are ${aliases.map((item) => `\`${item}\``).join(", ")}.`,
  aliasRevisit: (alias: string) =>
    `Start it again with \`model_profile: ${alias}\` (or another profile it offers), which your \`interlink\` rule must allow.`,
  unavailableModel: (model: string) => `Model ${model} is not available in that project here.`,
  noReturnToolAgent: (agent: string) =>
    `Agent ${agent} cannot use Interlink in a new session here, so it could not return a task.`,
  /** K 3.5 and 3.7 at A: a return, notice or citing message about one of this service's own items. */
  callerGone: (item: string, server: string) => `The session that sent ${item} was deleted on ${server}.`,
  olderLifetime: (item: string, context: string) =>
    `${item} belongs to an earlier relationship in ${context}, which has ended here.`,
  /** K 5.3's labels: where a return or notice falls in its task's history. */
  history: {
    earlier: "(about an earlier state of this task)",
    "earlier-since-returned": "(about an earlier state of this task; it has since returned)",
    "after-close": (state: string, at: number | undefined) =>
      `(arrived after the task was closed: ${state}${at === undefined ? "" : ` ${localTime(at)}`})`,
    conflict: "(this conflicts with what this service recorded for the task; both are kept)",
  },
  /** K 3.7: a notice's text, in A's words, from its typed body. */
  closed: (task: string, server: string, state: string, reason?: string) =>
    `Task ${task} was ${state} on ${server}${reason === undefined ? "" : ` (${reason})`}.`,
  turnFailed: (item: string, server: string, error: string | null) =>
    `The turn on ${server} that held ${item} failed${error === null ? "" : `: "${error}"`}.`,
  undelivered: (message: string, server: string, why: string) => `Message ${message} to ${server} ${why}.`,
  /** K 3.7: what A records on its message row for each typed cause. */
  messageLost: {
    "recipient-deleted": "was lost: its recipient was deleted",
    "input-missing": "was lost: its stored input was missing",
    "input-conflict": "was lost: another input used its ID",
    other: "was not delivered",
    "turn-failed": "reached a turn that failed",
  },
  /** CP-ocp-113 2.11: the project catalog has no 1a caller (a start names its agent; its refusal lists profiles). */
  catalogNot: "This build does not list its projects to other services.",
  catalogRevisit: "Start a session by naming its project and agent; a refusal names the agent's profiles.",
  /**
   * K 4.2: an item's outcome after the tool result, in its sender's session (a holder's, for a return or notice). D4:
   * what was observed, never a guess at why.
   */
  outcome: {
    delivered: (id: string, peer: string, at: number, sent: number) =>
      `Interlink ${id} was delivered to ${peer} at ${localTime(at)}, ${Math.max(1, Math.round((at - sent) / 60_000))} minutes after it was sent.`,
    beforeSent: (id: string) => `Interlink ${id} was cancelled before it was sent; nothing reached the other service.`,
    refused: (row: { readonly id: string; readonly kind: string }, peer: string, decision: FinalDecision) => {
      switch (decision.type) {
        case "refused":
          return `Interlink ${row.kind} ${row.id} was refused by ${peer}: ${decision.reason} Who decided: ${decision.decidedBy.serviceID === "" ? peer : `${peer}'s ${decision.decidedBy.component}`}. To revisit: ${decision.revisit}`
        case "tombstone":
          return `Interlink ${row.kind} ${row.id} was not admitted by ${peer}: it was cancelled before it arrived there.`
        case "closed-before-input":
          return `${peer} created session ${decision.result.sessionID} for ${row.id}, but the task was ${decision.result.taskState.state} there before its first prompt reached the session. The prompt did not run, and the session will not return to this task. To try again, start a new session.`
        case "closed-input-unconfirmed":
          return `${peer} created session ${decision.result.sessionID} for ${row.id} and closed it (${decision.result.taskState.state}); whether its first prompt reached the session is not known there. The session will not return to this task.`
        default:
          return `Interlink ${row.kind} ${row.id} was accepted by ${peer}.`
      }
    },
    /** Expiry; `restart` when the period ended before this service started (S81). */
    expired: (
      row: {
        readonly id: string
        readonly kind: string
        readonly task: string | null
        readonly expires_at: number
        readonly first_sent_at: number | null
        readonly admission: string | null
      },
      peer: string,
      exposed: boolean,
      at: number,
      last?: string,
      restart?: { readonly startedAt: number },
    ) => {
      if (row.kind === "return" || row.kind === "notice")
        return `Your ${row.kind} for task ${row.task} to ${peer} was not delivered by ${localTime(row.expires_at)}; it stopped trying. When ${peer} next answers, it can ask this service what became of the task.`
      const item = `Interlink ${row.kind} ${row.id}`
      const sent =
        row.first_sent_at === null
          ? ""
          : ` It was sent to ${peer} at ${localTime(row.first_sent_at)} and no answer came back.`
      if (restart !== undefined)
        return exposed
          ? `${item} was not retried: its retry period ended at ${localTime(row.expires_at)}, before this service started at ${localTime(restart.startedAt)}. Its earlier delivery is unknown.${sent} If it arrived, its outcome can still reach you while the relationship lasts. To stop it running if it arrived, cancel it.`
          : `${item} was not delivered: its retry period ended at ${localTime(row.expires_at)}, before this service started at ${localTime(restart.startedAt)}, so it was not sent again.`
      if (!exposed)
        return `${item} was not delivered: ${peer} did not take it before ${localTime(row.expires_at)}${last === undefined ? "" : ` (last: ${last})`}. It will not be sent. Send it again when ${peer} is back.`
      const why = last === undefined ? "" : ` (${last})`
      if (row.admission === "reserved")
        return `${item}: ${peer} reserved it and had not finished preparing it by ${localTime(Math.min(at, row.expires_at))}${why}. It may still start there. Its outcome can still reach you, or be checked when ${peer} next answers. To stop it, cancel it.`
      return `${item}: delivery unknown${why}.${sent} Retrying stopped at ${localTime(row.expires_at)}. If it arrived, its outcome can still reach you while the relationship lasts. To stop it running if it arrived, cancel it.`
    },
    cancelled: (task: string, peer: string, outcome: CancelResult) => {
      const fate = (input: CancelInputFate) =>
        ({
          "withdrawn-before-read": "its input was withdrawn before it was read",
          "notice-stored": "a notice was stored for its holder",
          "first-input-may-still-be-delivered": "its first input may still be delivered",
          "notice-still-owed": "its holder's notice is still owed",
          "withdrawal-still-owed": "its input's withdrawal is still owed",
          "not-delivered": "its input was not delivered",
        })[input.kind]
      const what =
        outcome.kind === "cancelled"
          ? `cancelled at your request; ${fate(outcome.input)}`
          : outcome.kind === "closed-before-session-created"
            ? "closed before its session was created"
            : outcome.kind === "already-closed"
              ? `it was already ${outcome.state.state}`
              : outcome.kind === "never-admitted"
                ? "it was never admitted there"
                : outcome.kind === "tombstoned"
                  ? "it never arrived there, and it will be refused if it does"
                  : "the message was already delivered and cannot be recalled"
      return `Cancel of ${task} at ${peer}: ${what}.`
    },
    dependentEnded: (id: string, task: string) =>
      `Interlink message ${id} citing task ${task} was not sent: task ${task} was not delivered.`,
    /**
     * K 3.8's sweep at A: an item, or an open task's view, ended with its relationship. `exposed`: it may have reached
     * the peer. The cause is the end's own (`peer`: the peer left).
     */
    ended: (
      row: { readonly id: string; readonly kind: string; readonly task: string | null },
      peer: string,
      at: number,
      exposed: boolean,
      cause: "peer" | "other",
    ) => {
      const why =
        cause === "peer"
          ? `${peer} left at ${localTime(at)}`
          : `the relationship with ${peer} ended at ${localTime(at)}`
      if (row.kind === "return" || row.kind === "notice")
        return `Your ${row.kind} for task ${row.task} to ${peer} was not delivered: ${why}. It will not be sent.`
      const item = `Interlink ${row.kind} ${row.id}`
      if (row.kind === "task" || row.kind === "start")
        return `${item} is closed here: ${why}. It is not sent again, and its return cannot reach you.${exposed ? ` It may still have run there.` : ""}`
      return exposed
        ? `${item} may have reached ${peer}; whether it did is not known here. ${why[0]!.toUpperCase()}${why.slice(1)}, and it will not be sent again.`
        : `${item} was not delivered: ${why}. It will not be sent.`
    },
    /** A copy's inherited work, ended by the copy rule (K 3.8): one notice per local session, nothing sent. */
    copied: (ids: readonly string[]) =>
      `This home is a copy of another, or was re-enrolled: the cross-service work it inherited belongs to the home that made it, so it was closed here and nothing was sent (${ids.join(", ")}).`,
  },
  /** What held an expiring item back (RK8, K-FI-NH10): named, never guessed at. */
  heldNote: (peer: string, since: number) => `the relationship with ${peer} has been on hold since ${localTime(since)}`,
  linksOffNote: (cause?: string) =>
    `this service's links to other services are off${cause === undefined ? "" : `: ${cause}`}`,
  /**
   * K 4.4: one notice per caller session for a reconcile page's findings, from B's own account at its time. A
   * finding of `no record` changes nothing here and says how to foreclose the task.
   */
  reconciled: (peer: string, at: number, lines: readonly string[]) =>
    [`Reconciled with ${peer} (it answered at ${localTime(at)}).`, ...lines].join("\n"),
  reconcile: {
    running: (task: string) => `Task ${task} is still running there.`,
    reserved: (task: string) => `Task ${task} is being prepared there.`,
    returnNotDelivered: (task: string, peer: string, at: number) =>
      `Task ${task} returned at ${localTime(at)}, but its return was not delivered. To read it, run \`session_status task:${task} return\`, which asks ${peer} for its text.`,
    returnUnrecorded: (task: string, at: number) =>
      `Task ${task} returned at ${localTime(at)}; its return was delivered, but this service holds no record of it.`,
    closed: (task: string, state: string, at: number | undefined) =>
      `Task ${task} was ${state} there${at === undefined ? "" : ` at ${localTime(at)}`}.`,
    notAdmitted: (task: string) => `Task ${task} was not admitted there.`,
    beforeInput: (task: string) => `Task ${task}'s session was closed there before its first prompt reached it.`,
    noRecord: (task: string, peer: string, at: number) =>
      `${peer} had no record of task ${task} at ${localTime(at)}. If an earlier attempt is still arriving, it may yet be accepted. To make sure it never runs, cancel it: ${peer} will then refuse it if it arrives.`,
    noRecordConflict: (task: string, peer: string, at: number) =>
      `${peer} had no record of task ${task} at ${localTime(at)}, though it had accepted it earlier. Nothing was changed here.`,
  },
  /**
   * K 4.2 item 1: the tool's result for an item written to the outbox, from its first attempt's observation, or from
   * the row alone when no attempt was made (no link, a scope not yet verified, a held relationship). D4: what was
   * observed, never a guess at why; a deferred or blocked result names who said so.
   */
  sent: (
    row: {
      readonly id: string
      readonly kind: string
      readonly expires_at: number
      readonly first_sent_at: number | null
      readonly last_attempt_at: number | null
    },
    peer: string,
    observation?: { readonly type: string; readonly observation?: string; readonly retryAfter?: string },
  ) => {
    const item = `${row.kind} ${row.id}`
    const until = localTime(row.expires_at)
    const withdraw =
      row.kind === "task" || row.kind === "start" ? ` To withdraw it: \`interlink cancel: ${row.id}\`.` : ""
    const notice = " You will get a notice when it is delivered or when it expires."
    switch (observation?.type) {
      case "decided":
        return `Delivered ${item} to ${peer}. This confirms the input was accepted, not that it was read.`
      case "unknown":
        return `Not confirmed: ${item} was sent to ${peer} at ${localTime(row.last_attempt_at ?? row.first_sent_at ?? 0)}, but no answer came back. It may have arrived. Retrying with the same ID until ${until}; this cannot create a duplicate.${withdraw}`
      case "reserved":
        return `Reserved: ${peer} holds ${item} and has not finished preparing it. Asking again with the same ID until ${until}.${notice}${withdraw}`
      case "deferred":
        return `Not delivered yet: ${peer} deferred ${item} (${observation.observation}). Retrying until ${until}.${notice}${withdraw}`
      case "blocked":
        return `Not delivered yet: ${item} cannot reach ${peer} now (${observation.observation}). Retrying until ${until}.${notice}${withdraw}`
      case "notSent":
        return `Not delivered yet: ${peer} has not answered since ${localTime(row.last_attempt_at ?? row.first_sent_at ?? 0)}. Retrying ${item} until ${until}.${notice}${withdraw}`
      case "ended":
        return `Not delivered: the relationship with ${peer} has ended, so ${item} will not be sent.`
      default:
        return `Recorded ${item} for ${peer}; it will be sent while the link to ${peer} is available, until ${until}.${notice}${withdraw}`
    }
  },
  /** A cancel of an outbox task answered here (K 3.6 at A). */
  withdrawn: {
    beforeSent: (task: string) => `Cancelled ${task} before it was sent; nothing reached the other service.`,
    cancelling: (task: string) =>
      `Cancelling ${task}: an attempt to send it is in progress; you will get a notice of what became of it.`,
    requested: (task: string, peer: string) =>
      `Asked ${peer} to cancel ${task}. You will get a notice of what became of it.`,
    closed: (task: string, state: string) => `Task ${task} is already ${state}; nothing was sent.`,
  },
}

export const receipt = {
  accepted: (kind: string, id: string, recipient: string) =>
    `Accepted ${kind} ${id} for ${recipient}. This confirms the input was accepted, not that it was read.`,
  /** The admission woke a recipient that had no running execution (CP-ocp-103 §2.5). */
  started: "The recipient was idle; this woke it.",
  /** The recipient is running but waiting to retry its provider (ISC 517). */
  retrying: (attempt: number, at: number, error: string) =>
    `The recipient is retrying after a provider error (attempt ${attempt}, next try at ${localTime(at)}): "${error}".`,
  closed: (task: string) => `It closed task ${task}.`,
  asMessage: (task: string) => `Task ${task} was already closed, so this was delivered as a message citing it.`,
  cancelled: (task: string) => `Task ${task} is cancelled.`,
  alreadyClosed: (task: string, state: string) => `Task ${task} is already ${state}; nothing was changed.`,
}
