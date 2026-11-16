// ACF CP-ocp-104 §2.4: the asks list. Permission questions waiting in sessions other than the ones this view's own
// prompt shows, listed above the prompt without taking focus, so the user can answer any of them from wherever they
// are. Selecting one opens the native permission prompt for that request; its reply goes to the asking session.
import { createSignal, For, Show } from "solid-js"
import type { PermissionRequest, SessionInfo } from "@opencode/client"
import { useTheme } from "../../context/theme"
import { SplitBorder } from "../../ui/border"
import { permissionPresentation } from "../../util/permission"
import { projectName } from "../../util/project"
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

/** Every pending question outside `own`, the sessions this view's prompt already shows. */
export function pendingAsks(source: Source, own: ReadonlySet<string>): PendingAsk[] {
  return source
    .sessions()
    .filter((sessionID) => !own.has(sessionID))
    .flatMap((sessionID) => {
      const session = source.session(sessionID)
      const path = sessionPath(source.session, sessionID)
      const missing = path[0]?.parentID
      const place =
        path.length === 0 ? sessionID : [...(missing ? [missing] : []), ...path.map(breadcrumbLabel)].join(" › ")
      const project = session ? projectName(source.project(session.projectID)) || undefined : undefined
      const tasks = source.tasks?.(sessionID)
      return (source.list(sessionID) ?? []).map((request) => ({
        request,
        place,
        agent: session?.agent,
        project,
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

export function pendingAskLine(ask: PendingAsk) {
  return [`${ask.place}${ask.agent ? ` (${ask.agent})` : ""}`, ask.project, ask.title]
    .filter((item) => item !== undefined && item !== "")
    .join(" · ")
}

/** Up to three native question rows, each with an optional compact held-work line, then a count. No pending: no rows. */
export function PendingAsksList(props: { asks: readonly PendingAsk[]; onSelect: (ask: PendingAsk) => void }) {
  const theme = useTheme()
  const [hover, setHover] = createSignal<string>()
  return (
    <Show when={props.asks.length > 0}>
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
                  <span style={{ fg: theme.text.feedback.warning.base }}>△ </span>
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
          <Show when={props.asks.length > VISIBLE_ASKS}>
            <text fg={theme.text.muted}>+{props.asks.length - VISIBLE_ASKS} more</text>
          </Show>
        </box>
      </box>
    </Show>
  )
}
