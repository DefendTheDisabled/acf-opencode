// ACF CP-ocp-121 C18, C20, C21: the User Tasks list, "go to message" and the home count. The list is the service's
// open User Tasks, grouped by the session that sent each; choosing one follows it and opens its session at its message.
import { createMemo, createSignal, Show } from "solid-js"
import type { AcfUserTasks } from "@opencode/schema/acf-user-tasks"
import { useData } from "../context/data"
import { Keymap } from "../context/keymap"
import { useRoute } from "../context/route"
import { useTheme } from "../context/theme"
import { DialogSelect } from "../ui/dialog-select"
import { useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { projectName } from "../util/project"
import {
  oneLine,
  USER_TASK_FOLLOW_UNKNOWN,
  userTaskAge,
  userTaskAgent,
  userTaskFollowNotice,
  userTaskGroups,
  userTaskHomeLine,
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
 * "Go to message" (C18): record the follow first, on the session's admission chain, so a reply typed at once is
 * prepared after it; then open the session at the call that sent the task (§14.11), or at its message when the service
 * does not name the call. The service decides whether the follow takes, so nothing here waits for the message to load.
 * A follow that did not take says what that means for the next reply.
 */
export function useGoToUserTask() {
  const data = useData()
  const route = useRoute()
  const toast = useToast()
  return (task: Pick<AcfUserTasks.Task, "id" | "sessionID" | "messageID" | "callID">) => {
    void data.session.userTasks.follow(task.sessionID, task.id).then(
      (result) => {
        const notice = userTaskFollowNotice(result)
        if (notice) toast.show({ message: notice, variant: "warning", duration: 6000 })
      },
      () => toast.show({ message: USER_TASK_FOLLOW_UNKNOWN, variant: "warning", duration: 6000 }),
    )
    route.navigate({
      type: "session",
      sessionID: task.sessionID,
      messageID: task.messageID,
      ...(task.callID ? { partID: task.callID } : {}),
    })
  }
}

export function DialogUserTasks() {
  const data = useData()
  const dialog = useDialog()
  const tasks = useOpenUserTasks()
  const go = useGoToUserTask()
  const options = createMemo(() => {
    const groups = userTaskGroups(tasks(), (projectID) => projectName(data.project.get(projectID)) || undefined)
    const now = Date.now()
    return tasks().map((task) => ({
      value: task.id,
      title: `${userTaskAgent(task)} · ${oneLine(task.subject)}`,
      footer: userTaskAge(task.created, now),
      category: groups.get(task.sessionID),
      onSelect: () => {
        dialog.clear()
        go(task)
      },
    }))
  })
  return (
    <DialogSelect
      title="User Tasks"
      placeholder="Search User Tasks"
      options={options()}
      emptyView={<text>No open User Tasks.</text>}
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
