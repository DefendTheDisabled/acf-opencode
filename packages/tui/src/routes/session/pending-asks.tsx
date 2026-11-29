// ACF CP-ocp-104 §2.4: the asks list, in the notice banner above the prompt. Permission questions waiting in sessions
// other than the ones this view's own prompt shows, listed without taking focus, so the user can answer any of them
// from wherever they are. Selecting one opens the native permission prompt for that request; its reply goes to the
// asking session. Questions (forms) waiting elsewhere are listed too: a form is answered only in its family's root
// view, so selecting one opens that view rather than answering here, finding the root when it is selected.
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import type { FormInfo, PermissionRequest, SessionInfo } from "@opencode/client"
import { useConfig } from "../../config"
import { useData } from "../../context/data"
import { useRoute } from "../../context/route"
import { useTheme } from "../../context/theme"
import { SplitBorder } from "../../ui/border"
import { useToast } from "../../ui/toast"
import { permissionPresentation } from "../../util/permission"
import { projectName } from "../../util/project"
import { oneLine, USER_TASK_MARKS } from "../../util/user-tasks"
import { breadcrumbLabel, sessionPath } from "./header"

export const VISIBLE_ASKS = 3

export type PendingAsk = {
  request: PermissionRequest
  /** The asking session's native breadcrumb, root first; a parent the client has not loaded is shown by its ID. */
  place: string
  agent?: string
  /** The asking session's project: also the project an "Always" saves in. */
  project?: string
  /** What the request is for, from the request alone (its tool call may not be loaded here). */
  title: string
  /** The asking session's own held work, never its native parent's. */
  tasks?: string
}

type Source = {
  sessions: () => readonly string[]
  list: (sessionID: string) => readonly PermissionRequest[] | undefined
  session: (sessionID: string) => SessionInfo | undefined
  project: (projectID: string) => { canonical: string; name?: string } | undefined
  tasks?: (sessionID: string) => string | undefined
}

/**
 * A question form waiting in a session whose view is elsewhere: a notice banner row that opens that view. The view is
 * the asking session's family root (`useOpenPendingForm`), found when the row is selected.
 */
export type PendingForm = {
  form: FormInfo
  place: string
  agent?: string
  project?: string
  /** What the form asks: its title and its first question's header (`formTitle`). */
  title: string
}

type FormSource = Pick<Source, "session" | "project"> & {
  sessions: () => readonly string[]
  list: (sessionID: string) => readonly FormInfo[] | undefined
  /** ACF CP-ocp-123 4.12d: whether the User Task list holds this task, which then shows its form as a ◇ row. */
  listed?: (taskID: string) => boolean
}

/** ACF CP-ocp-123 4.12d: the User Task a waiting User Task's form answers, from the form's own metadata. */
export function formUserTask(form: FormInfo) {
  const task = (form.metadata as Record<string, unknown> | undefined)?.user_task
  return typeof task === "string" ? task : undefined
}

/** Where a question waits: the asking session's breadcrumb (a parent the client has not loaded shows by its ID). */
function asking(source: Pick<Source, "session" | "project">, sessionID: string) {
  const session = source.session(sessionID)
  const path = sessionPath(source.session, sessionID)
  const missing = path[0]?.parentID
  return {
    place: path.length === 0 ? sessionID : [...(missing ? [missing] : []), ...path.map(breadcrumbLabel)].join(" › "),
    agent: session?.agent,
    project: session ? projectName(source.project(session.projectID)) || undefined : undefined,
  }
}

/** Every pending question outside `own`, the sessions this view's prompt already shows. */
export function pendingAsks(source: Source, own: ReadonlySet<string>): PendingAsk[] {
  return source
    .sessions()
    .filter((sessionID) => !own.has(sessionID))
    .flatMap((sessionID) => {
      const at = asking(source, sessionID)
      const tasks = source.tasks?.(sessionID)
      return (source.list(sessionID) ?? []).map((request) => ({
        request,
        ...at,
        ...(tasks ? { tasks } : {}),
        title: permissionPresentation({
          action: request.action,
          resources: request.resources,
          metadata: request.metadata,
          sourceAbsent: request.source !== undefined,
        }).title,
      }))
    })
}

/**
 * Every pending form outside `own`, the sessions whose forms this view already shows: its family in a root view,
 * none in a subagent view (which shows no session-owned forms, so even its own family's are listed; it does show its
 * location's global forms). The global forms belong to no session; the source lists sessions only
 * (`data.session.form.sessions()` leaves them out).
 */
export function pendingForms(source: FormSource, own: ReadonlySet<string>): PendingForm[] {
  return source
    .sessions()
    .filter((sessionID) => !own.has(sessionID))
    .flatMap((sessionID) => {
      const at = asking(source, sessionID)
      return (source.list(sessionID) ?? [])
        .filter((form) => {
          // CP-ocp-123 4.12d: a listed User Task's form shows as that task's ◇ row, not also as a `?` row. One whose
          // task the list does not hold (not yet read) keeps its row, so it is never hidden from every row.
          const task = formUserTask(form)
          return task === undefined || source.listed?.(task) !== true
        })
        .map((form) => ({
          form,
          ...at,
          title: formTitle(form),
        }))
    })
}

