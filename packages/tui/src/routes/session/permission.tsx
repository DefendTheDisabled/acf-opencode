import { createStore } from "solid-js/store"
import { createEffect, createMemo, For, Match, Show, Switch } from "solid-js"
import { Portal, useRenderer, useTerminalDimensions, type JSX } from "@opentui/solid"
import type { TextareaRenderable } from "@opentui/core"
import { useTheme, useThemes } from "../../context/theme"
import type { PermissionReplyInput, PermissionRequest } from "@opencode/client"
import { SplitBorder } from "../../ui/border"
import { useData } from "../../context/data"
import { filetype } from "../../util/filetype"
import {
  continueLoopOnDeny,
  permissionAlwaysLines,
  permissionOptionLabel,
  permissionPetition,
  permissionPresentation,
  permissionTemporaryLines,
} from "../../util/permission"
import type { MetadataDisplay } from "../../util/permission-metadata"
import { getScrollAcceleration } from "../../util/scroll"
import { useConfig, useCursorStyle } from "../../config"
import { Keymap } from "../../context/keymap"
import { useInteractivity } from "../../context/interactivity"
import { usePathFormatter } from "../../context/path-format"
import { SimulationSemantics } from "../../simulation/semantics"
import { PatchDiff } from "../../component/patch-diff"
import { useToast } from "../../ui/toast"

type PermissionStage = "permission" | "always" | "reject"

// The viewport a body scrolls in when it is taller than the prompt. `flat` leaves the content unscrolled, for a body
// that sits inside a petition's own viewport (PetitionBody) rather than in a second one nested in it.
function Scroll(props: { flat?: boolean; children: JSX.Element }) {
  const theme = useTheme()
  const config = useConfig().data
  const scrollAcceleration = createMemo(() => getScrollAcceleration(config))
  return (
    <Show when={!props.flat} fallback={props.children}>
      <scrollbox
        height="100%"
        scrollAcceleration={scrollAcceleration()}
        verticalScrollbarOptions={{
          trackOptions: {
            backgroundColor: theme.background.base,
            foregroundColor: theme.scrollbar.base,
          },
        }}
      >
        {props.children}
      </scrollbox>
    </Show>
  )
}

function EditBody(props: { file?: string; diff?: string; patch?: string; flat?: boolean }) {
  const theme = useTheme()
  const themes = useThemes()
  const syntax = themes.currentSyntax
  const config = useConfig().data
  const dimensions = useTerminalDimensions()

  const filepath = createMemo(() => props.file ?? "")
  const diff = createMemo(() => props.diff ?? "")

  const view = createMemo(() => {
    const diffView = config.diffs?.view
    if (diffView === "unified") return "unified"
    if (diffView === "split") return "split"
    return dimensions().width > 120 ? "split" : "unified"
  })

  const ft = createMemo(() => filetype(filepath()))

  return (
    <box flexDirection="column" gap={1}>
      <Show when={diff()}>
        <Scroll flat={props.flat}>
          <PatchDiff
            diff={diff()}
            hunkFg={theme.diff.text.hunkHeader}
            view={view()}
            filetype={ft()}
            syntaxStyle={syntax()}
            showLineNumbers={true}
            width="100%"
            wrapMode="word"
            fg={theme.text.base}
            addedBg={theme.diff.background.added}
            removedBg={theme.diff.background.removed}
            contextBg={theme.diff.background.context}
            addedSignColor={theme.diff.highlight.added}
            removedSignColor={theme.diff.highlight.removed}
            lineNumberFg={theme.diff.lineNumber.text}
            lineNumberBg={theme.diff.background.context}
            addedLineNumberBg={theme.diff.lineNumber.background.added}
            removedLineNumberBg={theme.diff.lineNumber.background.removed}
          />
        </Scroll>
      </Show>
      <Show when={!diff()}>
        <Show
          when={props.patch}
          fallback={
            <box paddingLeft={1}>
              <text fg={theme.text.muted}>No diff provided</text>
            </box>
          }
        >
          {(patch) => (
            <Scroll flat={props.flat}>
              <code
                filetype="diff"
                drawUnstyledText={false}
                streaming={true}
                syntaxStyle={syntax()}
                content={patch()}
                fg={theme.text.muted}
              />
            </Scroll>
          )}
        </Show>
      </Show>
    </box>
  )
}

