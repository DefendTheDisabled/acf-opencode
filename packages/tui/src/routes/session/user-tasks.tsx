// ACF CP-ocp-121 C19, C22: above the composer, the strip (open User Tasks of other sessions) and the bubble (this
// session's), informational rather than a warning; and the sent row's link to the list. A row is "go to message";
// "+N more", or either line when the terminal is short, opens the list. CP-ocp-123 4.12b: the reply line; 4.12h: the
// form's explanation, sized to the layout.
import { createMemo, createSignal, For, Show } from "solid-js"
import { useRenderer } from "@opentui/solid"
import type { AcfUserTasks } from "@opencode/schema/acf-user-tasks"
import { useData, type FormWithLocation } from "../../context/data"
import { USER_TASK_FORM_RESERVE, USER_TASK_TRANSCRIPT_FLOOR, userTaskFormCopy } from "../../util/user-task-form"
import { useSessionTabs } from "../../context/session-tabs"
import { useTheme } from "../../context/theme"
import { SplitBorder } from "../../ui/border"
import { projectName } from "../../util/project"
import {
  userTaskCountLine,
  userTaskLine,
  userTaskOwnLine,
  userTaskReplyLine,
  USER_TASK_MARKS,
  VISIBLE_USER_TASKS,
} from "../../util/user-tasks"

export function UserTasksList(props: {
  sessionID: string
  tasks: readonly AcfUserTasks.Task[]
  compact: boolean
  onSelect: (task: AcfUserTasks.Task) => void
  onOpen: () => void
}) {
  const data = useData()
  const sessionTabs = useSessionTabs()
  const foreign = () => props.tasks.filter((task) => task.sessionID !== props.sessionID)
  const own = () => props.tasks.filter((task) => task.sessionID === props.sessionID)
  // §14.4 F4: a strip row names its project, and says when its session is already a tab in this window. The project
  // list is the one the client loads on connecting (and keeps current); a project it does not know, or knows only as
  // the root, gets no label rather than a read of its own (§14.11).
  const tabbed = (sessionID: string) =>
    sessionTabs.enabled() && sessionTabs.tabs().some((tab) => tab.sessionID === data.session.root(sessionID))
  const stripLine = (task: AcfUserTasks.Task, now: number) =>
    userTaskLine(task, now, {
      project: projectName(data.project.get(task.projectID)) || undefined,
      tab: tabbed(task.sessionID),
    })
  return (
    <>
      <Group
        id="session.user_tasks.strip"
        tasks={foreign()}
        compact={props.compact}
        line={stripLine}
        count={(count) => userTaskCountLine(count, "other")}
        onSelect={props.onSelect}
        onOpen={props.onOpen}
      />
      <Group
        id="session.user_tasks.bubble"
        tasks={own()}
        compact={props.compact}
        line={userTaskOwnLine}
        count={(count) => userTaskCountLine(count, "here")}
        onSelect={props.onSelect}
        onOpen={props.onOpen}
      />
    </>
  )
}

function Group(props: {
  id: string
  tasks: readonly AcfUserTasks.Task[]
  compact: boolean
  line: (task: AcfUserTasks.Task, now: number) => string
  count: (count: number) => string
  onSelect: (task: AcfUserTasks.Task) => void
  onOpen: () => void
}) {
  const theme = useTheme()
  const [hover, setHover] = createSignal<string>()
  const background = (key: string) =>
    hover() === key ? theme.decrease(theme.background.raised.base) : theme.background.raised.base
  const row = (key: string, run: () => void) => ({
    onMouseOver: () => setHover(key),
    onMouseOut: () => setHover(undefined),
    onMouseUp: run,
    backgroundColor: background(key),
  })
  return (
    <Show when={props.tasks.length > 0}>
      <box
        id={props.id}
        marginBottom={1}
        border={["left"]}
        borderColor={theme.text.feedback.info.base}
        customBorderChars={SplitBorder.customBorderChars}
      >
        <box
          width="100%"
          paddingLeft={2}
          paddingRight={1}
          backgroundColor={theme.background.raised.base}
          flexDirection="column"
        >
          <Show
            when={!props.compact}
            fallback={
              <box {...row("count", props.onOpen)}>
                <text fg={theme.text.base} wrapMode="none" truncate minWidth={0}>
                  <span style={{ fg: theme.text.feedback.info.base }}>{`${USER_TASK_MARKS.task} `}</span>
                  {props.count(props.tasks.length)}
                </text>
              </box>
            }
          >
            <For each={props.tasks.slice(0, VISIBLE_USER_TASKS)}>
              {(task) => (
                <box {...row(task.id, () => props.onSelect(task))}>
                  <text fg={theme.text.base} wrapMode="none" truncate minWidth={0}>
                    <span style={{ fg: theme.text.feedback.info.base }}>{`${USER_TASK_MARKS.task} `}</span>
                    {props.line(task, Date.now())}
                  </text>
                </box>
              )}
            </For>
            <Show when={props.tasks.length > VISIBLE_USER_TASKS}>
              <box {...row("more", props.onOpen)}>
                <text fg={theme.text.muted}>+{props.tasks.length - VISIBLE_USER_TASKS} more</text>
              </box>
            </Show>
          </Show>
        </box>
      </box>
    </Show>
  )
}

