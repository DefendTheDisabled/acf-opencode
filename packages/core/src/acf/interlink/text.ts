export * as InterlinkText from "./text.js"

// Model-facing text for native Interlink (CP-ocp-103 §2.2). It defines the system and does not coach, and names no
// configuration-specific tool or role. Reviewed under CP-ocp-105 D1 (v0.10.22).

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
  /** CP-ocp-121 §14.5: registered only where `interlink.user_tasks` is on; `prompt` keeps its text either way. */
  user: "With `kind: task` and no `sessionID`, true sends a User Task: for a decision that is the user's or input your work needs from the user, not for updates. It is listed across this service by its subject, `description` or else `prompt`'s first non-blank line, and stays open across restarts until the user answers it or you cancel it. Opening it takes the user to this call, which carries `prompt`, your full explanation, word for word, **so your reply need not repeat it**.",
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
