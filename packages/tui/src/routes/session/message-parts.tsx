import { createMemo, createSignal, Match, Show, Switch } from "solid-js"
import { RGBA, TextAttributes, type MarkdownRenderable, type MouseEvent } from "@opentui/core"
import { useRenderer, type JSX } from "@opentui/solid"
import type {
  SessionMessageAssistant,
  SessionMessageAssistantReasoning,
  SessionMessageAssistantText,
} from "@opencode/client"
import { Spinner } from "../../component/spinner"
import { createSyntaxStyleMemo, useTheme, useThemes } from "../../context/theme"
import { reasoningSummary } from "../../context/thinking"
import { usePlugin } from "../../plugin/context"
import { SplitBorder } from "../../ui/border"
import { usePathClick } from "../../ui/path-click"
import { createWindowsPathContent } from "../../ui/windows-path-content"
import { Locale } from "../../util/locale"
import { use } from "./render-context"
import { generateThinkingSyntax } from "./thinking-syntax"
import { canonicalToolName } from "../../util/tool-display"
import { useSessionLinks } from "../../ui/session-link"
import { useFindHighlight } from "./find-view"

export const INLINE_TOOL_ICON_WIDTH = 2

const toolDisplays = new Set([
  "shell",
  "glob",
  "read",
  "grep",
  "webfetch",
  "websearch",
  "write",
  "edit",
  "subagent",
  "execute",
  "patch",
  "todowrite",
  "question",
  "skill",
])

export function toolDisplay(tool: string) {
  const normalized = canonicalToolName(tool)
  return toolDisplays.has(normalized) ? normalized : "generic"
}

export function ReasoningPart(props: {
  last: boolean
  part: SessionMessageAssistantReasoning
  message: SessionMessageAssistant
}) {
  const theme = useTheme()
  const ctx = use()
  // Collapsed by default in hide mode: a single line throughout, so the
  // layout never shifts. Click to open the full markdown block, click to close.
  const [expanded, setExpanded] = createSignal(false)

  const content = createMemo(() => reasoningContent(props.part))
  const isDone = createMemo(
    () => props.part.time?.completed !== undefined || props.message.time.completed !== undefined,
  )
  const inMinimal = createMemo(() => ctx.thinkingMode() === "hide")
  const duration = createMemo(() => {
    const end = props.part.time?.completed ?? props.message.time.completed
    const start = props.part.time?.created ?? props.message.time.created
    return end === undefined ? 0 : Math.max(0, end - start)
  })
  const summary = createMemo(() => reasoningSummary(content()))
  const toggle = () => {
    if (!inMinimal()) return
    setExpanded((prev) => !prev)
  }

  return (
    <Show when={content()}>
      <box paddingLeft={3} flexDirection="column" flexShrink={0}>
        <box
          border={!inMinimal() || expanded() ? ["left"] : undefined}
          customBorderChars={SplitBorder.customBorderChars}
          borderColor={theme.decrease(theme.background.base)}
          paddingLeft={!inMinimal() || expanded() ? 1 : 0}
        >
          <box onMouseUp={toggle}>
            <ReasoningHeader
              toggleable={inMinimal()}
              open={!inMinimal() || expanded()}
              done={isDone()}
              title={inMinimal() && !expanded() ? summary().title : null}
              duration={isDone() ? Locale.duration(duration()) : undefined}
            />
          </box>
        </box>
        <Show when={!inMinimal() || expanded()}>
          <box marginTop={1}>
            <box
              border={["left"]}
              customBorderChars={SplitBorder.customBorderChars}
              borderColor={theme.decrease(theme.background.base)}
              paddingLeft={inMinimal() ? 3 : 1}
            >
              <ReasoningBody content={content()} streaming={!isDone()} sourceStreaming={true} />
            </box>
          </box>
        </Show>
      </box>
    </Show>
  )
}

/**
 * Reasoning in the reasoning colors. Rendered mode draws it with OpenTUI's native Markdown, as answers are drawn, so
 * none of it goes to the highlighter; source mode keeps the highlighted Markdown source.
 */
