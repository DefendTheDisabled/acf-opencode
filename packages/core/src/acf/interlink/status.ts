export * as InterlinkStatus from "./status.js"

import { DateTime, Effect } from "effect"
import type { SessionSchema } from "../../session/schema.js"
import { InterlinkIdentity } from "./identity.js"
import type { AcfInterlink } from "./service.js"

// `session_status` (CP-ocp-103 §2.7): live state, read-only. It writes no row, admits no input and wakes no session.
// Every list has a fixed cap and says how many it left out; there is no paging and no history browsing.

const OPEN_LIMIT = 20
const FINISHED_LIMIT = 10
const IDLE_LIMIT = 10
const IDLE_CANDIDATES = 100

type Session = SessionSchema.Info

export interface Caller {
  readonly sessionID: SessionSchema.ID
  /** Whether the caller may contact (and so see the workload of) a session: Allow or Ask, never asking. */
  readonly visible: (session: Session) => Effect.Effect<boolean>
}

export interface Input {
  readonly mode?: "session" | "active" | "task" | "report"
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

const own = Effect.fnUntraced(function* (service: AcfInterlink.Interface, sessionID: SessionSchema.ID, now: number) {
  const view = yield* service.view(sessionID, { limit: OPEN_LIMIT })
  return [
    ...tasks(
      "Open tasks you hold",
      view.held,
      now,
      (task) =>
        `- ${task.id} from ${task.callerIdentity ? InterlinkIdentity.label(task.callerIdentity) : (task.caller ?? "unknown")} · opened ${ago(now, task.created)} · input ${task.admitted}${task.followups > 0 ? ` · ${task.followups} follow-up(s)` : ""}${task.description ? ` · ${task.description}` : ""}`,
    ),
    ...tasks(
      "Open tasks you sent",
      view.sent,
      now,
      (task) =>
        `- ${task.id} to ${task.recipient} · opened ${ago(now, task.created)} · input ${task.admitted}${task.description ? ` · ${task.description}` : ""}`,
    ),
    ...work(yield* service.work(sessionID), now),
    ...(yield* finished(service, sessionID, now)),
  ]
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
  if (session.id !== caller.sessionID && !(yield* caller.visible(session))) return [`${id}: not visible`]
  const state = running.has(session.id) ? "running" : session.outcome === "interrupted" ? "stopped" : "idle"
  const view = yield* service.view(session.id, { limit: OPEN_LIMIT })
  return [
    `${InterlinkIdentity.label(yield* service.stored(session))} · ${state} · last activity ${ago(now, updated(session))}${session.parentID === undefined ? "" : ` · subagent of ${session.parentID}`}`,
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
  const describe = Effect.fnUntraced(function* (session: Session, state: string) {
    if (!(yield* service.live(session)))
      return `- ${InterlinkIdentity.label(yield* service.stored(session))} · ${state} · last activity ${ago(now, updated(session))} · profile not verified (project not loaded)`
    const read = yield* service.inspect(session).pipe(Effect.option)
    const identity = read._tag === "Some" ? read.value.identity : yield* service.stored(session)
    // An unknown profile is shown with its reason. A loaded project whose plugin or configuration scan is incomplete
    // (CP-102's inventory guard) reads catalog-unavailable: told apart from a cold one, which is never loaded here.
    const profile =
      identity.profile.state === "known"
        ? ` · profile ${identity.profile.alias}`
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
  const runningLines = yield* Effect.forEach(running, (session) =>
    caller
      .visible(session)
      .pipe(Effect.flatMap((ok) => (ok ? describe(session, "running") : Effect.succeed(undefined)))),
  )
  // Then at most IDLE_CANDIDATES top-level rows, newest first; running roots take slots and are skipped.
  const candidates = yield* service.roots({
    ...(project === undefined ? {} : { project: project.id }),
    limit: IDLE_CANDIDATES,
  })
  const idle: string[] = []
  for (const session of candidates) {
    if (idle.length >= IDLE_LIMIT) break
    if (runningIDs.has(session.id) || session.id === caller.sessionID || session.parentID !== undefined) continue
    if (!(yield* caller.visible(session))) continue
    idle.push(yield* describe(session, "idle"))
  }
  const shown = runningLines.filter((line) => line !== undefined)
  return [
    `Running contactable sessions: ${shown.length}`,
    ...shown,
    `Most recently active idle sessions: ${idle.length}`,
    ...idle,
    ...(idle.length < IDLE_LIMIT && candidates.length >= IDLE_CANDIDATES
      ? ["Older contactable sessions may exist: use an exact session ID or SAMS's session tools."]
      : []),
  ]
})

const task = Effect.fnUntraced(function* (service: AcfInterlink.Interface, caller: Caller, id: string, now: number) {
  const found = yield* service.row(id as AcfInterlink.ID)
  const row = found?.kind === "return" && found.task !== null ? yield* service.row(found.task) : found
  if (row === undefined || row.kind !== "task") {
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
    `Opened ${ago(now, row.time_created)}${row.time_closed === null ? "" : ` · closed ${ago(now, row.time_closed)}`} · input ${row.admitted} · follow-ups ${row.followups}${row.ends === null ? "" : ` · turns ended before return ${row.ends}`}`,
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

/** §2.12 `report`, by the model acting at the return or close. */
const report = Effect.fnUntraced(function* (service: AcfInterlink.Interface) {
  const rows = yield* service.closedTasks()
  if (rows.length === 0) return ["No Interlink tasks recorded."]
  const groups = new Map<string, typeof rows>()
  for (const row of rows) {
    const model = row.models?.at(-1) ?? "unknown model"
    groups.set(model, [...(groups.get(model) ?? []), row])
  }
  return [...groups].flatMap(([model, list]) => {
    const returned = list.filter((row) => row.state === "returned")
    const times = returned.flatMap((row) => (row.time_closed === null ? [] : [row.time_closed - row.time_created]))
    const middle = median(times)
    const never = list.filter((row) => row.state === "closed" || row.state === "open")
    const reasons = new Map<string, number>()
    for (const row of never)
      reasons.set(row.reason ?? row.state ?? "open", (reasons.get(row.reason ?? row.state ?? "open") ?? 0) + 1)
    const ends = new Map<number, number>()
    for (const row of returned) if (row.ends !== null) ends.set(row.ends, (ends.get(row.ends) ?? 0) + 1)
    return [
      `${model}: ${list.length} task(s)`,
      `- returned without a follow-up: ${returned.filter((row) => row.followups === 0).length}; after one or more: ${returned.filter((row) => row.followups > 0).length}`,
      `- never returned: ${never.length}${never.length === 0 ? "" : ` (${[...reasons].map(([reason, count]) => `${reason} ${count}`).join(", ")})`}`,
      `- cancelled: ${list.filter((row) => row.state === "cancelled").length}; stopped: ${list.filter((row) => row.state === "stopped").length}`,
      `- median time to return: ${middle === undefined ? "n/a" : `${Math.round(middle / 1000)}s`}`,
      `- turns ended before return: ${
        ends.size === 0
          ? "n/a"
          : [...ends]
              .toSorted((a, b) => a[0] - b[0])
              .map(([count, tasks]) => `${count}:${tasks}`)
              .join(" ")
      }`,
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
            : yield* report(service)
  return lines.join("\n").trimEnd()
})