// Plugin and MCP request details (ACF CP-ocp-057, v1 CP-004): the producer's reason first, then
// ordered `label: value` rows, then notices. Plain verbatim text, never markdown, so an approved value
// such as SQL containing * _ ` shows exactly as it will run. Only rendered when the request carries
// metadata; otherwise the generic `Tool: <action>` line stays.
// The body scrolls inside the prompt, as EditBody's diff does: a SAMS-sized request (reason plus eight rows)
// is taller than the collapsed prompt (maxHeight 15), and unscrolled rows were squeezed onto each other,
// overwriting the operation and expected_rows rows (v1 CP-004 shows the same overlap; it deferred a scrollbox).
// Safety slots come first, so the collapsed view shows them; fullscreen and scrolling reach the rest.
function MetadataBody(props: { display: MetadataDisplay; flat?: boolean }) {
  const theme = useTheme()
  return (
    <box flexDirection="column" gap={1}>
      <Scroll flat={props.flat}>
        <box flexDirection="column" gap={1} paddingLeft={1}>
          <Show when={props.display.reason}>
            <text fg={theme.text.base}>{props.display.reason}</text>
          </Show>
          <Show when={props.display.reasonMissing}>
            <text fg={theme.text.muted}>(no reason provided)</text>
          </Show>
          <Show when={props.display.rows.length > 0}>
            <box flexDirection="column">
              <For each={props.display.rows}>
                {(row) => (
                  <text fg={theme.text.base}>
                    <span style={{ fg: theme.text.muted }}>{row.label + ": "}</span>
                    {row.value}
                  </text>
                )}
              </For>
            </box>
          </Show>
          <Show when={props.display.notices.length > 0}>
            <box flexDirection="column">
              <For each={props.display.notices}>{(notice) => <text fg={theme.text.muted}>{notice}</text>}</For>
            </box>
          </Show>
        </box>
      </Scroll>
    </box>
  )
}

// An access petition (ACF CP-ocp-061) scrolls with the body under it. A reason is up to 600 characters, taller than
// the collapsed prompt (maxHeight 15) at narrow widths; unscrolled, the rows below the prompt's last were drawn
// outside it. In one viewport the choices stay fixed and the reason and the body both stay reachable, by the wheel or
// in fullscreen. Only a petition uses it, so an ordinary request lays out exactly as before. The right padding keeps
// the last column of every wrapped row clear of the scrollbar: measured at 44 columns, text came out one column wider
// than the space left beside the bar, so the bar covered the last column ("... the agent will wai"). The wrapper keeps
// one row: given none (fullscreen on a 12-row terminal), the scrolling content is clamped to one row and the label and
// the reason are drawn over each other.
function PetitionBody(props: { children: JSX.Element }) {
  return (
    <box flexDirection="column" gap={1} minHeight={1}>
      <Scroll>
        <box flexDirection="column" gap={1} paddingRight={1}>
          {props.children}
        </box>
      </Scroll>
    </box>
  )
}

export function PermissionPrompt(props: { request: PermissionRequest; directory?: string }) {
  // Confirmation and rejection state belong to this request, never its replacement after expiry.
  return (
    <Show when={props.request.id} keyed>
      {(_) => <RequestPrompt request={props.request} directory={props.directory} />}
    </Show>
  )
}