export function ReasoningBody(props: { content: string; streaming: boolean; sourceStreaming: boolean }) {
  const ctx = use()
  const theme = useTheme()
  const { currentSyntax: syntax } = useThemes()
  const renderer = useRenderer()
  // ACF: absolute paths are clickable in both highlighted source and rendered reasoning.
  const onPathClick = usePathClick()
  const rendered = () => ctx.markdownMode() === "rendered"
  const markdown = createWindowsPathContent(
    () => props.content,
    () => props.streaming,
    renderer.clock,
    rendered,
  )
  const thinkingSyntax = createSyntaxStyleMemo(() =>
    generateThinkingSyntax(syntax(), theme.text.muted, renderer.nativeScene),
  )
  return (
    <Show
      when={rendered()}
      fallback={
        <code
          filetype="markdown"
          drawUnstyledText={false}
          streaming={props.sourceStreaming}
          syntaxStyle={thinkingSyntax()}
          content={props.content}
          conceal={false}
          fg={theme.text.muted}
          onMouseUp={onPathClick}
        />
      }
    >
      <markdown
        syntaxStyle={thinkingSyntax()}
        content={markdown()}
        streaming={props.streaming}
        tableOptions={{ style: "grid", cellPaddingX: 1, borderColor: theme.border.base }}
        conceal={true}
        fg={theme.text.muted}
        onMouseUp={onPathClick}
      />
    </Show>
  )
}

export function reasoningContent(part: SessionMessageAssistantReasoning) {
  // OpenRouter encrypts some reasoning blocks; drop the placeholder.
  return part.text.replace("[REDACTED]", "").trim()
}

function ReasoningHeader(props: {
  toggleable: boolean
  open: boolean
  done: boolean
  title: string | null
  duration?: string
}) {
  const theme = useTheme()
  const fg = () =>
    props.open
      ? RGBA.fromValues(
          theme.text.feedback.warning.base.r,
          theme.text.feedback.warning.base.g,
          theme.text.feedback.warning.base.b,
          0.6,
        )
      : theme.text.feedback.warning.base

  return (
    <Switch>
      <Match when={!props.done}>
        <box flexDirection="row">
          <Spinner color={fg()}>{props.title ? "Thinking: " + props.title : "Thinking"}</Spinner>
        </box>
      </Match>
      <Match when={true}>
        <text fg={fg()} wrapMode="none">
          <Show when={props.toggleable}>
            <span>{props.open ? "- " : "+ "}</span>
          </Show>
          <span>Thought</span>
          <Show when={props.title || props.duration}>
            <span>: </span>
          </Show>
          <Show when={props.title}>
            <span>{props.title}</span>
          </Show>
          <Show when={props.duration}>
            <span>
              {props.title ? " · " : ""}
              {props.duration}
            </span>
          </Show>
        </text>
      </Match>
    </Switch>
  )
}

export function TextPart(props: {
  last: boolean
  part: SessionMessageAssistantText
  partID: string
  message: SessionMessageAssistant
}) {
  const links = useSessionLinks()
  const find = useFindHighlight(() => ({
    messageID: props.message.id,
    partID: props.partID,
    text: props.part.text.trim(),
  }))
  return (
    <Show when={props.part.text.trim()}>
      <box paddingLeft={3} flexShrink={0}>
        <AssistantMarkdown
          decorate={(node) => {
            links(node)
            find(node)
          }}
          content={props.part.text.trim()}
          streaming={props.message.time.completed === undefined}
        />
      </box>
    </Show>
  )
}

/**
 * Markdown rendered as an assistant reply is: the reply's own text, and (ACF CP-ocp-121 §14.4) the explanation a User
 * Task call carries, so headings, lists, code blocks, theme colours and path clicks match.
 */
export function AssistantMarkdown(props: {
  content: string
  streaming: boolean
  decorate?: (node: MarkdownRenderable) => void
}) {
  const ctx = use()
  const theme = useTheme()
  const { currentSyntax: syntax } = useThemes()
  const plugins = usePlugin()
  // ACF: native session targets claim their click first in Markdown's ref. The enclosing box handles remaining
  // plain paths and lets explicit Markdown links bubble to the session route, without replacing the ref's handler.
  const onPathClick = usePathClick()
  const rendered = () => ctx.markdownMode() === "rendered"
  const markdown = createWindowsPathContent(
    () => props.content,
    () => props.streaming,
    useRenderer().clock,
    rendered,
  )
  return (
    <box flexShrink={0} onMouseUp={onPathClick}>
      {/* Configure custom nodes before parsing; apply content before streaming so completion keeps the final tokens. */}
      <markdown
        ref={(node) => props.decorate?.(node)}
        syntaxStyle={syntax()}
        renderBlock={plugins.markdown()}
        content={markdown()}
        streaming={props.streaming}
        tableOptions={{ style: "grid", cellPaddingX: 1, borderColor: theme.border.base }}
        conceal={rendered()}
        fg={theme.markdown.text}
        bg={theme.background.base}
      />
    </box>
  )
}

