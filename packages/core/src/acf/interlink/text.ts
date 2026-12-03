export * as InterlinkText from "./text.js"

// Model-facing text for native Interlink (CP-ocp-103 §2.2). It defines the system and does not coach, and names no
// configuration-specific tool or role. Reviewed under CP-ocp-105 D1 (v0.10.22).

import type {
  CancelInputFate,
  CancelResult,
  FinalDecision,
  SessionActivity,
  SessionDescriptor,
} from "./network/contract.js"
import type { InterlinkPeerScope } from "./peer/scope.js"
import type { InterlinkPeerTables } from "./peer/tables.js"

/** ACF: CP-ocp-113: an outbox row, as `session_status` words it. */
type PeerOutRow = typeof InterlinkPeerTables.OutboxTable.$inferSelect

/** ACF: CP-ocp-113 (K 4.2): an outbox item's delivery, in words. */
const delivered = (row: PeerOutRow) => {
  switch (row.delivery) {
    case "owed":
      return `not delivered yet; retrying until ${localTime(row.expires_at)}`
    case "uncertain":
      return `delivery unknown (it may have arrived); retrying until ${localTime(row.expires_at)}`
    case "accepted":
      return "accepted there"
    case "refused":
      return "refused there"
    case "expired":
      return "not retried: its period ended"
    case "withdrawn":
      return "withdrawn"
    case "ended":
      return "its relationship ended"
    default:
      return row.delivery
  }
}

/** ACF: CP-ocp-113 (K 8.1): a remote session's activity as its service reports it, "waiting for its user" included. */
const activityOf = (activity: SessionActivity | undefined) => {
  if (activity === undefined) return "state not reported"
  switch (activity.state) {
    case "running":
      return `running${
        activity.retrying === null
          ? ""
          : ` · retrying after a provider error (attempt ${activity.retrying.attempt}, next try at ${localTime(Date.parse(activity.retrying.at))})`
      }${
        activity.waitingForUser === null
          ? ""
          : ` · waiting for its user (${activity.waitingForUser.asks} ask${activity.waitingForUser.asks === 1 ? "" : "s"}${
              activity.waitingForUser.since === null
                ? ""
                : ` since ${localTime(Date.parse(activity.waitingForUser.since))}`
            })`
      }`
    case "idle":
      return activity.inputUnread ? "idle · input not yet read" : "idle"
    case "stopped":
      return "stopped"
    case "failed":
      return `failed${activity.error === null ? "" : `: ${activity.error}`}`
  }
}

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
  'A "task" to a session asks that session for work and an answer. The call returns at once with the task\'s ID; it never waits for the work. The recipient may do it, delegate it or decline it, and answers with a "return" citing the task.',
  'Every task you hold is answered with kind "return": your final text is not delivered to an Interlink caller. The first return closes the task.',
  'A "message" (the default kind) sends text without asking for work. A message citing a task goes to that task\'s other party.',
  'To withdraw a task you sent, give its ID as "cancel".',
  'A send to an idle recipient wakes it; "delivery" says how a send reaches a busy one.',
  "session_status shows the sessions you may contact and your open tasks.",
].join("\n")

/** The description with the agents the caller is not denied: the agents a new session may run (§2.2). */
export const withCatalog = (
  entries: ReadonlyArray<{ readonly id: string; readonly description?: string; readonly profiles: readonly string[] }>,
  // ACF: CP-ocp-113 (C-1): the remote paragraph on a home whose enrolment fact is present; otherwise today's text.
  remote = false,
) => {
  const base = remote ? [description, "", remoteParagraph].join("\n") : description
  return entries.length === 0
    ? base
    : [
        base,
        "",
        "Agents you may contact or start a session with:",
        ...entries.map(
          (entry) =>
            `- ${entry.id}${entry.profiles.length === 0 ? "" : ` (profiles: ${entry.profiles.join(", ")})`}${entry.description ? `: ${entry.description}` : ""}`,
        ),
      ].join("\n")
}

/**
 * ACF: CP-ocp-113 (CP 5.1): the remote paragraph, on a home whose enrolment fact is present (C-1). Its final wording
 * passes the prompt landing gate (§9 gate 3).
 */
