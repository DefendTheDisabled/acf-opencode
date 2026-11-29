export * as InterlinkStatus from "./status.js"

import { DateTime, Effect } from "effect"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import type { SessionSchema } from "../../session/schema.js"
import { InterlinkIdentity } from "./identity.js"
import type { AcfInterlink } from "./service.js"
import { InterlinkText } from "./text.js"
import type { InterlinkUserTasks } from "./user-tasks/user-tasks.js"

// `session_status` (CP-ocp-103 §2.7): live state, read-only. It writes no row, admits no input and wakes no session.
// Every list has a fixed cap and says how many it left out; there is no paging and no history browsing.

const OPEN_LIMIT = 20
const FINISHED_LIMIT = 10
const IDLE_LIMIT = 10
const IDLE_CANDIDATES = 100

type Session = SessionSchema.Info

export interface Caller {
  readonly sessionID: SessionSchema.ID
  /**
   * Whether the caller may contact (and so see the workload of) a session: Allow or Ask, never asking. Without an
   * identity only the bare agent resource is evaluated; with one, the full set a send would assert
   * (`InterlinkIdentity.contact`). False for an agent that is not known.
   */
  readonly visible: (
    agent: string | undefined,
    identity?: Pick<AcfAgentIdentity.Info, "profile" | "selectedModel">,
  ) => Effect.Effect<boolean>
}

/**
 * Whether a session is visible to the caller, and the identity to show (§2.7, §2.11). A cold target is judged on its
 * bare stored agent and is never loaded; one with no stored agent cannot be judged without loading its project, so it
 * is not listed while that project is cold. A loaded target is read in its own Location and judged on the agent it
 * runs as (its stored agent, or its project's default, as a send is authorized) with the full resource set a send
 * would assert, its `#alias` included, so a profile the caller may not contact is not listed.
 */
const reach = Effect.fnUntraced(function* (service: AcfInterlink.Interface, caller: Caller, session: Session) {
  if (session.agent !== undefined && !(yield* caller.visible(session.agent))) return undefined
  if (!(yield* service.live(session)))
    return session.agent === undefined ? undefined : { identity: yield* service.stored(session), cold: true }
  const read = yield* service.identify(session).pipe(Effect.option)
  const identity = read._tag === "Some" ? read.value.identity : yield* service.stored(session)
  // A known profile, or a selected model outside the listed profiles (named by its model ID), extends the set a send
  // asserts beyond the bare agent.
  const full = identity.profile.state === "known" || InterlinkIdentity.unlistedModel(identity) !== undefined
  // The agent it runs as: the read's, else (an unread or incomplete catalog) its project's default, resolved natively in
  // its own Location (already loaded here); undefined when none resolves or the read fails, which `visible` refuses.
  const agent =
    identity.agentID ??
    (yield* service.agentOf(session).pipe(Effect.catchTag("AcfInterlink.Refused", () => Effect.succeed(undefined))))
  // Already judged above only for the same stored bare agent with no further resource; otherwise judge what a send
  // would assert. An unset agent is never taken as judged.
  const judged = session.agent !== undefined && agent === session.agent && !full
  if (!judged && !(yield* caller.visible(agent, full ? identity : undefined))) return undefined
  // 2.1: a loaded Location with Interlink off; its sessions are not recipients.
  return { identity, cold: false, off: read._tag === "Some" && !read.value.on }
})

export interface Input {
  // ACF: CP-ocp-113 (CP 2.11): `peers`, on a home whose enrolment fact is present (C-1).
  readonly mode?: "session" | "active" | "task" | "report" | "peers"
  readonly sessionIDs?: readonly string[]
  readonly project?: string
  readonly task?: string
}

const ago = (now: number, at: number | undefined) => {
  if (at === undefined) return "unknown"
  const seconds = Math.max(0, Math.round((now - at) / 1000))
  if (seconds < 90) return `${seconds}s ago`
  const minutes = Math.round(seconds / 60)
  if (minutes < 90) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}

const updated = (session: Session) => DateTime.toEpochMillis(session.time.updated)

const tasks = (
  title: string,
  list: AcfInterlink.Counted,
  now: number,
  line: (task: AcfInterlink.TaskView) => string,
) => {
  if (list.total === 0) return [`${title}: none`]
  const shown = list.items.length
  return [
    `${title}: ${list.total}${shown < list.total ? ` (newest ${shown} shown)` : ""}; oldest opened ${ago(now, list.oldest)}`,
    ...list.items.map(line),
  ]
}