export function InlineToolRow(props: {
  icon: string
  iconColor?: RGBA
  color?: RGBA
  errorColor?: RGBA
  failed?: boolean
  denied?: boolean
  error?: string
  errorExpanded?: boolean
  complete: unknown
  pending: string
  failure?: string
  spinner?: boolean
  status?: JSX.Element
  /** A status line under the text, cut at the row's width rather than wrapped (CP-ocp-072). A row given one keeps the
   * same layout running and finished - icon or spinner in a fixed gutter - so neither the title's wrapping nor the
   * row's height changes as the status does. */
  detail?: string
  detailColor?: RGBA
  children: JSX.Element
  onMouseOver?: () => void
  onMouseOut?: () => void
  onMouseUp?: (event: MouseEvent) => void
}) {
  return (
    <box paddingLeft={3} onMouseOver={props.onMouseOver} onMouseOut={props.onMouseOut} onMouseUp={props.onMouseUp}>
      <Show when={props.detail !== undefined} fallback={<InlineToolRowBody {...props} />}>
        <box flexDirection="row">
          <box width={INLINE_TOOL_ICON_WIDTH} flexShrink={0}>
            <Show when={props.spinner} fallback={<text fg={props.iconColor ?? props.color}>{props.icon}</text>}>
              <Spinner color={props.color} />
            </Show>
          </box>
          <Show
            when={props.status}
            fallback={
              <text flexGrow={1} fg={props.color}>
                {props.children}
              </text>
            }
          >
            {(status) => (
              <InlineToolLabel color={props.color} status={status()}>
                {props.children}
              </InlineToolLabel>
            )}
          </Show>
        </box>
        <box paddingLeft={INLINE_TOOL_ICON_WIDTH}>
          <text fg={props.detailColor ?? props.color} wrapMode="none" truncate={true}>
            {props.detail}
          </text>
        </box>
      </Show>
      <Show when={props.failed && props.errorExpanded}>
        <box paddingLeft={INLINE_TOOL_ICON_WIDTH}>
          <text fg={props.errorColor}>{props.error}</text>
        </box>
      </Show>
    </box>
  )
}

function InlineToolRowBody(props: Parameters<typeof InlineToolRow>[0]) {
  return (
    <>
      <Switch>
        <Match when={props.spinner}>
          <Show when={props.status} fallback={<Spinner color={props.color} children={props.children} />}>
            {(status) => (
              <box flexDirection="row" gap={1}>
                <Spinner color={props.color} />
                <InlineToolLabel color={props.color} status={status()}>
                  {props.children}
                </InlineToolLabel>
              </box>
            )}
          </Show>
        </Match>
        <Match when={true}>
          <Show fallback={<Spinner color={props.color}>{props.pending}</Spinner>} when={props.complete || props.failed}>
            <box flexDirection="row">
              <text
                width={INLINE_TOOL_ICON_WIDTH}
                fg={props.failed ? props.errorColor : (props.iconColor ?? props.color)}
                attributes={props.denied ? TextAttributes.STRIKETHROUGH : undefined}
              >
                {props.icon}
              </text>
              <Show
                when={props.status}
                fallback={
                  <text
                    flexGrow={1}
                    fg={props.failed ? props.errorColor : props.color}
                    attributes={props.denied ? TextAttributes.STRIKETHROUGH : undefined}
                  >
                    {props.failed && !props.complete ? (props.failure ?? props.children) : props.children}
                  </text>
                }
              >
                {(status) => (
                  <InlineToolLabel
                    color={props.failed ? props.errorColor : props.color}
                    denied={props.denied}
                    status={status()}
                  >
                    {props.failed && !props.complete ? (props.failure ?? props.children) : props.children}
                  </InlineToolLabel>
                )}
              </Show>
            </box>
          </Show>
        </Match>
      </Switch>
    </>
  )
}

function InlineToolLabel(props: { color?: RGBA; denied?: boolean; status: JSX.Element; children: JSX.Element }) {
  return (
    <box flexDirection="row" flexWrap="wrap" columnGap={1} flexGrow={1}>
      <text
        maxWidth="100%"
        flexShrink={0}
        fg={props.color}
        attributes={props.denied ? TextAttributes.STRIKETHROUGH : undefined}
      >
        {props.children}
      </text>
      {props.status}
    </box>
  )
}
