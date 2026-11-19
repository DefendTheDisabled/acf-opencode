import { Plugin } from "@opencode/plugin/tui"
import { createEffect, createMemo, createSignal, Match, Show, Switch, type JSX } from "solid-js"
import { contextUsage, formatContextUsage } from "../../util/session"
import { useTerminalDimensions } from "@opentui/solid"
import { TextAttributes } from "@opentui/core"
import { useInteractivity } from "../../context/interactivity"
import { stringWidth } from "../../util/string-width"
import { Spinner } from "../../component/spinner"
import { useData } from "../../context/data"
import { useSessionTerminals } from "../../context/session-terminals"
import { familyShells, syncFamilyShells } from "../../routes/session/session-window"
import { createGoal, GoalStatus } from "./goal"
import { useInterlinkView } from "../../context/interlink"
import { interlinkCount } from "../../util/interlink-view"

const money = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
})

export function PromptFooter(props: {
  context: Plugin.Context
  sessionID?: string
  mode: "normal" | "shell"
  showDetails: boolean
  /**
   * ACF CP-ocp-070 C16 / CP-ocp-101: ACF's styling and click targets, with the family's running shell commands and the
   * session's terminals counted by the registration. Omitted, the footer is upstream's.
   */
  tree?: { shells: number; terminals: number; partners?: number }
}) {
  const tree = () => props.tree !== undefined
  const count = (value: number, noun: string) => (value ? `${value} ${noun}${value === 1 ? "" : "s"}` : undefined)
  const dimensions = useTerminalDimensions()
  const [liveHovered, setLiveHovered] = createSignal(false)
  const subagents = createMemo(() => {
    if (!props.sessionID) return 0
    const count = props.context.data.session
      .family(props.sessionID)
      .filter((id) => id !== props.sessionID && props.context.data.session.status(id) === "running").length
    // ACF CP-ocp-101 v0.5 (maintainer): ACF's count names running child sessions "sessions"; upstream's says "subagents".
    const total = count + (props.tree?.partners ?? 0)
    return total ? `${total} ${props.tree ? "session" : "subagent"}${total === 1 ? "" : "s"}` : undefined
  })
  const shells = createMemo(() => {
    if (!props.sessionID) return 0
    const count = props.context.data.shell
      .list(props.context.location)
      .filter((shell) => shell.metadata.sessionID === props.sessionID).length
    return count ? `${count} shell${count === 1 ? "" : "s"}` : undefined
  })
  const status = createMemo(() => {
    if (!props.sessionID) return []
    const session = props.context.data.session.get(props.sessionID)
    if (!session) return []
    const usage = contextUsage(
      props.context.data.session.message.list(props.sessionID),
      props.context.data.location.model.list(session.location),
      session.revert?.messageID,
    )
    const cost = props.context.data.session.cost(props.sessionID)
    return [
      usage ? formatContextUsage(usage.tokens, usage.percent) : undefined,
      cost > 0 ? money.format(cost) : undefined,
    ].filter((item): item is string => Boolean(item))
  })
  const live = createMemo(() =>
    props.tree ? Boolean(subagents() || props.tree.shells || props.tree.terminals) : Boolean(subagents() || shells()),
  )
  const goal = createGoal(props.context, () => props.sessionID)
  // Prompt hints read as disabled while the session does not own input, e.g. while a side panel is focused.
  const interactive = useInteractivity()
  const shortcut = (id: string) => props.context.keymap.shortcuts(id)[0]
  // ACF CP-ocp-101: ACF's count row (spinner, counts, separators) keeps its room; usage and the palette hint give way.
  const counts = createMemo(() => {
    if (!props.tree || !live()) return 0
    const labels = [subagents(), count(props.tree.shells, "shell"), count(props.tree.terminals, "terminal")].filter(
      (label): label is string => Boolean(label),
    )
    return labels.reduce((sum, label) => sum + stringWidth(label), 0) + 3 * (labels.length - 1) + (subagents() ? 2 : 0)
  })
  const layout = createMemo(() => {
    const command = shortcut("command.palette.show")
    if (status().length === 0) return { usage: false, shortcuts: dimensions().width - counts() >= 44 }
    return promptFooterLayout({
      width: Math.max(0, dimensions().width - counts() - 8),
      usage: status(),
      shortcuts: command ? [`${command} commands`] : [],
    })
  })

  return (
    <Switch>
      <Match when={props.mode === "normal"}>
        <Switch>
          <Match when={goal() || live() || status().length > 0}>
            <box flexDirection="row" flexShrink={(props.showDetails && layout().usage) || tree() ? 0 : 1} minWidth={0}>
              <Show when={live() && !tree()}>
                <box
                  flexShrink={0}
                  onMouseOver={() => setLiveHovered(true)}
                  onMouseOut={() => setLiveHovered(false)}
                  onMouseUp={() => props.context.keymap.dispatch("session.child.first")}
                >
                  <text
                    fg={liveHovered() ? props.context.theme.text.base : props.context.theme.text.muted}
                    wrapMode="none"
                  >
                    <Show when={shortcut("session.child.first")}>
                      {(value) => <span style={{ fg: props.context.theme.text.base }}>{value()} </span>}
                    </Show>
                    <Show when={subagents()}>{(value) => <>{value()}</>}</Show>
                    <Show when={subagents() && shells()}> · </Show>
                    <Show when={shells()}>{(value) => <>{value()}</>}</Show>
                  </text>
                </box>
              </Show>
              <Show when={live() && tree()}>
                {/* ACF CP-ocp-070 C16 / CP-ocp-101: running subagents with a spinner in v1's active-task colour, v1
                    primary, which v2 calls hue.interactive (step 200 is the v1 colour); it opens the Session Tree
                    window. The family's shell commands and the session's terminals are their own targets, opening the
                    window on those views. The counts do not shrink: the location beside them gives way, and the
                    layout above drops usage and the palette hint first. */}
                <box flexDirection="row" flexShrink={0}>
                  <Show when={subagents()}>
                    {(value) => (
                      <FooterTarget context={props.context} command="session.tree">
                        <Spinner color={props.context.theme.hue.interactive[200]}>{value()}</Spinner>
                      </FooterTarget>
                    )}
                  </Show>
                  {/* One fixed place each, kept while its count changes: a rebuilt target loses a click mid-press, and a
                      shared place could change what a press opens. */}
                  <Show when={count(props.tree?.shells ?? 0, "shell")}>
                    {(label) => (
                      <>
                        <Show when={subagents()}>
                          <FooterSeparator context={props.context} />
                        </Show>
                        <FooterTarget context={props.context} label={label()} command="session.shells" />
                      </>
                    )}
                  </Show>
                  <Show when={count(props.tree?.terminals ?? 0, "terminal")}>
                    {(label) => (
                      <>
                        <Show when={subagents() || props.tree?.shells}>
                          <FooterSeparator context={props.context} />
                        </Show>
                        <FooterTarget context={props.context} label={label()} command="terminal.select" />
                      </>
                    )}
                  </Show>
                </box>
              </Show>
              <Show when={props.sessionID && goal()}>
                <Show when={live()}>
                  <text fg={props.context.theme.text.muted} wrapMode="none" flexShrink={0}>
                    {" · "}
                  </text>
                </Show>
                <GoalStatus context={props.context} sessionID={props.sessionID ?? ""} goal={goal} />
              </Show>
              <Show when={props.showDetails && layout().usage && status().length > 0}>
                <text fg={props.context.theme.text.muted} wrapMode="none" flexShrink={0}>
                  <Show when={live() || goal()}> · </Show>
                  {status().join(" · ")}
                </text>
              </Show>
            </box>
          </Match>
          <Match when={props.showDetails && layout().shortcuts}>
            <text
              fg={interactive() ? props.context.theme.text.base : props.context.theme.text.action.primary.disabled}
              attributes={interactive() ? 0 : TextAttributes.DIM}
              flexShrink={0}
            >
              {shortcut("agent.cycle")}{" "}
              <span style={interactive() ? { fg: props.context.theme.text.muted } : {}}>agents</span>
            </text>
          </Match>
        </Switch>
        <Show when={props.showDetails && layout().shortcuts}>
          <text
            fg={interactive() ? props.context.theme.text.base : props.context.theme.text.action.primary.disabled}
            attributes={interactive() ? 0 : TextAttributes.DIM}
            wrapMode="none"
            flexShrink={0}
          >
            {shortcut("command.palette.show")}{" "}
            <span style={interactive() ? { fg: props.context.theme.text.muted } : {}}>commands</span>
          </text>
        </Show>
      </Match>
      <Match when={props.mode === "shell"}>
        <text fg={props.context.theme.text.base} flexShrink={0}>
          esc{" "}
          <span style={{ fg: props.context.theme.text.muted }}>
            {dimensions().width < 44 ? "shell" : "exit shell mode"}
          </span>
        </text>
      </Match>
    </Switch>
  )
}