const work = (value: AcfInterlink.Work, now: number) => [
  value.running.length === 0 ? "Running subagent work: none" : `Running subagent work: ${value.running.length}`,
  ...value.running.map(
    (item) =>
      `- ${item.agent} ${item.sessionID}: ${item.first ?? item.description}${item.callID === undefined ? "" : ` · call ${item.callID}`}${item.notificationID === undefined ? "" : ` · notification ${item.notificationID}`} · started ${ago(now, item.started)} · last activity ${ago(now, item.activity)}`,
  ),
  ...(value.owed.length === 0
    ? []
    : [`Owed results: ${value.owed.length}`, ...value.owed.map((item) => `- ${item.kind}: ${item.label}`)]),
]

const finished = Effect.fnUntraced(function* (
  service: AcfInterlink.Interface,
  sessionID: SessionSchema.ID,
  now: number,
) {
  const done = yield* service.finished(sessionID, FINISHED_LIMIT)
  const children = yield* service.children(sessionID, FINISHED_LIMIT)
  const merged = [
    ...done.map((task) => ({
      at: task.closed ?? task.created,
      text: `- task ${task.id} ${task.state}${task.reason === undefined ? "" : ` (${task.reason})`} · ${task.recipient === sessionID ? "held" : `sent to ${task.recipient}`} · closed ${ago(now, task.closed)}`,
    })),
    ...children.map((child) => ({
      at: updated(child),
      text: `- subagent ${child.agent ?? "agent"} ${child.id}${child.title ? `: ${child.title}` : ""} · last activity ${ago(now, updated(child))}`,
    })),
  ]
    .toSorted((a, b) => b.at - a.at)
    .slice(0, FINISHED_LIMIT)
  return merged.length === 0
    ? ["Recently finished: none"]
    : [`Recently finished (the ${FINISHED_LIMIT} most recent at most):`, ...merged.map((item) => item.text)]
})

/** ACF: CP-ocp-113 (CP 2.16): the other party of each held task from another service, shown and never linked. */
const remoteParties = Effect.fnUntraced(function* (service: AcfInterlink.Interface, list: AcfInterlink.Counted) {
  const parties = new Map<string, string>()
  for (const task of list.items) {
    if (task.caller !== undefined) continue
    const from = yield* service.remoteHeldFrom(task.id)
    if (from !== undefined) parties.set(task.id, from)
  }
  return parties
})
/**
 * CP-ocp-121 C11: the open User Tasks this session sent, in the `tasks()` header form; omitted when there are none. An
 * archived session's tasks are hidden from the user's lists, and the header says so.
 */
const userTasks = (owned: InterlinkUserTasks.Owned, now: number, waiting: (id: string) => boolean) => {
  if (owned.total === 0) return []
  const shown = owned.items.length
  return [
    `Open User Tasks you sent: ${owned.total}${shown < owned.total ? ` (newest ${shown} shown)` : ""}; oldest opened ${ago(now, owned.oldest)}${owned.archived ? "; hidden from the user's lists while this session is archived" : ""}`,
    // CP-ocp-123 4.13: a task whose call waits for its answer says so.
    ...owned.items.map(
      (row) =>
        `- ${row.id} · ${InterlinkText.quoted(row.subject)} · opened ${ago(now, row.time_created)}${waiting(row.id) ? " · waiting in your call" : ""}`,
    ),
  ]
}

const own = Effect.fnUntraced(function* (service: AcfInterlink.Interface, sessionID: SessionSchema.ID, now: number) {
  const view = yield* service.view(sessionID, { limit: OPEN_LIMIT })
  const parties = yield* remoteParties(service, view.held)
  return [
    ...tasks(
      "Open tasks you hold",
      view.held,
      now,
      (task) =>
        `- ${task.id} from ${task.callerIdentity ? InterlinkIdentity.label(task.callerIdentity) : (parties.get(task.id) ?? task.caller ?? "unknown")} · opened ${ago(now, task.created)} · input ${task.admitted}${task.followups > 0 ? ` · ${task.followups} follow-up(s)` : ""}${task.description ? ` · ${task.description}` : ""}`,
    ),
    ...tasks(
      "Open tasks you sent",
      view.sent,
      now,
      (task) =>
        `- ${task.id} to ${task.recipient} · opened ${ago(now, task.created)} · input ${task.admitted}${task.description ? ` · ${task.description}` : ""}`,
    ),
    // ACF: CP-ocp-113 (K 8.1): tasks sent to other services, the links line and revision 8.4's summary.
    ...(yield* service.remoteOwn(sessionID)),
    ...userTasks(yield* service.userTasks.own(sessionID, OPEN_LIMIT), now, service.userTasks.waiting.has),
    ...work(yield* service.work(sessionID), now),
    ...(yield* finished(service, sessionID, now)),
  ]
})