/**
 * What a form asks, on one line: its title, then its first shown question's header or, when the header is blank or
 * only repeats the title, the question itself.
 */
export function formTitle(form: FormInfo) {
  const field = form.fields.find((item) => !("hidden" in item) || item.hidden !== true)
  const title = oneLine(form.title)
  const question = [field?.title, field?.description]
    .map((text) => oneLine(text ?? ""))
    .find((text) => text !== "" && text !== title)
  if (question === undefined) return title
  return title === "" ? question : `${title}: ${question}`
}

/** Where an entry waits: its breadcrumb, agent and project. */
function entryContext(entry: Pick<PendingAsk, "place" | "agent" | "project">) {
  return [`${entry.place}${entry.agent ? ` (${entry.agent})` : ""}`, entry.project]
    .filter((item) => item !== undefined && item !== "")
    .join(" · ")
}

function entryLine(entry: Pick<PendingAsk, "place" | "agent" | "project" | "title">) {
  return [entryContext(entry), entry.title].filter((item) => item !== "").join(" · ")
}

export function pendingAskLine(ask: PendingAsk) {
  return entryLine(ask)
}

export function pendingFormLine(form: PendingForm) {
  return entryLine(form)
}

/**
 * With `session.pending_asks` on, the forms waiting outside `own`; none while `own` is not given. The notice banner
 * and the `session.pending_asks` command share this eligibility, so they never disagree about what is waiting; only
 * the banner's list (`shown`) leaves out a listed User Task's form.
 */
export function usePendingForms(own: () => readonly string[] | undefined, options: { shown?: boolean } = {}) {
  const data = useData()
  const config = useConfig().data
  // ACF CP-ocp-123 4.12d: what is shown leaves out a listed User Task's form, which its ◇ row stands for. With
  // `shown: false` the list keeps it: it is still a question waiting for an answer, for what counts them.
  const shown = options.shown ?? true
  return createMemo(() => {
    const owners = own()
    if (owners === undefined || config.session?.pending_asks !== true) return []
    const tasks = data.session.userTasks.get()
    const listed = new Set(shown && tasks.enabled ? tasks.tasks.map((task) => task.id as string) : [])
    return pendingForms(
      {
        sessions: () => data.session.form.sessions(),
        list: (id) => data.session.form.list(id),
        session: (id) => data.session.get(id),
        project: (id) => data.project.get(id),
        listed: (task) => listed.has(task),
      },
      new Set(owners),
    )
  })
}

/**
 * The family root of `sessionID`, loading through the client's session read any ancestor it has no info for. The
 * cached walk (`data.session.root`) stops at the first ancestor still loading and names it, a subagent that cannot
 * show the form; this walk waits for it. It names a root only on reaching a loaded session with no parent: when an
 * ancestor cannot be read, or the ancestry loops, there is no root to open and it returns nothing.
 */
export async function familyRoot(
  source: { get: (sessionID: string) => SessionInfo | undefined; sync: (sessionID: string) => Promise<void> },
  sessionID: string,
) {
  const seen = new Set<string>()
  const walk = async (current: string): Promise<string | undefined> => {
    if (seen.has(current)) return undefined
    seen.add(current)
    const info =
      source.get(current) ??
      (await source.sync(current).then(
        () => source.get(current),
        () => undefined,
      ))
    if (!info) return undefined
    if (!info.parentID) return current
    return walk(info.parentID)
  }
  return walk(sessionID)
}

/**
 * Opens a question's view: the asking session's family root, found when it is selected, so a row or a dialog entry
 * shown while that family was still loading still opens the view that shows the form. One opener per session view,
 * shared by its notice banner and its command: only the latest selection opens, should an earlier one resolve after
 * it, and leaving the view drops a selection still waiting, so it cannot take the window back. When there is no root
 * to open the view stays where it is and says so; choosing the question again tries again.
 *
 * ACF CP-ocp-123 4.12c: `invalidate()` drops a selection still waiting, for every other explicit choice in the view (a
 * permission or a User Task, in the banner or the User Tasks list), so the newer choice wins. `session` opens a
 * session's family root the same way, for a permission request chosen from home.
 */
export function useOpenPendingForm(): PendingFormOpener {
  const data = useData()
  const route = useRoute()
  const toast = useToast()
  const latest = { turn: 0 }
  onCleanup(() => latest.turn++)
  const open = (sessionID: string) => {
    const turn = ++latest.turn
    void familyRoot({ get: (id) => data.session.get(id), sync: (id) => data.session.sync(id) }, sessionID).then(
      (root) => {
        if (turn !== latest.turn) return
        if (root) return route.navigate({ type: "session", sessionID: root })
        toast.show({ message: "Couldn't open this question's session", variant: "error", duration: 3000 })
      },
    )
  }
  return Object.assign((item: PendingForm) => open(item.form.sessionID), {
    invalidate: () => {
      latest.turn++
    },
    session: open,
  })
}