function RequestPrompt(props: { request: PermissionRequest; directory?: string }) {
  const data = useData()
  const toast = useToast()
  const [store, setStore] = createStore({
    stage: "permission" as PermissionStage,
  })
  const pathFormatter = usePathFormatter()
  const session = createMemo(() => data.session.get(props.request.sessionID))
  // The server config of the session's location, where `continue_loop_on_deny` is set (the TUI's own config is
  // cli.json). The current location's config is synced with it; another location's is read here when first needed.
  const location = createMemo(() => {
    const directory = session()?.location.directory
    return directory === undefined ? undefined : { directory }
  })
  // Undefined until the session and its location's config have loaded (or while that load fails).
  const continued = createMemo(() => {
    const ref = location()
    const entries = ref ? data.location.config.list(ref) : undefined
    return entries === undefined ? undefined : continueLoopOnDeny(entries)
  })
  createEffect(() => {
    const ref = location()
    if (ref && data.location.config.list(ref) === undefined) void data.location.config.sync(ref).catch(() => undefined)
  })

  const petition = createMemo(() => permissionPetition(props.request.metadata))

  const toolPart = (tool?: { messageID: string; id: string }) => {
    if (!tool) return undefined
    const message = data.session.message.get(props.request.sessionID, tool.messageID)
    if (message?.type !== "assistant") return undefined
    const part = message.content.find((part) => part.type === "tool" && part.id === tool.id)
    return part?.type === "tool" ? part : undefined
  }

  // The body shows the call the request is for. A petition's own source is the current `request_access` call, which
  // stays the request's source for the transcript highlight; its body shows the declined call the petition names, and
  // only once the loaded current call is `request_access`. Otherwise it falls back to the request's resources rather
  // than show input that was not checked against the call.
  const source = createMemo(() => {
    const current = toolPart(props.request.source)
    const verified = current?.name === "request_access" ? toolPart(petition()?.originalSource) : undefined
    const part = petition() ? verified : current
    if (part && part.state.status !== "streaming")
      return { input: part.state.input, metadata: part.state.metadata, absent: false }
    // ACF CP-ocp-104 §2.4: the request names a call this client has not loaded (another session's question, or a
    // child's call this view has not synced), so its body is shown from the request alone. A petition keeps its own
    // rule above, which already falls back to the request's resources, and its fitted layout.
    return { input: undefined, metadata: undefined, absent: !petition() && props.request.source !== undefined }
  })

  const theme = useTheme()

  function reply(value: PermissionReplyInput["decision"], message?: string) {
    void data.session.permission
      .reply({ sessionID: props.request.sessionID, requestID: props.request.id, decision: value, message })
      .catch((error: unknown) => toast.error(error))
  }

  return (
    <Switch>
      <Match when={store.stage === "always"}>
        <SessionQuestion
          title="Always allow"
          instance={props.request.id}
          body={
            <PetitionBody>
              <box>
                <text fg={theme.text.base}>Action: {props.request.action}</text>
                <text fg={theme.text.muted}>This project, until you remove it.</text>
                <For each={permissionAlwaysLines(props.request)}>
                  {(line) => <text fg={theme.text.base}>{line}</text>}
                </For>
              </box>
            </PetitionBody>
          }
          options={{ confirm: "Confirm", cancel: "Cancel" }}
          escapeKey="cancel"
          fullscreen
          escapeCancels
          onSelect={(option) => {
            setStore("stage", "permission")
            if (option === "confirm" && props.request.save?.length) reply("always")
          }}
        />
      </Match>
      <Match when={store.stage === "reject"}>
        <RejectPrompt
          action={props.request.action}
          instance={props.request.id}
          onConfirm={(message) => {
            reply("reject", message || undefined)
          }}
          onCancel={() => {
            setStore("stage", "permission")
          }}
        />
      </Match>
      <Match when={store.stage === "permission"}>
        {(() => {
          const current = permissionPresentation(
            {
              action: props.request.action,
              resources: props.request.resources,
              metadata: props.request.metadata,
              input: source().input,
              toolMetadata: source().metadata,
              petition: petition(),
              sourceAbsent: source().absent,
            },
            pathFormatter.format,
          )
          const presentationBody = (flat?: boolean) =>
            props.request.action === "edit" ? (
              // ACF CP-ocp-104 2.4: a loaded edit has no lines; one shown from the request alone lists the request's
              // other files and metadata above its diff.
              <Show
                when={current.lines.length > 0}
                fallback={<EditBody file={current.file} diff={current.diff} patch={current.patch} flat={flat} />}
              >
                <box flexDirection="column" gap={1}>
                  <box paddingLeft={1}>
                    <For each={current.lines}>{(line) => <text fg={theme.text.muted}>{line}</text>}</For>
                  </box>
                  <EditBody file={current.file} diff={current.diff} patch={current.patch} flat={flat} />
                </box>
              </Show>
            ) : props.request.action === "external_directory" ? (
              <Show when={current.lines.length > 0}>
                <box paddingLeft={1} gap={1}>
                  <text fg={theme.text.muted}>Patterns</text>
                  <box>
                    <For each={current.lines}>{(line) => <text fg={theme.text.base}>{line}</text>}</For>
                  </box>
                </box>
              </Show>
            ) : current.metadata ? (
              <MetadataBody display={current.metadata} flat={flat} />
            ) : (
              <box paddingLeft={1}>
                <For each={current.lines}>
                  {(line) => (
                    <text
                      fg={
                        props.request.action === "shell" ||
                        props.request.action === "subagent" ||
                        props.request.action === "task"
                          ? theme.text.base
                          : theme.text.muted
                      }
                    >
                      {line}
                    </text>
                  )}
                </For>
              </box>
            )

          const header = () => (
            <box flexDirection="column" gap={0}>
              <box flexDirection="row" gap={1} flexShrink={0}>
                <text fg={theme.text.feedback.warning.base}>{"△"}</text>
                <text fg={theme.text.base}>Permission required</text>
              </box>
              <Show when={props.request.action !== "shell" && current.title}>
                <box flexDirection="row" gap={1} paddingLeft={2} flexShrink={0}>
                  <text fg={theme.text.muted} flexShrink={0}>
                    {current.icon}
                  </text>
                  <text fg={theme.text.base}>{current.title}</text>
                </box>
              </Show>
              <Show when={current.incomplete}>
                {(notice) => (
                  <box paddingLeft={4} flexShrink={0}>
                    <text fg={theme.text.feedback.warning.base}>{notice()}</text>
                  </box>
                )}
              </Show>
            </box>
          )

          // An access petition (ACF CP-ocp-061), above whichever body the original request has, in one viewport with
          // it (so that body does not scroll in a second one). The Always preview below is the native confirmation of a
          // persistent grant and keeps all of its room, so the petition steps aside for it.
          const requestBody = () => (
            <Show when={current.petition} fallback={presentationBody()}>
              {(item) => (
                <PetitionBody>
                  <box flexDirection="column" paddingLeft={3} flexShrink={0}>
                    <text fg={theme.text.feedback.warning.base}>{item().label}</text>
                    <Show when={item().reason}>
                      <text fg={theme.text.base}>{item().reason}</text>
                    </Show>
                  </box>
                  {presentationBody(true)}
                </PetitionBody>
              )}
            </Show>
          )

          const body = (
            <SessionQuestion
              title="Permission required"
              semanticLabel={permissionSemanticLabel(props.request.action, current.title)}
              instance={props.request.id}
              header={header()}
              body={(option) => (
                <Show when={option === "always" || option === "session"} fallback={requestBody()}>
                  <PetitionBody>
                    <box paddingLeft={1}>
                      <For
                        each={
                          option === "session"
                            ? permissionTemporaryLines(props.request)
                            : permissionAlwaysLines(props.request)
                        }
                      >
                        {(line, index) => <text fg={index() === 0 ? theme.text.muted : theme.text.base}>{line}</text>}
                      </For>
                    </box>
                  </PetitionBody>
                </Show>
              )}
              options={
                props.request.save?.length
                  ? {
                      once: permissionOptionLabel("once"),
                      session: permissionOptionLabel("session"),
                      always: permissionOptionLabel("always"),
                      reject: permissionOptionLabel("reject"),
                    }
                  : { once: permissionOptionLabel("once"), reject: permissionOptionLabel("reject") }
              }
              escapeKey="reject"
              stackBelow={props.request.save?.length ? 110 : 80}
              fullscreen
              onSelect={(option) => {
                if (option === "session") {
                  reply("session")
                  return
                }
                if (option === "always") {
                  if (props.request.save?.length) setStore("stage", "always")
                  return
                }
                if (option === "reject") {
                  // A subagent's Reject always asks for a reason. A top-level Reject used to end the turn, so the user
                  // simply typed the next message; with continue_loop_on_deny the agent keeps working, so the reason has
                  // to travel with the reject (ACF CP-ocp-059 v0.6, ported to v2). Enter with an empty box is a plain
                  // reject, and Esc in the box returns here. While the setting is not known yet the box opens too, so a
                  // reason is never lost; only a known "off" sends the reject at once (upstream).
                  if (session()?.parentID || continued() !== false) {
                    setStore("stage", "reject")
                    return
                  }
                  reply("reject")
                  return
                }
                reply("once")
              }}
            />
          )

          return body
        })()}
      </Match>
    </Switch>
  )
}