/**
 * A session's state as shown: running, with any provider retry wait native records; stopped; failed, with the error
 * that ended its last turn; or idle (ISC 517). Reads only for a running or failed session.
 */
const condition = Effect.fnUntraced(function* (service: AcfInterlink.Interface, session: Session, running: boolean) {
  if (running) {
    const retry = yield* service.retrying(session.id)
    return retry === undefined
      ? "running"
      : `running · ${InterlinkText.trouble.retrying(retry.attempt, retry.at, InterlinkText.providerError(retry.error))}`
  }
  if (session.outcome === "interrupted") return "stopped"
  if (session.outcome !== "failed") return "idle"
  const error = yield* service.failure(session.id)
  return InterlinkText.trouble.failed(
    error === undefined ? "no error was recorded" : InterlinkText.providerError(error),
  )
})

const one = Effect.fnUntraced(function* (
  service: AcfInterlink.Interface,
  caller: Caller,
  id: string,
  running: ReadonlySet<string>,
  now: number,
) {
  const session = yield* service.session(id as SessionSchema.ID)
  if (session === undefined) return [`${id}: no such session`]
  const seen =
    session.id === caller.sessionID
      ? { identity: yield* service.stored(session) }
      : yield* reach(service, caller, session)
  if (seen === undefined) return [`${id}: not visible`]
  const off = "off" in seen && seen.off ? " · Interlink is off in its project" : ""
  const state = yield* condition(service, session, running.has(session.id))
  const view = yield* service.view(session.id, { limit: OPEN_LIMIT })
  return [
    `${InterlinkIdentity.label(seen.identity)} · ${state} · last activity ${ago(now, updated(session))}${off}${session.parentID === undefined ? "" : ` · subagent of ${session.parentID}`}`,
    ...tasks(
      "Open tasks it holds",
      view.held,
      now,
      (task) => `- ${task.id} from ${task.caller ?? "unknown"} · opened ${ago(now, task.created)}`,
    ),
    `Open tasks it sent: ${view.sent.total}`,
    ...work(yield* service.work(session.id), now),
    ...(yield* finished(service, session.id, now)),
  ]
})

const active = Effect.fnUntraced(function* (
  service: AcfInterlink.Interface,
  caller: Caller,
  input: Input,
  now: number,
) {
  const project =
    input.project === undefined
      ? undefined
      : (yield* service.projects()).find(
          (item) => item.id === input.project || item.name === input.project || item.canonical === input.project,
        )
  if (input.project !== undefined && project === undefined) return [`No project ${input.project}.`]
  const inProject = (session: Session) => project === undefined || session.projectID === project.id
  /** The session's line, or undefined when the caller may not contact it. */
  const describe = Effect.fnUntraced(function* (session: Session, running: boolean) {
    const seen = yield* reach(service, caller, session)
    if (seen === undefined || seen.off) return undefined
    const state = yield* condition(service, session, running)
    const identity = seen.identity
    // An unknown profile is shown with its reason, and a selected model outside the listed profiles by its ID. A loaded
    // project whose plugin or configuration scan is incomplete (CP-102's inventory guard) reads catalog-unavailable:
    // told apart from a cold one, which is never loaded here.
    const unlisted = InterlinkIdentity.unlistedModel(identity)
    const profile = seen.cold
      ? " · profile not verified (project not loaded)"
      : identity.profile.state === "known"
        ? ` · profile ${identity.profile.alias}`
        : unlisted !== undefined
          ? ` · model ${unlisted.id}, not a listed profile`
          : identity.profile.state === "unknown"
            ? identity.profile.reason === "catalog-unavailable"
              ? " · profile not verified (project loaded, but its plugins or configuration did not load completely)"
              : ` · profile not verified (${identity.profile.reason})`
            : ""
    return `- ${InterlinkIdentity.label(identity)} · ${state} · last activity ${ago(now, updated(session))}${profile}`
  })
  // Every running record is read and shown: the running set is never truncated.
  const running = (yield* service.running()).filter(
    (session) => session.parentID === undefined && session.id !== caller.sessionID && inProject(session),
  )
  const runningIDs = new Set(running.map((session) => session.id))
  const runningLines = yield* Effect.forEach(running, (session) => describe(session, true))
  // Then at most IDLE_CANDIDATES top-level rows, newest first; running roots take slots and are skipped.
  const candidates = yield* service.roots({
    ...(project === undefined ? {} : { project: project.id }),
    limit: IDLE_CANDIDATES,
  })
  const idle: string[] = []
  for (const session of candidates) {
    if (idle.length >= IDLE_LIMIT) break
    if (runningIDs.has(session.id) || session.id === caller.sessionID || session.parentID !== undefined) continue
    const line = yield* describe(session, false)
    if (line !== undefined) idle.push(line)
  }
  const shown = runningLines.filter((line) => line !== undefined)
  return [
    `Running contactable sessions: ${shown.length}`,
    ...shown,
    `Most recently active idle sessions: ${idle.length}`,
    ...idle,
    // ACF: CP-ocp-113 (slice 8): the cue's text moved to `InterlinkText.status`, shared with K's `partial` list.
    ...(idle.length < IDLE_LIMIT && candidates.length >= IDLE_CANDIDATES ? [InterlinkText.status.olderMayExist] : []),
  ]
})

