// ACF CP-ocp-121 C18, C20, C21: the User Tasks list, "go to message" and the home count. The list is the service's
// open User Tasks, grouped by the session that sent each; choosing one opens its session at its message. CP-ocp-123
// 4.12c: the same list, "Needs you", also holds the permission requests and other questions waiting on the user.
import { createMemo, createSignal, onCleanup, Show, type Signal } from "solid-js"
import { TextAttributes } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import type { AcfUserTasks } from "@opencode/schema/acf-user-tasks"
import {
  pendingItems,
  pendingOption,
  type PendingAsk,
  type PendingForm,
  type PendingFormOpener,
} from "../routes/session/pending-asks"
import { useData } from "../context/data"
import { Keymap } from "../context/keymap"
import { useRoute } from "../context/route"
import { useTheme } from "../context/theme"
import { useNewDesigns } from "../config"
import { DialogSelect } from "../ui/dialog-select"
import { useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { projectName } from "../util/project"
import {
  NEEDS_YOU_SECTIONS,
  oneLine,
  USER_TASK_GONE_NOTICE,
  userTaskAge,
  userTaskEndedLine,
  userTaskGroups,
  userTaskHomeLine,
  userTaskReadFailure,
} from "../util/user-tasks"

/** The open User Tasks the store holds, or none while the service offers none. */
export function useOpenUserTasks() {
  const data = useData()
  return createMemo(() => {
    const list = data.session.userTasks.get()
    return list.enabled ? list.tasks : []
  })
}

/**
 * §14.11: whether the service lists an open User Task sent by this call. A message can hold more than one call, and a
 * call ID can repeat between messages, so the message and the call together name it.
 */
export function useListedUserTaskCall() {
  const tasks = useOpenUserTasks()
  const listed = createMemo(
    () => new Set(tasks().flatMap((task) => (task.callID ? [JSON.stringify([task.messageID, task.callID])] : []))),
  )
  return (messageID: string, callID: string) => listed().has(JSON.stringify([messageID, callID]))
}

/**
 * "Go to message" (C18; CP-ocp-123 4.12a, no follow): open the session at the call that sent the task (§14.11), or at
 * its message when the service does not name the call. A task whose call is not waiting is answered from the composer
 * there (reply mode); a waiting one is answered on its form.
 */
export function useGoToUserTask() {
  const route = useRoute()
  return (task: Pick<AcfUserTasks.Task, "id" | "sessionID" | "messageID" | "callID" | "waiting">) => {
    route.navigate({
      type: "session",
      sessionID: task.sessionID,
      messageID: task.messageID,
      ...(task.callID ? { partID: task.callID } : {}),
      ...(task.waiting ? {} : { reply: task.id }),
    })
  }
}

/**
 * CP-ocp-123 4.12c: what "Needs you" lists besides User Tasks in the view it opens from, and how each is answered
 * there. In a session view: the banner's own permission and form sets, a permission answered in place, a form opened
 * through the view's one opener. From home: every one, a permission opening its family's root.
 */
export type NeedsYouSource = {
  readonly asks: () => readonly PendingAsk[]
  readonly forms: () => readonly PendingForm[]
  readonly answer: (ask: PendingAsk) => void
  readonly opener: PendingFormOpener
}

// The view shown now registers its source, so the application's command opens the list with that view's sets. One
// per application, keyed by its renderer.
const sources = new WeakMap<object, Signal<NeedsYouSource | undefined>>()
function useShownSource() {
  const renderer = useRenderer()
  const found = sources.get(renderer)
  if (found) return found
  const created = createSignal<NeedsYouSource>()
  sources.set(renderer, created)
  return created
}

/** Registers this view's source for the life of the view. */
export function useNeedsYouSource(source: NeedsYouSource) {
  const [, setShown] = useShownSource()
  setShown(() => source)
  onCleanup(() => setShown((current) => (current === source ? undefined : current)))
}

/** CP-ocp-125 4.2: the recently ended User Tasks the store holds, or none while the service offers none. */
export function useRecentUserTasks() {
  const data = useData()
  return createMemo(() => {
    const list = data.session.userTasks.get()
    return list.enabled ? list.recent : []
  })
}

/**
 * CP-ocp-125 4.5a: open an ended task's session at its call, which shows the call and its explanation. It never enters
 * reply mode, since the task is over. A gone task's call was undone: a toast says so, and nothing opens.
 */
export function useGoToEndedUserTask() {
  const route = useRoute()
  const toast = useToast()
  return (
    item: Pick<AcfUserTasks.Ended, "ended"> & { task: Pick<AcfUserTasks.Task, "sessionID" | "messageID" | "callID"> },
  ) => {
    if (item.ended === "gone") return toast.show({ message: USER_TASK_GONE_NOTICE, variant: "info" })
    route.navigate({
      type: "session",
      sessionID: item.task.sessionID,
      messageID: item.task.messageID,
      ...(item.task.callID ? { partID: item.task.callID } : {}),
    })
  }
}

/**
 * The one "Needs you" list (4.12c): open User Tasks, then permission requests and other questions; CP-ocp-125 4.5a:
 * then the recently ended User Tasks, last.
 */
export function DialogUserTasks() {
  const data = useData()
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const newDesigns = useNewDesigns()
  const tasks = useOpenUserTasks()
  const recent = useRecentUserTasks()
  const go = useGoToUserTask()
  const goEnded = useGoToEndedUserTask()
  const [shownSource] = useShownSource()
  const options = createMemo(() => {
    const groups = userTaskGroups(tasks(), (projectID) => projectName(data.project.get(projectID)) || undefined)
    const now = Date.now()
    const source = shownSource()
    const chosen = (run: () => void) => () => {
      dialog.clear()
      run()
    }
    return [
      ...tasks().map((task) => ({
        value: task.id,
        title: oneLine(task.subject),
        footer: [userTaskAge(task.created, now), ...(task.waiting ? ["waiting"] : [])].join(" · "),
        category: groups.get(task.sessionID),
        onSelect: chosen(() => {
          source?.opener.invalidate()
          go(task)
        }),
      })),
      ...(source
        ? pendingItems(source.asks(), source.forms()).map((item) => ({
            ...pendingOption(item),
            category: item.type === "permission" ? NEEDS_YOU_SECTIONS.permissions : NEEDS_YOU_SECTIONS.questions,
            onSelect: chosen(() => {
              if (item.type === "form") return source.opener(item.form)
              source.opener.invalidate()
              source.answer(item.ask)
            }),
          }))
        : []),
      ...recent().map((item) => ({
        value: item.task.id,
        title: oneLine(item.task.subject),
        footer: userTaskEndedLine(item, now),
        category: NEEDS_YOU_SECTIONS.recent,
        // A gone row keeps the list open: its toast says why nothing opens.
        onSelect:
          item.ended === "gone"
            ? () => goEnded(item)
            : chosen(() => {
                source?.opener.invalidate()
                goEnded(item)
              }),
      })),
    ]
  })
  // CP-ocp-125 4.5a (S4): after a failed read, the list says so above what it still shows.
  const status = () => data.session.userTasks.status()
  const empty = () => options().length === 0
  const failure = () => {
    const read = status()
    if (!read.failed || (empty() && !read.read)) return undefined
    return userTaskReadFailure(read.read)
  }
  return (
    <DialogSelect
      title="Needs you"
      titleView={
        failure() === undefined ? undefined : (
          <box flexDirection="column">
            <text attributes={newDesigns() ? undefined : TextAttributes.BOLD} fg={theme.text.base}>
              Needs you
            </text>
            <text fg={theme.text.muted}>{failure()}</text>
          </box>
        )
      }
      placeholder="Search User Tasks and questions"
      options={options()}
      emptyView={<text>{status().failed && !status().read ? userTaskReadFailure(false) : "Nothing needs you."}</text>}
    />
  )
}

/** One line on the home screen while User Tasks are open; a click opens the list (C21). */
export function UserTasksCount() {
  const theme = useTheme()
  const keymap = Keymap.use()
  const shortcut = Keymap.useShortcut("session.user_tasks")
  const tasks = useOpenUserTasks()
  const [hover, setHover] = createSignal(false)
  return (
    <Show when={tasks().length > 0}>
      <box
        flexDirection="row"
        justifyContent="center"
        onMouseOver={() => setHover(true)}
        onMouseOut={() => setHover(false)}
        onMouseUp={() => keymap.dispatch("session.user_tasks")}
      >
        <text fg={hover() ? theme.text.base : theme.text.feedback.info.base}>
          {userTaskHomeLine(tasks().length, shortcut())}
        </text>
      </box>
    </Show>
  )
}
