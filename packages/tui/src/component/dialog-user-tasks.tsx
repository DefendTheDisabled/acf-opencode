// ACF CP-ocp-121 C18, C20, C21: the User Tasks list, "go to message" and the home count. The list is the service's
// open User Tasks, grouped by the session that sent each; choosing one opens its session at its message. CP-ocp-123
// 4.12c: the same list, "Needs you", also holds the permission requests and other questions waiting on the user.
import { createMemo, createSignal, onCleanup, Show, type Signal } from "solid-js"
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
import { DialogSelect } from "../ui/dialog-select"
import { useDialog } from "../ui/dialog"
import { projectName } from "../util/project"
import { oneLine, userTaskAge, userTaskGroups, userTaskHomeLine } from "../util/user-tasks"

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

/** The one "Needs you" list (4.12c): open User Tasks, then permission requests and other questions. */
export function DialogUserTasks() {
  const data = useData()
  const dialog = useDialog()
  const tasks = useOpenUserTasks()
  const go = useGoToUserTask()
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
            category: item.type === "permission" ? "Permission requests" : "Questions",
            onSelect: chosen(() => {
              if (item.type === "form") return source.opener(item.form)
              source.opener.invalidate()
              source.answer(item.ask)
            }),
          }))
        : []),
    ]
  })
  return (
    <DialogSelect
      title="Needs you"
      placeholder="Search User Tasks and questions"
      options={options()}
      emptyView={<text>Nothing needs you.</text>}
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