/**
 * CP-ocp-121 C12: a User Task by its ID, for its sender's session only. Archived reads as hidden, gone as ended (§4.5).
 * CP-ocp-123 4.6, 4.13: the state is derived, so `answered` covers an answer by message, and a waiting call says so.
 */
const userTask = (found: InterlinkUserTasks.Found, now: number) => {
  const row = found.row
  const state =
    found.status === "ended"
      ? "ended (its message or session no longer exists)"
      : found.source === "archived" && found.status === "open"
        ? "open (its session is archived: hidden from the user's lists until it is unarchived)"
        : found.status === "open" && found.waiting
          ? "open (your call is waiting for the answer)"
          : found.status
  return [
    `User Task ${row.id}: ${state}`,
    `Opened ${ago(now, row.time_created)}${row.time_closed === null ? "" : ` · closed ${ago(now, row.time_closed)}`}`,
    "Subject:",
    row.subject,
  ]
}

const task = Effect.fnUntraced(function* (service: AcfInterlink.Interface, caller: Caller, id: string, now: number) {
  const user = yield* service.userTasks.get(id)
  if (user !== undefined)
    return user.row.sender_session === caller.sessionID
      ? userTask(user, now)
      : [`User Task ${user.row.id}: not visible; only the session that sent it may read it.`]
  const found = yield* service.row(id as AcfInterlink.ID)
  const row = found?.kind === "return" && found.task !== null ? yield* service.row(found.task) : found
  if (row === undefined || row.kind !== "task") {
    // ACF: CP-ocp-113 (C15): a task sent to another service, by its ID or its return's, before native's fallback.
    const remote = yield* service.remoteTask(
      caller.sessionID,
      found?.kind === "return" && found.task !== null ? found.task : id,
      false,
    )
    if (remote !== undefined)
      return [
        ...remote.lines,
        ...(remote.returnID === undefined
          ? []
          : [
              "",
              `Return ${remote.returnID}:`,
              (yield* service.text(remote.returnID)) ?? "original text removed (undo or deletion)",
            ]),
      ]
    // A native subagent call of the caller's own session, by its call ID or notification ID (§2.7).
    const call = yield* service.native(caller.sessionID, id)
    if (call === undefined) return [`No Interlink task or subagent call ${id} in this session.`]
    return [
      `Subagent call ${call.callID}: ${call.status}${call.agent === undefined ? "" : ` · ${call.agent}`}${call.childID === undefined ? "" : ` · session ${call.childID}`}${call.notificationID === undefined ? "" : ` · notification ${call.notificationID}`}`,
      ...(call.description === undefined ? [] : [`Description: ${call.description}`]),
      ...(call.created
        ? [
            'This call started the subagent; its first input began with the harness line "You are a subagent spawned by another session."',
          ]
        : []),
      "",
      "Prompt:",
      call.prompt ?? "original text removed (undo or deletion)",
    ]
  }
  if (row.sender_session !== caller.sessionID && row.recipient_session !== caller.sessionID)
    return [`Task ${row.id}: not visible; only its two parties may read it.`]
  const prompt = yield* service.text(row.id)
  const answer = row.return_id === null ? undefined : yield* service.text(row.return_id)
  return [
    `Task ${row.id}: ${row.state}${row.reason === null ? "" : ` (${row.reason})`}`,
    `Caller: ${row.sender_identity ? InterlinkIdentity.label(row.sender_identity) : (row.sender_session ?? "unknown")}`,
    `Recipient: ${row.recipient_session}`,
    `Opened ${ago(now, row.time_created)}${row.time_closed === null ? "" : ` · closed ${ago(now, row.time_closed)}`} · input ${row.admitted} · follow-ups ${row.followups}${row.ends === null ? "" : row.state === "returned" ? ` · turns ended before return ${row.ends}` : ` · turns ended ${row.ends}`}${row.models === null ? "" : ` · recipient model ${group(row.models)}`}`,
    "",
    "Prompt:",
    prompt ?? "original text removed (undo or deletion)",
    ...(row.return_id === null
      ? []
      : ["", `Return ${row.return_id}:`, answer ?? "original text removed (undo or deletion)"]),
  ]
})

