// ACF CP-ocp-121 C18, C20, C21: the User Tasks list, "go to message" and the home count. The list is the service's
// open User Tasks, grouped by the session that sent each; choosing one opens its session at its message.
import { createMemo, createSignal, Show } from "solid-js"
import type { AcfUserTasks } from "@opencode/schema/acf-user-tasks"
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
      title: oneLine(task.subject),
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