export const remoteParagraph =
  'On a service joined to other services on this computer, give "service" to reach a session there, or give the reference shown in its labels as "sessionID". An item to another service is kept and retried until that service decides it or its time runs out (1 hour; 24 hours for a return). The result says whether it was accepted, is still waiting, or may have arrived; you are told the outcome later. Answer a remote task with a "return" citing the task, as for a local one. A cancel withdraws a task its session has not read yet; if the session has read it, the task is closed there and its session is told, but a turn already running is not interrupted.'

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
  /** ACF: CP-ocp-113 (CP 5.1): only on a home whose enrolment fact is present (C-1). */
  service:
    'The recipient\'s service, when it is not this one: its label (for example "laptop:daily") or ID. Omit it for a session on this service.',
  /** CP-ocp-121 §14.5: registered only where `interlink.user_tasks` is on; `prompt` keeps its text either way. */
  user: "With `kind: task` and no `sessionID`, true sends a User Task: for a decision that is the user's or input your work needs from the user, not for updates. It is listed across this service by its subject, `description` or else `prompt`'s first non-blank line, and stays open across restarts until the user answers it or you cancel it. `prompt` can link to material the user can access later, such as an interactive review page you build that records their input for you to read. Opening the task takes the user to this call, which carries `prompt`, your full explanation, word for word, **so your reply need not repeat it**.",
  /** CP-ocp-123 4.13: registered with `user`, after it. */
  async:
    "With `user: true`: omitted or true, the call returns at once with the task's ID, and the user can answer later in their own words, with any attachments; the answer is delivered automatically as the user's message in this session, marked as the task's answer. False makes the call wait for the user's answer on a form and return it as this call's result; while it waits, your next step and messages to this session wait. Waiting suits a next step that needs the answer. A wait that ends without an answer doesn't close the task.",
  /** CP-ocp-123 4.13: registered with `user`, after `async`. */
  questions:
    'With `user: true` and `async: false`, optional: questions the user answers on the form by choosing among `options` (`multiple: true` allows several) or by typing their own answer in the field the form adds; the result names each question and what was chosen or typed. Without them, the form takes one typed answer. If you recommend an option, list it first and end its label with "(Recommended)".',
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
  /** `active`'s cue when its bounded read may have left contactable sessions unshown (K's own is `listPartial`). */
  olderMayExist:
    "Older contactable sessions may exist: use an exact session ID (a session search tool, where one is installed, can find it).",
  /**
   * ACF: CP-ocp-113 (CP 5.1): on a home whose enrolment fact is present (C-1). Their final wording passes the prompt
   * landing gate (§9 gate 3).
   */
  remote: {
    peers:
      '"peers": items to and from other services that are not final, open relationships, whether this service\'s links to them are on, and whether a retirement has finished here.',
    mode: 'One of "session", "active", "task", "report" or "peers". Omit for your own view.',
    service: "The service of the sessions asked about, when it is not this one. Omit it for this service.",
    return: 'With mode "task", also show the text of a return that expired before it reached you.',
  },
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
  profileUnknown: (sessionID: string, reason: string, model?: string) =>
    reason === "catalog-unavailable"
      ? `The model profile of ${sessionID} cannot be verified: its project's plugins or configuration have not loaded completely (catalog-unavailable). Try again shortly, or check that project's configuration.`
      : reason === "selection-unavailable"
        ? `${sessionID} has no model selected, so contact rules that name a model can't be checked; try again once a model is selected in that session.`
        : reason === "ambiguous"
          ? `${sessionID}'s model${model === undefined ? "" : ` \`${model}\``} is named by more than one profile of its agent, so contact rules that name a profile can't be checked; remove the duplicate from that agent's model_profiles, or select a model with one profile.`
          : `The model profile of ${sessionID} is not known (${reason}), so profile-qualified contact is refused.`,
  /** The native denial of a contact whose model none of the agent's profiles names (CP-ocp-103 P-2). */
  modelDenied: (sessionID: string, model: string) =>
    `Permission denied: you may not contact ${sessionID}: your \`interlink\` rules don't allow its model \`${model}\`.`,
  changed: "The target's agent or profile changed while waiting for your answer; send again.",
  contactChanged: "The target's agent, model or profile changed while waiting for your answer; send again.",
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
  cancelAlone: (fields: readonly string[]) =>
    `Fields not valid for a cancel: ${fields.join(", ")}. Give cancel, and optionally prompt as a reason.`,
  callerDeleted: (task: string) => `The caller of task ${task} no longer exists; the return was not delivered.`,
  /** ACF: CP-ocp-113 (K 3.4 step 8, 3.5, 2.8.3 item 7): a return on a peer task that wrote nothing, and why. */
  remoteReturn: (
    task: string,
    why: "ended" | "not-accepted" | "start-pending" | "earlier-close" | "not-ready" | "too-large" | "busy",
    what: "return" | "message" = "return",
  ) =>
    ({
      ended: `Your ${what} about task ${task} cannot be delivered: the relationship with its caller's service ended. Nothing was sent.`,
      "not-accepted": `Task ${task}'s start was not accepted here: its first prompt never reached this session before the task was closed. Nothing can be sent to its caller about that task; send a new message instead.`,
      "start-pending": `Your ${what} about task ${task} cannot be recorded yet: this session's start is still being recorded on this service. Send it again in a moment.`,
      "earlier-close": `Task ${task}'s earlier close is still being recorded on this service, so your ${what} cannot be sent yet. Nothing was sent. Send it again in a moment.`,
      "not-ready": `Your ${what} about task ${task} cannot be recorded yet: this service's links to other services are not ready. Nothing was sent. Send it again in a moment.`,
      "too-large": `Your ${what} about task ${task} is too large to send to another service. Nothing was sent; shorten it and send it again.`,
      // ACF: CP-ocp-113 (slice 8): N's shared registry guard stayed busy past the waits; the links are up.
      busy: `Your ${what} about task ${task} cannot be recorded yet: the shared Interlink store on this computer is busy. Nothing was sent. Send it again in a moment.`,
    })[why],
  /** ACF: CP-ocp-113 (K 3.1 step 7, 3.3): a caller's message citing its own remote task that wrote nothing, and why. */
  remoteCitation: (task: string, why: "ended" | "older-lifetime" | "links-off" | "busy" | "too-large" | "no-port") =>
    ({
      ended: `Your message about task ${task} cannot be delivered: the relationship with its service ended. Nothing was sent.`,
      "older-lifetime": `Your message about task ${task} cannot be delivered: that task belongs to an earlier relationship with its service, which has ended. Nothing was sent.`,
      "links-off": `This service's links to other services are off, so your message about task ${task} was not recorded. Nothing was sent.`,
      busy: `Your message about task ${task} cannot be recorded yet: the shared Interlink store on this computer is busy. Nothing was sent. Send it again in a moment.`,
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
  // CP-ocp-121 §4.3: User Tasks.
  userKind: 'A User Task is a task: send kind "task" with "user": true. The user cannot be sent messages or returns.',
  userFields: (fields: readonly string[]) =>
    `Fields not valid for a User Task: ${fields.join(", ")}. A User Task goes to the user, not to a session.`,
  userDenied: "Permission denied: you may not send User Tasks.",
  /** The message the task would point at no longer exists (an undo committed while the call ran). */
  userGone: "The message this User Task would point at no longer exists, so nothing was sent.",
  // CP-ocp-123 4.13.
  asyncQuestions:
    "`questions` belong to a User Task with `async: false`; a User Task that doesn't wait is answered in the user's own words, so put any options in `prompt`.",
  userOnly: (fields: readonly string[]) =>
    `Fields that belong to a User Task (\`user: true\`): ${fields.join(", ")}. A send to a session returns at once and takes neither.`,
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
 * A User Task subject on one line (CP-ocp-121 §4.5, §4.6): whitespace runs collapsed to single spaces, then quoted as
 * JSON, so its own quotes are escaped.
 */
export const quoted = (subject: string) => JSON.stringify(subject.replace(/\s+/g, " ").trim())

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

/**
 * CP-ocp-123 4.13: the harness's tag in front of a user message that answers a User Task, rendered in each request from
 * the link stored on that message (4.5), in the bracketed form of Interlink's own deliveries. It names the task and its
 * subject only: what the answer says is the user's.
 */
export const answerTag = (task: string, subject: string) => `[Answer to User Task · ${task} · ${quoted(subject)}]`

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
  /** ACF: CP-ocp-113 (C29; CP 5.1): K's input guard's refusals of a malformed selector or a switched-off project. */
  guard: {
    service: (status: boolean) =>
      `\`service\` must name a service, such as \`laptop:daily\`. Nothing was ${status ? "read" : "sent"}.`,
    return: "`return` must be true or false. Nothing was read.",
    reference: (value: string, status: boolean) =>
      `${value} is not an Interlink reference; one looks like interlink://srv_…/session/ses_…?local=host_…. Nothing was ${status ? "read" : "sent"}.`,
    off: (status: boolean) =>
      status
        ? "Interlink is off in this project, so `service`, `return` and `interlink://` references cannot be used here. Nothing was read."
        : "Interlink is off in this project, so `service` and `interlink://` references cannot be used here. Nothing was sent.",
  },
  /**
   * ACF: CP-ocp-113 (CP 2.15, 5.1, 8.10 C-1): a call carrying `service`, `return` or a peer reference while K is not
   * `linked`, refused before anything is counted or written, with the state's own text and the plain local
   * instruction (§7 row y).
   */
  unready: (state: InterlinkPeerScope.LinkState, status: boolean) => {
    const nothing = status ? "Nothing was read." : "Nothing was sent."
    const local = status
      ? "To read a session on this service, call again without `service` or `return`."
      : "To reach a session on this service, call again without `service`."
    switch (state.type) {
      case "not-joined":
        return status
          ? `This service is not joined to other services, so \`service\`, \`return\` and \`interlink://\` references cannot be used here. ${nothing} ${local}`
          : `This service is not joined to other services, so \`service\` and \`interlink://\` references cannot be used here. ${nothing} To reach a session on this service, call again without \`service\`, naming the session by its own ID.`
      case "starting":
        return `This service's links to other services are still starting (since ${localTime(state.since)}). ${nothing} Try again shortly. ${local}`
      case "failed":
        return `This service's links to other services did not start: ${state.cause}. ${nothing} Restarting this service tries again. ${local}`
      case "links-off":
        return `This service's links to other services are off since ${localTime(state.since)}${state.cause === "" ? "" : `: ${state.cause}`}. ${nothing} ${local}`
      case "retired":
        return `This service has left its links to other services (retired at ${localTime(state.at)}). ${nothing} ${local}`
    }
  },
  /** ACF: CP-ocp-113 (K 3.1 step 2; the lead's decision on revision 8.5): what a call's `service` names. */
  address: {
    noService: (label: string) =>
      `No service named "${label}" is known here. Nothing was sent. Run session_status with mode "peers" to see the services this one works with, or name the service by its reference (interlink://…). A colon inside a name is written %3A.`,
    manyServices: (label: string, references: readonly string[]) =>
      `"${label}" names ${references.length} services here: ${references.join(", ")}. Nothing was sent; name one by its reference.`,
    notService: (value: string) => `${value} names a host, not a service. Nothing was sent.`,
    notSession: (value: string) =>
      `${value} is not a session ID. Nothing was sent; name the session by its ID with \`service\`, or by its reference as sessionID.`,
    conflict: "The reference in sessionID names a different service from `service`. Nothing was sent.",
    otherContext: (context: string) => `This service shares no context ${context} with that service. Nothing was sent.`,
    taskRouted:
      "A return, or a message citing a task, goes to that task's other party, wherever it is; leave out `service`. Nothing was sent.",
    returnOutsideTask: '`return` applies only to mode "task". Nothing was read.',
    taskByID:
      "A task is named by its own ID, wherever its other party is; leave out `service` and references. Nothing was read.",
    serviceMode: '`service` applies to modes "session" and "active". Nothing was read.',
    noRemoteTask: (id: string) => `No task ${id} was sent to another service from this session. Nothing was read.`,
    cancelRemote: "A cancel names your task by its own ID; leave out `service` and references. Nothing was cancelled.",
    /** The lead's decision: a label-addressed call says what the label resolved to. */
    addressed: (label: string, reference: string) => `${label} is ${reference}.`,
  },
  /** ACF: CP-ocp-113 (K 3.1 step 4): the target's descriptor for the sender's rule. */
  lookup: {
    noSession: (sessionID: string, peer: string) =>
      `No session ${sessionID} on ${peer} is one this service may reach: it does not exist there, or ${peer} does not let this service reach it. Nothing was sent.`,
    refused: (peer: string, reason: string, revisit: string) =>
      `${peer} would not look the session up: ${reason} ${revisit} Nothing was sent.`,
    unanswered: (peer: string, observation?: string) =>
      `Cannot check your \`interlink\` rule for this session: ${peer} did not answer${observation === undefined || observation === "" ? "" : ` (${observation})`}, and this session is not known here. Nothing was sent. Send it again when ${peer} answers.`,
    noAgent: (sessionID: string, peer: string) =>
      `Session ${sessionID} on ${peer} runs no agent this service can check your \`interlink\` rule against. Nothing was sent.`,
  },
  /** ACF: CP-ocp-113 (K 3.1 step 7): a new reach the outbox could not write. */
  reach: (
    why: "ended" | "older-lifetime" | "links-off" | "busy" | "too-large" | "no-port",
    state?: InterlinkPeerScope.LinkState,
  ) => {
    switch (why) {
      case "ended":
      case "older-lifetime":
        return "This service's relationship with that service has ended here, so nothing new can be sent to it. Nothing was sent."
      case "links-off":
        return `This service's links to other services went off while this request was waiting${
          state?.type === "links-off"
            ? ` (since ${localTime(state.since)})${state.cause === "" ? "" : `: ${state.cause}`}`
            : ""
        }. Nothing was sent.`
      case "busy":
        return "The shared Interlink store on this computer is busy. Nothing was sent. Send it again in a moment."
      case "too-large":
        return "This item is over 1 MiB once framed for another service. Nothing was sent; shorten it and send it again."
      case "no-port":
        return "This service is not joined to other services now. Nothing was sent."
    }
  },
  /** ACF: CP-ocp-113 (CP 2.11, 2.12, 2.16; K 8.1; slice 7 (b)): `session_status`'s remote lines. */
  status: {
    links: (state: InterlinkPeerScope.LinkState | undefined) => {
      if (state === undefined) return "Links to other services: on."
      switch (state.type) {
        case "not-joined":
          return "Links to other services: this service is not joined to other services."
        case "starting":
          return `Links to other services: starting (since ${localTime(state.since)}).`
        case "failed":
          return `Links to other services: did not start: ${state.cause}. Restarting this service tries again.`
        case "links-off":
          return `Links to other services: off since ${localTime(state.since)}${state.cause === "" ? "" : `: ${state.cause}`}.`
        case "retired":
          return `Links to other services: this service left them (retired at ${localTime(state.at)}).`
      }
    },
    /** CP 2.8 (K 2.8.2a): N's disable-startup diagnostic, labelled as the link's, in place of the generic cause. */
    disabled: (since: number | undefined, diagnostic: string) =>
      `Links to other services: off${since === undefined ? "" : ` since ${localTime(since)}`} · the link's diagnostic: ${diagnostic}.`,
    /** Revision 8.4's summary line, in the own view and `peers`. */
    unverified: (count: number, since: number) =>
      `${count} relationship${count === 1 ? "" : "s"} could not be verified since ${localTime(since)} (see session_status peers).`,
    party: (session: string | null, peer: string) => `${session ?? "a session"} on ${peer}`,
    sentTitle: (total: number, shown: number) =>
      `Open tasks you sent to other services: ${total}${shown < total ? ` (newest ${shown} shown)` : ""}`,
    sent: (row: PeerOutRow, peer: string) =>
      `- ${row.kind === "start" ? "start" : "task"} ${row.id} to ${row.peer_session ?? "a new session"} on ${peer} · opened ${localTime(row.time_created)} · ${delivered(row)}`,
    notAnswered: (sessionID: string, peer: string, why: string) =>
      `${sessionID} on ${peer}: not answered (${why}). Nothing was read.`,
    noSession: (sessionID: string, peer: string) =>
      `${sessionID} on ${peer}: no session there that this service may see.`,
    session: (descriptor: SessionDescriptor, activity: SessionActivity | undefined, peer: string) =>
      `${descriptor.agentID ?? "unknown agent"}${descriptor.profileAlias === null ? "" : `#${descriptor.profileAlias}`}@${descriptor.projectLabel ?? descriptor.projectID}:${descriptor.sessionID} on ${peer}, as ${peer} reports it · ${activityOf(activity)}`,
    between: (count: number, complete: boolean) =>
      `Open tasks between it and this service: ${count}${complete ? "" : " (not all listed)"}`,
    task: (task: { id: string; callerSessionID: string; holderSessionID: string; state: { state: string } }) =>
      `- task ${task.id} · ${task.state.state} · from ${task.callerSessionID} to ${task.holderSessionID}`,
    listNotAnswered: (peer: string, why: string) => `${peer} did not list its sessions (${why}). Nothing was read.`,
    listTitle: (peer: string, count: number) =>
      `Sessions on ${peer} this service may contact, as it reports them: ${count}`,
    listMore: "More sessions exist there; name one by its ID with `service`.",
    /** A `partial` list (slice 8): native's cue without its session-search tail, which cannot reach another service. */
    listPartial: "Older contactable sessions may exist there: name one by its exact ID with `service`.",
    notParty: (id: string) => `Task ${id}: not visible; only its two parties may read it.`,
    record: (row: PeerOutRow, peer: string) => [
      `Task ${row.id}${row.kind === "start" ? " (a new session)" : ""}, sent to ${row.peer_session ?? "a new session"} on ${peer}: ${row.task_state ?? "open"}${row.task_reason === null ? "" : ` (${row.task_reason})`}`,
      `Delivery: ${delivered(row)}${row.admission === null ? "" : ` · admission ${row.admission}`}`,
      `Opened ${localTime(row.time_created)}${row.time_closed === null ? "" : ` · closed ${localTime(row.time_closed)} (${peer}'s clock)`} · follow-ups ${row.followups ?? 0}`,
    ],
    textGone: "original text no longer held here",
    returnNotAnswered: (peer: string, why: string) => `${peer} did not send the return's text (${why}).`,
    returnText: (type: string, code?: string) =>
      type === "not-returned"
        ? "No return was made there."
        : type === "not-requested"
          ? "The return's text was not asked for."
          : `The return's text is not available there${code === undefined ? "" : ` (${code})`}.`,
    reportRemote: (rows: readonly { readonly state: string; readonly count: number }[]) =>
      `Tasks sent to other services, counted apart from local ones (their states as their holders reported them): ${rows.map((row) => `${row.state} ${row.count}`).join(", ")}`,
    notStored: (readiness: string, failed?: { readonly step: string; readonly cause: string }) =>
      failed !== undefined
        ? `Cross-service records here: setup failed at ${failed.step}: ${failed.cause.split("\n")[0]}. Restarting this service tries again.`
        : readiness === "storing"
          ? "Cross-service records here: being set up."
          : "Cross-service records here: none.",
    itemsTitle: (count: number) => `Items to other services not yet final: ${count}`,
    item: (row: PeerOutRow, peer: string) => {
      const observation = row.last_observation?.["observation"]
      return `- ${row.kind} ${row.id} to ${row.peer_session ?? "a new session"} on ${peer} · ${delivered(row)}${
        row.in_flight === null ? "" : ` · attempt ${row.in_flight} in flight`
      }${typeof observation === "string" && observation !== "" ? ` · the link's last diagnostic: ${observation}` : ""}`
    },
    more: (count: number, kind: string) => `- and ${count} more ${kind} item${count === 1 ? "" : "s"}`,
    relationships: (sent: number, held: number) =>
      `Open relationships: ${sent} task${sent === 1 ? "" : "s"} sent and accepted there, ${held} held here`,
    counts: (input: { receipts: number; waiting: number; due: number; copies: number }) =>
      `Decisions pending here: ${input.receipts} · peer inputs waiting: ${input.waiting} · reports owed: ${input.due} · peer inputs still holding a replay copy: ${input.copies}`,
    scope: (
      scope: { context: string; state: string; swept: boolean | null; end_cause: string | null },
      peer: string,
      sample: { readonly since: number; readonly observation: string } | undefined,
      retired: boolean,
    ) =>
      `- ${peer} (${scope.context}): ${scope.state}${scope.state === "ended" ? ` (${scope.end_cause ?? "other"})` : ""}${
        scope.swept === false ? " · not swept" : ""
      }${
        retired && scope.state !== "ended"
          ? " · no proof of its end here: it was made under an admission this retirement did not revoke"
          : ""
      }${sample === undefined ? "" : ` · could not be verified since ${localTime(sample.since)}: ${sample.observation}`}`,
    /** CP 2.11 and 2.12: the local completion line, at the retired fact's `revokedAt` (zero printed as its instant). */
    completion: (
      at: number,
      done: boolean,
      facts: {
        scopes: number
        unswept: number
        receipts: number
        pending: number
        open: number
        due: number
        copies: number
      },
    ) =>
      done
        ? `Retired at ${localTime(at)}: local completion done (${facts.scopes} scope${facts.scopes === 1 ? "" : "s"} ended and swept; no open peer task; nothing left for an older build to admit).`
        : `Retired at ${localTime(at)}: local completion NOT done (${[
            facts.unswept > 0 ? `${facts.unswept} scope(s) not ended and swept` : undefined,
            facts.receipts > 0 ? `${facts.receipts} decision(s) pending` : undefined,
            facts.pending > 0 ? `${facts.pending} peer input(s) waiting` : undefined,
            facts.open > 0 ? `${facts.open} open peer task(s)` : undefined,
            facts.due > 0 ? `${facts.due} report(s) owed` : undefined,
            facts.copies > 0 ? `${facts.copies} peer input(s) still holding a replay copy` : undefined,
          ]
            .filter((part) => part !== undefined)
            .join("; ")}). Restart this build so it can finish, then read this again before stopping.`,
  },
  starting: "this service's links to other services are not open yet; nothing was decided",
  /** K 2.8.2: the links-off cause a failed peer resume shows; the backend's own error stays in the log. */
  resumeFailed: "peer resume failed",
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
   * ACF: CP-ocp-113, K-T-OBSERVATION-TEXT (X1 M9): why another service did not answer, in K's words from the
   * observation's type. Its text is shown only when the other service's kernel decided it (K wrote it there); any
   * other component's text, N's included, stays in `peers` detail, labelled.
   */
  observed: (
    observation:
      | {
          readonly type: string
          readonly observation?: unknown
          readonly decidedBy?: { readonly component: string }
        }
      | undefined,
  ) => {
    if (observation === undefined) return "no answer came"
    if (
      observation.decidedBy?.component === "interlink" &&
      typeof observation.observation === "string" &&
      observation.observation !== ""
    )
      return observation.observation
    switch (observation.type) {
      case "deferred":
        return "it deferred the request"
      case "reserved":
        return "it is still preparing it"
      case "blocked":
        return "the link to it is blocked now"
      case "notSent":
        return "it could not be reached"
      case "unknown":
        return "no answer came back"
      case "ended":
        return "the relationship has ended"
      case "refused":
        return "it refused the request"
      default:
        return observation.type
    }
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
    observation?: {
      readonly type: string
      readonly observation?: string
      readonly retryAfter?: string
      readonly decidedBy?: { readonly component: string }
    },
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
        return `Not delivered yet: ${peer} deferred ${item}${
          observation.decidedBy?.component === "interlink" && observation.observation
            ? ` (${observation.observation})`
            : ""
        }. Retrying until ${until}.${notice}${withdraw}`
      case "blocked":
        return `Not delivered yet: ${item} cannot reach ${peer} now. Retrying until ${until}.${notice}${withdraw}`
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
  // CP-ocp-121 §4.4.
  userTask: (id: string) => `Accepted User Task ${id}. This confirms it was recorded, not that the user has seen it.`,
  userClosed: (id: string) => `User Task ${id} is closed.`,
  /**
   * CP-ocp-123 4.13: a waiting task answered on its form. Each question's answer as upstream's question formats it
   * (`tool/plugin/question.ts`, `toModelContent`); without questions, the one typed answer, quoted.
   */
  userTaskAnswered: (
    id: string,
    questions: ReadonlyArray<{ readonly question: string }>,
    answer: ReadonlyArray<ReadonlyArray<string>>,
  ) =>
    questions.length === 0
      ? `The user answered User Task ${id}: ${JSON.stringify(answer[0]?.join(", ") ?? "")}.`
      : `The user answered User Task ${id}: ${questions
          .map(
            (question, index) =>
              `"${question.question}"="${answer[index]?.length ? answer[index].join(", ") : "Unanswered"}"`,
          )
          .join(", ")}.`,
  /** CP-ocp-123 4.13: the wait ended without an answer (Esc, a client that can't show forms, shutdown). */
  userTaskWaitEnded: (id: string) =>
    `The wait for User Task ${id} ended without an answer. The task stays open; if the user answers it later, the answer arrives as their message in this session, marked as the task's answer.`,
}