const median = (values: readonly number[]) => {
  if (values.length === 0) return undefined
  const sorted = values.toSorted((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

/** A task's model group: its recipient's one model in the task's window, "mixed" when several served, or unknown. */
const group = (models: readonly string[] | null) =>
  models === null || models.length === 0
    ? "unknown model"
    : models.length === 1
      ? models[0]
      : `mixed (${models.join(", ")})`

/** `ends:tasks` pairs, fewest turn ends first. */
const distribution = (values: readonly (number | null)[]) => {
  const counts = new Map<number, number>()
  for (const value of values) if (value !== null) counts.set(value, (counts.get(value) ?? 0) + 1)
  if (counts.size === 0) return "n/a"
  return [...counts]
    .toSorted((a, b) => a[0] - b[0])
    .map(([count, tasks]) => `${count}:${tasks}`)
    .join(" ")
}

/**
 * §2.12 `report`, by the recipient's model over each task's window: did that model return explicitly, or let its turns
 * end without a return? Grouping is one pass with one bucket per model.
 */
const report = Effect.fnUntraced(function* (service: AcfInterlink.Interface) {
  const rows = yield* service.measurements()
  if (rows.length === 0) return ["No Interlink tasks recorded."]
  const groups = new Map<string, AcfInterlink.Measurement[]>()
  for (const row of rows) {
    const key = group(row.models)
    const bucket = groups.get(key)
    if (bucket === undefined) groups.set(key, [row])
    else bucket.push(row)
  }
  return [...groups].flatMap(([model, list]) => {
    const returned = list.filter((row) => row.state === "returned")
    const middle = median(returned.flatMap((row) => (row.closed === null ? [] : [row.closed - row.created])))
    const never = list.filter((row) => row.state === "closed")
    const reasons = new Map<string, number>()
    for (const row of never) reasons.set(row.reason ?? "closed", (reasons.get(row.reason ?? "closed") ?? 0) + 1)
    const unanswered = list.filter((row) => row.state !== "returned" && row.state !== "open")
    const open = list.filter((row) => row.state === "open")
    return [
      `${model}: ${list.length} task(s)`,
      `- returned without a follow-up: ${returned.filter((row) => row.followups === 0).length}; after one or more: ${returned.filter((row) => row.followups > 0).length}`,
      `- never returned: ${never.length}${never.length === 0 ? "" : ` (${[...reasons].map(([reason, count]) => `${reason} ${count}`).join(", ")})`}`,
      `- cancelled: ${list.filter((row) => row.state === "cancelled").length}; stopped: ${list.filter((row) => row.state === "stopped").length}; open: ${open.length}`,
      `- median time to return: ${middle === undefined ? "n/a" : `${Math.round(middle / 1000)}s`}`,
      `- turns ended before return: ${distribution(returned.map((row) => row.ends))}`,
      `- turns ended in tasks closed without a return: ${distribution(unanswered.map((row) => row.ends))}`,
      ...(open.length === 0
        ? []
        : [`- turns ended so far in open tasks: ${distribution(open.map((row) => row.ends))}`]),
    ]
  })
})

export const render = Effect.fnUntraced(function* (service: AcfInterlink.Interface, input: Input, caller: Caller) {
  const now = Date.now()
  const lines =
    input.mode === undefined
      ? yield* own(service, caller.sessionID, now)
      : input.mode === "session"
        ? yield* Effect.gen(function* () {
            const running = new Set((yield* service.running()).map((session) => session.id as string))
            const ids = input.sessionIDs ?? []
            if (ids.length === 0) return ['"session" needs sessionIDs.']
            return (yield* Effect.forEach(ids, (id) => one(service, caller, id, running, now))).flatMap((block) => [
              ...block,
              "",
            ])
          })
        : input.mode === "active"
          ? yield* active(service, caller, input, now)
          : input.mode === "task"
            ? input.task === undefined
              ? ['"task" needs a task ID.']
              : yield* task(service, caller, input.task, now)
            : input.mode === "peers"
              ? // ACF: CP-ocp-113 (CP 2.11): the home's inventory.
                yield* service.remotePeers
              : [...(yield* report(service)), ...(yield* service.remoteReport)]
  return lines.join("\n").trimEnd()
})