export function permissionSemanticLabel(action: string, title?: string) {
  return `Permission required: ${title ?? action}`
}

function RejectPrompt(props: {
  action: string
  instance: string
  onConfirm: (message: string) => void
  onCancel: () => void
}) {
  let input: TextareaRenderable
  const enabled = useInteractivity()
  const theme = useTheme()
  const cursorStyle = useCursorStyle()
  const dimensions = useTerminalDimensions()
  const narrow = createMemo(() => dimensions().width < 80)
  Keymap.createLayer(() => ({
    mode: "base",
    commands: [
      {
        id: "app.exit",
        title: "Cancel permission rejection",
        group: "Permission",
        run(_input, event) {
          if (event?.ctrl && event.name === "c" && input.plainText) {
            input.setText("")
            return
          }
          props.onCancel()
        },
      },
      { bind: "escape", title: "Cancel permission rejection", group: "Permission", run: () => props.onCancel() },
      {
        bind: "return",
        title: "Confirm permission rejection",
        group: "Permission",
        run: () => props.onConfirm(input.plainText),
      },
    ],
  }))

  return (
    <box
      id="session.permission.reject"
      ref={SimulationSemantics.bind(() => ({
        instance: props.instance,
        role: "dialog",
        label: `Reject permission: ${props.action}`,
      }))}
      backgroundColor={theme.background.raised.base}
      border={["left"]}
      borderColor={theme.text.feedback.error.base}
      customBorderChars={SplitBorder.customBorderChars}
    >
      <box gap={1} paddingLeft={1} paddingRight={3} paddingTop={1} paddingBottom={1}>
        <box flexDirection="row" gap={1} paddingLeft={1}>
          <text fg={theme.text.feedback.error.base}>{"△"}</text>
          <text fg={theme.text.base}>Reject permission</text>
        </box>
        <box paddingLeft={1}>
          <text fg={theme.text.muted}>Tell OpenCode what to do differently</text>
        </box>
      </box>
      <box
        flexDirection={narrow() ? "column" : "row"}
        flexShrink={0}
        paddingTop={1}
        paddingLeft={2}
        paddingRight={3}
        paddingBottom={1}
        backgroundColor={theme.decrease(theme.background.raised.base)}
        justifyContent={narrow() ? "flex-start" : "space-between"}
        alignItems={narrow() ? "flex-start" : "center"}
        gap={1}
      >
        <textarea
          id="session.permission.reject.message"
          ref={(val: TextareaRenderable) => {
            input = val
            SimulationSemantics.bind(() => ({
              instance: props.instance,
              role: "textbox",
              label: "Rejection reason",
              focused: val.focused,
              disabled: false,
            }))(val)
            val.traits = { status: "REJECT" }
          }}
          focused={enabled()}
          textColor={theme.text.base}
          focusedTextColor={theme.text.base}
          cursorColor={theme.text.base}
          cursorStyle={cursorStyle()}
        />
        <box
          id="session.permission.reject.actions"
          ref={SimulationSemantics.bind(() => ({
            instance: props.instance,
            role: "group",
            label: "Rejection actions",
          }))}
          flexDirection="row"
          gap={2}
          flexShrink={0}
        >
          <box
            id="session.permission.reject.confirm"
            ref={SimulationSemantics.bind(() => ({
              instance: props.instance,
              role: "button",
              label: "Confirm rejection",
              disabled: false,
            }))}
            onMouseUp={() => props.onConfirm(input.plainText)}
          >
            <text fg={theme.text.base}>
              enter <span style={{ fg: theme.text.muted }}>confirm</span>
            </text>
          </box>
          <box
            id="session.permission.reject.cancel"
            ref={SimulationSemantics.bind(() => ({
              instance: props.instance,
              role: "button",
              label: "Cancel rejection",
              disabled: false,
            }))}
            onMouseUp={props.onCancel}
          >
            <text fg={theme.text.base}>
              esc <span style={{ fg: theme.text.muted }}>cancel</span>
            </text>
          </box>
        </box>
      </box>
    </box>
  )
}