export type PendingFormOpener = ((item: PendingForm) => void) & {
  readonly invalidate: () => void
  readonly session: (sessionID: string) => void
}

/** One entry of the `session.pending_asks` command: a permission answers in place, a question opens its session. */
export type PendingItem = { type: "permission"; ask: PendingAsk } | { type: "form"; form: PendingForm }

/** The command's entries, in the notice banner's order: permissions first, then questions. */
export function pendingItems(asks: readonly PendingAsk[], forms: readonly PendingForm[]): PendingItem[] {
  return [
    ...asks.map((ask) => ({ type: "permission" as const, ask })),
    ...forms.map((form) => ({ type: "form" as const, form })),
  ]
}

/**
 * An entry's row in the User Tasks list: its kind's mark and what it asks, then, apart, where it waits (its breadcrumb,
 * agent and project). The dialog cuts a long title from the right, and several requests from one deep session would
 * otherwise show the same breadcrumb and nothing else. The value carries the kind, so a request's ID and a form's ID
 * never collide.
 */
export function pendingOption(item: PendingItem) {
  if (item.type === "permission")
    return {
      title: `${USER_TASK_MARKS.permission} ${item.ask.title}`,
      where: entryContext(item.ask),
      value: `permission:${item.ask.request.id}`,
    }
  return {
    title: `${USER_TASK_MARKS.question} ${item.form.title}`,
    where: entryContext(item.form),
    value: `form:${item.form.form.id}`,
  }
}

/**
 * Up to three rows of the notice banner's questions, each permission row with an optional compact held-work line,
 * then a count. Permission rows come first and answer in place (`onSelect`); form rows follow and open the asking
 * session's root view through the view's one opener (`openForm`, from `useOpenPendingForm`). `forms` are the
 * questions waiting outside this view (`usePendingForms`). No pending: no rows.
 */
export function PendingAsksList(props: {
  asks: readonly PendingAsk[]
  forms?: readonly PendingForm[]
  onSelect: (ask: PendingAsk) => void
  openForm: (item: PendingForm) => void
}) {
  const theme = useTheme()
  const forms = () => props.forms ?? []
  const total = () => props.asks.length + forms().length
  const [hover, setHover] = createSignal<string>()
  // A form row is keyed by its form's ID, not by its entry: the entries are rebuilt whenever the banner's data changes,
  // and a row rebuilt between two frames takes no click until it is drawn, so a press made on the row on screen would
  // be released on nothing.
  const shownForms = createMemo(() => forms().slice(0, Math.max(0, VISIBLE_ASKS - props.asks.length)))
  const formIDs = createMemo(() => shownForms().map((item) => item.form.id))
  const formByID = createMemo(() => new Map(shownForms().map((item) => [item.form.id, item])))
  return (
    <Show when={total() > 0}>
      <box
        id="session.pending_asks"
        marginBottom={1}
        border={["left"]}
        borderColor={theme.text.feedback.warning.base}
        customBorderChars={SplitBorder.customBorderChars}
      >
        <box
          width="100%"
          paddingLeft={2}
          paddingRight={1}
          backgroundColor={theme.background.raised.base}
          flexDirection="column"
        >
          <For each={props.asks.slice(0, VISIBLE_ASKS)}>
            {(ask) => (
              <box
                onMouseOver={() => setHover(ask.request.id)}
                onMouseOut={() => setHover(undefined)}
                onMouseUp={() => props.onSelect(ask)}
                backgroundColor={
                  hover() === ask.request.id
                    ? theme.decrease(theme.background.raised.base)
                    : theme.background.raised.base
                }
              >
                <text fg={theme.text.base} wrapMode="none" truncate minWidth={0}>
                  <span style={{ fg: theme.text.feedback.warning.base }}>{`${USER_TASK_MARKS.permission} `}</span>
                  {pendingAskLine(ask)}
                </text>
                <Show when={ask.tasks}>
                  {(tasks) => (
                    <text fg={theme.text.muted} wrapMode="none" truncate minWidth={0}>
                      {tasks()}
                    </text>
                  )}
                </Show>
              </box>
            )}
          </For>
          <For each={formIDs()}>
            {(id) => (
              <Show when={formByID().get(id)}>
                {(item) => (
                  <box
                    onMouseOver={() => setHover(id)}
                    onMouseOut={() => setHover(undefined)}
                    onMouseUp={() => props.openForm(item())}
                    backgroundColor={
                      hover() === id ? theme.decrease(theme.background.raised.base) : theme.background.raised.base
                    }
                  >
                    {/* The same status role as a permission row (both wait on the user); the marker tells them apart. */}
                    <text fg={theme.text.base} wrapMode="none" truncate minWidth={0}>
                      <span style={{ fg: theme.text.feedback.warning.base }}>{`${USER_TASK_MARKS.question} `}</span>
                      {pendingFormLine(item())}
                    </text>
                  </box>
                )}
              </Show>
            )}
          </For>
          <Show when={total() > VISIBLE_ASKS}>
            <text fg={theme.text.muted}>+{total() - VISIBLE_ASKS} more</text>
          </Show>
        </box>
      </box>
    </Show>
  )
}