export default Plugin.define({
  id: "opencode.prompt.footer",
  setup(context) {
    context.ui.slot({
      append: "prompt.footer",
      render: (props) => {
        // ACF CP-ocp-101: always ACF's footer; the counts are what the Session Tree window's Shell and Terminals
        // views list, read the same way.
        const data = useData()
        const terminals = useSessionTerminals()
        const family = createMemo(() => (props.sessionID ? data.session.family(props.sessionID) : []))
        const interlink = useInterlinkView(() => (props.mode === "normal" ? props.sessionID : undefined))
        createEffect(() =>
          syncFamilyShells(
            data,
            family().flatMap((id) => data.session.get(id) ?? []),
          ),
        )
        // CP-ocp-101 v0.5 (maintainer): a terminal counts only while it runs out of sight. The selected terminal is the one
        // the right pane shows: opening the sidebar or a panel deselects it (session-frame.tsx).
        const hidden = () => {
          if (!props.sessionID || !terminals.available()) return 0
          const value = terminals.get(props.sessionID)
          return value.terminals.filter((item) => item.status !== "exited" && item.id !== value.selectedTerminalID)
            .length
        }
        const counts = createMemo(() => ({
          shells: familyShells(data, family()).length,
          terminals: hidden(),
          partners: interlinkCount(
            interlink(),
            new Set(family().filter((id) => id !== props.sessionID && data.session.status(id) === "running")),
          ),
        }))
        return (
          <PromptFooter
            context={context}
            sessionID={props.sessionID}
            mode={props.mode}
            showDetails={props.showDetails}
            tree={counts()}
          />
        )
      },
    })
  },
})