/** CP-ocp-123 4.12b: the line above the composer while it answers a User Task. A click leaves, as Esc does. */
export function UserTaskReplyLine(props: { subject: string; onLeave: () => void }) {
  const theme = useTheme()
  const [over, setOver] = createSignal(false)
  return (
    <box
      id="session.user_tasks.reply"
      flexShrink={0}
      paddingLeft={2}
      onMouseOver={() => setOver(true)}
      onMouseOut={() => setOver(false)}
      onMouseUp={props.onLeave}
    >
      <text fg={over() ? theme.text.base : theme.text.feedback.info.base} wrapMode="none" truncate minWidth={0}>
        {userTaskReplyLine(props.subject)}
      </text>
    </box>
  )
}

/** The verified User Task sent row's recipient: it opens the list, since the user has no session to open (C22). */
/**
 * CP-ocp-123 4.12h: the root view's form, with a User Task's explanation sized to the space the layout leaves. The
 * view reports the transcript box's height and the form box's width as they lay out. One measurement is taken with
 * the copy then shown, so the transcript's height plus the rows that copy adds is what the region holds whatever the
 * copy: it moves only when a sibling, the terminal or the form changes, and the next copy settles in one step. Reports
 * are applied after the layout pass that made them, never during it. The width counts only once this form's own box
 * has been measured, so a form's first frame adds no rows. Only the field's description changes: the view keeps
 * keying the form by its ID, so its answers and draft stay.
 */
export function useUserTaskFormCopy(form: () => FormWithLocation | undefined) {
  const shown = { added: 0, pending: false, height: undefined as number | undefined }
  const measured = { width: undefined as { id: string; width: number } | undefined }
  const [space, setSpace] = createSignal<number>()
  const [width, setWidth] = createSignal<{ id: string; width: number }>()
  const flush = () => {
    shown.pending = false
    // The box reports one row when the layout gives it none, and a region overflowing below it reports nothing more,
    // so at that floor the copy adds none for the frame; the next measurement, taken without it, is exact. The reserve
    // keeps the transcript above the floor whenever a copy is shown, so an overflow always changes the reading.
    if (shown.height !== undefined)
      setSpace(
        shown.height > USER_TASK_TRANSCRIPT_FLOOR
          ? shown.height + shown.added - USER_TASK_FORM_RESERVE
          : -USER_TASK_FORM_RESERVE,
      )
    if (measured.width !== undefined) setWidth(measured.width)
  }
  const schedule = () => {
    if (shown.pending) return
    shown.pending = true
    queueMicrotask(flush)
  }
  const copy = createMemo(() => {
    const value = form()
    const box = width()
    const result = value
      ? userTaskFormCopy(value, { space: space(), width: box?.id === value.id ? box.width : undefined })
      : undefined
    shown.added = result?.added ?? 0
    return result?.form
  })
  return {
    form: copy,
    transcript(height: number) {
      shown.height = height
      schedule()
    },
    box(id: string, value: number) {
      measured.width = { id, width: value }
      schedule()
    },
  }
}

export function UserTasksLink(props: { label: string; onOpen: () => void }) {
  const theme = useTheme()
  const renderer = useRenderer()
  const [over, setOver] = createSignal(false)
  return (
    <box
      flexShrink={0}
      onMouseOver={() => setOver(true)}
      onMouseOut={() => setOver(false)}
      onMouseUp={(event) => {
        event.stopPropagation()
        if (renderer.getSelection()?.getSelectedText()) return
        props.onOpen()
      }}
    >
      <text fg={over() ? theme.text.base : theme.text.feedback.info.base} wrapMode="none">
        {props.label}
      </text>
    </box>
  )
}