export function SessionQuestion<const T extends Record<string, string>>(props: {
  title: string
  semanticLabel?: string
  instance: string
  id?: string
  group?: string
  choicesLabel?: string
  header?: JSX.Element
  body: JSX.Element | ((option: keyof T) => JSX.Element)
  options: T
  escapeKey?: keyof T
  escapeCancels?: boolean
  stackBelow?: number
  fullscreen?: boolean
  onSelect: (option: keyof T) => void
}) {
  const theme = useTheme()
  const dimensions = useTerminalDimensions()
  const keys = Object.keys(props.options) as (keyof T)[]
  const [store, setStore] = createStore({
    selected: keys[0],
    expanded: false,
  })
  const narrow = createMemo(() => dimensions().width < (props.stackBelow ?? 80))
  const shortcuts = Keymap.useShortcuts()
  const id = () => props.id ?? "session.permission"
  const group = () => props.group ?? "Permission"
  const dismiss = () => {
    if (store.expanded && !props.escapeCancels) {
      setStore("expanded", false)
      return
    }
    if (props.escapeKey) props.onSelect(props.escapeKey)
  }

  Keymap.createLayer(() => ({
    mode: "base",
    commands: [
      ...(props.escapeKey
        ? [
            {
              id: "app.exit",
              title: props.escapeKey === "cancel" ? "Cancel confirmation" : "Reject permission",
              group: group(),
              bind: false as const,
              run: dismiss,
            },
          ]
        : []),
      ...(props.fullscreen
        ? [
            {
              id: "permission.prompt.fullscreen",
              title: "Toggle permission fullscreen",
              group: group(),
              bind: false as const,
              run: () => setStore("expanded", (value) => !value),
            },
          ]
        : []),
      ...(keys.length > 1
        ? [
            {
              bind: "left,h",
              title: "Previous option",
              group: group(),
              run: () => {
                const index = keys.indexOf(store.selected)
                setStore("selected", keys[(index - 1 + keys.length) % keys.length])
              },
            },
            {
              bind: "right,l",
              title: "Next option",
              group: group(),
              run: () => {
                const index = keys.indexOf(store.selected)
                setStore("selected", keys[(index + 1) % keys.length])
              },
            },
          ]
        : []),
      {
        bind: "return",
        title: "Select option",
        group: group(),
        run: () => props.onSelect(store.selected),
      },
      ...(props.escapeKey
        ? [
            {
              bind: "escape",
              title: props.escapeKey === "cancel" ? "Cancel confirmation" : "Reject permission",
              group: group(),
              run: dismiss,
            },
          ]
        : []),
    ],
    bindings: [...(props.escapeKey ? ["app.exit"] : []), ...(props.fullscreen ? ["permission.prompt.fullscreen"] : [])],
  }))

  const hint = createMemo(() => (store.expanded ? "minimize" : "fullscreen"))
  useRenderer()

  const content = () => (
    <box
      id={id()}
      ref={SimulationSemantics.bind(() => ({
        instance: props.instance,
        role: "dialog",
        label: props.semanticLabel ?? props.title,
        expanded: store.expanded,
      }))}
      backgroundColor={theme.background.raised.base}
      border={["left"]}
      borderColor={theme.background.action.primary.focused}
      customBorderChars={SplitBorder.customBorderChars}
      {...(store.expanded
        ? { top: dimensions().height * -1 + 1, bottom: 1, left: 2, right: 2, position: "absolute" }
        : {
            top: 0,
            maxHeight: 15,
            bottom: 0,
            left: 0,
            right: 0,
            position: "relative",
          })}
    >
      <box gap={1} paddingLeft={1} paddingRight={3} paddingTop={1} paddingBottom={1} flexGrow={1}>
        <Show
          when={props.header}
          fallback={
            <box flexDirection="row" gap={1} paddingLeft={1} flexShrink={0}>
              <text fg={theme.text.feedback.warning.base}>{"△"}</text>
              <text fg={theme.text.base}>{props.title}</text>
            </box>
          }
        >
          <box paddingLeft={1} flexShrink={0}>
            {props.header}
          </box>
        </Show>
        {typeof props.body === "function" ? props.body(store.selected) : props.body}
      </box>
      <box
        flexDirection={narrow() ? "column" : "row"}
        flexShrink={0}
        gap={1}
        paddingTop={keys.length > 3 && narrow() ? 0 : 1}
        paddingLeft={2}
        paddingRight={3}
        paddingBottom={1}
        backgroundColor={theme.decrease(theme.background.raised.base)}
        justifyContent={narrow() ? "flex-start" : "space-between"}
        alignItems={narrow() ? "flex-start" : "center"}
      >
        <box
          id={`${id()}.actions`}
          ref={SimulationSemantics.bind(() => ({
            instance: props.instance,
            role: "listbox",
            label: props.choicesLabel ?? "Permission choices",
          }))}
          flexDirection="row"
          flexWrap="wrap"
          maxWidth="100%"
          columnGap={1}
          flexShrink={0}
        >
          <For each={keys}>
            {(option) => (
              <box
                id={`${id()}.action.${String(option)}`}
                ref={SimulationSemantics.bind(() => ({
                  instance: props.instance,
                  role: "option",
                  label: props.options[option],
                  focused: option === store.selected,
                  selected: option === store.selected,
                  disabled: false,
                }))}
                paddingLeft={1}
                paddingRight={1}
                backgroundColor={
                  option === store.selected
                    ? theme.background.action.primary.focused
                    : theme.background.action.primary.base
                }
                onMouseMove={() => setStore("selected", option)}
                onMouseUp={() => {
                  setStore("selected", option)
                  props.onSelect(option)
                }}
              >
                <text
                  fg={option === store.selected ? theme.text.action.primary.focused : theme.text.action.primary.base}
                >
                  {props.options[option]}
                </text>
              </box>
            )}
          </For>
        </box>
        <box flexDirection="row" gap={2} flexShrink={0}>
          <Show when={props.fullscreen}>
            <text fg={theme.text.base}>
              {shortcuts.get("permission.prompt.fullscreen")} <span style={{ fg: theme.text.muted }}>{hint()}</span>
            </text>
          </Show>
          <Show when={keys.length > 1}>
            <text fg={theme.text.base}>
              {"⇆"} <span style={{ fg: theme.text.muted }}>select</span>
            </text>
          </Show>
          <text fg={theme.text.base}>
            enter <span style={{ fg: theme.text.muted }}>confirm</span>
          </text>
        </box>
      </box>
    </box>
  )

  return (
    <Show when={!store.expanded} fallback={<Portal>{content()}</Portal>}>
      {content()}
    </Show>
  )
}