function FooterSeparator(props: { context: Plugin.Context }) {
  return (
    <text fg={props.context.theme.text.muted} wrapMode="none" flexShrink={0}>
      {" · "}
    </text>
  )
}

/**
 * A muted count that opens the Session Tree window on its view; brightens under the pointer. It opens only on a release
 * that follows a press on it: when a count goes to zero mid-click, the target moving into its place must not take the
 * release.
 */
function FooterTarget(props: { context: Plugin.Context; command: string; label?: string; children?: JSX.Element }) {
  const [hovered, setHovered] = createSignal(false)
  let pressed = false
  return (
    <box
      flexShrink={0}
      flexDirection="row"
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => {
        setHovered(false)
        pressed = false
      }}
      onMouseDown={(event: { button: number }) => {
        pressed = event.button === 0
      }}
      onMouseUp={() => {
        if (!pressed) return
        pressed = false
        props.context.keymap.dispatch(props.command)
      }}
    >
      {props.children ?? (
        <text fg={hovered() ? props.context.theme.text.base : props.context.theme.text.muted} wrapMode="none">
          {props.label}
        </text>
      )}
    </box>
  )
}

function promptFooterLayout(input: { width: number; usage: string[]; shortcuts: string[] }) {
  const usage = input.usage.join(" · ")
  const shortcuts = input.shortcuts.join(" · ")
  const available = Math.max(0, input.width - Math.min(28, Math.floor(input.width / 2)))
  if (usage && shortcuts && stringWidth(`${usage} · ${shortcuts}`) <= available) {
    return { usage: true, shortcuts: true }
  }
  if (usage && stringWidth(usage) <= available) return { usage: true, shortcuts: false }
  if (!usage && shortcuts && stringWidth(shortcuts) <= available) return { usage: false, shortcuts: true }
  return { usage: false, shortcuts: false }
}
