import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  For,
  Index,
  Match,
  on,
  onCleanup,
  Show,
  Switch,
  untrack,
  type Accessor,
} from "solid-js"
import path from "node:path"
import { EOL, tmpdir } from "node:os"
import { mkdir, writeFile } from "node:fs/promises"
import { useRoute, useRouteData } from "../../context/route"
import { createStore, reconcile } from "solid-js/store"
import { useData } from "../../context/data"
import { SplitBorder } from "../../ui/border"
import { useSessionLinks } from "../../ui/session-link"
import { useTuiPaths, useTuiTerminalEnvironment } from "../../context/runtime"
import { Spinner, SPINNER_FRAMES } from "../../component/spinner"
import { PatchDiff } from "../../component/patch-diff"
import { useTheme, useThemes } from "../../context/theme"
import {
  BoxRenderable,
  ScrollBoxRenderable,
  addDefaultParsers,
  TextAttributes,
  RGBA,
  MouseEvent,
  type KeyEvent,
} from "@opentui/core"
import { Prompt, type PromptOrigin, type PromptRef } from "../../component/prompt"
import {
  isSessionNotFoundError,
  mediaHashFromUri,
  type PromptAttachment,
  type SessionMessageInfo,
  type SessionMessageAssistant,
  type SessionMessageAssistantReasoning,
  type SessionMessageAssistantText,
  type SessionMessageAssistantTool,
  type SessionMessageUser,
  type SessionInfo,
  type ModelInfo,
  type PermissionRequest,
} from "@opencode/client"
import { useLocal } from "../../context/local"
import { Locale } from "../../util/locale"
import { retryCountdown } from "./retry"
import { FilePath } from "../../ui/file-path"
import {
  canonicalToolName,
  executeCalls,
  executeCallSummary,
  finiteNumber,
  toolCallSummary,
  toolDisplayContent,
  toolDisplayMetadata,
  type ExecuteCall,
} from "../../util/tool-display"
import { DialogExecute } from "./dialog-execute"
import { RetryProvider } from "../../component/retry-provider"
import { useRenderer, useTerminalDimensions, type JSX } from "@opentui/solid"
import { useClient } from "../../context/client"
import { useEditorContext } from "../../context/editor"
import { useDialog } from "../../ui/dialog"
import { clickedLink } from "../../ui/link"
import { DialogSelect } from "../../ui/dialog-select"
import { DialogSessionRename } from "../../component/dialog-session-rename"
import { TodoItem } from "../../component/todo-item"
import { DialogImagePreview } from "../../component/dialog-image-preview"
import { createMediaSource } from "../../component/media-source"
import { statusLabel } from "../../component/dialog-workspace-file-changes"
import { DialogMessage } from "./dialog-message"
import { DialogFork } from "./dialog-fork"
import { DialogTimeline } from "./dialog-timeline"
import { DialogGoUpsell } from "../../component/dialog-go-upsell"
import { UsageLimitNotice, useLimitNotice, useUsageAlerts } from "../../component/usage"
import { useStorage } from "../../context/storage"
import { DialogAlert } from "../../ui/dialog-alert"
import { SnapshotNotices } from "@opencode/client/snapshot-notices"
import { useSessionWindow } from "./dialog-session-tree"
import { InteractivityProvider } from "../../context/interactivity"
import { SubagentHeader } from "./header"
import { sessionAgentLabel, taskSelectionLabel } from "@opencode/client/profile-selection"
import { roleProfiles } from "@opencode/client/saved-agent"
import {
  PendingAsksList,
  pendingAsks,
  pendingItems,
  useOpenPendingForm,
  usePendingForms,
  type PendingAsk,
  type PendingItem,
} from "./pending-asks"
import { UserTaskReplyLine, UserTasksLink, UserTasksList, useUserTaskFormCopy } from "./user-tasks"
import {
  DialogUserTasks,
  useGoToUserTask,
  useListedUserTaskCall,
  usePendingAsksSource,
  useOpenUserTasks,
} from "../../component/dialog-user-tasks"
import {
  USER_TASKS_COMPACT_HEIGHT,
  userTaskAnswerLine,
  userTaskAnswerMark,
  userTaskLanding,
  userTaskLandingNotice,
  userTaskQuestionLines,
} from "../../util/user-tasks"
import { filetype } from "../../util/filetype"
import parsers from "../../parsers-config"
import { errorMessage } from "../../util/error"
import { denied, retrySessionSync } from "../../util/session-sync"
import { abort } from "@opencode/util/abort"
import { interruptStep, needsInterruptConfirmation, usePreparedInterrupt } from "../../util/session-interrupt"
import { useToast } from "../../ui/toast"
import stripAnsi from "strip-ansi"
import { usePromptRef } from "../../context/prompt"
import { usePromptRestore } from "../../prompt/restore"
import { useRevert } from "./revert"
import { appendToSessionPrompt } from "../../component/prompt/draft-stash"
import type { ProjectedPrompt } from "../../prompt/codec"
import { deduplicateVisibleImages } from "../../prompt/attachment"
import { useEpilogue } from "../../context/epilogue"
import { normalizePath } from "../../util/path"
import { permissionAutoAnswered } from "../../util/permission"
import { PermissionPrompt } from "./permission"
import { FormPrompt } from "./form"
import { DialogExportOptions } from "../../ui/dialog-export-options"
import { DialogExportResult } from "../../ui/dialog-export-result"
import { useConfig, useNewDesigns, useSessionFindExperiment } from "../../config"
import { useClipboard } from "../../context/clipboard"
import { nextThinkingMode, type ThinkingMode } from "../../context/thinking"
import { getScrollAcceleration } from "../../util/scroll"
import { collapseShellOutput, collapseToolOutput } from "../../util/collapse-tool-output"
import { Keymap, type KeymapCommand } from "../../context/keymap"
import { usePathFormatter } from "../../context/path-format"
import { useLocation } from "../../context/location"
import { Slot } from "../../plugin/render"
import { usePlugin } from "../../plugin/context"
import {
  cacheReuseDrop,
  completeGroupBoundary,
  createSessionRows,
  messageBoundaryIDs,
  resolvePart,
  sessionRowID,
  type CacheUsage,
  type PartRef,
  type SessionRow,
} from "./rows"
import { switchLabel } from "../../util/model"
import { findMessageBoundary, messageNavigationSlack } from "./message-navigation"
import { stringWidth } from "../../util/string-width"
import { useArgs } from "../../context/args"
import { withTimestampedFallback } from "@opencode/util/session-title-fallback"
import { SessionTurn } from "@opencode/util/session-turn"
import { TextBoundary } from "@opencode/util/text-boundary"
import { useSessionTabs, type ScrollAnchor } from "../../context/session-tabs"
import { createSingleFlight } from "../../util/single-flight"
import { createDelayedPresence } from "../../util/delayed-presence"
import { createWindowsPathContent } from "../../ui/windows-path-content"
import { SessionLocationMissing } from "./location-missing"
import { isRecord } from "../../util/record"
import { parseTodos } from "../../util/todo"
import { createHistoryPrepend } from "./history"
import { anchorScroll } from "../../util/scroll-anchor"
import { readSubagentSummary, type SubagentSummary } from "./subagent-history"
import { context, use, type PendingAction } from "./render-context"
import {
  AssistantMarkdown,
  INLINE_TOOL_ICON_WIDTH,
  InlineToolRow,
  ReasoningPart,
  TextPart,
  toolDisplay,
} from "./message-parts"
import { defaultVerbosity, type GroupKind, type SessionEntry } from "./grouping/session"
import { SessionGroupView } from "./group-view"
import { useEntryAnchor } from "./anchor-view"
import { containsAnchor, createTimelineAnchors, groupID } from "./anchors"
import { rowsAfter, rowsBefore, rowWeight } from "./mount-budget"
import { isCarriedCopy, isSentPrompt } from "../../acf/handover"
import { HandoverCarried } from "../../acf/handover-view"
import { interlinkInput, interlinkOn, peerInput } from "../../util/interlink"
import { openTaskLine } from "../../util/interlink-view"
import { useInterlinkAsks } from "../../context/interlink"
import { INTERLINK_ICON, InterlinkRow, InterlinkSessionLink, PeerInterlinkRow } from "./interlink-row"
import { AcfOrigin } from "@opencode/schema/acf-origin"
import { AcfUserTasks } from "@opencode/schema/acf-user-tasks"
import { interlinkPeerLabel, interlinkSent, userTaskCall } from "../../util/interlink-sent"
import { findMatches, findParts, findPattern, sameFindMatch, type FindMatch } from "./find"
import { FindBar, FindText, useFindHighlight } from "./find-view"
export { InlineToolRow } from "./message-parts"
export { toolDisplay } from "./message-parts"

addDefaultParsers(parsers.parsers)

// Exclude temporary bottom space when measuring the real transcript height.
const NAVIGATION_SLACK_ID = "session-navigation-slack"
const BACKGROUND_TOOL_HINT_DELAY = 3_000

// Budgets count rendered entries (see mount-budget.ts); a collapsed group costs one.
// The tail comfortably overfills a tall viewport; older rows mount as the reader approaches them.
const TRANSCRIPT_TAIL_ROWS = 40
const TRANSCRIPT_BACKFILL_CHUNK = 60

export function Session(props: {
  scrollRef?: (scroll: ScrollBoxRenderable | undefined) => void
  verticalTabsWidth: number
  promptMuted?: boolean
  sidebarVisible: boolean
  onToggleSidebar: () => void
  terminals?: boolean
  visibleTerminalID?: string
  onTerminalPicker?: (show: (() => void) | undefined) => void
  width?: number
}) {
  const epilogue = useEpilogue()
  const clipboard = useClipboard()
  const paths = useTuiPaths()
  const writeExport = async (file: string, content: string) => {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, content)
  }
  const route = useRouteData("session")
  const sessionID = route.sessionID
  const { navigate } = useRoute()
  const data = useData()
  const local = useLocal()
  const args = useArgs()
  const configState = useConfig()
  const config = configState.data
  const theme = useTheme()
  const promptRef = usePromptRef()
  const session = createMemo(() => data.session.get(route.sessionID))
  const messages = () => data.session.message.list(route.sessionID)
  const messageIndexes = createMemo(() => new Map(messages().map((message, index) => [message.id, index])))
  const legacy = createMemo(() => SessionTurn.legacy(messages()))
  const messagesBeforeRevert = () => {
    const messageID = session()?.revert?.messageID
    if (!messageID) return messages()
    const index = messages().findIndex((message) => message.id === messageID)
    return index === -1 ? messages() : messages().slice(0, index)
  }
  const messagesFromRevert = () => {
    const messageID = session()?.revert?.messageID
    if (!messageID) return []
    const index = messages().findIndex((message) => message.id === messageID)
    return index === -1 ? [] : messages().slice(index)
  }
  const currentLocation = useLocation()
  const location = createMemo(() => session()?.location ?? currentLocation.ref)

  createEffect(() => currentLocation.set(location()))

  createEffect(() => {
    const title = Locale.truncate(session()?.title ?? "", 50)
    epilogue.session({ title, sessionID: session()?.id })
  })
  onCleanup(() => epilogue.session())
  const descendantSessionIDs = createMemo(() => {
    if (session()?.parentID) return []
    return data.session.family(route.sessionID).filter((id) => id !== route.sessionID)
  })
  // ACF: the view's requests read only the members that have any, in family order, rather than every member's list on
  // each store write while a large family loads. The members change only when one of this family's sessions gains its
  // first request or loses its last, not on requests elsewhere.
  const familyPending = (sessions: () => string[]) =>
    createMemo(
      () => {
        const pending = new Set(sessions())
        if (session()?.parentID || pending.size === 0) return []
        return [route.sessionID, ...descendantSessionIDs()].filter((sessionID) => pending.has(sessionID))
      },
      [],
      { equals: (before, after) => before.length === after.length && before.every((id, index) => id === after[index]) },
    )
  const permissionMembers = familyPending(() => data.session.permission.sessions())
  const formMembers = familyPending(() => data.session.form.sessions())
  const permissions = createMemo(() => {
    // ACF: as upstream's scan did, a family change re-runs this, which retries an automatic approval whose reply failed.
    descendantSessionIDs()
    return permissionMembers().flatMap((sessionID) => data.session.permission.list(sessionID) ?? [])
  })
  // ACF CP-ocp-104 §2.4 (review B-05): the Interlink exchange-limit question is never answered automatically, so in
  // auto-accept mode it is still the one prompted here.
  const promptedPermissions = createMemo(() =>
    local.permission.mode === "autoaccept"
      ? permissions().filter((request) => !permissionAutoAnswered(request.action))
      : permissions(),
  )
  // Apply upstream's sticky selection after ACF filters the auto-answered requests, not before it.
  const promptedPermission = createMemo((previous?: PermissionRequest) => {
    const requests = promptedPermissions()
    return requests.find((request) => request.id === previous?.id) ?? requests[0]
  })
  // ACF CP-ocp-104 §2.4: the asks list. Pending questions this view's own prompt does not show; in a subagent view,
  // whose own prompt shows none, that is every pending question. Selecting one answers it here, in place.
  const askInterlink = useInterlinkAsks(
    () => data.session.permission.sessions(),
    () => config.session?.pending_asks === true && interlinkOn(data.location.config.list(location())) === true,
  )
  const foreignAsks = createMemo(() => {
    if (config.session?.pending_asks !== true) return []
    // ACF: the view's own sessions are the ones of those asking that belong to it.
    const own = new Set(permissionMembers())
    return pendingAsks(
      {
        sessions: () => data.session.permission.sessions(),
        list: (id) => data.session.permission.list(id),
        session: (id) => data.session.get(id),
        project: (id) => data.project.get(id),
        tasks: (id) =>
          openTaskLine(askInterlink(id), id, {
            compact: true,
            title: (caller) => data.session.get(caller)?.title,
          }),
      },
      own,
    )
  })
  // ACF: the questions (forms) waiting outside the sessions whose forms this view shows, as the notice banner lists
  // them; the pending-asks command shares their eligibility and also counts a listed User Task's form (below).
  const foreignForms = usePendingForms(formMembers)
  // ACF CP-ocp-123 4.12d: the command counts a listed User Task's waiting form, which the banner shows as its ◇ row.
  const waitingForms = usePendingForms(formMembers, { shown: false })
  const openForm = useOpenPendingForm()
  const [answering, setAnswering] = createSignal<string>()
  // Gone once the question is answered anywhere, or once it becomes this view's own.
  const answeringAsk = createMemo(() => foreignAsks().find((ask) => ask.request.id === answering()))
  // ACF CP-ocp-121 C19: the service's open User Tasks, kept in step by the application (app.tsx); "go to message"
  // opens a task's session at its message.
  const userTasks = useOpenUserTasks()
  const userTaskListed = useListedUserTaskCall()
  const goToUserTask = useGoToUserTask()
  // ACF CP-ocp-123 4.12b: "go to message" arms reply mode for an open task that is not waiting, before scrolling to
  // its call. Each entry gets a new token, so a late outcome of an earlier answer cannot end a newer reply.
  const [replying, setReplying] = createSignal<{ taskID: string; subject: string; token: number }>()
  let replyToken = 0
  const leaveReply = () => setReplying(undefined)
  // ACF CP-ocp-123 4.12c: every explicit choice in the view wins over a question still finding its family's root.
  const chooseAsk = (ask: PendingAsk) => {
    openForm.invalidate()
    setAnswering(ask.request.id)
  }
  const chooseUserTask = (task: AcfUserTasks.Task) => {
    openForm.invalidate()
    goToUserTask(task)
  }
  // The User Tasks list opened from this view lists the banner's own sets and answers through this view's opener.
  usePendingAsksSource({ asks: foreignAsks, forms: foreignForms, answer: chooseAsk, opener: openForm })
  // ACF: as permissions above, then the location's global forms.
  const forms = createMemo(() =>
    formMembers()
      .flatMap((sessionID) => data.session.form.list(sessionID) ?? [])
      .concat(data.session.form.list("global", location()) ?? []),
  )
  // ACF CP-ocp-123 4.12h: the form shown in the composer's place, with a User Task's explanation sized to the layout.
  const formCopy = useUserTaskFormCopy(() => forms()[0])
  const pendingUsers = createMemo(() =>
    data.session.pending.list(route.sessionID).flatMap((item) => (item.type === "user" ? [item] : [])),
  )
  const pendingDeliveries = createMemo(() => new Map(pendingUsers().map((item) => [item.id, item.delivery])))
  const queuedPrompts = createMemo(() =>
    pendingUsers().flatMap((item) =>
      item.delivery === "queue" ? [{ id: item.id, text: item.payload.text, payload: item.payload }] : [],
    ),
  )
  // ACF CP-ocp-101: the Session Tree window — sessions, shell commands and terminals — replaces upstream's panel.
  const sessionWindow = useSessionWindow({
    session,
    terminals: () => props.terminals,
    visibleTerminalID: () => props.visibleTerminalID,
    restoreFocus: () => promptRef.current?.focus(),
  })
  props.onTerminalPicker?.(() => sessionWindow.open("terminals"))
  onCleanup(() => props.onTerminalPicker?.(undefined))
  const disabled = createMemo(
    () => promptedPermissions().length > 0 || forms().length > 0 || answeringAsk() !== undefined,
  )
  // ACF CP-ocp-123 4.12b: reply mode applies only while the composer's own Prompt is the one shown.
  const activeReply = createMemo(() => {
    const value = replying()
    const current = session()
    if (!value || disabled() || !current || current.parentID) return undefined
    if (currentLocation.error?.location.directory === current.location.directory) return undefined
    return value
  })

  const renderer = useRenderer()
  const dimensions = useTerminalDimensions()
  const thinkingMode = createMemo<ThinkingMode>(() => config.session?.thinking ?? "hide")
  const noticesOpen = createMemo(() => config.session?.notices === "show")
  const showScrollbar = createMemo(() => config.session?.scrollbar ?? false)
  const markdownMode = createMemo(() => config.session?.markdown ?? "rendered")
  const diffWrapMode = createMemo(() => config.diffs?.wrap ?? "word")
  const groupExploration = createMemo(() => config.session?.grouping !== "none")
  const verbosity = createMemo(() => config.session?.verbosity ?? defaultVerbosity)
  // High opens exploration and instruction summaries by default; everything else starts collapsed.
  const groupExpanded = (groupID: string, kind: GroupKind) =>
    sessionTabs.groupExpanded(sessionID, groupID) ??
    (verbosity() === "high" && (kind === "exploration" || kind === "instructions"))
  const groupedKind = (kind: GroupKind) =>
    kind === "reasoning" ? thinkingMode() === "hide" : kind === "exploration" ? groupExploration() : true

  Keymap.createLayer(() => ({
    priority: 10,
    enabled: () => props.sidebarVisible && dimensions().width - props.verticalTabsWidth <= 120 && !disabled(),
    commands: [{ bind: "escape,ctrl+c", title: "Close sidebar", group: "Session", run: props.onToggleSidebar }],
  }))
  const contentWidth = createMemo(() => (props.width ?? dimensions().width - props.verticalTabsWidth) - 4)
  const models = createMemo(() => data.location.model.list(location()) ?? [])

  const scrollAcceleration = createMemo(() => getScrollAcceleration(config))
  const toast = useToast()
  const restorePrompt = usePromptRestore()
  const revert = useRevert()
  const client = useClient()
  const autoApproved = new Set<string>()
  createEffect(() => {
    if (local.permission.mode !== "autoaccept") return
    permissions().forEach((request) => {
      if (!permissionAutoAnswered(request.action)) return
      if (autoApproved.has(request.id)) return
      autoApproved.add(request.id)
      void data.session.permission
        .reply({
          sessionID: request.sessionID,
          decision: "once",
          requestID: request.id,
        })
        .catch((error) => {
          autoApproved.delete(request.id)
          toast.error(error)
        })
    })
  })
  const editor = useEditorContext()
  const [rowsSynced, setRowsSynced] = createSignal(false)
  const rows = createSessionRows(
    () => route.sessionID,
    (id) => {
      if (id === sessionID) setRowsSynced(true)
    },
    {
      // A scroll-triggered history load may join this boundary load instead of publishing its own page.
      beforePublish: () => place?.reselect(),
      onError: (message) =>
        toast.show({ title: "Failed to load session history", message, variant: "error", duration: 5000 }),
    },
  )
  const boundaries = createMemo(() => messageBoundaryIDs(rows, messages()))
  const anchors = createTimelineAnchors()
  const [navigationMessage, setNavigationMessage] = createSignal<string>()
  const [navigationSlack, setNavigationSlack] = createSignal(0)
  const [firstJump, setFirstJump] = createSignal<() => void>()
  const [synced, setSynced] = createSignal(false)
  const sessionTabs = useSessionTabs()
  const [awayFromBottom, setAwayFromBottom] = createSignal(false)
  const [latestHovered, setLatestHovered] = createSignal(false)
  let ensureAllRowsPending: (() => void)[] | undefined
  createEffect(() => {
    if (!awayFromBottom()) setLatestHovered(false)
  })

  const clearMessageNavigation = () => {
    ensureAllRowsPending?.splice(0)
    prependHistory.cancel()
    firstJump()?.()
    setFirstJump(undefined)
    setNavigationSlack(0)
    setNavigationMessage(undefined)
  }

  createEffect(
    on(
      () => [dimensions().width, dimensions().height, props.verticalTabsWidth] as const,
      (_, previous) => {
        if (!previous) return
        clearMessageNavigation()
        if (scroll && !scroll.isDestroyed) updateAwayFromBottom()
      },
    ),
  )

  createEffect(
    on([descendantSessionIDs, () => client.connection.status()], ([sessionIDs, status]) => {
      if (status !== "connected") return
      void Promise.allSettled(
        sessionIDs.flatMap((sessionID) => [data.session.permission.sync(sessionID), data.session.form.sync(sessionID)]),
      )
    }),
  )

  createEffect(
    on([() => route.sessionID, () => client.connection.status()], ([sessionID, status]) => {
      if (status !== "connected") return
      setSynced(false)
      const controller = new AbortController()
      onCleanup(() => abort(controller))
      void data.session.permission.sync(sessionID).catch(() => undefined)
      void data.session.form.sync(sessionID).catch(() => undefined)
      void retrySessionSync(() => data.session.sync(sessionID, { children: true }), controller.signal)
        .then(() => {
          if (controller.signal.aborted) return
          const info = data.session.get(sessionID)
          // A plugin step abandoned this creation: the prompt's recovery shows the step's reason.
          if (!info && data.session.steps.abandoned(sessionID)) return
          // ACF: the window has left this session meanwhile, as a failed creation's recovery does: it stays where it is.
          if (!info && route.sessionID !== sessionID) return
          if (!info)
            return confirm("Couldn't load this session; its tab stays open and reloads when the connection returns.")
          editor.reconnect(info.location.directory)
          void data.job.sync(data.session.root(sessionID)).catch(() => undefined)
          setSynced(true)
        })
        .catch((error) => {
          if (controller.signal.aborted || route.sessionID !== sessionID || data.session.steps.abandoned(sessionID))
            return
          // ACF: a failed, denied or partial read (a busy service, a refused permission, a failed child list) leaves the
          // saved layout alone: closing on any error let one bad moment close every tab in turn and save an empty
          // layout. A not-found answer is confirmed before the tab closes, since it may be an earlier request's.
          if (isSessionNotFoundError(error) && error.sessionID === sessionID)
            return confirm(`Couldn't reload this session; its tab stays open. ${errorMessage(error)}`)
          keep(
            denied(error)
              ? `Access to this session was denied; its tab stays open. ${errorMessage(error)}`
              : `Couldn't reload this session; its tab stays open and reloads when the connection returns. ${errorMessage(error)}`,
          )
        })

      // ACF: a tab closes only on the service's answer, to a request made now on the current connection for exactly
      // this session, that the session does not exist. A cached mark or an earlier request's answer can come from an
      // older connection; any other outcome, including no answer, keeps the tab.
      function confirm(fallback: string) {
        void client.api.session
          .get({ sessionID }, { signal: controller.signal })
          .then(
            () => {
              if (controller.signal.aborted || route.sessionID !== sessionID) return
              // ACF: the session exists, so the earlier answer was stale. Reload the view once, so the kept tab shows it
              // now rather than at the next navigation or reconnect; if that fails too, the tab stays and says so.
              return data.session.sync(sessionID, { children: true }).then(
                () => {
                  if (controller.signal.aborted || route.sessionID !== sessionID) return
                  const info = data.session.get(sessionID)
                  if (!info) return keep(fallback)
                  editor.reconnect(info.location.directory)
                  void data.job.sync(data.session.root(sessionID)).catch(() => undefined)
                  setSynced(true)
                },
                () => {
                  if (!controller.signal.aborted && route.sessionID === sessionID) keep(fallback)
                },
              )
            },
            // ACF: only this direct read's own answer can close the tab.
            (error: unknown) => {
              if (controller.signal.aborted || route.sessionID !== sessionID) return
              if (isSessionNotFoundError(error) && error.sessionID === sessionID) return leave(errorMessage(error))
              keep(fallback)
            },
          )
          // ACF: an exception while restoring the view is not the service's answer, so the tab stays.
          .catch(() => {
            if (!controller.signal.aborted && route.sessionID === sessionID) keep(fallback)
          })
      }
      function keep(message: string) {
        toast.show({ message, variant: "error", duration: 5000 })
      }

      function leave(message: string) {
        toast.show({ message, variant: "error", duration: 5000 })
        sessionTabs.enabled() ? sessionTabs.close(sessionID) : navigate({ type: "home" })
      }
    }),
  )

  let seeded = false
  // ACF CP-ocp-104 2.1: whether this composer was given the start-up message; see Args.launchPrompt.
  const [given, setGiven] = createSignal(false)
  let restored = false
  let scroll: ScrollBoxRenderable
  // Keeps the reader's place while content above changes height, whenever the transcript is not following its bottom.
  let place: ReturnType<typeof anchorScroll> | undefined
  // A toggled disclosure's native anchor holds its header through the next layout; the reader's anchor waits.
  let held: (() => void) | undefined
  createEffect(() => {
    if (restored || !synced() || !rowsSynced() || !scroll || scroll.isDestroyed) return
    restored = true
    // Initial synchronization can finish after the reader has already navigated. ACF CP-ocp-121 C18: a session opened
    // at a message lands there, not at its saved place.
    if (!isAwayFromBottom() && !route.messageID) restoreScrollPosition()
  })
  let awayTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => {
    if (awayTimer) clearTimeout(awayTimer)
    props.scrollRef?.(undefined)
    prependHistory.cancel()
    firstJump()?.()
    place?.release()
    place = undefined
    if (!scroll || scroll.isDestroyed) return
    scroll.verticalScrollBar.off("change", updateAwayFromBottom)
    scroll.content.off("resize", contentResized)
    saveScrollAnchor(true)
  })
  const [prompt, setPrompt] = createSignal<PromptRef>()
  const bind = (r: PromptRef | undefined) => {
    setPrompt(r)
    promptRef.set(r)
    if (seeded || !route.prompt || !r) return
    seeded = true
    r.set(route.prompt)
    // Set after the text is in, so a check never sees the draft empty and takes that for a change.
    if (route.prompt.text === args.launchPrompt()) setGiven(true)
  }

  /** Runs after the next frame's layout and before it paints, unless the transcript was torn down. */
  const afterLayout = (continuation: () => void) => {
    if (!scroll || scroll.isDestroyed) return
    scroll.afterLayout(() => {
      if (!scroll.isDestroyed) continuation()
    })
  }

  // Tail-first transcript mounting: only the newest rows mount when the session opens. Older rows
  // mount on demand near the top, keeping inactive tabs cheap to tear down. While the reader stays
  // at the bottom the hidden span follows appends; leaving the bottom pins it to preserve the viewport.
  const [hiddenRows, setHiddenRows] = createSignal<number>()
  const [visibleRowsEnd, setVisibleRowsEnd] = createSignal<number>()
  const weights = createMemo(() =>
    rows.map((row) =>
      rowWeight(row, {
        expanded: groupExpanded,
        grouped: groupedKind,
      }),
    ),
  )
  const hidden = createMemo(() =>
    Math.min(hiddenRows() ?? Infinity, rowsBefore(weights(), rows.length, TRANSCRIPT_TAIL_ROWS)),
  )
  const visibleEnd = createMemo(() => Math.max(hidden(), Math.min(visibleRowsEnd() ?? rows.length, rows.length)))
  const visibleRows = createMemo(() => rows.slice(hidden(), visibleEnd()))
  const prependHistory = createHistoryPrepend({
    sessionID: () => route.sessionID,
    more: (id) => data.session.message.more(id),
    loadMore: async (id) => {
      const beforePublish = () => {
        // ACF: use the reader's existing hold, not a second native anchor that would replace it.
        if (route.sessionID === id) place?.reselect()
      }
      await data.session.message.loadMore(id, { beforePublish })
      await completeGroupBoundary({
        rows,
        messages: () => data.session.message.list(id).length,
        more: () => data.session.message.more(id),
        loadMore: () => data.session.message.loadMore(id, { beforePublish }),
        active: () => route.sessionID === id,
      })
    },
    afterLayout,
    active: (id) => route.sessionID === id && Boolean(scroll && !scroll.isDestroyed),
    scrollBy: (amount) => {
      scroll.scrollBy(amount)
      updateAwayFromBottom()
    },
    onError: (error) =>
      toast.show({
        message: `Couldn't load earlier messages; scroll up again to retry. ${errorMessage(error)}`,
        variant: "error",
        duration: 5000,
      }),
  })
  let revealingOlderRows = false
  const revealOlderRows = (scrollBy = 0) => {
    const current = hidden()
    if (revealingOlderRows || !scroll || scroll.isDestroyed || scroll.scrollTop > scroll.viewport.height) return false
    if (current === 0) return prependHistory(scrollBy)
    revealingOlderRows = true
    scroll.stickyScroll = false
    // Following is now off, so the anchor holds the place while the older rows mount; only the reader's movement remains.
    place?.reselect()
    setHiddenRows(rowsBefore(weights(), current, TRANSCRIPT_BACKFILL_CHUNK))
    afterLayout(() => {
      scroll.scrollBy(scrollBy)
      scroll.stickyScroll = !navigationMessage()
      revealingOlderRows = false
    })
    return true
  }
  let revealingNewerRows = false
  const revealNewerRows = (scrollBy = 0) => {
    const current = visibleEnd()
    if (
      revealingNewerRows ||
      current === rows.length ||
      !scroll ||
      scroll.isDestroyed ||
      scroll.scrollTop + scroll.viewport.height < scroll.scrollHeight - scroll.viewport.height
    )
      return false
    revealingNewerRows = true
    const next = rowsAfter(weights(), current, TRANSCRIPT_BACKFILL_CHUNK)
    setVisibleRowsEnd(next === rows.length ? undefined : next)
    afterLayout(() => {
      revealingNewerRows = false
      scroll.scrollBy(scrollBy)
      updateAwayFromBottom()
    })
    return true
  }
  /** Message navigation needs the full transcript mounted before walking or jumping. */
  const ensureAllRows = (continuation: () => void) => {
    if (firstJump()) clearMessageNavigation()
    if (!ensureAllRowsPending && hidden() === 0 && visibleEnd() === rows.length) return continuation()
    if (ensureAllRowsPending) {
      ensureAllRowsPending.push(continuation)
      return
    }
    const pending = [continuation]
    ensureAllRowsPending = pending
    setHiddenRows(0)
    setVisibleRowsEnd(undefined)
    afterLayout(() => {
      if (ensureAllRowsPending === pending) ensureAllRowsPending = undefined
      pending.forEach((continuation) => continuation())
      updateAwayFromBottom()
    })
  }

  function isAwayFromBottom() {
    if (
      revealingOlderRows ||
      revealingNewerRows ||
      ensureAllRowsPending ||
      navigationMessage() ||
      navigationSlack() ||
      firstJump()
    )
      return true
    if (visibleEnd() < rows.length) return true
    return scroll.scrollTop < Math.max(0, scroll.scrollHeight - scroll.viewport.height)
  }
  // Content that shrinks under a reader at the top, like a collapsed group, scrolls nothing, so no scroll event
  // clears "Jump to latest".
  function contentResized() {
    if (awayFromBottom()) updateAwayFromBottom()
  }
  function updateAwayFromBottom() {
    const preserveWindow = revealingOlderRows || revealingNewerRows || !!ensureAllRowsPending || !!firstJump()
    if (isAwayFromBottom()) setHiddenRows((current) => current ?? hidden())
    if (awayTimer) clearTimeout(awayTimer)
    awayTimer = setTimeout(() => {
      awayTimer = undefined
      if (!scroll || scroll.isDestroyed) return
      const away = preserveWindow || isAwayFromBottom()
      setAwayFromBottom(away)
      if (!away) {
        if (!renderer.getSelection()) setHiddenRows(undefined)
        scroll.stickyScroll = true
      }
      saveScrollAnchor()
    })
  }
  function saveScrollAnchor(unmounting = false) {
    // Initial layout must not overwrite the saved position before synchronization restores it.
    if (!restored) return
    const mounted = anchors.list()
    // Solid disposes child registrations before the route's cleanup. Keep the
    // last scroll-event anchor once those children have gone away.
    if (unmounting && !mounted.length) return
    if (!isAwayFromBottom()) {
      sessionTabs.setScrollAnchor(sessionID, undefined)
      return
    }
    let first: ScrollAnchor | undefined
    let anchor: ScrollAnchor | undefined
    for (const child of mounted) {
      const item = {
        target: child.target,
        screenY: child.node.y - scroll.viewport.y,
      }
      first ??= item
      const inset =
        item.target.type === "group" ||
        data.session.message.get(sessionID, item.target.ref.messageID)?.type === "assistant"
          ? 1
          : 0
      if (item.screenY <= inset && (!anchor || item.screenY > anchor.screenY)) anchor = item
    }
    anchor ??= first
    if (anchor) sessionTabs.setScrollAnchor(sessionID, anchor)
    else sessionTabs.setScrollAnchor(sessionID, undefined)
  }
  function restoreScrollPosition() {
    const anchor = sessionTabs.scrollAnchor(sessionID)
    const index = anchor ? rows.findIndex((row) => containsAnchor(row, anchor.target)) : -1
    if (!anchor || index === -1) {
      scroll.scrollTo(scroll.scrollHeight)
      setAwayFromBottom(false)
      return
    }
    setHiddenRows(rowsBefore(weights(), index, TRANSCRIPT_BACKFILL_CHUNK))
    const end = rowsAfter(weights(), index, TRANSCRIPT_BACKFILL_CHUNK)
    setVisibleRowsEnd(end === rows.length ? undefined : end)
    scroll.stickyScroll = false
    const restore = () =>
      afterLayout(() => {
        const boundary = anchors.get(anchor.target)
        if (!boundary) {
          sessionTabs.setScrollAnchor(sessionID, undefined)
          scroll.stickyScroll = true
          scroll.scrollTo(scroll.scrollHeight)
          setAwayFromBottom(false)
          return
        }
        const contentY = scroll.scrollTop + boundary.node.y - scroll.viewport.y
        const target = contentY - anchor.screenY
        const maximum = Math.max(0, scroll.scrollHeight - scroll.viewport.height)
        if (target > maximum && visibleEnd() < rows.length) {
          const next = rowsAfter(weights(), visibleEnd(), TRANSCRIPT_BACKFILL_CHUNK)
          setVisibleRowsEnd(next === rows.length ? undefined : next)
          restore()
          return
        }
        if (target > maximum) {
          setNavigationSlack(
            messageNavigationSlack({
              top: target,
              viewportHeight: scroll.viewport.height,
              scrollHeight: scroll.scrollHeight,
              currentSlack: scroll.getRenderable(NAVIGATION_SLACK_ID)?.height ?? 0,
            }),
          )
          restore()
          return
        }
        scroll.scrollTo(target)
        place?.reselect()
        updateAwayFromBottom()
      })
    restore()
  }

  // ACF CP-ocp-104 2.1: the start-up message goes by itself only from the draft it was put into, while that draft is
  // unchanged, once per launch (Args); this session opened again, or its draft changed, never sends it by itself.
  createEffect(() => {
    const current = prompt()
    if (!current || !given()) return
    const text = current.current.text
    const launch = args.launchPrompt()
    if (!launch) return
    if (text !== launch) return args.endLaunchPrompt()
    if (!synced() || !local.model.ready || !local.model.catalogReady) return
    if (!local.agent.current() || !local.model.current()) return
    args.endLaunchPrompt()
    // No one typed the start-up message, so it names OpenCode's command line, not the terminal.
    current.submit(AcfOrigin.channels.command)
  })
  const dialog = useDialog()
  const storage = useStorage()
  const [snapshotAcknowledged, acknowledgeSnapshot] = storage.store<Record<string, boolean>>(
    "snapshot-acknowledgements",
    { initial: {} },
  )
  const confirmedSnapshots = new Set<string>()
  const snapshotDialog = { key: "" }
  onCleanup(() => {
    if (dialog.key === snapshotDialog) dialog.clear()
  })
  const snapshotPending = () =>
    SnapshotNotices.pending(
      messages().flatMap((message) => (message.type === "assistant" ? [message] : [])),
      (key) => snapshotAcknowledged[key] === true || confirmedSnapshots.has(key),
    )
  createEffect(() => {
    const pending = snapshotPending()
    const blocked = permissions().length > 0 || forms().length > 0
    if (dialog.key === snapshotDialog && (!pending || pending.key !== snapshotDialog.key || blocked)) {
      dialog.clear()
      return
    }
    if (!pending || blocked || dialog.stack.length > 0) return
    snapshotDialog.key = pending.key
    untrack(() =>
      dialog.replace(
        () => (
          <DialogAlert
            title="Snapshot"
            message={SnapshotNotices.acknowledge(snapshotPending()?.recovered ?? pending.recovered)}
            onConfirm={() => {
              confirmedSnapshots.add(pending.key)
              void acknowledgeSnapshot((draft) => {
                draft[pending.key] = true
              }).catch(() => undefined)
            }}
          />
        ),
        undefined,
        { key: snapshotDialog },
      ),
    )
  })
  const [goUpsell, updateGoUpsell] = storage.store<{ lastSeenAt?: number; dontShow?: boolean }>("go-upsell", {
    initial: {},
  })
  const [goUpsellMemory, updateGoUpsellMemory] = storage.memory<{ lastSeenAt?: number; dontShow?: boolean }>(
    "go-upsell",
    { initial: {} },
  )
  const handledLimits = new Set<string>()
  useUsageAlerts(() => route.sessionID)
  let sessionDisposed = false
  onCleanup(() => {
    sessionDisposed = true
  })
  // Restore the prompt when the free allowance or an OpenCode Go limit stops it, and offer OpenCode Go on the first free
  // allowance hit in a day.
  onCleanup(
    data.on("session.step.failed", async (event) => {
      const type = event.data.error.type
      if (event.data.sessionID !== route.sessionID) return
      if (type !== "provider.free-limit" && type !== "provider.go-limit") return
      if (handledLimits.has(event.data.assistantMessageID)) return
      handledLimits.add(event.data.assistantMessageID)
      const empty = (ref: PromptRef | undefined): ref is PromptRef =>
        !!ref &&
        !ref.current.text.trim() &&
        !ref.current.files?.length &&
        !ref.current.agents?.length &&
        !ref.current.skills?.length &&
        !ref.current.pasted.length
      if (!empty(prompt())) return
      const list = messages()
      const end = list.findIndex((item) => item.id === event.data.assistantMessageID)
      let recalled: SessionMessageUser | undefined
      for (let i = end - 1; i >= 0 && !recalled; i--) {
        const item = list[i]
        if (!item || item.type === "shell" || item.type === "idle") break
        if (item.type === "user" && !data.session.input.has(route.sessionID, item.id)) recalled = item
      }
      // ACF CP-ocp-104 2.1: Subscribe sends the recalled message again without anyone pressing Enter on it, so that
      // request never names the terminal (replayRoute).
      const replay = recalled ? replayRoute(recalled.metadata) : undefined
      const restored = recalled
        ? await restorePrompt(recalled).catch((error) => {
            toast.show({ message: errorMessage(error), variant: "error", duration: 5000 })
            return null
          })
        : undefined
      // Media refs load before the prompt comes back; typing or a shell command meanwhile keeps it and skips the offer.
      if (restored === null || sessionDisposed || route.sessionID !== event.data.sessionID) return
      const current = prompt()
      if (!empty(current) || current.mode !== "normal") return
      if (restored) current.set(restored)
      if (type === "provider.go-limit" || dialog.stack.length > 0) return
      if (goUpsell.dontShow || goUpsellMemory.dontShow) return
      const now = Date.now()
      const seen = Math.max(goUpsell.lastSeenAt ?? 0, goUpsellMemory.lastSeenAt ?? 0)
      if (seen > 0 && now - seen < 86_400_000) return
      const expectedText = current.current.text
      const expectedFiles = current.current.files?.length ?? 0
      const expectedAgents = current.current.agents?.length ?? 0
      const expectedSkills = current.current.skills?.length ?? 0
      const expectedPasted = current.current.pasted.length
      const hasRecalledPrompt = () => {
        const active = prompt()
        return Boolean(
          !sessionDisposed &&
            route.sessionID === event.data.sessionID &&
            active &&
            active.current.text === expectedText &&
            (active.current.files?.length ?? 0) === expectedFiles &&
            (active.current.agents?.length ?? 0) === expectedAgents &&
            (active.current.skills?.length ?? 0) === expectedSkills &&
            active.current.pasted.length === expectedPasted,
        )
      }
      const canOpen = () =>
        Boolean(hasRecalledPrompt() && dialog.stack.length === 0 && !goUpsell.dontShow && !goUpsellMemory.dontShow)
      const previousSeen = goUpsellMemory.lastSeenAt
      updateGoUpsellMemory((draft) => {
        draft.lastSeenAt = now
      })
      let claimed = false
      void updateGoUpsell((draft) => {
        if (draft.dontShow) {
          updateGoUpsellMemory((mem) => {
            mem.dontShow = true
            mem.lastSeenAt = draft.lastSeenAt ?? previousSeen
          })
          return
        }
        if ((draft.lastSeenAt ?? 0) > 0 && now - (draft.lastSeenAt ?? 0) < 86_400_000) {
          updateGoUpsellMemory((mem) => {
            mem.lastSeenAt = draft.lastSeenAt
          })
          return
        }
        if (!canOpen()) {
          updateGoUpsellMemory((mem) => {
            mem.lastSeenAt = previousSeen
          })
          return
        }
        draft.lastSeenAt = now
        claimed = true
      })
        .catch(() => {
          claimed = true
        })
        .then(() => {
          if (!claimed || !canOpen()) return
          dialog.replace(() => (
            <DialogGoUpsell
              reset={freeLimitReset(event.data.error.retryAfterMs, event.created)}
              canContinue={hasRecalledPrompt}
              onDontShowAgain={() => {
                updateGoUpsellMemory((draft) => {
                  draft.dontShow = true
                })
                void updateGoUpsell((draft) => {
                  draft.dontShow = true
                }).catch(() => undefined)
              }}
              onSubscribe={() => {
                prompt()?.submit(replay)
              }}
            />
          ))
        })
    }),
  )
  const runPendingAction = createSingleFlight<string>()
  // Uses the captured sessionID: after an await, route.sessionID may already name another tab, or none.
  const requestPending = async (action: PendingAction, inboxID: string, failureLabel?: string) => {
    const request =
      action === "steer"
        ? client.api.session.inbox.update({ sessionID, inboxID, delivery: "steer" })
        : action === "queue"
          ? client.api.session.inbox.update({ sessionID, inboxID, delivery: "queue" })
          : client.api.session.inbox.cancel({ sessionID, inboxID })
    const error = await request.then(
      () => undefined,
      (error) => error,
    )
    if (!error) return true
    const label = failureLabel ?? (action === "cancel" ? "delete" : action)
    toast.show({ title: `Failed to ${label} pending prompt`, message: errorMessage(error), variant: "error" })
    return false
  }
  const mutatePending = async (action: PendingAction, inboxID: string) =>
    (await runPendingAction(inboxID, () => requestPending(action, inboxID))) ?? false
  // The cancel releases blobs nothing else references, so media refs load into the draft first. Resolves with the
  // composer it wrote to, if any, once the prompt is back; undefined if the cancel failed or was already running.
  const undoPending = (inboxID: string, message: ProjectedPrompt, failureLabel?: string) =>
    runPendingAction(inboxID, async () => {
      const restored = await restorePrompt(message)
      if (!(await requestPending("cancel", inboxID, failureLabel))) return
      return { composer: appendToSessionPrompt(sessionID, restored, renderer.widthMethod) }
    })
  const openPendingAsks = () => {
    const items = pendingItems(foreignAsks(), waitingForms())
    if (items.length === 0) {
      toast.show({ message: "No questions waiting", variant: "info", duration: 3000 })
      return
    }
    // A permission is answered here; a question opens its family's root view, as its notice banner row does.
    const open = (item: PendingItem) => (item.type === "permission" ? chooseAsk(item.ask) : openForm(item.form))
    if (items.length === 1) {
      open(items[0]!)
      return
    }
    // ACF CP-ocp-123 4.12c: otherwise the one User Tasks list.
    dialog.replace(() => <DialogUserTasks />)
  }
  const openQueuedPrompts = () =>
    dialog.replace(() => (
      <DialogSelect
        title="Queued prompts"
        searchInTitle
        titlePlaceholder="Search queued prompts"
        options={queuedPrompts().map((prompt, index) => ({
          title: prompt.text,
          value: prompt.id,
          footer: `${index + 1} of ${queuedPrompts().length}`,
        }))}
        onSelect={(option) => {
          void mutatePending("steer", option.value).then((steered) => {
            if (steered) dialog.clear()
          })
        }}
        actions={[
          {
            command: "queued_prompt.delete",
            title: "delete",
            onTrigger: (option) => {
              const last = queuedPrompts().length === 1
              void mutatePending("cancel", option.value).then((cancelled) => {
                if (cancelled && last) dialog.clear()
              })
            },
          },
          {
            command: "queued_prompt.undo",
            title: "undo",
            onTrigger: (option) => {
              const target = prompt()
              const queued = queuedPrompts().find((item) => item.id === option.value)
              if (!target || !queued) return
              if (target.mode === "shell" && target.current.text) {
                toast.show({ message: "Leave shell mode before undoing a queued prompt", variant: "error" })
                return
              }
              void undoPending(queued.id, queued.payload, "undo")
                .then((undone) => {
                  if (!undone || sessionDisposed) return
                  dialog.clear()
                  undone.composer?.focus()
                })
                .catch((error) =>
                  toast.show({
                    title: "Failed to undo pending prompt",
                    message: errorMessage(error),
                    variant: "error",
                  }),
                )
            },
          },
        ]}
        footerHints={[{ title: "steer", label: "enter", group: "primary" }]}
      />
    ))
  /** Where a jump to a message scrolls: its row's top, or the line above an assistant reply. */
  const messageTop = (messageID: string) => {
    const child = anchors.forMessage(messageID)
    if (!child) return
    const y = scroll.scrollTop + child.node.y - scroll.viewport.y
    const message = data.session.message.get(route.sessionID, messageID)
    return Math.max(0, y - (message?.type === "assistant" ? 1 : 0))
  }
  // ACF CP-ocp-121 §14.11: `measure` re-measures the target; a User Task's landing measures its call's row.
  const alignMessage = (messageID: string, top: number, retried = false, measure = () => messageTop(messageID)) => {
    // The jump replaces any page movement still waiting for older history.
    prependHistory.supersede()
    scroll.stickyScroll = false
    setNavigationMessage(messageID)
    updateAwayFromBottom()
    setNavigationSlack(
      messageNavigationSlack({
        top,
        viewportHeight: scroll.viewport.height,
        scrollHeight: scroll.scrollHeight,
        currentSlack: scroll.getRenderable(NAVIGATION_SLACK_ID)?.height ?? 0,
      }),
    )
    afterLayout(() => {
      if (navigationMessage() !== messageID) return
      // Older history can land above the message between measuring and scrolling: measure again (one retry, which
      // also recomputes the slack the new target needs).
      const fresh = measure() ?? top
      if (fresh !== top && !retried) return alignMessage(messageID, fresh, true, measure)
      scroll.scrollTo(fresh)
      // Following is off now; a jump that moved nothing fires no scroll event to pick the anchor.
      place?.reselect()
    })
  }

  const scrollToMessage = (direction: "next" | "prev", dialog: ReturnType<typeof useDialog>, userOnly = false) =>
    ensureAllRows(() => {
      const target = findMessageBoundary({
        direction,
        children: anchors.messagePositions(),
        messages: messages(),
        scrollTop: scroll.scrollTop,
        viewportY: scroll.viewport.y,
        currentID: navigationMessage(),
        userOnly,
      })

      if (target) {
        jumpToMessage(target.id)
        dialog.clear()
        return
      }
      if (direction === "prev" && data.session.message.more(route.sessionID)) {
        prependHistory(0, () => scrollToMessage(direction, dialog, userOnly))
        return
      }
      dialog.clear()
    })

  const jumpToMessage = (messageID: string) =>
    ensureAllRows(() => {
      const top = messageTop(messageID)
      if (top === undefined) return
      alignMessage(messageID, top)
    })

  /**
   * ACF CP-ocp-121 §14.11: where a jump to a call scrolls: the line above its own row, from its part anchor, as the
   * timeline's jump leaves above an assistant reply. A message can hold more than one User Task, and other rows of its
   * message (reasoning, text, another call) can come first.
   */
  const partTop = (ref: PartRef) => {
    const anchor = anchors.get({ type: "part", ref })
    return anchor && Math.max(0, scroll.scrollTop + anchor.node.y - scroll.viewport.y - 1)
  }
  /**
   * Where a pass scrolls while a call's row is not yet measured: the end of the nearest measured row before it, from one
   * snapshot of the measured anchors. A row below the view has no measured height until it has been drawn, so this
   * brings the rows after that one into view.
   */
  const measuredBefore = (ref: PartRef) => {
    const list = messages()
    const order = new Map(list.map((message, index) => [message.id, index]))
    const target = order.get(ref.messageID)
    if (target === undefined) return
    const at = (item: PartRef) => {
      const message = list[target]
      if (item.partID === "message" || message?.type !== "assistant") return -1
      const part = resolvePart(message, item.partID)
      return part ? message.content.indexOf(part) : -1
    }
    const position = at(ref)
    const near = anchors
      .list()
      .filter((anchor) => {
        if (anchor.target.type !== "part") return false
        const index = order.get(anchor.target.ref.messageID)
        if (index === undefined) return false
        return index === target ? at(anchor.target.ref) < position : index < target
      })
      .at(-1)
    return near && Math.max(0, scroll.scrollTop + near.node.y + near.node.height - scroll.viewport.y)
  }
  /**
   * ACF CP-ocp-121 §14.11: land on the call that sent a User Task. A row below the view has no measured height until
   * it has been drawn, so each pass scrolls past the nearest measured row before the call and measures again, up to
   * five passes. A message that no longer holds the call lands as the message does.
   */
  const landCall = (ref: PartRef, current: () => boolean) => {
    const message = data.session.message.get(route.sessionID, ref.messageID)
    if (message?.type !== "assistant" || !resolvePart(message, ref.partID)) return jumpToMessage(ref.messageID)
    const measure = () => partTop(ref)
    const pass = (attempt: number) =>
      ensureAllRows(() => {
        if (!current()) return
        const top = measure()
        if (top !== undefined) return alignMessage(ref.messageID, top, false, measure)
        if (attempt >= 5) return
        const near = measuredBefore(ref)
        if (near !== undefined) {
          scroll.stickyScroll = false
          scroll.scrollTo(near)
        }
        afterLayout(() => pass(attempt + 1))
      })
    pass(0)
  }

  // ACF CP-ocp-121 C18: a route carrying a message (a User Task's "go to message", or a plugin's navigation) pages older
  // history until it can land, then aligns it as the timeline's jump does: on the User Task's own call when the route
  // names one (§14.11), otherwise on the message. A newer navigation supersedes an older one's paging and alignment.
  // A failed page is reported by the history loader as an error, not as a missing message.
  let messageRoute = 0
  const [landingRequest, setLandingRequest] = createSignal<{
    token: number
    sessionID: string
    messageID: string
    partID?: string
  }>()
  createEffect(
    on([() => route.messageID, () => route.partID, () => route.reply], ([messageID, partID, reply]) => {
      if (!messageID) return
      const token = ++messageRoute
      const routed = route.sessionID
      // ACF CP-ocp-123 4.12b: consume the choice before paging, so Enter never sees an ordinary composer just because
      // rows are not ready. Clearing the route also lets a repeat of the same choice arm a new reply after Esc.
      const task =
        reply === undefined
          ? undefined
          : userTasks().find(
              (item) => item.id === reply && item.sessionID === routed && item.messageID === messageID && !item.waiting,
            )
      restored = true
      batch(() => {
        setReplying(task ? { taskID: task.id, subject: task.subject, token: ++replyToken } : undefined)
        // A message route takes over from Find, which otherwise hides the reply composer and can move the view.
        if (findOpen()) closeFind()
        setLandingRequest({ token, sessionID: routed, messageID, partID })
        navigate({ type: "session", sessionID: routed, ...(route.prompt ? { prompt: route.prompt } : {}) })
      })
    }),
  )
  createEffect(
    on([landingRequest, synced, rowsSynced], ([request, ready, rowsReady]) => {
      if (!request || !ready || !rowsReady) return
      setLandingRequest(undefined)
      const { token, sessionID: routed, messageID, partID } = request
      const current = () => token === messageRoute && route.sessionID === routed && !!scroll && !scroll.isDestroyed
      const land = () => {
        if (!current()) return
        const landing = userTaskLanding({
          messages: messages(),
          messageID,
          more: data.session.message.more(routed),
          revert: session()?.revert?.messageID,
        })
        if (landing.type === "older") return void prependHistory(0, land)
        if (landing.type !== "message")
          return toast.show({ message: userTaskLandingNotice(landing.type), variant: "info", duration: 5000 })
        if (partID === undefined) return jumpToMessage(landing.messageID)
        landCall({ messageID: landing.messageID, partID }, current)
      }
      land()
    }),
  )

  // Find, like the web app's: plain case-insensitive text over the loaded prompts and assistant
  // text. A new query selects the first match; a selected match that goes away falls back to it.
  const findEnabled = useSessionFindExperiment()
  const [findOpen, setFindOpen] = createSignal(false)
  const [findFocus, setFindFocus] = createSignal(0)
  const [findQuery, setFindQuery] = createSignal("")
  const [findSelected, setFindSelected] = createSignal<FindMatch>()
  const findActivePattern = createMemo(() => (findOpen() ? findPattern(findQuery()) : undefined), undefined, {
    equals: (previous, next) => previous?.source === next?.source,
  })
  // How many matches each rendered part shows, which can differ from its source.
  const [findShown, setFindShown] = createStore<Record<string, { source: string; text: string; count: number }>>({})
  const findList = createMemo(() => {
    const pattern = findActivePattern()
    if (!pattern) return []
    return findMatches(
      findParts(rows, (messageID) => data.session.message.get(route.sessionID, messageID)),
      pattern,
      (part) => {
        const shown = findShown[`${part.messageID}:${part.partID}`]
        return shown?.source === pattern.source && shown.text === part.text ? shown.count : undefined
      },
    )
  })
  const findIndex = createMemo(() => Math.max(0, findList().findIndex((match) => sameFindMatch(match, findSelected()))))
  const findCurrent = () => findList()[findIndex()]
  // The match a reveal is waiting for, and where a part last rendered the current match.
  let findSeek: FindMatch | undefined
  let findSpot: { match: FindMatch; pattern: RegExp; row: () => number | undefined } | undefined

  // Every row mounts, so each part counts what it shows, even when no source has a match.
  const revealFind = (match: FindMatch | undefined) => {
    findSeek = match
    if (findActivePattern()) ensureAllRows(() => match && locateFind(match))
  }
  const locateFind = (match: FindMatch) => {
    if (findSeek !== match || !scroll || scroll.isDestroyed) return
    const spot = findSpot
    const row =
      spot && sameFindMatch(spot.match, match) && spot.pattern === findActivePattern() ? spot.row() : undefined
    if (row !== undefined) {
      findSeek = undefined
      centerFind(match.messageID, row)
      return
    }
    // Until the match's block paints and reports its row, bring the part on screen.
    const anchor = anchors.get({ type: "part", ref: { messageID: match.messageID, partID: match.partID } })
    if (!anchor) return
    const viewport = scroll.viewport
    if (anchor.node.y + anchor.node.height > viewport.y && anchor.node.y < viewport.y + viewport.height) return
    centerFind(match.messageID, anchor.node.y)
  }
  const centerFind = (messageID: string, y: number) => {
    const slack = scroll.getRenderable(NAVIGATION_SLACK_ID)?.height ?? 0
    const top = scroll.scrollTop + y - scroll.viewport.y - Math.floor(scroll.viewport.height / 2)
    alignMessage(messageID, Math.max(0, Math.min(top, scroll.scrollHeight - slack - scroll.viewport.height)))
  }
  const searchFind = (value: string) => {
    const previous = findActivePattern()
    batch(() => {
      setFindQuery(value)
      // Whitespace or case changes keep the current match.
      if (findActivePattern() === previous) return
      setFindSelected(undefined)
      revealFind(findCurrent())
    })
  }
  const moveFind = (delta: 1 | -1) => {
    const list = findList()
    if (list.length === 0) return
    const next = list[(findIndex() + delta + list.length) % list.length]
    batch(() => {
      setFindSelected(next)
      revealFind(next)
    })
  }
  // Parts recount once they render, which can change the current match without a key press.
  createEffect(
    on(
      findCurrent,
      (match, previous) => {
        if (!sameFindMatch(match, previous) && !sameFindMatch(match, findSeek)) revealFind(match)
      },
      { defer: true },
    ),
  )
  // The prompt refocuses itself once it is visible again.
  const closeFind = () => {
    findSeek = undefined
    batch(() => {
      setFindOpen(false)
      setFindQuery("")
      setFindSelected(undefined)
      setFindShown(reconcile({}))
    })
  }
  // A permission or form that replaces the prompt also closes Find; the Session Tree is a separate dialog.
  createEffect(
    on(prompt, (ref) => {
      if (!ref && findOpen()) closeFind()
    }),
  )

  function toBottom() {
    clearMessageNavigation()
    prependHistory.supersede()
    ensureAllRowsPending = undefined
    if (awayTimer) clearTimeout(awayTimer)
    awayTimer = undefined
    setAwayFromBottom(false)
    sessionTabs.setScrollAnchor(route.sessionID, undefined)
    setHiddenRows(undefined)
    setVisibleRowsEnd(undefined)
    setTimeout(() => {
      if (!scroll || scroll.isDestroyed) return
      scroll.stickyScroll = true
      scroll.scrollTo(scroll.scrollHeight)
    }, 50)
  }

  function moveTranscript(delta: number) {
    clearMessageNavigation()
    if (delta < 0 && revealOlderRows(delta)) {
      dialog.clear()
      return
    }
    if (delta > 0 && revealNewerRows(delta)) {
      dialog.clear()
      return
    }
    scroll.scrollBy(delta)
    updateAwayFromBottom()
    dialog.clear()
  }

  const globalCommands = [
    {
      id: "session.page.up",
      title: "Page up",
      group: "Session",
      palette: undefined,
      run: () => moveTranscript(-scroll.height / 2),
    },
    {
      id: "session.page.down",
      title: "Page down",
      group: "Session",
      palette: undefined,
      run: () => moveTranscript(scroll.height / 2),
    },
    {
      id: "session.line.up",
      title: "Line up",
      group: "Session",
      palette: undefined,
      run: () => moveTranscript(-1),
    },
    {
      id: "session.line.down",
      title: "Line down",
      group: "Session",
      palette: undefined,
      run: () => moveTranscript(1),
    },
    {
      id: "session.half.page.up",
      title: "Half page up",
      group: "Session",
      palette: undefined,
      run: () => moveTranscript(-scroll.height / 4),
    },
    {
      id: "session.half.page.down",
      title: "Half page down",
      group: "Session",
      palette: undefined,
      run: () => moveTranscript(scroll.height / 4),
    },
  ]

  const baseAndUnfocusedCommands = [
    {
      id: "session.first",
      title: "First message",
      group: "Session",
      palette: undefined,
      run: () => {
        if (firstJump()) return
        clearMessageNavigation()
        const request = new AbortController()
        const cancel = () => request.abort()
        setFirstJump(() => cancel)
        const start = () => {
          if (firstJump() !== cancel || scroll.isDestroyed) return
          if (revealingOlderRows || revealingNewerRows || ensureAllRowsPending) return afterLayout(start)
          const previous = { start: hiddenRows(), end: visibleRowsEnd() }
          const restore = () => {
            cancel()
            batch(() => {
              setHiddenRows(previous.start)
              setVisibleRowsEnd(previous.end)
            })
          }
          const commit = () => {
            if (firstJump() !== restore || scroll.isDestroyed) return
            scroll.stickyScroll = false
            batch(() => {
              setHiddenRows(0)
              setVisibleRowsEnd(TRANSCRIPT_BACKFILL_CHUNK)
              setFirstJump(() => cancel)
            })
          }
          // Pin both ends until the head budget commits in the same batch as history.
          batch(() => {
            setFirstJump(() => restore)
            setHiddenRows(hidden())
            setVisibleRowsEnd(visibleEnd())
          })
          void data.session.message
            .loadMore(route.sessionID, {
              all: true,
              signal: request.signal,
              beforePublish: commit,
            })
            .then(
              () => {
                commit()
                if (firstJump() !== cancel || scroll.isDestroyed) return
                if (rows.length <= TRANSCRIPT_BACKFILL_CHUNK) setVisibleRowsEnd(undefined)
                scroll.scrollTo(0)
                afterLayout(() => {
                  if (firstJump() !== cancel) return
                  scroll.scrollTo(0)
                  place?.reselect()
                  setFirstJump(undefined)
                  updateAwayFromBottom()
                })
              },
              (error) => {
                if (firstJump() !== restore || scroll.isDestroyed) return
                clearMessageNavigation()
                toast.error(error)
                updateAwayFromBottom()
              },
            )
        }
        prependHistory.after(start)
        dialog.clear()
      },
    },
    {
      id: "session.last",
      title: "Last message",
      group: "Session",
      palette: undefined,
      run: () => {
        toBottom()
        dialog.clear()
      },
    },
  ]

  const baseCommands = createMemo(() => [
    {
      title: "Rename session",
      id: "session.rename",
      group: "Session",
      slash: { name: "rename", arguments: true as const },
      run: (input?: string) => {
        if (input === undefined) return DialogSessionRename.show(dialog, route.sessionID, session()?.title)
        const title = input.trim()
        void (
          title
            ? client.api.session.update({ sessionID: route.sessionID, title })
            : data.session.title.generate(route.sessionID)
        ).catch((error) => toast.error(error))
      },
    },
    {
      title: "Jump to message",
      id: "session.timeline",
      group: "Session",
      slash: { name: "timeline" },
      run: () => {
        dialog.replace(() => <DialogTimeline sessionID={route.sessionID} onMove={jumpToMessage} />)
      },
    },
    {
      title: "Find in session",
      id: "session.find",
      group: "Session",
      enabled: findEnabled() && !!prompt(),
      slash: { name: "find" },
      run: () => {
        dialog.clear()
        batch(() => {
          setFindOpen(true)
          setFindFocus((count) => count + 1)
        })
      },
    },
    {
      title: "Fork session",
      id: "session.fork",
      group: "Session",
      slash: { name: "fork" },
      run: () => {
        dialog.replace(() => (
          <DialogFork
            sessionID={route.sessionID}
            onMove={(messageID) => {
              if (!messageID) return
              jumpToMessage(messageID)
            }}
          />
        ))
      },
    },
    {
      title: "Compact session",
      id: "session.compact",
      group: "Session",
      slash: {
        name: "compact",
      },
      run: () => {
        const problem = local.selectionProblem()
        if (problem) return toast.show({ message: problem, variant: "warning" })
        const selection = local.model.current()
        void data.session
          .compact({
            sessionID: route.sessionID,
            model: selection
              ? {
                  providerID: selection.providerID,
                  id: selection.modelID,
                  variant: local.model.variant.current(),
                }
              : undefined,
          })
          .catch((error) => toast.show({ message: errorMessage(error), variant: "error" }))
        dialog.clear()
      },
    },
    {
      title: "Undo previous message",
      id: "session.undo",
      group: "Session",
      slash: { name: "undo" },
      run: () => {
        const message = messagesBeforeRevert().findLast(
          (message): message is SessionMessageUser => isSentPrompt(message) && !!message.text.trim(),
        )
        if (!message) {
          toast.show({ message: "Nothing to undo", variant: "error", duration: 3000 })
          dialog.clear()
          return
        }
        const undo = pendingDeliveries().has(message.id)
          ? undoPending(message.id, message)
          : (async () => {
              const restored = await restorePrompt(message)
              await client.api.session.interrupt({ sessionID })
              await client.api.experimental.session.wait({ sessionID })
              if (!(await revert({ sessionID, messageID: message.id }))) return
              appendToSessionPrompt(sessionID, restored, renderer.widthMethod)
            })()
        void undo.catch((error) => toast.show({ message: errorMessage(error), variant: "error", duration: 5000 }))
        dialog.clear()
      },
    },
    {
      title: "Redo",
      id: "session.redo",
      group: "Session",
      enabled: !!session()?.revert?.messageID,
      slash: { name: "redo" },
      run: () => {
        void (async () => {
          const error = await client.api.session.revert.clear({ sessionID: route.sessionID }).then(
            () => undefined,
            (error) => error,
          )
          if (error) toast.show({ message: errorMessage(error), variant: "error", duration: 5000 })
          dialog.clear()
        })()
      },
    },
    {
      title: (() => {
        const next = nextThinkingMode(thinkingMode())
        if (next === "hide") return "Collapse thinking"
        return "Expand thinking"
      })(),
      id: "session.toggle.thinking",
      group: "Session",
      palette: undefined,
      run: () => {
        void configState
          .update((draft) => {
            draft.session = { ...draft.session, thinking: nextThinkingMode(thinkingMode()) }
          })
          .catch(toast.error)
        dialog.clear()
      },
    },
    {
      title: noticesOpen() ? "Collapse notices" : "Expand notices",
      id: "session.toggle.notices",
      group: "Session",
      palette: undefined,
      run: () => {
        void configState
          .update((draft) => {
            draft.session = { ...draft.session, notices: noticesOpen() ? "hide" : "show" }
          })
          .catch(toast.error)
        dialog.clear()
      },
    },
    {
      title: "Toggle session scrollbar",
      id: "session.toggle.scrollbar",
      group: "Session",
      palette: undefined,
      run: () => {
        void configState
          .update((draft) => {
            draft.session = { ...draft.session, scrollbar: !showScrollbar() }
          })
          .catch(toast.error)
        dialog.clear()
      },
    },
    {
      title: groupExploration() ? "Show tool calls individually" : "Group related tool calls",
      id: "session.toggle.exploration_grouping",
      group: "Session",
      palette: undefined,
      run: () => {
        void configState
          .update((draft) => {
            draft.session = { ...draft.session, grouping: groupExploration() ? "none" : "auto" }
          })
          .catch(toast.error)
        dialog.clear()
      },
    },
    {
      title: `Verbosity: ${Locale.titlecase(verbosity())}`,
      id: "session.verbosity.cycle",
      group: "Session",
      run: () => {
        const levels = ["low", "medium", "high"] as const
        const next = levels[(levels.indexOf(verbosity()) + 1) % levels.length]
        void configState
          .update((draft) => {
            draft.session = { ...draft.session, verbosity: next }
          })
          .catch(toast.error)
        dialog.clear()
      },
    },
    {
      title: "Jump to last user message",
      id: "session.messages_last_user",
      group: "Session",
      palette: undefined,
      run: () => {
        const messages = data.session.message.list(route.sessionID)
        if (!messages || !messages.length) return

        // Find the most recent user message with non-ignored, non-synthetic text parts
        for (let i = messages.length - 1; i >= 0; i--) {
          const message = messages[i]
          if (!message || !isSentPrompt(message) || !message.text.trim()) continue
          {
            jumpToMessage(message.id)
            break
          }
        }
      },
    },
    {
      title: "Next message",
      id: "session.message.next",
      group: "Session",
      palette: undefined,
      run: () => scrollToMessage("next", dialog),
    },
    {
      title: "Previous message",
      id: "session.message.previous",
      group: "Session",
      palette: undefined,
      run: () => scrollToMessage("prev", dialog),
    },
    {
      title: "Next user message",
      id: "session.message.user.next",
      group: "Session",
      palette: undefined,
      run: () => scrollToMessage("next", dialog, true),
    },
    {
      title: "Previous user message",
      id: "session.message.user.previous",
      group: "Session",
      palette: undefined,
      run: () => scrollToMessage("prev", dialog, true),
    },
    {
      title: "Copy last assistant message",
      id: "messages.copy",
      group: "Session",
      slash: {
        name: "copy",
      },
      run: () => {
        const lastAssistantMessage = messagesBeforeRevert().findLast(
          (msg) =>
            msg.type === "assistant" ||
            (msg.type === "compaction" && msg.status === "completed" && msg.summary.trim() !== ""),
        )
        if (!lastAssistantMessage) {
          toast.show({ message: "No assistant messages found", variant: "error" })
          dialog.clear()
          return
        }

        const text =
          lastAssistantMessage.type === "assistant"
            ? lastAssistantMessage.content
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("\n")
                .trim()
            : lastAssistantMessage.type === "compaction" && lastAssistantMessage.status === "completed"
              ? lastAssistantMessage.summary.trim()
              : ""
        if (!text) {
          toast.show({
            message: "No text content found in last assistant message",
            variant: "error",
          })
          dialog.clear()
          return
        }

        clipboard
          .write(text)
          .then(() => toast.show({ message: "Message copied to clipboard!", variant: "success" }))
          .catch(() => toast.show({ message: "Failed to copy to clipboard", variant: "error" }))
        dialog.clear()
      },
    },
    {
      title: "Copy session ID",
      id: "session.copy.id",
      group: "Session",
      run: () => {
        clipboard
          .write(route.sessionID)
          .then(() => toast.show({ message: "Session ID copied to clipboard!", variant: "success" }))
          .catch(() => toast.show({ message: "Failed to copy session ID", variant: "error" }))
        dialog.clear()
      },
    },
    {
      title: "Copy session transcript",
      id: "session.copy",
      group: "Session",
      run: async () => {
        try {
          const sessionData = session()
          if (!sessionData) return
          const transcript = await client.api.experimental.session.export({ sessionID: sessionData.id })
          const content = formatSessionTranscript(
            transcript.info,
            transcript.messages,
            true,
            true,
            configState.data.session.timestamps === "show",
          )
          await clipboard.write(content)
          toast.show({ message: "Session transcript copied to clipboard!", variant: "success" })
        } catch {
          toast.show({ message: "Failed to copy session transcript", variant: "error" })
        }
        dialog.clear()
      },
    },
    {
      title: "Export session transcript",
      id: "session.export",
      group: "Session",
      slash: {
        name: "export",
      },
      run: async () => {
        try {
          const sessionData = session()
          if (!sessionData) return

          const options = await DialogExportOptions.show(dialog, true)

          if (options === null) return

          const transcript = await client.api.experimental.session.export({
            sessionID: sessionData.id,
            sanitize: options.format === "json" ? options.sanitize : undefined,
          })
          const content =
            options.format === "markdown"
              ? formatSessionTranscript(
                  transcript.info,
                  transcript.messages,
                  options.thinking,
                  options.tools,
                  configState.data.session.timestamps === "show",
                )
              : JSON.stringify(transcript, null, 2) + EOL

          if (options.action === "copy") {
            await clipboard.write(content)
            dialog.clear()
            toast.show({ message: "Copied to clipboard", variant: "success" })
            return
          }

          const filepath = path.join(
            options.location === "temp" ? tmpdir() : paths.cwd,
            `session-${crypto.randomUUID()}.${options.format === "markdown" ? "md" : "json"}`,
          )
          await writeExport(filepath, content)
          await DialogExportResult.show(dialog, filepath)
        } catch {
          toast.show({ message: "Failed to export session", variant: "error" })
        }
        dialog.clear()
      },
    },
    {
      title: "Make blocking tools async",
      id: "session.background",
      group: "Session",
      palette: undefined,
      run: () => {
        void client.api.session.background({ sessionID: route.sessionID })
        dialog.clear()
      },
    },
    {
      title: "Open the Session Tree",
      id: "session.child.first",
      group: "Session",
      run: () => {
        // ACF CP-ocp-070/101: the key keeps its meaning, "see the subagents", on the Session Tree window. At the root
        // it only opens from an empty prompt, so Down in a draft never covers it with a dialog; clicks and the
        // palette use session.tree, which always opens.
        if (!session()?.parentID && (promptRef.current?.current.text ?? "") !== "") return
        sessionWindow.open()
      },
    },
    ...sessionWindow.commands(),
    {
      title: "View queued prompts",
      id: "session.queued_prompts",
      group: "Prompt",
      enabled: queuedPrompts().length > 0,
      run: openQueuedPrompts,
    },
    {
      // ACF CP-ocp-104 §2.4: palette-only; no default chord (the maintainer's choice, ISC 106 condition 2).
      title: "Answer pending questions",
      id: "session.pending_asks",
      group: "Session",
      enabled: config.session?.pending_asks === true,
      run: openPendingAsks,
    },
    {
      title: "Go to parent session",
      id: "session.parent",
      group: "Session",
      palette: undefined,
      enabled: !!session()?.parentID,
      run: () => {
        const parentID = session()?.parentID
        if (parentID) {
          navigate({
            type: "session",
            sessionID: parentID,
          })
        }
        dialog.clear()
      },
    },
  ])

  const commands = createMemo(() =>
    [...globalCommands, ...baseAndUnfocusedCommands, ...baseCommands()].map(
      (command) =>
        ({
          bind: false,
          palette: true as const,
          ...command,
        }) satisfies KeymapCommand,
    ),
  )

  Keymap.createLayer(() => ({
    mode: "global",
    commands: commands(),
    bindings: globalCommands.map((command) => command.id),
  }))

  Keymap.createLayer(() => ({
    mode: "composer",
    enabled: () => renderer.currentFocusedEditor === null,
    bindings: baseAndUnfocusedCommands.map((command) => command.id),
  }))

  Keymap.createLayer(() => ({
    bindings: [...baseAndUnfocusedCommands, ...baseCommands()].map((command) => command.id),
  }))

  // ACF CP-ocp-070 C7: nothing holds the keyboard inside a subagent, so Esc and Ctrl+C go to the parent there, as
  // upstream's forced panel's did; neither quits the app from a subagent. This layer outranks the interrupt below, so
  // Esc stays navigation even where Esc is also the interrupt key.
  // Only while nothing else owns the bottom of the view: no dialog, permission or form (a subagent view shows no
  // permissions today and forms take their own mode; the condition keeps their keys theirs regardless).
  const subagentKeys = createMemo(
    () =>
      !!session()?.parentID && dialog.stack.length === 0 && promptedPermissions().length === 0 && forms().length === 0,
  )
  Keymap.createLayer(() => ({
    enabled: subagentKeys,
    priority: 2,
    commands: [
      {
        bind: "escape,ctrl+c",
        title: "Go to parent session",
        group: "Session",
        run: () => {
          const parentID = session()?.parentID
          if (parentID) navigate({ type: "session", sessionID: parentID })
        },
      },
    ],
  }))

  // ACF CP-ocp-070: a subagent has no prompt, so its interrupt lives here. Deliberate keys and explicit command
  // dispatches stop its branch at once. Esc navigates here; the shared classifier retains the root prompt's Esc guard.
  // The route is keyed by session, so a first press never carries over to another session.
  const [stopArmedAt, setStopArmedAt] = createSignal(0)
  const interrupt = usePreparedInterrupt({
    sessions: data.session,
    selected: () => route.sessionID,
    connected: () => client.connection.status() === "connected",
  })
  const interruptTitle = () =>
    interruptStep(data.session, route.sessionID) === "subagents" ? "Interrupt subagents" : "Interrupt session"
  const stopSubagent = (_input: string | undefined, event?: KeyEvent) => {
    const now = Date.now()
    const armed = stopArmedAt()
    if (!needsInterruptConfirmation(event) || (armed && now - armed < 5000)) {
      setStopArmedAt(0)
      // ACF CP-ocp-122: the subagent alone while subagents that would outlast it run under it; else its branch.
      const input = { sessionID: route.sessionID, resume: true }
      void interrupt(input.sessionID, (step) =>
        (step === "session"
          ? client.api.experimental.session.interruptOwn(input)
          : client.api.session.interrupt(input)
        ).catch((error) => toast.show({ title: "Interrupt failed", message: errorMessage(error), variant: "error" })),
      )
      return
    }
    setStopArmedAt(now)
    setTimeout(() => {
      if (stopArmedAt() === now) setStopArmedAt(0)
    }, 5000)
  }
  Keymap.createLayer(() => ({
    enabled: subagentKeys,
    priority: 1,
    commands: [{ id: "session.interrupt", title: interruptTitle(), group: "Session", run: stopSubagent }],
  }))
  // That layer is off while a dialog is open, which the command palette is, so the palette cannot list it. With
  // upstream's default keys the interrupt is Esc, which goes to the parent here: this entry stops the subagent on screen.
  Keymap.createLayer(() => ({
    mode: "global",
    commands: [
      {
        id: "session.interrupt",
        title: interruptTitle(),
        description:
          interruptTitle() === "Interrupt subagents"
            ? "Interrupt the subagents running under the subagent on screen"
            : "Interrupt the subagent on screen",
        group: "Session",
        palette: true,
        bind: false,
        enabled: !!session()?.parentID,
        run: stopSubagent,
      },
    ],
  }))

  createEffect(
    on(
      () => route.sessionID,
      () => {
        clearMessageNavigation()
      },
    ),
  )

  // Memoized per axis so width readers do not re-run on height-only resizes
  // (dimensions() is one object signal with identity equality) and vice versa.
  const terminalWidth = createMemo(() => dimensions().width)
  const terminalHeight = createMemo(() => dimensions().height)

  return (
    <context.Provider
      value={{
        anchors,
        groupExpanded,
        setGroupExpanded: (id, expanded, anchor) => {
          // A group that ends the transcript would open off screen while the reader follows the bottom.
          const last = rows.findLast((row) => row.type !== "assistant-footer" && row.type !== "turn-usage")
          const ending = last?.type === "group" && groupID(last, 0) === id
          if (anchor && !(ending && !isAwayFromBottom())) {
            // Keeps the toggled disclosure's header on its viewport row through the next layout. A later disclosure's
            // anchor supersedes this one, and then this release does nothing.
            const hold = scroll.anchor(anchor)
            held = hold
            afterLayout(() => {
              hold()
              if (held !== hold) return
              held = undefined
              // The hold owned the position while the group laid out; pick the reader's row again from here.
              place?.reselect()
            })
          }
          sessionTabs.setGroupExpanded(sessionID, id, expanded)
          afterLayout(saveScrollAnchor)
        },
        get width() {
          return contentWidth()
        },
        terminal: {
          get width() {
            return terminalWidth()
          },
          get height() {
            return terminalHeight()
          },
        },
        sessionID: route.sessionID,
        thinkingMode,
        markdownMode,
        groupExploration,
        diffWrapMode,
        models,
        messageIndex: (messageID) => messageIndexes().get(messageID),
        legacyTurns: legacy,
        config,
        mutatePending,
        pendingDelivery: (inboxID) => pendingDeliveries().get(inboxID),
        userTaskListed,
        find: {
          pattern: findActivePattern,
          current: findCurrent,
          counted: (part, pattern, count) => {
            const key = `${part.messageID}:${part.partID}`
            const shown = findShown[key]
            if (shown?.source === pattern.source && shown.text === part.text && shown.count === count) return
            setFindShown(key, { source: pattern.source, text: part.text, count })
          },
          located: (match, row) => {
            const pattern = findActivePattern()
            if (!pattern) return
            findSpot = { match, pattern, row }
            const seek = findSeek
            if (seek && sameFindMatch(seek, match)) afterLayout(() => locateFind(seek))
          },
        },
      }}
    >
      <box flexDirection="row" flexGrow={1} minHeight={0}>
        <box
          flexGrow={1}
          minHeight={0}
          paddingBottom={1}
          paddingLeft={dimensions().width < 44 ? 1 : 2}
          paddingRight={dimensions().width < 44 ? 1 : 2}
        >
          <Show when={session()}>
            <Show when={session()?.parentID}>
              <SubagentHeader sessionID={route.sessionID} width={contentWidth()} />
            </Show>
            <box
              flexGrow={1}
              minHeight={0}
              position="relative"
              // ACF CP-ocp-123 4.12h: the transcript's height is the space a User Task form's explanation may use.
              onSizeChange={function (this: BoxRenderable) {
                formCopy.transcript(this.height)
              }}
            >
              <scrollbox
                ref={(r) => {
                  scroll = r
                  props.scrollRef?.(r)
                  scroll.verticalScrollBar.on("change", updateAwayFromBottom)
                  place?.release()
                  // A disclosure hold owns the position while its group lays out.
                  place = anchorScroll(r, { paused: () => held !== undefined })
                  scroll.content.on("resize", contentResized)
                }}
                viewportOptions={{
                  paddingRight: showScrollbar() ? 1 : 0,
                }}
                verticalScrollbarOptions={{
                  paddingLeft: 1,
                  visible: showScrollbar(),
                  trackOptions: {
                    backgroundColor: theme.decrease(theme.background.raised.base),
                    foregroundColor: theme.border.base,
                  },
                }}
                stickyScroll={!navigationMessage() && !navigationSlack()}
                stickyStart="bottom"
                // Rows never grow or shrink, so a change to one row lays out only that row.
                contentOptions={{ layoutMode: "list" }}
                flexGrow={1}
                scrollAcceleration={scrollAcceleration()}
                onMouseScroll={(event) => {
                  if (firstJump()) clearMessageNavigation()
                  if (event.scroll?.direction === "up" && revealOlderRows()) return
                  if (event.scroll?.direction === "down" && revealNewerRows()) return
                  updateAwayFromBottom()
                }}
              >
                <For each={visibleRows()}>
                  {(row, index) => (
                    <SessionRowView
                      row={row}
                      message={(messageID) => data.session.message.get(route.sessionID, messageID)}
                      boundaryID={boundaries()[index() + hidden()]}
                    />
                  )}
                </For>
                <BackgroundToolHint messages={messages()} />
                <Show when={session()?.revert?.messageID}>
                  <RevertMessage
                    count={messagesFromRevert().filter(isSentPrompt).length}
                    files={session()!.revert!.files}
                    restoreFiles={session()!.revert!.restoreFiles}
                    messagesOnly={session()!.revert!.messagesOnly}
                  />
                </Show>
                <Show when={navigationSlack()}>
                  {(height) => <box id={NAVIGATION_SLACK_ID} height={height()} flexShrink={0} />}
                </Show>
              </scrollbox>
            </box>
            <box height={1} flexShrink={0} flexDirection="row" justifyContent="flex-end">
              <Show when={firstJump()}>
                <text fg={theme.text.feedback.info.base}>Loading session history…</text>
              </Show>
              <Show when={!firstJump() && awayFromBottom()}>
                <box
                  id="session-jump-to-latest"
                  paddingLeft={1}
                  onMouseOver={() => setLatestHovered(true)}
                  onMouseOut={() => setLatestHovered(false)}
                  onMouseUp={toBottom}
                >
                  <text fg={latestHovered() ? theme.text.action.secondary.hovered : theme.text.action.secondary.base}>
                    Jump to latest ↓
                  </text>
                </box>
              </Show>
            </box>
            <box flexShrink={0}>
              <PendingAsksList
                asks={foreignAsks().filter((ask) => ask.request.id !== answering())}
                forms={foreignForms()}
                onSelect={chooseAsk}
                openForm={openForm}
              />
              {/* ACF CP-ocp-121 C19: open User Tasks, of other sessions and of this one. While a permission or form
                  question is shown, each group takes its one-line count, so the question's choices keep the space
                  (audit A3); the count still opens the list. */}
              <UserTasksList
                sessionID={route.sessionID}
                tasks={userTasks()}
                compact={
                  terminalHeight() < USER_TASKS_COMPACT_HEIGHT ||
                  !!answeringAsk() ||
                  promptedPermissions().length > 0 ||
                  forms().length > 0
                }
                onSelect={chooseUserTask}
                onOpen={() => dialog.replace(() => <DialogUserTasks />)}
              />
              <Show when={!disabled() && queuedPrompts().length > 0}>
                <QueuedPromptDock prompts={queuedPrompts()} onOpen={openQueuedPrompts} />
              </Show>
              {/* ACF CP-ocp-123 4.12b: the task the composer answers. */}
              <Show when={activeReply()}>
                {(reply) => <UserTaskReplyLine subject={reply().subject} onLeave={leaveReply} />}
              </Show>
              <Slot path="session.composer.top" input={{ sessionID: route.sessionID }} />
              <Switch>
                {/* ACF CP-ocp-104 §2.4: a question chosen from the asks list, answered for the session that asked. */}
                <Match when={answeringAsk()}>
                  <Show when={answeringAsk()?.request.id} keyed>
                    {(_) => {
                      const ask = answeringAsk()
                      return ask ? (
                        <PermissionPrompt
                          request={ask.request}
                          directory={data.session.get(ask.request.sessionID)?.location.directory}
                        />
                      ) : null
                    }}
                  </Show>
                </Match>
                <Match when={promptedPermissions().length > 0}>
                  <Show when={promptedPermission()?.id} keyed>
                    {(_) => {
                      const request = promptedPermission()
                      return request ? (
                        <PermissionPrompt request={request} directory={session()?.location.directory} />
                      ) : null
                    }}
                  </Show>
                </Match>
                <Match when={forms().length > 0}>
                  <Show when={forms()[0]?.id} keyed>
                    {(_) => {
                      const form = forms()[0]
                      return form ? (
                        <InteractivityProvider enabled={!sessionWindow.isOpen()}>
                          {/* ACF CP-ocp-123 4.12h: a User Task's form shows as much of its explanation as fits;
                              still keyed by the form's ID, so only its description changes. */}
                          <box
                            onSizeChange={function (this: BoxRenderable) {
                              formCopy.box(form.id, this.width)
                            }}
                          >
                            <FormPrompt
                              form={(() => {
                                const copy = formCopy.form()
                                return copy?.id === form.id ? copy : form
                              })()}
                            />
                          </box>
                        </InteractivityProvider>
                      ) : null
                    }}
                  </Show>
                </Match>
                {/* ACF CP-ocp-070 C7: a subagent gets no typing box. This is the place a multi-caller composer for
                    subagents will occupy; nothing else is drawn here. */}
                <Match when={!!session()?.parentID}>{null}</Match>
                <Match when={session() && currentLocation.error?.location.directory === session()!.location.directory}>
                  <SessionLocationMissing
                    directory={session()!.location.directory}
                    projectID={session()!.projectID}
                    sessionID={route.sessionID}
                  />
                </Match>
                <Match when={!disabled()}>
                  <Show when={findOpen()}>
                    <FindBar
                      query={findQuery()}
                      index={findIndex()}
                      count={findList().length}
                      focus={findFocus()}
                      onInput={searchFind}
                      onMove={moveFind}
                      onClose={closeFind}
                    />
                  </Show>
                  {/* Hidden rather than unmounted, so the draft, cursor and undo history survive Find. */}
                  <Prompt
                    visible={!findOpen()}
                    ref={bind}
                    muted={props.promptMuted}
                    onSubmit={() => {
                      if (config.session?.submit_scroll !== "keep") toBottom()
                    }}
                    onEmptySubmit={async () => {
                      const next = queuedPrompts()[0]
                      if (!next) return false
                      return mutatePending("steer", next.id)
                    }}
                    sessionID={route.sessionID}
                    answer={(() => {
                      const reply = activeReply()
                      return reply ? { taskID: reply.taskID, token: reply.token } : undefined
                    })()}
                    onAnswered={(token) => {
                      if (replying()?.token === token) setReplying(undefined)
                    }}
                    onLeaveReply={leaveReply}
                  />
                </Match>
              </Switch>
            </box>
          </Show>
        </box>
      </box>
    </context.Provider>
  )
}

type SessionRowViewProps = {
  row: SessionRow
  message: (messageID: string) => SessionMessageInfo | undefined
  boundaryID?: string
}

function SessionRowView(props: SessionRowViewProps) {
  const [target, setTarget] = createSignal<BoxRenderable>()
  useEntryAnchor({
    entry: () => (props.row.type === "group" ? undefined : props.row),
    node: target,
  })
  return (
    <box ref={setTarget} id={sessionRowID(props.row, props.boundaryID)} marginTop={1} flexShrink={0}>
      <Switch>
        <Match when={props.row.type === "group" ? props.row : undefined}>
          {(row) => (
            <SessionGroupView
              row={row()}
              message={props.message}
              entry={(entry, images) => <SessionEntryView row={entry} message={props.message} images={images} />}
              images={(parts) => <ToolImages parts={parts} />}
            />
          )}
        </Match>
        <Match when={props.row.type !== "group" ? props.row : undefined}>
          {(row) => <SessionEntryView row={row()} message={props.message} />}
        </Match>
      </Switch>
    </box>
  )
}

function SessionEntryView(props: { row: SessionEntry; message: SessionRowViewProps["message"]; images?: boolean }) {
  return (
    <Switch>
      <Match when={props.row.type === "message" ? props.row : undefined}>
        {(row) => (
          <Show when={props.message(row().messageID)}>{(message) => <SessionMessageView message={message()} />}</Show>
        )}
      </Match>
      <Match when={props.row.type === "compaction-queued"}>
        <CompactionQueued />
      </Match>
      <Match when={props.row.type === "handover" ? props.row : undefined}>
        {(row) => <HandoverCarried count={row().count} />}
      </Match>
      <Match when={props.row.type === "part" ? props.row : undefined}>
        {(row) => <SessionPartView partRef={row().ref} message={props.message} images={props.images} />}
      </Match>
      <Match when={props.row.type === "assistant-footer" ? props.row : undefined}>
        {(row) => (
          <Show when={props.message(row().messageID)}>
            {(message) => (
              <Show when={message().type === "assistant"}>
                <AssistantFooter message={message() as SessionMessageAssistant} />
              </Show>
            )}
          </Show>
        )}
      </Match>
      <Match when={props.row.type === "turn-usage" ? props.row : undefined}>
        {(row) => (
          <TurnTokenUsage messageIDs={row().messageIDs} previousCache={row().previousCache} message={props.message} />
        )}
      </Match>
    </Switch>
  )
}

function TurnTokenUsage(props: {
  messageIDs: string[]
  previousCache?: CacheUsage
  message: (messageID: string) => SessionMessageInfo | undefined
}) {
  const config = useConfig()
  const theme = useTheme()
  const renderer = useRenderer()
  // Collapsed by default: one summary line for the whole turn. Click to
  // open the full per-step table, click again to close.
  const [expanded, setExpanded] = createSignal(false)
  const [hover, setHover] = createSignal(false)
  const verbose = () => config.data.debug?.turn_tokens === "verbose"
  const steps = createMemo(() => {
    let previousCache = props.previousCache
    return props.messageIDs.flatMap((messageID) => {
      const message = props.message(messageID)
      if (message?.type !== "assistant" || !message.tokens) return []
      const total =
        message.tokens.input +
        message.tokens.output +
        message.tokens.reasoning +
        message.tokens.cache.read +
        message.tokens.cache.write
      if (total === 0) return []
      const newTokens = total - message.tokens.cache.read
      const currentCache = { read: message.tokens.cache.read, model: message.model }
      const reuseDrop = cacheReuseDrop(previousCache, currentCache)
      previousCache = currentCache
      return [
        {
          finish: message.finish === "tool-calls" ? "tool-call" : (message.finish ?? "unknown"),
          tools: verbose() ? message.content.filter((part) => part.type === "tool") : [],
          newTokens,
          cached: message.tokens.cache.read,
          total,
          reuseDrop,
        },
      ]
    })
  })
  const columns = createMemo(() => ({
    step: Math.max("Step".length, ...steps().map((item) => item.finish.length)),
    newTokens: Math.max("New".length, ...steps().map((item) => item.newTokens.toLocaleString().length)),
    cached: Math.max("Cached".length, ...steps().map((item) => item.cached.toLocaleString().length)),
    total: Math.max("Total".length, ...steps().map((item) => item.total.toLocaleString().length)),
  }))
  const summary = createMemo(() => {
    const items = steps()
    const latest = items.at(-1)
    return {
      count: items.length,
      latestNewTokens: latest?.newTokens ?? 0,
      latestCached: latest?.cached ?? 0,
      latestTotal: latest?.total ?? 0,
      reuseDrops: items.filter((item) => item.reuseDrop !== undefined).length,
    }
  })
  return (
    <Show when={Boolean(config.data.debug?.turn_tokens) && steps().length > 0}>
      <box paddingLeft={3} flexDirection="column">
        <box
          flexDirection="row"
          onMouseOver={() => setHover(true)}
          onMouseOut={() => setHover(false)}
          onMouseUp={() => {
            if (renderer.getSelection()?.getSelectedText()) return
            setExpanded((value) => !value)
          }}
        >
          <text fg={hover() ? theme.text.base : theme.text.muted} wrapMode="none">
            <span>{expanded() ? "- " : "+ "}</span>
            <span style={{ attributes: TextAttributes.BOLD }}>Tokens</span>
            <span>
              : {summary().count} {summary().count === 1 ? "step" : "steps"} · latest:{" "}
              {summary().latestNewTokens.toLocaleString()} new · {summary().latestCached.toLocaleString()} cached ·{" "}
              {summary().latestTotal.toLocaleString()} total
            </span>
            <Show when={summary().reuseDrops > 0}>
              <span style={{ fg: theme.text.feedback.warning.base }}>
                {" "}
                · ! {summary().reuseDrops} likely cache {summary().reuseDrops === 1 ? "bust" : "busts"}
              </span>
            </Show>
          </text>
        </box>
        <Show when={expanded()}>
          <box paddingLeft={INLINE_TOOL_ICON_WIDTH}>
            <text fg={theme.text.muted} attributes={TextAttributes.ITALIC}>
              {"Step".padEnd(columns().step + 2)}
              {"New".padStart(columns().newTokens)}
              {"  "}
              {"Cached".padStart(columns().cached)}
              {"  "}
              {"Total".padStart(columns().total)}
            </text>
          </box>
          <For each={steps()}>
            {(item) => (
              <box paddingLeft={INLINE_TOOL_ICON_WIDTH} flexDirection="column">
                <text fg={verbose() && item.finish === "tool-call" ? undefined : theme.text.muted}>
                  {item.finish.padEnd(columns().step + 2)}
                  <span style={{ attributes: TextAttributes.BOLD }}>
                    {item.newTokens.toLocaleString().padStart(columns().newTokens)}
                  </span>
                  {"  "}
                  {item.cached.toLocaleString().padStart(columns().cached)}
                  {"  "}
                  {item.total.toLocaleString().padStart(columns().total)}
                </text>
                <TurnTokenToolCalls tools={item.tools} />
                <Show when={item.reuseDrop !== undefined}>
                  <text fg={theme.text.feedback.warning.base}>
                    ! Likely cache bust: {item.reuseDrop?.toLocaleString()} fewer cached tokens than the previous step
                  </text>
                </Show>
              </box>
            )}
          </For>
        </Show>
      </box>
    </Show>
  )
}

function TurnTokenToolCalls(props: { tools: SessionMessageAssistantTool[] }) {
  const theme = useTheme()
  const nameWidth = () => Math.max(0, ...props.tools.map((tool) => tool.name.length)) + 2
  return (
    <Show when={props.tools.length > 0}>
      <box paddingLeft={2} flexDirection="column">
        <For each={props.tools}>
          {(tool) => (
            <box flexDirection="row">
              <text width={nameWidth()} flexShrink={0} fg={theme.text.muted} attributes={TextAttributes.BOLD}>
                {tool.name}
              </text>
              <text fg={theme.text.muted} attributes={TextAttributes.DIM} wrapMode="word" flexGrow={1} minWidth={0}>
                {turnTokenToolSummary(tool)}
              </text>
            </box>
          )}
        </For>
      </box>
    </Show>
  )
}

function turnTokenToolSummary(tool: SessionMessageAssistantTool) {
  const data = tool.state.input
  if (typeof data === "string") return data
  const primaryKey = ["command", "id", "pattern", "url", "query", "path", "description", "code"].find(
    (key) => key in data,
  )
  const input = Object.entries(data).filter(([, value]) => ["string", "number", "boolean"].includes(typeof value))
  const primary = input.find(([key]) => key === primaryKey)?.[1]
  const details = input.filter(([key]) => key !== primaryKey).map(([key, value]) => `${key}: ${String(value)}`)
  return [primary === undefined ? "" : String(primary), ...details].filter(Boolean).join("  ")
}

function BackgroundToolHint(props: { messages: SessionMessageInfo[] }) {
  const theme = useTheme()
  const shortcut = Keymap.useShortcut("session.background")
  const running = createMemo(() => {
    if (!shortcut()) return
    const current = props.messages.findLast(
      (message): message is SessionMessageAssistant => message.type === "assistant" && !message.time.completed,
    )
    const part = current?.content.find((part): part is SessionMessageAssistantTool => {
      if (part.type !== "tool" || part.state.status !== "running") return false
      // ACF V2-17: unlike upstream's always-background subagents, a blocking subagent can be made async here.
      const name = canonicalToolName(part.name)
      return name === "shell" || name === "subagent"
    })
    if (!current || !part) return
    return { key: `${current.id}:${part.id}`, started: part.time.ran ?? part.time.created }
  })
  const visible = createDelayedPresence(
    running,
    (tool) => Math.max(0, BACKGROUND_TOOL_HINT_DELAY - (Date.now() - tool.started)),
    (previous, next) => previous.key === next.key && previous.started === next.started,
  )
  return (
    <Show when={visible() && shortcut()}>
      {(value) => (
        <box marginTop={1} paddingLeft={3} flexShrink={0}>
          <text fg={theme.text.muted}>
            Press <span style={{ fg: theme.text.base }}>{value()}</span> to let running work continue asynchronously
          </text>
        </box>
      )}
    </Show>
  )
}

function SessionMessageView(props: { message: SessionMessageInfo }) {
  // ACF CP-ocp-104 §2.3: another session's Interlink task, return or message, including the first task of a session
  // Interlink created (a user-type input), renders from its stored origin; harness notices keep the notice row.
  const interlink = createMemo(() => interlinkInput(props.message))
  // ACF: CP-ocp-113 (CP 2.16): a peer input, tried after native's; shown as its service reported it, never linked.
  const peer = createMemo(() => (interlink() === undefined ? peerInput(props.message) : undefined))
  return (
    <Switch>
      <Match when={interlink()}>
        {(input) => <InterlinkRow input={input()} text={"text" in props.message ? String(props.message.text) : ""} />}
      </Match>
      <Match when={peer()}>
        {(input) => (
          <PeerInterlinkRow input={input()} text={"text" in props.message ? String(props.message.text) : ""} />
        )}
      </Match>
      <Match when={props.message.type === "user"}>
        <UserMessage message={props.message as SessionMessageUser} />
      </Match>
      <Match when={props.message.type === "shell"}>
        <ShellMessage message={props.message as Extract<SessionMessageInfo, { type: "shell" }>} />
      </Match>
      <Match
        when={
          props.message.type === "agent-switched" ||
          props.message.type === "model-switched" ||
          props.message.type === "location-switched"
        }
      >
        <SessionSwitchMessageV2 message={props.message} />
      </Match>
      <Match
        when={props.message.type === "system" || props.message.type === "synthetic" || props.message.type === "skill"}
      >
        <Show when={props.message.type === "skill"} fallback={<SessionNoticeMessageV2 message={props.message} />}>
          <SessionSkillMessage message={props.message as Extract<SessionMessageInfo, { type: "skill" }>} />
        </Show>
      </Match>
      <Match when={props.message.type === "compaction"}>
        <CompactionMessage message={props.message as Extract<SessionMessageInfo, { type: "compaction" }>} />
      </Match>
      <Match when={props.message.type === "idle" ? props.message.error : undefined}>
        {(error) => <ExecutionError error={error()} />}
      </Match>
    </Switch>
  )
}

function ExecutionError(props: { error: NonNullable<Extract<SessionMessageInfo, { type: "idle" }>["error"]> }) {
  const theme = useTheme()
  return (
    <box paddingLeft={3}>
      <text fg={theme.text.feedback.error.base}>Error: {errorMessage(props.error)}</text>
    </box>
  )
}

function SessionPartView(props: {
  partRef: PartRef
  message: (messageID: string) => SessionMessageInfo | undefined
  images?: boolean
}) {
  const message = createMemo(() => props.message(props.partRef.messageID))
  const part = createMemo(() => {
    const item = message()
    if (item?.type !== "assistant") return
    return resolvePart(item, props.partRef.partID)
  })
  return (
    <Show when={part()}>
      {(item) => (
        <Switch>
          <Match when={item().type === "text"}>
            <TextPart
              part={item() as SessionMessageAssistantText}
              partID={props.partRef.partID}
              message={message() as SessionMessageAssistant}
              last={false}
            />
          </Match>
          <Match when={item().type === "reasoning"}>
            <ReasoningPart
              part={item() as SessionMessageAssistantReasoning}
              message={message() as SessionMessageAssistant}
              last={false}
            />
          </Match>
          <Match when={item().type === "tool"}>
            <ToolPart
              part={item() as SessionMessageAssistantTool}
              messageID={props.partRef.messageID}
              images={props.images}
            />
          </Match>
        </Switch>
      )}
    </Show>
  )
}

function AssistantFooter(props: { message: SessionMessageAssistant }) {
  const ctx = use()
  const config = useConfig()
  const data = useData()
  const local = useLocal()
  const theme = useTheme()
  // Row 4 (a6fee87a §6.1): with role profiles on, the turn's own short model ID, as the identity forms write it.
  const model = createMemo(() => {
    const location = data.session.get(ctx.sessionID)?.location
    if (location && roleProfiles(data.location.agent.list(location))) return props.message.model.id
    return (
      ctx
        .models()
        .find((model) => model.providerID === props.message.model.providerID && model.id === props.message.model.id)
        ?.name ?? `${props.message.model.providerID}/${props.message.model.id}`
    )
  })
  const messages = createMemo(() => data.session.message.list(ctx.sessionID))
  const turn = () => ({ index: ctx.messageIndex(props.message.id), legacy: ctx.legacyTurns() })
  const duration = createMemo(() => SessionTurn.duration(messages(), props.message, turn()))
  const tokensPerSecond = createMemo(() => SessionTurn.tokensPerSecond(messages(), props.message, turn()))
  const interrupted = createMemo(() => props.message.error?.message === "Step interrupted")
  const freeLimit = createMemo(() => props.message.error?.type === "provider.free-limit")
  const limitNotice = useLimitNotice(() => props.message)
  return (
    <>
      <For each={SnapshotNotices.lines(props.message)}>
        {(text) => (
          <box paddingLeft={3}>
            <text fg={theme.text.feedback.warning.base}>{text}</text>
          </box>
        )}
      </For>
      <Show when={props.message.error && !interrupted() && !props.message.retry}>
        <Switch
          fallback={
            <box paddingLeft={3}>
              <text fg={theme.text.feedback.error.base}>Error: {errorMessage(props.message.error)}</text>
            </box>
          }
        >
          <Match when={freeLimit()}>
            <FreeLimitNotice message={props.message} />
          </Match>
          <Match when={limitNotice()}>{(notice) => <UsageLimitNotice notice={notice()} />}</Match>
        </Switch>
      </Show>
      <AssistantRetry retry={props.message.retry} />
      <box paddingLeft={3} marginTop={props.message.retry || (props.message.error && !interrupted()) ? 1 : 0}>
        <text>
          <span style={{ fg: props.message.error ? theme.text.muted : local.agent.color(props.message.agent) }}>
            {Locale.titlecase(props.message.agent)}
          </span>
          <Show when={ctx.terminal.width >= 28}>
            <span style={{ fg: theme.text.muted }}> · {model()}</span>
          </Show>
          <Show when={duration() && (ctx.terminal.width < 28 || ctx.terminal.width >= 36)}>
            <span style={{ fg: theme.text.muted }}> · {Locale.duration(duration())}</span>
          </Show>
          <Show when={config.data.session.tps && tokensPerSecond()}>
            {(value) => <span style={{ fg: theme.text.muted }}> · {value().toFixed(1)} tok/s</span>}
          </Show>
          <Show when={interrupted()}>
            <span style={{ fg: theme.text.muted }}> · interrupted</span>
          </Show>
          {/* ACF CP-ocp-070 (UI-19): the wall clock of a finished answer; a retry footer has no completion yet. */}
          <Show
            when={
              config.data.session.timestamps === "show" && ctx.terminal.width >= 60
                ? props.message.time.completed
                : undefined
            }
          >
            {(completed) => <span style={{ fg: theme.text.muted }}> · {Locale.datetime(completed())}</span>}
          </Show>
        </text>
      </box>
    </>
  )
}

function SessionSwitchMessageV2(props: { message: SessionMessageInfo }) {
  const ctx = use()
  const theme = useTheme()
  if (props.message.type === "location-switched")
    return (
      <box paddingLeft={3}>
        <text>
          <span style={{ fg: theme.text.muted }}>↳ Moved to </span>
          <span style={{ fg: theme.text.feedback.info.base }}>{props.message.location.directory}</span>
        </text>
      </box>
    )
  const text = () => {
    if (props.message.type === "agent-switched") {
      const agent = Locale.titlecase(props.message.agent)
      if (props.message.previous && props.message.previous !== props.message.agent)
        return `Switched agent from ${Locale.titlecase(props.message.previous)} to ${agent}`
      return `Switched agent to ${agent}`
    }
    if (props.message.type === "model-switched")
      return switchLabel(props.message.model, ctx.models(), props.message.previous)
    return ""
  }
  return (
    <box paddingLeft={3}>
      <text fg={theme.text.muted}>{text()}</text>
    </box>
  )
}

/** Columns of text on a one-line row: the row's padding and icon come off the content width, and so does a visible
 * scrollbar (it takes the viewport's right padding, its own left padding and its track). */
function rowTextWidth(ctx: ReturnType<typeof use>) {
  return Math.max(0, ctx.width - 3 - INLINE_TOOL_ICON_WIDTH - (ctx.config.session?.scrollbar ? 3 : 0))
}

function SessionNoticeMessageV2(props: { message: SessionMessageInfo }) {
  const ctx = use()
  const theme = useTheme()
  const renderer = useRenderer()
  const { navigate } = useRoute()
  const [hover, setHover] = createSignal(false)
  const metadata = () => (props.message.type === "synthetic" ? props.message.metadata : undefined)
  const source = () => stringValue(metadata()?.source)
  const completion = () => source() === "subagent" || source() === "shell" || source() === "codemode"
  const childID = () => (source() === "subagent" ? stringValue(metadata()?.childID) : undefined)
  const state = () => stringValue(metadata()?.state)
  const actor = () => {
    if (source() === "shell") return "Shell"
    if (source() === "codemode") return "Script"
    return Locale.titlecase(stringValue(metadata()?.agent) ?? "Subagent")
  }
  const text = () => {
    if (props.message.type === "system") return props.message.description ?? "Instructions updated"
    if (props.message.type === "synthetic") return props.message.description ?? ""
    return ""
  }
  const description = () => {
    if (source() === "codemode") return stringValue(metadata()?.jobID) ?? ""
    return source() === "shell" ? text().replace(/\s+/g, " ").trim() : text()
  }
  // A described synthetic whose text says more than its description is one line that opens to that text (CP-ocp-093);
  // session.notices "show" opens every one. Completion rows keep their own click.
  const body = () => (props.message.type === "synthetic" ? props.message.text.trimEnd() : "")
  const expandable = () => !completion() && body().trim() !== "" && body().trim() !== text().trim()
  const [expanded, setExpanded] = createSignal(false)
  const always = () => ctx.config.session?.notices === "show"
  const open = () => always() || expanded()
  const summary = () => {
    if (always()) return text()
    if (open()) return `- ${text()}`
    const line = `+ ${text().replace(/\s+/g, " ").trim()}`
    return Locale.truncateWidth(line, rowTextWidth(ctx))
  }
  const status = () => {
    if (state() === "completed") return "finished"
    if (state() === "error") return "failed"
    return state() ?? "finished"
  }
  const heading = () => `${state() === "completed" ? "↳" : "!"} ${actor()} ${status()}`
  const suffix = () => Locale.truncateWidth(` · ${description()}`, Math.max(0, ctx.width - 3 - stringWidth(heading())))
  const color = () => {
    if (state() === "error") return theme.text.feedback.error.base
    if (state() === "cancelled") return theme.text.feedback.warning.base
    if (hover() && childID()) return theme.text.base
    return theme.text.feedback.info.base
  }
  return (
    <Show
      when={completion()}
      fallback={
        <Show
          when={expandable()}
          fallback={
            <InlineToolRow
              icon={source() === "goal" ? "◎" : "◈"}
              color={theme.text.muted}
              pending="Notice"
              complete={true}
            >
              {text()}
            </InlineToolRow>
          }
        >
          <box flexDirection="column">
            <InlineToolRow
              icon={source() === "goal" ? "◎" : "◈"}
              color={hover() && !always() ? theme.text.base : theme.text.muted}
              pending="Notice"
              complete={true}
              onMouseOver={() => setHover(true)}
              onMouseOut={() => setHover(false)}
              onMouseUp={() => {
                if (renderer.getSelection()?.getSelectedText()) return
                if (!always()) setExpanded((value) => !value)
              }}
            >
              {summary()}
            </InlineToolRow>
            <Show when={open()}>
              <box paddingLeft={3 + INLINE_TOOL_ICON_WIDTH}>
                <text fg={theme.text.muted}>{body()}</text>
              </box>
            </Show>
          </box>
        </Show>
      }
    >
      <box
        marginLeft={3}
        onMouseOver={() => childID() && setHover(true)}
        onMouseOut={() => setHover(false)}
        onMouseUp={() => {
          if (renderer.getSelection()?.getSelectedText()) return
          const id = childID()
          if (id) navigate({ type: "session", sessionID: id })
        }}
      >
        <text wrapMode="none">
          <span style={{ fg: color() }}>{heading()}</span>
          <span style={{ fg: theme.text.muted }}>{suffix()}</span>
        </text>
      </box>
    </Show>
  )
}

function SessionSkillMessage(props: { message: Extract<SessionMessageInfo, { type: "skill" }> }) {
  const theme = useTheme()
  return (
    <InlineToolRow icon="→" color={theme.text.muted} pending="Skill" complete={true}>
      Skill {props.message.name}
    </InlineToolRow>
  )
}

function CompactionMessage(props: { message: Extract<SessionMessageInfo, { type: "compaction" }> }) {
  const ctx = use()
  const theme = useTheme()
  const { currentSyntax: syntax } = useThemes()
  const plugins = usePlugin()
  const status = () => props.message.status
  const cancelled = () => props.message.status === "failed" && props.message.error.type === "aborted"
  const managed = () => props.message.status === "failed" && props.message.error.type === "context-managed"
  const text = () =>
    props.message.status === "failed" ? (cancelled() ? "" : props.message.error.message) : props.message.summary
  const content = createMemo(() => text().trim())
  const rendered = () => ctx.markdownMode() === "rendered"
  const streaming = () => status() === "running"
  const markdown = createWindowsPathContent(content, streaming, useRenderer().clock, rendered)
  const links = useSessionLinks()
  const find = useFindHighlight(() => ({ messageID: props.message.id, partID: "message", text: content() }))
  const color = () => (status() === "failed" && !cancelled() ? theme.text.feedback.error.base : theme.text.muted)
  // Usage of the compaction request itself; the resulting context size only shows on the next assistant step.
  const usage = () => {
    if (props.message.status === "running" || !props.message.tokens) return
    const tokens = props.message.tokens
    const input = tokens.input + tokens.cache.read + tokens.cache.write
    const output = tokens.output + tokens.reasoning
    if (input + output <= 0) return
    return `${Locale.number(input)} in · ${Locale.number(output)} out`
  }
  const Detail = () => (
    <box>
      <box flexDirection="row" alignItems="center">
        <box border={["top"]} borderColor={color()} flexGrow={1} />
        <box flexDirection="row" gap={1} paddingLeft={1} paddingRight={1}>
          <Switch>
            <Match when={status() === "running"}>
              <Show when={ctx.config.animations ?? true} fallback={<text fg={color()}>⋯</text>}>
                <spinner frames={SPINNER_FRAMES} interval={80} color={color()} />
              </Show>
            </Match>
            <Match when={status() === "failed" && !cancelled()}>
              <text fg={color()}>✗</text>
            </Match>
          </Switch>
          <text fg={color()}>
            {props.message.status === "completed" && props.message.native?.messages
              ? "Provider compaction"
              : "Compaction"}
          </text>
          <Show when={cancelled()}>
            <text fg={color()}>· cancelled</text>
          </Show>
          <Show when={usage()}>
            <text fg={color()}>· {usage()}</text>
          </Show>
        </box>
        <box border={["top"]} borderColor={color()} flexGrow={1} />
      </box>
      <AssistantRetry retry={props.message.status === "running" ? props.message.retry : undefined} compaction />
      <Show when={content()}>
        <box paddingTop={1} paddingLeft={3}>
          <markdown
            ref={(renderable) => {
              links(renderable)
              find(renderable)
            }}
            syntaxStyle={syntax()}
            renderBlock={plugins.markdown()}
            content={markdown()}
            streaming={streaming()}
            tableOptions={{ style: "grid", cellPaddingX: 1, borderColor: theme.border.base }}
            conceal={rendered()}
            fg={theme.markdown.text}
            bg={theme.background.base}
          />
        </box>
      </Show>
    </box>
  )
  return (
    <Show when={managed()} fallback={<Detail />}>
      <text fg={theme.text.muted}>{text()}</text>
    </Show>
  )
}

function CompactionQueued() {
  const theme = useTheme()
  return (
    <box flexDirection="row" alignItems="center">
      <box border={["top"]} borderColor={theme.border.base} flexGrow={1} />
      <box flexDirection="row" gap={1} paddingLeft={1} paddingRight={1}>
        <text fg={theme.text.muted}>◇</text>
        <text fg={theme.text.muted}>Compaction queued</text>
      </box>
      <box border={["top"]} borderColor={theme.border.base} flexGrow={1} />
    </box>
  )
}

function RevertMessage(props: {
  count: number
  restoreFiles?: readonly string[]
  messagesOnly?: boolean
  files?: ReadonlyArray<{
    readonly file: string
    readonly status: "added" | "modified" | "deleted"
    readonly additions: number
    readonly deletions: number
  }>
}) {
  const ctx = use()
  const theme = useTheme()
  const route = useRouteData("session")
  const client = useClient()
  const toast = useToast()
  const renderer = useRenderer()
  const [hover, setHover] = createSignal(false)
  const redoKey = Keymap.useShortcut("session.redo")
  return (
    <box
      onMouseOver={() => setHover(true)}
      onMouseOut={() => setHover(false)}
      onMouseUp={() => {
        if (renderer.getSelection()?.getSelectedText()) return
        void (async () => {
          const error = await client.api.session.revert.clear({ sessionID: route.sessionID }).then(
            () => undefined,
            (error) => error,
          )
          if (error) toast.show({ message: errorMessage(error), variant: "error", duration: 5000 })
        })()
      }}
      flexShrink={0}
      marginTop={1}
      border={["left"]}
      customBorderChars={SplitBorder.customBorderChars}
      borderColor={theme.background.raised.base}
    >
      <box
        paddingTop={1}
        paddingBottom={1}
        paddingLeft={2}
        paddingRight={2}
        backgroundColor={hover() ? theme.decrease(theme.background.raised.base) : theme.background.raised.base}
      >
        <text fg={theme.text.muted}>
          {props.count} message{props.count === 1 ? "" : "s"} reverted
        </text>
        <Show when={props.messagesOnly}>
          <text fg={theme.text.muted}>{SnapshotNotices.messagesOnly}</text>
        </Show>
        <Show when={props.files === undefined}>
          <text fg={theme.text.muted}>
            {SnapshotNotices.previewUnavailable}
            {props.restoreFiles === undefined
              ? ""
              : ` ${props.restoreFiles.length} selected file${props.restoreFiles.length === 1 ? "" : "s"}.`}
          </text>
        </Show>
        <Show when={(props.files?.length ?? 0) > 0}>
          <box paddingTop={1} paddingBottom={1} flexDirection="column">
            <For each={props.files}>
              {(file) => (
                <box flexDirection="row" gap={1} flexShrink={0}>
                  <text fg={theme.text.muted}>{statusLabel(file.status)}</text>
                  <FilePath
                    value={file.file}
                    maxWidth={Math.max(
                      2,
                      ctx.width -
                        7 -
                        (file.additions > 0 ? stringWidth(`+${file.additions}`) + 1 : 0) -
                        (file.deletions > 0 ? stringWidth(`-${file.deletions}`) + 1 : 0),
                    )}
                    fg={theme.text.base}
                  />
                  <Show when={file.additions > 0}>
                    <text fg={theme.diff.text.added}>+{file.additions}</text>
                  </Show>
                  <Show when={file.deletions > 0}>
                    <text fg={theme.diff.text.removed}>-{file.deletions}</text>
                  </Show>
                </box>
              )}
            </For>
          </box>
        </Show>
        <text fg={theme.text.muted}>
          <span style={{ fg: theme.text.base }}>{redoKey()}</span> or /redo to restore
        </text>
      </box>
    </box>
  )
}

function ShellMessage(props: { message: Extract<SessionMessageInfo, { type: "shell" }> }) {
  const error = createMemo(() => {
    if (props.message.status === "killed") return "Command cancelled"
    if (props.message.status === "timeout") return "Command timed out"
    if (props.message.exit !== undefined && props.message.exit !== 0)
      return `Command exited with code ${props.message.exit}`
  })

  return (
    <ShellDisplay
      shellID={props.message.shellID}
      command={props.message.command}
      status={props.message.status === "running" ? "running" : "completed"}
      output={props.message.output?.output}
      error={error()}
    />
  )
}

function UserMessage(props: { message: SessionMessageUser }) {
  const ctx = use()
  const config = useConfig()
  const newDesigns = useNewDesigns()
  const data = useData()
  const local = useLocal()
  // Opted-in reads leave stored files as `media:` refs, a PromptAttachment variant the generated message type omits.
  const files = createMemo(() => deduplicateVisibleImages<PromptAttachment>(props.message.files ?? []))
  const skills = createMemo(() => props.message.skills ?? [])
  const images = createMemo(() =>
    files().flatMap((file) =>
      file.mime.startsWith("image/")
        ? [{ uri: "uri" in file ? file.uri : `data:${file.mime};base64,${file.data}` }]
        : [],
    ),
  )
  const themes = useThemes()
  const theme = useTheme()
  const mode = themes.mode
  const [hover, setHover] = createSignal(false)
  const color = createMemo(() => local.agent.color(data.session.get(ctx.sessionID)?.agent ?? "build"))
  const delivery = createMemo(() => ctx.pendingDelivery(props.message.id))
  const dialog = useDialog()
  const renderer = useRenderer()
  const answers = createMemo(() => AcfOrigin.read(props.message.metadata)?.answers)

  const updatePendingSteer = async (action: "queue" | "cancel") => {
    if (await ctx.mutatePending(action, props.message.id)) dialog.clear()
  }

  return (
    <Show when={props.message.text.trim() || files().length || skills().length}>
      <box
        border={["left"]}
        borderColor={delivery() ? theme.border.base : color()}
        customBorderChars={SplitBorder.customBorderChars}
        backgroundColor={theme.background.raised.base}
      >
        <SessionImages images={images()} paddingLeft={2} />
        <box
          onMouseOver={() => {
            setHover(true)
          }}
          onMouseOut={() => {
            setHover(false)
          }}
          onMouseUp={(event) => {
            if (renderer.getSelection()?.getSelectedText()) return
            // The app opens the clicked link.
            if (clickedLink(renderer, event)) return
            if (delivery() === "steer") {
              dialog.replace(() => (
                <DialogSelect
                  title="Pending steer"
                  renderFilter={!newDesigns()}
                  options={[
                    { title: "Move to queue", value: "queue" as const },
                    { title: "Delete", value: "cancel" as const },
                  ]}
                  onSelect={(option) => {
                    void updatePendingSteer(option.value)
                  }}
                />
              ))
              return
            }
            // The dialog outlives this row, whose props go stale when a resync drops the message.
            const messageID = props.message.id
            dialog.replace(() => <DialogMessage messageID={messageID} sessionID={ctx.sessionID} />)
          }}
          paddingTop={1}
          paddingBottom={1}
          paddingLeft={2}
          paddingRight={2}
          backgroundColor={hover() ? theme.decrease(theme.background.raised.base) : theme.background.raised.base}
          flexShrink={0}
        >
          <FindText
            part={{ messageID: props.message.id, partID: "message", text: props.message.text }}
            fg={theme.text.base}
          />
          <Show when={skills().length}>
            <box flexDirection="row" paddingTop={1} gap={1} flexWrap="wrap">
              <For each={skills()}>
                {(skill) => (
                  <text fg={theme.text.base}>
                    <span
                      style={{
                        bg: theme.hue.accent[mode() === "light" ? 300 : 200],
                        fg: theme.background.raised.base,
                        bold: true,
                      }}
                    >
                      {" skill "}
                    </span>
                    <span style={{ bg: theme.decrease(theme.background.raised.base), fg: theme.text.muted }}>
                      {` ${skill.name} `}
                    </span>
                  </text>
                )}
              </For>
            </box>
          </Show>
          <Show when={files().length}>
            <box flexDirection="row" paddingTop={1} gap={1} flexWrap="wrap">
              <For each={files()}>
                {(file) => {
                  const label = file.mime === "application/x-directory" ? "dir" : "file"
                  return (
                    <text fg={theme.text.base}>
                      <span
                        style={{
                          bg: theme.hue.accent[mode() === "light" ? 300 : 200],
                          fg: theme.background.raised.base,
                          bold: true,
                        }}
                      >
                        {` ${label} `}
                      </span>
                      <span style={{ bg: theme.decrease(theme.background.raised.base), fg: theme.text.muted }}>
                        {" "}
                        {file.name ?? (file.source.type === "uri" ? file.source.uri : "attachment")}{" "}
                      </span>
                    </text>
                  )
                }}
              </For>
            </box>
          </Show>
          {/* ACF CP-ocp-123 4.12i: an answer to a User Task names it, from its row's stamped link. */}
          <Show when={answers()}>
            {(link) => <text fg={theme.text.muted}>{userTaskAnswerMark(link().subject)}</text>}
          </Show>
          {/* ACF CP-ocp-070 (UI-19): when it was sent; a queued or steering prompt is not sent yet. */}
          <Show when={config.data.session.timestamps === "show" && !delivery()}>
            <text fg={theme.text.muted}>{Locale.datetime(props.message.time.created)}</text>
          </Show>
        </box>
      </box>
    </Show>
  )
}

function QueuedPromptDock(props: { prompts: { id: string; text: string }[]; onOpen: () => void }) {
  const theme = useTheme()
  const [hover, setHover] = createSignal(false)
  const next = createMemo(() => props.prompts[0]?.text.replaceAll("\n", " "))

  return (
    <box
      marginBottom={1}
      border={["left"]}
      borderColor={theme.border.base}
      customBorderChars={SplitBorder.customBorderChars}
      onMouseOver={() => setHover(true)}
      onMouseOut={() => setHover(false)}
      onMouseUp={props.onOpen}
    >
      <box
        width="100%"
        paddingTop={1}
        paddingBottom={1}
        paddingLeft={2}
        paddingRight={2}
        backgroundColor={hover() ? theme.decrease(theme.background.raised.base) : theme.background.raised.base}
        flexDirection="row"
      >
        <text fg={theme.text.muted} wrapMode="none" truncate flexGrow={1} flexShrink={1} minWidth={0}>
          <span style={{ fg: theme.text.base }}>{props.prompts.length} queued</span>
          <Show when={next()}>{(text) => <> · {text()}</>}</Show>
        </text>
      </box>
    </box>
  )
}

function freeLimitReset(delay: number | undefined, base: number) {
  if (delay === undefined || !Number.isFinite(delay) || delay < 0 || delay > 7 * 86_400_000 || !Number.isFinite(base))
    return
  const at = base + delay
  if (Number.isNaN(new Date(at).getTime())) return
  const now = Date.now()
  return new Date(at).toDateString() === new Date(now).toDateString() && at - now < 86_400_000
    ? Locale.time(at)
    : Locale.datetime(at)
}

function FreeLimitNotice(props: { message: Pick<SessionMessageAssistant, "error" | "time"> }) {
  const theme = useTheme()
  const reset = createMemo(() =>
    freeLimitReset(props.message.error?.retryAfterMs, props.message.time.completed ?? props.message.time.created),
  )
  return (
    <box paddingLeft={3} flexDirection="column">
      <text fg={theme.text.muted}>You've used today's free messages.{reset() ? ` They reset at ${reset()}.` : ""}</text>
      <text fg={theme.text.muted}>
        Upgrade to OpenCode Go → <span style={{ fg: theme.text.base }}>/connect</span> · Switch model →{" "}
        <span style={{ fg: theme.text.base }}>/models</span>
      </text>
    </box>
  )
}

function AssistantRetry(props: { retry: SessionMessageAssistant["retry"]; compaction?: boolean }) {
  const theme = useTheme()
  const [now, setNow] = createSignal(Date.now())
  createEffect(() => {
    const at = props.retry?.at
    if (at === undefined) return
    const update = () => {
      const time = Date.now()
      setNow(time)
      return at - time
    }
    if (update() <= 0) return
    const timer = setInterval(() => {
      if (update() <= 0) clearInterval(timer)
    }, 1_000)
    onCleanup(() => clearInterval(timer))
  })
  return (
    <Show when={props.retry}>
      {(retry) => (
        <box paddingLeft={3}>
          <text fg={theme.text.feedback.warning.base}>
            ⚠ {retryCountdown(retry().at, now(), props.compaction)} · attempt {retry().attempt} ·{" "}
            {retry().error.message}
          </text>
        </box>
      )}
    </Show>
  )
}

// Pending messages moved to individual tool pending functions

function ToolPart(props: { part: SessionMessageAssistantTool; messageID?: string; images?: boolean }) {
  const display = createMemo(() => toolDisplay(props.part.name))

  const toolprops = {
    get messageID() {
      return props.messageID
    },
    get metadata() {
      return toolDisplayMetadata(props.part.state)
    },
    get input() {
      return typeof props.part.state.input === "string" ? {} : props.part.state.input
    },
    get output() {
      if (props.part.state.status === "streaming") return undefined
      return toolDisplayContent(props.part.state)
        .flatMap((content) => (content.type === "text" ? [content.text] : [content.name ?? content.uri]))
        .join("\n")
    },
    get tool() {
      return props.part.name
    },
    get part() {
      return props.part
    },
  }

  const content = (
    <Switch>
      <Match when={display() === "shell"}>
        <Shell {...toolprops} />
      </Match>
      <Match when={display() === "glob"}>
        <Glob {...toolprops} />
      </Match>
      <Match when={display() === "read"}>
        <Read {...toolprops} />
      </Match>
      <Match when={display() === "grep"}>
        <Grep {...toolprops} />
      </Match>
      <Match when={display() === "webfetch"}>
        <WebFetch {...toolprops} />
      </Match>
      <Match when={display() === "websearch"}>
        <WebSearch {...toolprops} />
      </Match>
      <Match when={display() === "write"}>
        <Write {...toolprops} />
      </Match>
      <Match when={display() === "edit"}>
        <Edit {...toolprops} />
      </Match>
      <Match when={display() === "subagent"}>
        <Subagent {...toolprops} />
      </Match>
      <Match when={display() === "execute"}>
        <Execute {...toolprops} />
      </Match>
      <Match when={display() === "patch"}>
        <ApplyPatch {...toolprops} />
      </Match>
      <Match when={display() === "todowrite"}>
        <TodoWrite {...toolprops} />
      </Match>
      <Match when={display() === "question"}>
        <Question {...toolprops} />
      </Match>
      <Match when={display() === "skill"}>
        <Skill {...toolprops} />
      </Match>
      <Match when={true}>
        <GenericTool {...toolprops} />
      </Match>
    </Switch>
  )
  return [
    content,
    <Show when={props.images !== false}>
      <ToolImages parts={[props.part]} />
    </Show>,
  ]
}

function ToolImages(props: { parts: readonly SessionMessageAssistantTool[] }) {
  const images = createMemo(() => props.parts.flatMap(inlineToolImages))
  return <SessionImages images={images()} />
}

function SessionImages(props: { images: readonly { uri: string }[]; paddingLeft?: number }) {
  const ctx = use()
  const dialog = useDialog()
  const images = createMemo(() => (ctx.config.session?.image_preview ? props.images : []))
  const height = createMemo(() => Math.max(4, Math.min(8, Math.floor(ctx.terminal.height / 4))))
  const visible = createMemo(() => images().slice(0, 3))

  return (
    <Show when={visible().length > 0}>
      <box
        flexDirection="row"
        flexShrink={0}
        paddingTop={1}
        paddingLeft={props.paddingLeft ?? 3}
        paddingRight={2}
        paddingBottom={1}
        gap={1}
      >
        <For each={visible()}>
          {(image, index) => {
            const media = createMediaSource(() => image.uri)
            return (
              <box
                width={height() * 2}
                height={height()}
                flexBasis={height() * 2}
                flexShrink={1}
                alignItems="center"
                justifyContent="center"
                onMouseUp={(event: MouseEvent) => {
                  if (event.button !== 0) return
                  event.stopPropagation()
                  dialog.replace(() => <DialogImagePreview images={images()} initial={index()} />)
                }}
              >
                <Show when={!media.failed()} fallback={<text>No preview</text>}>
                  <image
                    source={media.source()}
                    fit="cover"
                    protocol="auto"
                    width="100%"
                    height="100%"
                    onError={media.onError}
                  />
                </Show>
              </box>
            )
          }}
        </For>
        <Show when={images().length > visible().length}>
          <box width={8} height={height()} flexShrink={1} alignItems="center" justifyContent="center">
            <text wrapMode="none" truncate>
              +{images().length - visible().length} more
            </text>
          </box>
        </Show>
      </box>
    </Show>
  )
}

function inlineToolImages(part: SessionMessageAssistantTool) {
  return toolDisplayContent(part.state).flatMap((content) =>
    content.type === "file" &&
    content.mime.startsWith("image/") &&
    // An emptied `data:` URI is a payload the store dropped while previews were off.
    ((content.uri.startsWith("data:image/") && !content.uri.endsWith(",")) || mediaHashFromUri(content.uri))
      ? [{ uri: content.uri }]
      : [],
  )
}

type ToolProps = {
  input: Record<string, unknown>
  metadata: Record<string, unknown>
  tool: string
  output?: string
  part: SessionMessageAssistantTool
  // ACF CP-ocp-121 §14.11: the assistant message holding the call; with the call's ID it names the call.
  messageID?: string
}
function GenericTool(props: ToolProps) {
  const ctx = use()
  const data = useData()
  const theme = useTheme()
  const dialog = useDialog()
  const output = createMemo(() => stripAnsi(props.output?.trim() ?? ""))
  const input = createMemo(() => Object.entries(props.input))
  const [expanded, setExpanded] = createSignal(false)
  const expandable = createMemo(() => input().length > 0 || output().length > 0)
  const loading = createMemo(() => props.part.state.status === "streaming" || props.part.state.status === "running")
  // ACF CP-ocp-121 §14.11: a User Task call is decided by the shared rule (its stored receipt, or its task still listed
  // open), not by whether Interlink is on in this project now: a task already sent stays readable after a switch-off.
  const userTask = createMemo(() =>
    userTaskCall(
      props.part,
      (callID) => props.messageID !== undefined && ctx.userTaskListed?.(props.messageID, callID) === true,
    ),
  )
  const sent = createMemo(() =>
    userTask() || interlinkOn(data.location.config.list(data.session.get(ctx.sessionID)?.location)) === true
      ? interlinkSent(props.tool, props.input, props.metadata)
      : undefined,
  )
  const prefix = () => `Interlink: ${sent()!.kind} to`
  const recipient = () =>
    interlinkPeerLabel(
      sent()!.label,
      sent()!.recipient ? data.session.get(sent()!.recipient!)?.title : undefined,
      Math.max(0, rowTextWidth(ctx) - stringWidth(prefix()) - 1),
    )
  // ACF CP-ocp-121 §14.4: a User Task call carries its explanation in `prompt`. Its row shows the subject, and the
  // explanation is shown in full below the row, open, rendered as an assistant reply is. A refused call keeps the
  // generic row; one that ended after its task was committed keeps its status and shows the explanation (§14.11). The
  // body sits outside the row, so a click in it (a path) never collapses it.
  const inputText = (key: string) => (typeof props.input[key] === "string" ? (props.input[key] as string) : undefined)
  const userSubject = createMemo(() => {
    if (!userTask()) return undefined
    const subject = AcfUserTasks.subject({ prompt: inputText("prompt"), description: inputText("description") })
    return subject === "" ? undefined : subject
  })
  const userBody = createMemo(() => (userTask() ? inputText("prompt")?.trim() || undefined : undefined))
  // ACF CP-ocp-123 4.12f: its questions, read only, under the explanation; and a waiting task's answer once given.
  const userQuestions = createMemo(() => (userTask() ? userTaskQuestionLines(props.input.questions) : []))
  const userAnswer = createMemo(() =>
    userTask() ? userTaskAnswerLine(props.metadata.answer, props.input.questions) : undefined,
  )
  // Open unless the reader closed it: a click on the row collapses or reopens this body only, whatever
  // `session.notices` says. The row has no raw-input expansion, which would repeat `prompt`. The flag lives in the
  // session's disclosure store under this call's own key, so it survives the row being drawn again (a rebuild, or
  // its group opening). The key names the message as well: a call ID can repeat between messages (§14.11).
  const collapsedKey = () => JSON.stringify(["user-task-collapsed", props.messageID, props.part.id])
  const bodyOpen = () => !ctx.groupExpanded(collapsedKey(), "activity")

  return (
    <>
      <InlineTool
        icon={props.part.state.status === "error" ? "✗" : sent() ? INTERLINK_ICON : "✓"}
        complete={props.part.state.status === "completed" || (!!sent() && props.part.state.status === "error")}
        pending={props.tool}
        spinner={loading()}
        part={props.part}
        status={
          sent()?.verified && props.part.state.status === "completed" ? (
            sent()!.user ? (
              // ACF CP-ocp-121 C22: the user has no session to open; the link opens the User Tasks list.
              <UserTasksLink label={recipient()} onOpen={() => dialog.replace(() => <DialogUserTasks />)} />
            ) : (
              <InterlinkSessionLink sessionID={sent()!.recipient!} label={recipient()} bounded />
            )
          ) : undefined
        }
        detail={userSubject()}
        onClick={
          userTask()
            ? userBody()
              ? () => ctx.setGroupExpanded(collapsedKey(), bodyOpen())
              : undefined
            : expandable()
              ? () => setExpanded((value) => !value)
              : undefined
        }
      >
        {sent()
          ? sent()!.verified && props.part.state.status === "completed"
            ? prefix()
            : `${prefix()} ${recipient()}`
          : genericToolSummary(props.tool, props.input, rowTextWidth(ctx))}
      </InlineTool>
      <Show when={bodyOpen() ? userBody() : undefined}>
        {(body) => (
          <box
            id={`user-task-body-${props.messageID}-${props.part.id}`}
            paddingLeft={3 + INLINE_TOOL_ICON_WIDTH}
            flexShrink={0}
          >
            <AssistantMarkdown content={body()} streaming={loading()} />
          </box>
        )}
      </Show>
      <Show when={bodyOpen() && userQuestions().length > 0}>
        <box
          id={`user-task-questions-${props.messageID}-${props.part.id}`}
          paddingLeft={3 + INLINE_TOOL_ICON_WIDTH}
          flexShrink={0}
        >
          <For each={userQuestions()}>{(line) => <text fg={theme.text.muted}>{line}</text>}</For>
        </box>
      </Show>
      <Show when={userAnswer()}>
        {(line) => (
          <box paddingLeft={3 + INLINE_TOOL_ICON_WIDTH} flexShrink={0}>
            <text fg={theme.text.base}>{line()}</text>
          </box>
        )}
      </Show>
      <Show when={expanded() && !userTask()}>
        <box paddingLeft={3 + INLINE_TOOL_ICON_WIDTH}>
          <For each={input()}>
            {([key, value]) => (
              <box flexDirection="row">
                <text flexShrink={0} fg={theme.text.muted}>
                  {key}:{" "}
                </text>
                <text flexGrow={1} wrapMode="word" fg={theme.text.base}>
                  {typeof value === "string" ? value : JSON.stringify(value, null, 2)}
                </text>
              </box>
            )}
          </For>
          <Show when={output()}>
            {(value) => (
              <box flexDirection="row">
                <text flexShrink={0} fg={theme.text.muted}>
                  output:{" "}
                </text>
                <text flexGrow={1} fg={theme.text.base} wrapMode="word">
                  {value()}
                </text>
              </box>
            )}
          </Show>
        </box>
      </Show>
    </>
  )
}

export function genericToolSummary(tool: string, input: Record<string, unknown>, width?: number) {
  return toolCallSummary(tool, input, width)
}

function useToolPermission(part: () => SessionMessageAssistantTool | undefined) {
  const ctx = use()
  const data = useData()
  const local = useLocal()
  return createMemo(() => {
    if (local.permission.mode === "autoaccept") return false
    const request = data.session.permission.list(ctx.sessionID)?.[0]
    return request?.source?.type === "tool" && request.source.id === part()?.id
  })
}

function InlineTool(props: {
  icon: string
  color?: RGBA
  complete: unknown
  pending: string
  spinner?: boolean
  running?: boolean
  status?: JSX.Element
  detail?: string
  detailColor?: RGBA
  children: JSX.Element
  part: SessionMessageAssistantTool
  onClick?: () => void
  onErrorClick?: () => void
}) {
  const theme = useTheme()
  const renderer = useRenderer()
  const [hover, setHover] = createSignal(false)
  const [errorExpanded, setErrorExpanded] = createSignal(false)
  const permission = useToolPermission(() => props.part)

  const error = createMemo(() =>
    !props.running && props.part.state.status === "error" ? stripAnsi(props.part.state.error.message) : undefined,
  )

  const denied = createMemo(
    () =>
      error()?.includes("QuestionRejectedError") ||
      error()?.includes("rejected permission") ||
      error()?.includes("specified a rule") ||
      error()?.includes("user dismissed"),
  )

  const failed = createMemo(() => Boolean(error() && !denied()))
  const clickable = createMemo(() => Boolean(props.onClick || failed()))
  const fg = createMemo(() => {
    if (props.color) return props.color
    if (permission()) return theme.text.feedback.warning.base
    if (failed()) return theme.text.feedback.error.base
    if (hover() && props.onClick) return theme.text.base
    return theme.text.muted
  })

  return (
    <InlineToolRow
      icon={props.icon}
      color={fg()}
      errorColor={theme.text.feedback.error.base}
      failed={failed()}
      denied={Boolean(denied())}
      error={error()}
      errorExpanded={errorExpanded()}
      complete={props.complete}
      pending={props.pending}
      spinner={props.spinner}
      status={props.status}
      detail={props.detail}
      detailColor={props.detailColor}
      onMouseOver={() => clickable() && setHover(true)}
      onMouseOut={() => setHover(false)}
      onMouseUp={() => {
        if (renderer.getSelection()?.getSelectedText()) return
        if (failed()) {
          if (props.onErrorClick) return props.onErrorClick()
          setErrorExpanded((value) => !value)
          return
        }
        props.onClick?.()
      }}
    >
      {props.children}
    </InlineToolRow>
  )
}

function StatusBadge(props: { children: string; raised?: boolean }) {
  const theme = useTheme()
  const background = () => (props.raised ? theme.background.raised.base : theme.background.base)
  return (
    <text flexShrink={0} bg={theme.decrease(background())} fg={theme.text.muted}>
      {" "}
      {props.children}{" "}
    </text>
  )
}

type BlockToolProps = {
  title?: string
  path?: { label: string; value: string }
  headerColor?: RGBA
  children?: JSX.Element
  onClick?: () => void
  part?: SessionMessageAssistantTool
  spinner?: boolean
  error?: string
  errorColor?: RGBA
}

function BlockTool(props: BlockToolProps) {
  const theme = useTheme()
  const background = () => theme.background.raised.base
  const ctx = use()
  const renderer = useRenderer()
  const [hover, setHover] = createSignal(false)
  const error = createMemo(() =>
    stripAnsi(props.error ?? (props.part?.state.status === "error" ? props.part.state.error.message : "")),
  )
  const permission = useToolPermission(() => props.part)
  return (
    <box
      border={["left"]}
      flexShrink={0}
      paddingTop={1}
      paddingBottom={1}
      paddingLeft={2}
      paddingRight={2}
      gap={1}
      backgroundColor={hover() ? theme.decrease(background()) : background()}
      customBorderChars={SplitBorder.customBorderChars}
      borderColor={theme.background.base}
      onMouseOver={() => props.onClick && setHover(true)}
      onMouseOut={() => setHover(false)}
      onMouseUp={() => {
        if (renderer.getSelection()?.getSelectedText()) return
        props.onClick?.()
      }}
    >
      <Show
        when={props.path}
        fallback={
          <Show when={props.title}>
            {(title) => (
              <Show
                when={props.spinner}
                fallback={
                  <text fg={permission() ? theme.text.feedback.warning.base : (props.headerColor ?? theme.text.muted)}>
                    {title()}
                  </text>
                }
              >
                <Spinner color={permission() ? theme.text.feedback.warning.base : theme.text.muted}>
                  {title().replace(/^# /, "")}
                </Spinner>
              </Show>
            )}
          </Show>
        }
      >
        {(path) => (
          <box flexDirection="row" gap={1} minWidth={0}>
            <Show
              when={props.spinner}
              fallback={
                <text
                  flexShrink={0}
                  fg={permission() ? theme.text.feedback.warning.base : (props.headerColor ?? theme.text.muted)}
                >
                  {path().label}
                </text>
              }
            >
              <Spinner color={permission() ? theme.text.feedback.warning.base : theme.text.muted}>
                {path().label.replace(/^# /, "")}
              </Spinner>
            </Show>
            <FilePath
              value={path().value}
              maxWidth={Math.max(2, ctx.width - 6 - stringWidth(path().label) - (props.spinner ? 2 : 0))}
              fg={permission() ? theme.text.feedback.warning.base : (props.headerColor ?? theme.text.muted)}
            />
          </box>
        )}
      </Show>
      {props.children}
      <Show when={error()}>
        <text fg={props.errorColor ?? theme.text.feedback.error.base}>{error()}</text>
      </Show>
    </box>
  )
}

const SHELL_DISPLAY_LIMIT = 1024 * 1024

function Shell(props: ToolProps) {
  const stopped = createMemo(() => stoppedShell(props.part, props.metadata))
  return (
    <ShellDisplay
      part={props.part}
      shellID={stringValue(props.metadata.shellID)}
      command={stringValue(props.input.command)}
      workdir={stringValue(props.input.workdir)}
      status={props.part.state.status}
      background={props.part.state.status === "completed" && props.metadata.status === "running"}
      output={stopped()?.output ?? (stringValue(props.metadata.shellID) ? undefined : props.output)}
      error={stopped()?.notice}
    />
  )
}

// A call the user stopped fails with its output followed by a notice, which its metadata names. Its output shows like
// a finished call's and only the notice as the error. A plugin that rewrote the error gets it shown as is.
function stoppedShell(part: SessionMessageAssistantTool, metadata: Record<string, unknown>) {
  if (part.state.status !== "error" || metadata.interrupted !== true) return
  const notice = stringValue(metadata.notice)
  const message = part.state.error.message
  if (!notice || !message.endsWith(notice)) return
  return { output: message.slice(0, -notice.length).replace(/\n+$/, ""), notice }
}

function ShellDisplay(props: {
  part?: SessionMessageAssistantTool
  shellID?: string
  command?: string
  workdir?: string
  status: SessionMessageAssistantTool["state"]["status"]
  background?: boolean
  output?: string
  error?: string
}) {
  const theme = useTheme()
  const ctx = use()
  const client = useClient()
  const data = useData()
  const pathFormatter = usePathFormatter()
  // A Session can move while its shell is still running in the original Location.
  const location = data.shell.get(props.shellID ?? "")?.location ?? data.session.get(ctx.sessionID)?.location
  const permission = useToolPermission(() => props.part)
  const color = createMemo(() => (permission() ? theme.text.feedback.warning.base : theme.text.base))
  const backgroundRunning = createMemo(() => {
    const id = props.shellID
    return Boolean(id && data.shell.get(id))
  })
  const isRunning = createMemo(() => props.status === "running" || backgroundRunning())
  const workdir = createMemo(() => pathFormatter.format(props.workdir))
  const [expanded, setExpanded] = createSignal(false)
  const [backgroundOutput, setBackgroundOutput] = createSignal("")
  const [outputTruncated, setOutputTruncated] = createSignal(false)
  let loading = false
  let drainRequested = false
  let cursor = 0
  let wasRunning = false
  const loadBackgroundOutput = async (drain = false) => {
    if (props.status === "completed" && props.output !== undefined) return
    const id = props.shellID
    if (!id) return
    if (loading) {
      if (drain) drainRequested = true
      return
    }
    loading = true
    do {
      const response = await client.api.shell
        .output({
          id,
          cursor,
          limit: SHELL_DISPLAY_LIMIT,
          location: location ? { directory: location.directory } : undefined,
        })
        .catch(() => undefined)
      if (!response) break
      if (response.data.output)
        setBackgroundOutput((output) => {
          const next = stripAnsi(output + response.data.output)
          if (next.length <= SHELL_DISPLAY_LIMIT) return next
          setOutputTruncated(true)
          return TextBoundary.tail(next, SHELL_DISPLAY_LIMIT)
        })
      if (response.data.cursor <= cursor) break
      cursor = response.data.cursor
      if (!drain || cursor >= response.data.size) break
      const tail = Math.max(cursor, response.data.size - SHELL_DISPLAY_LIMIT)
      if (tail > cursor) {
        cursor = tail
        setOutputTruncated(true)
      }
    } while (true)
    loading = false
    if (drainRequested) {
      drainRequested = false
      void loadBackgroundOutput(true)
    }
  }
  createEffect(() => {
    const running = backgroundRunning()
    if (!running) {
      if (wasRunning) void loadBackgroundOutput(true)
      wasRunning = false
      return
    }
    wasRunning = true
    if (props.background && !expanded()) return
    void loadBackgroundOutput()
    const interval = setInterval(() => void loadBackgroundOutput(), 1_000)
    onCleanup(() => clearInterval(interval))
  })
  const output = createMemo(() => {
    if (props.status === "streaming") return ""
    if (props.shellID) {
      if (props.background && !expanded()) return ""
      if (props.status === "completed" && props.output !== undefined) return stripAnsi(props.output.trim())
      const text = stripAnsi((backgroundOutput() || props.output || "").trim())
      return outputTruncated() ? `[earlier output omitted]\n${text}` : text
    }
    return stripAnsi(props.output?.trim() ?? "")
  })
  const maxLines = 10
  const maxChars = createMemo(() => maxLines * Math.max(20, ctx.width - 8 - (isRunning() ? 2 : 0)))
  const prefix = createMemo(() => (workdir() && workdir() !== "." ? `cd ${workdir()} && ` : ""))
  const input = createMemo(() => (props.command ? `${isRunning() ? "" : "$ "}${prefix()}${props.command}` : ""))
  const collapsed = createMemo(() => collapseShellOutput(input(), output(), maxLines, maxChars()))
  const limitedInput = createMemo(() => (expanded() ? input() : collapsed().input))
  const limitedOutput = createMemo(() => (expanded() ? output() : collapsed().output))
  const expandable = createMemo(() => Boolean(props.shellID) || collapsed().overflow)
  const toggle = () => {
    const next = !expanded()
    setExpanded(next)
    if (next) void loadBackgroundOutput(!backgroundRunning())
  }

  return (
    <BlockTool part={props.part} error={props.error} onClick={expandable() ? toggle : undefined}>
      <box gap={1}>
        <Show
          when={props.command}
          fallback={
            isRunning() || props.status === "streaming" ? (
              <Spinner color={color()}>Writing command…</Spinner>
            ) : (
              <text fg={theme.text.muted}>Writing command…</text>
            )
          }
        >
          <Show
            when={isRunning()}
            fallback={
              <text fg={theme.text.base} wrapMode={expanded() ? "word" : "char"} maxHeight={expanded() ? undefined : 2}>
                {limitedInput()}
              </text>
            }
          >
            <box flexDirection="row" gap={1}>
              <Spinner color={color()} />
              <text
                fg={color()}
                wrapMode={expanded() ? "word" : "char"}
                maxHeight={expanded() ? undefined : 2}
                flexGrow={1}
                minWidth={0}
              >
                {limitedInput()}
              </text>
            </box>
          </Show>
          <Show when={limitedOutput()}>
            <text fg={theme.text.muted}>{limitedOutput()}</text>
          </Show>
        </Show>
        <Show when={props.background}>
          <StatusBadge raised>Background</StatusBadge>
        </Show>
      </box>
    </BlockTool>
  )
}

function Write(props: ToolProps) {
  const theme = useTheme()
  const { currentSyntax: syntax } = useThemes()
  const pathFormatter = usePathFormatter()
  const code = createMemo(() => {
    return stringValue(props.input.content) ?? ""
  })

  return (
    <Switch>
      <Match when={props.part.state.status === "completed"}>
        <BlockTool
          path={{ label: "# Wrote", value: pathFormatter.format(stringValue(props.input.path)) }}
          part={props.part}
        >
          <line_number fg={theme.text.muted} minWidth={3} paddingRight={1}>
            <code
              conceal={false}
              fg={theme.text.base}
              filetype={filetype(stringValue(props.input.path))}
              syntaxStyle={syntax()}
              content={code()}
            />
          </line_number>
          <Diagnostics diagnostics={props.metadata.diagnostics} filePath={stringValue(props.input.path) ?? ""} />
        </BlockTool>
      </Match>
      <Match when={true}>
        <InlineTool icon="←" pending="Preparing write…" complete={stringValue(props.input.path)} part={props.part}>
          Write {pathFormatter.format(stringValue(props.input.path))}
        </InlineTool>
      </Match>
    </Switch>
  )
}

function Glob(props: ToolProps) {
  const pathFormatter = usePathFormatter()
  return (
    <InlineTool icon="✱" pending="Finding files…" complete={stringValue(props.input.pattern)} part={props.part}>
      Glob "{stringValue(props.input.pattern)}"{" "}
      <Show when={stringValue(props.input.path)}>in {pathFormatter.format(stringValue(props.input.path))} </Show>
      <Show when={finiteNumber(props.metadata.count)}>
        ({finiteNumber(props.metadata.count)} {finiteNumber(props.metadata.count) === 1 ? "match" : "matches"})
      </Show>
    </InlineTool>
  )
}

function Read(props: ToolProps) {
  const theme = useTheme()
  const pathFormatter = usePathFormatter()
  const isRunning = createMemo(() => props.part.state.status === "running")
  const loaded = createMemo(() => {
    if (props.part.state.status !== "completed") return []
    const value = props.metadata.loaded
    if (!value || !Array.isArray(value)) return []
    return value.filter((p): p is string => typeof p === "string")
  })
  return (
    <>
      <InlineTool
        icon="→"
        pending="Reading file…"
        complete={stringValue(props.input.path)}
        spinner={isRunning()}
        part={props.part}
      >
        Read {pathFormatter.format(stringValue(props.input.path))}
        <Show when={props.input.offset !== undefined || props.input.limit !== undefined}>
          :{finiteNumber(props.input.offset) || 1}-
          {props.input.limit
            ? (finiteNumber(props.input.offset) || 1) + (finiteNumber(props.input.limit) || 0) - 1
            : ""}
        </Show>
      </InlineTool>
      <For each={loaded()}>
        {(filepath) => (
          <box paddingLeft={3}>
            <text fg={theme.text.muted}>
              ↳ Loaded {pathFormatter.format(filepath)}
            </text>
          </box>
        )}
      </For>
    </>
  )
}

function Grep(props: ToolProps) {
  const pathFormatter = usePathFormatter()
  return (
    <InlineTool icon="✱" pending="Searching content…" complete={stringValue(props.input.pattern)} part={props.part}>
      Grep "{stringValue(props.input.pattern)}"{" "}
      <Show when={stringValue(props.input.path)}>in {pathFormatter.format(stringValue(props.input.path))} </Show>
      <Show when={finiteNumber(props.metadata.matches)}>
        ({finiteNumber(props.metadata.matches)} {finiteNumber(props.metadata.matches) === 1 ? "match" : "matches"})
      </Show>
    </InlineTool>
  )
}

function WebFetch(props: ToolProps) {
  return (
    <InlineTool icon="%" pending="Fetching from the web…" complete={stringValue(props.input.url)} part={props.part}>
      WebFetch {stringValue(props.input.url)}
    </InlineTool>
  )
}

function WebSearch(props: ToolProps) {
  const ctx = use()
  const provider = createMemo(() => stringValue(props.metadata.provider))
  return (
    <InlineTool icon="◈" pending="Searching web…" complete={stringValue(props.input.query)} part={props.part}>
      <Show when={provider()} fallback="Web Search">
        {(value) => (
          <>
            Web Search via{" "}
            <RetryProvider
              value={{
                id: `${ctx.sessionID}:${props.part.time.created}:${props.part.id}`,
                provider: value(),
                running: props.part.state.status === "running",
              }}
              enabled={ctx.config.animations ?? true}
            />
          </>
        )}
      </Show>{" "}
      "{stringValue(props.input.query)}"
    </InlineTool>
  )
}

function Subagent(props: ToolProps) {
  const ctx = use()
  const { navigate } = useRoute()
  const data = useData()
  const theme = useTheme()
  const sessionID = createMemo(
    () =>
      stringValue(props.metadata.sessionID) ??
      stringValue(props.metadata.sessionId) ??
      // A failed continuation may name an unrelated session, such as the parent itself.
      (props.part.state.status === "error" ? undefined : stringValue(props.input.sessionID)),
  )
  const description = createMemo(() => stringValue(props.input.description))
  const continuation = createMemo(() => Boolean(stringValue(props.input.sessionID)))
  const model = createMemo(() => subagentModelLabel(stringValue(props.input.model), data.location.model.list()))
  // A continuation that leaves the agent out still resumes a session that has one. sessionID() is empty for a failed
  // call, whose named session may be unrelated.
  const agent = createMemo(() => {
    const id = sessionID()
    return (
      stringValue(props.input.agent) ??
      stringValue(props.input.subagent_type) ??
      (continuation() && id ? data.session.get(id)?.agent : undefined)
    )
  })
  const isRunning = createMemo(() => {
    const id = sessionID()
    return props.part.state.status === "running" || Boolean(id && data.session.status(id) === "running")
  })
  const status = useSubagentStatus({ sessionID, description, running: isRunning, part: () => props.part })
  // The cached child names its current selection, even with no model of its own. Only with no cached child does the
  // call's launch selection stand in (row 4, a6fee87a §6.3): it is what the call chose, not what served it.
  const identity = createMemo(() => {
    const id = sessionID()
    const session = id && data.session.get(id)
    if (session) return sessionAgentLabel(data.location.agent.list(session.location), session, true)
    return taskSelectionLabel(props.metadata)
  })
  const profiles = createMemo(() => {
    const location = data.session.get(ctx.sessionID)?.location
    return Boolean(location && roleProfiles(data.location.agent.list(location)))
  })
  const title = createMemo(() => {
    const current = identity()
    if (!profiles())
      return current
        ? `${current} Subagent — ${description() ?? "Subagent"}`
        : `${Locale.titlecase(agent() ?? "General")} Subagent — ${description() ?? "Subagent"}${model() ? ` · ${model()}` : ""}`
    const name = current ?? Locale.titlecase(agent() ?? "General")
    const detail = description()
    return `${name}${detail?.trim() ? ` — ${detail}` : ""}${!current && model() ? ` · ${model()}` : ""}`
  })

  return (
    <InlineTool
      icon={isRunning() ? "│" : continuation() ? "↳" : props.part.state.status === "completed" ? "✓" : "│"}
      spinner={isRunning()}
      running={isRunning()}
      complete={description() || (profiles() && props.part.state.status !== "streaming" ? title() : undefined)}
      pending="Delegating…"
      part={props.part}
      detail={status.detail()}
      detailColor={status.retrying() ? theme.text.feedback.warning.base : undefined}
      onClick={() => {
        const id = sessionID()
        if (id) navigate({ type: "session", sessionID: id })
      }}
      status={
        // ACF's sync/async vocabulary on screen (CP-ocp-066; v1 showed "Task (async)"); the Job underneath stays a
        // native background job. It shows from the start for a call that asked to run async (ACF's `async`, upstream's
        // `background`), so the title does not rewrap when the call returns.
        isBackgroundSubagent(props.metadata, props.part.state.status) ||
        props.input.async === true ||
        props.input.background === true ? (
          <StatusBadge>Async</StatusBadge>
        ) : undefined
      }
    >
      {title()}
    </InlineTool>
  )
}

export function subagentModelLabel(
  value: string | undefined,
  models: readonly Pick<ModelInfo, "providerID" | "id" | "name">[] | undefined,
) {
  if (!value) return
  const [reference, variant] = value.split("#")
  const separator = reference.indexOf("/")
  const providerID = separator === -1 ? "" : reference.slice(0, separator)
  const modelID = separator === -1 ? reference : reference.slice(separator + 1)
  const name = models?.find((item) => item.providerID === providerID && item.id === modelID)?.name
  return `${name ?? reference}${variant ? ` (${variant})` : ""}`
}

export function isBackgroundSubagent(
  metadata: Record<string, unknown>,
  status: SessionMessageAssistantTool["state"]["status"],
) {
  return status === "completed" && metadata.status === "running"
}

/**
 * The subagent card's status line (CP-ocp-072; v1's Task card, acf-main 59a3033282): one line, reserved
 * from the start, so the card keeps its height while the subagent works and when it finishes.
 *
 * While it runs, the line follows v2's own store, loaded the way v2 loads any session (`session.sync`,
 * `session.message.sync`): a no-op while v2's copy is current, a reload after a reconnect or after v2 unloaded the
 * family. Once it has finished, the total comes from a server read (subagent-history.ts), never the store.
 */
function useSubagentStatus(input: {
  sessionID: Accessor<string | undefined>
  description: Accessor<string | undefined>
  running: Accessor<boolean>
  part: Accessor<SessionMessageAssistantTool>
}) {
  const data = useData()
  const client = useClient()
  const pathFormatter = usePathFormatter()
  // A failed call keeps no line (v1's failed sync Task), even when its subagent later runs again for another call.
  const shown = createMemo(() => input.part().state.status !== "error")
  const finished = createMemo(() => !input.running() && input.part().state.status === "completed")
  const messages = createMemo(() => {
    const id = input.sessionID()
    return id ? data.session.message.list(id) : []
  })
  const idle = createMemo(() => {
    const id = input.sessionID()
    return id ? data.session.get(id)?.time.idle : undefined
  })

  // The subagent whose loads finished in the current run of the effect; dropped whenever it runs again.
  const [hydrated, setHydrated] = createSignal<string>()
  createEffect(
    on(
      [shown, input.sessionID, input.running, () => client.connection.status(), () => messages().length === 0] as const,
      ([enabled, id, running, connection]) => {
        setHydrated(undefined)
        if (!enabled || !id || !running || connection !== "connected") return
        const run = { current: true }
        onCleanup(() => (run.current = false))
        void Promise.all([data.session.sync(id), data.session.message.sync(id)]).then(
          () => run.current && setHydrated(id),
          () => undefined,
        )
      },
    ),
  )
  const whole = createMemo(() => {
    const id = input.sessionID()
    return Boolean(id && hydrated() === id && !data.session.message.more(id))
  })

  // Kept with its subagent's ID: a newer finish (the subagent resumed, perhaps within one event batch, so `finished`
  // never changed) shows the earlier total until the new one is read.
  const [summary, setSummary] = createSignal<{ sessionID: string; result: SubagentSummary }>()
  createEffect(
    on(
      [shown, input.sessionID, finished, () => client.connection.status(), idle] as const,
      ([enabled, id, done, connection]) => {
        if (!enabled || !id || !done) return setSummary(undefined)
        if (connection !== "connected") return
        const run = { current: true }
        onCleanup(() => (run.current = false))
        // At a finish v2 has already started refreshing the subagent's info; waiting for it gives the new idle time.
        void data.session
          .sync(id)
          .then(() =>
            readSubagentSummary((query) => client.api.message.list(query), id, data.session.get(id)?.time.idle ?? 0),
          )
          .then(
            (result) => run.current && setSummary({ sessionID: id, result }),
            () => undefined,
          )
      },
    ),
  )

  const latest = createMemo(() => subagentStatus(messages()))
  const detail = createMemo(() => {
    if (!shown() || !input.description()) return
    if (input.running()) {
      const current = latest()
      if (current.retry) return `↳ ${formatSubagentRetry(current.retry.attempt, current.retry.message)}`
      if (current.tool) return `↳ ${subagentActivity(current.tool, (file) => pathFormatter.format(file))}`
      return whole() ? `↳ ${formatSubagentToolcalls(0)}` : "↳ …"
    }
    if (!finished()) return
    const known = summary()
    const result = known && known.sessionID === input.sessionID() ? known.result : undefined
    return result ? `↳ ${formatCompletedSubagentDetail(result.calls, Locale.duration(result.duration))}` : "↳ …"
  })
  const retrying = createMemo(() => input.running() && Boolean(latest().retry))
  return { detail, retrying }
}

/** What a running subagent is doing, from its messages: a retry of its latest model call or compaction, else its
 * latest tool call in any state (one still streaming its input shows its name; a failed one is still the last thing it
 * did). No tool call at all is what the card's `0 toolcalls` stands on. */
export function subagentStatus(messages: readonly SessionMessageInfo[]) {
  const last = messages.findLast((message) => message.type === "assistant" || message.type === "compaction")
  // Only an assistant step and a running compaction carry a retry.
  const retry = last && "retry" in last ? last.retry : undefined
  if (retry) return { retry: { attempt: retry.attempt, message: retry.error.message } }
  const tool = messages
    .flatMap((message) =>
      message.type === "assistant"
        ? message.content.filter((part): part is SessionMessageAssistantTool => part.type === "tool")
        : [],
    )
    .reduce<
      SessionMessageAssistantTool | undefined
    >((newest, part) => (!newest || part.time.created >= newest.time.created ? part : newest), undefined)
  return { tool }
}

/** `<Tool> <subject>`, the subject from the call's input (v2 tool calls carry no tool-chosen title). */
export function subagentActivity(tool: SessionMessageAssistantTool, format: (file: string) => string) {
  const name = canonicalToolName(tool.name)
  const input = typeof tool.state.input === "string" ? {} : tool.state.input
  const keys =
    name === "shell" ? ["description", "command"] : ["command", "path", "pattern", "url", "query", "description"]
  const key = keys.find((item) => typeof input[item] === "string" && (input[item] as string).trim())
  const subject = key === undefined ? "" : key === "path" ? format(input[key] as string) : (input[key] as string)
  return oneLine(`${Locale.titlecase(name)}${subject ? ` ${subject}` : ""}`)
}

/** Runs of whitespace, newlines included, as one space: the status line is one row. */
function oneLine(text: string) {
  return text.replace(/\s+/g, " ").trim()
}

export function formatSubagentToolcalls(count: number) {
  return `${count} toolcall${count === 1 ? "" : "s"}`
}

export function formatSubagentRetry(attempt: number, message: string) {
  return `Retrying (attempt ${attempt}) · ${Locale.truncate(oneLine(message), 80)}`
}

export function formatCompletedSubagentDetail(toolcalls: number, duration: string) {
  if (toolcalls === 0) return duration
  return `${formatSubagentToolcalls(toolcalls)} · ${duration}`
}

export { executeCallSummary }

function ExecuteCallView(props: { call: Accessor<ExecuteCall> }) {
  const ctx = use()
  const theme = useTheme()
  const renderer = useRenderer()
  const [expanded, setExpanded] = createSignal(false)
  const [hover, setHover] = createSignal(false)
  const input = createMemo(() => Object.entries(props.call().input ?? {}))
  const expandable = createMemo(() => input().length > 0)
  const expandedColor = createMemo(() => theme.decrease(theme.text.muted))
  const color = createMemo(() => {
    if (props.call().status === "error") return theme.text.feedback.error.base
    if (hover()) return theme.text.base
    return expanded() ? expandedColor() : theme.text.muted
  })

  return (
    <box
      paddingLeft={3}
      onMouseOver={() => expandable() && setHover(true)}
      onMouseOut={() => setHover(false)}
      onMouseUp={() => {
        if (!expandable() || renderer.getSelection()?.getSelectedText()) return
        setExpanded((value) => !value)
      }}
    >
      <box flexDirection="row">
        <box width={INLINE_TOOL_ICON_WIDTH} flexShrink={0}>
          <text fg={color()}>{props.call().status === "error" ? "✗" : "›"}</text>
        </box>
        <text flexGrow={1} wrapMode="none" truncate fg={color()}>
          {expanded() ? props.call().tool : executeCallSummary(props.call(), rowTextWidth(ctx))}
        </text>
      </box>
      <Show when={expanded()}>
        <box paddingLeft={1} border={["left"]} borderColor={expandedColor()}>
          <For each={input()}>
            {([key, value]) => (
              <box flexDirection="row">
                <text flexShrink={0} fg={theme.text.muted}>
                  {key}:{" "}
                </text>
                <text flexGrow={1} wrapMode="word" fg={theme.text.base}>
                  {typeof value === "string" ? value : JSON.stringify(value, null, 2)}
                </text>
              </box>
            )}
          </For>
        </box>
      </Show>
    </box>
  )
}

// The `execute` tool streams child tool calls through metadata, not a child session like Task.
function Execute(props: ToolProps) {
  const ctx = use()
  const theme = useTheme()
  const dialog = useDialog()
  const isLoading = createMemo(() => props.part.state.status === "streaming" || props.part.state.status === "running")
  const calls = createMemo(() => executeCalls(props.metadata.toolCalls))
  // One block per change a script made, in order; a change past the size cap or to a binary file has no patch.
  const files = createMemo(() => parseScriptChanges(props.metadata.files))
  const output = createMemo(() => stripAnsi(props.output?.trim() ?? ""))
  const hasRuntimeError = createMemo(() => props.metadata.error === true || props.part.state.status === "error")
  const outputPreview = createMemo(() => collapseToolOutput(output(), 4, 4 * Math.max(20, ctx.width - 6)).output)
  const showOutput = createMemo(() => output() && hasRuntimeError())
  const openDetails = () => {
    // The dialog outlives this row, whose props go stale when a resync drops the message.
    const part = props.part
    dialog.replace(() => <DialogExecute part={part} />)
  }

  return (
    <>
      <InlineTool
        icon={hasRuntimeError() ? "✗" : props.part.state.status === "completed" ? "✓" : "│"}
        color={hasRuntimeError() ? theme.text.feedback.error.base : undefined}
        spinner={isLoading()}
        pending="execute"
        complete={true}
        part={props.part}
        onClick={openDetails}
        onErrorClick={openDetails}
      >
        execute
      </InlineTool>
      <Index each={calls()}>{(call) => <ExecuteCallView call={call} />}</Index>
      <Show when={showOutput()}>
        <box paddingLeft={3}>
          <For each={outputPreview().split("\n")}>
            {(line, index) => (
              <text fg={theme.text.feedback.error.base}>
                {index() === 0 ? "↳ " : "  "}
                {line}
              </text>
            )}
          </For>
        </box>
      </Show>
      <Show when={files().length > 0}>
        <box marginTop={1}>
          <PatchedFiles files={files()} />
        </box>
      </Show>
    </>
  )
}

function Edit(props: ToolProps) {
  const ctx = use()
  const theme = useTheme()
  const { currentSyntax: syntax } = useThemes()
  const pathFormatter = usePathFormatter()

  const view = createMemo(() => {
    const diffView = ctx.config.diffs?.view
    if (diffView === "unified") return "unified"
    if (diffView === "split") return "split"
    // Default to "auto" behavior
    return ctx.width > 120 ? "split" : "unified"
  })

  const file = createMemo(() => parseApplyPatchFiles(props.metadata.files)[0])
  const path = createMemo(() => file()?.relativePath ?? stringValue(props.input.path))

  return (
    <Switch>
      <Match when={file()}>
        {(item) => (
          <BlockTool path={{ label: "← Edit", value: pathFormatter.format(path()) }} part={props.part}>
            <box paddingLeft={1} paddingRight={1}>
              <PatchDiff
                diff={item().patch}
                hunkFg={theme.diff.text.hunkHeader}
                view={view()}
                filetype={filetype(path())}
                syntaxStyle={syntax()}
                showLineNumbers={true}
                width="100%"
                wrapMode={ctx.diffWrapMode()}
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
            </box>
            <Diagnostics diagnostics={props.metadata.diagnostics} filePath={stringValue(props.input.path) ?? ""} />
          </BlockTool>
        )}
      </Match>
      <Match when={true}>
        <BlockTool
          path={
            stringValue(props.input.path)
              ? { label: "← Edit", value: pathFormatter.format(stringValue(props.input.path)) }
              : undefined
          }
          title={stringValue(props.input.path) ? undefined : "# Preparing edit…"}
          part={props.part}
          spinner={props.part.state.status === "streaming"}
        />
      </Match>
    </Switch>
  )
}

function ApplyPatch(props: ToolProps) {
  const ctx = use()
  const theme = useTheme()
  const pathFormatter = usePathFormatter()
  const files = createMemo(() => parseApplyPatchFiles(props.metadata.files))
  const targets = createMemo(() => {
    const patch = stringValue(props.input.patchText)
    if (!patch) return []
    return [...patch.matchAll(/\*\*\* (?:Add|Update|Delete) File: ([^\r\n]+)/g)].map((match) => match[1].trim())
  })
  const applied = createMemo(() => {
    const applied = props.metadata.applied
    if (!Array.isArray(applied)) return []
    return applied.flatMap((value) => {
      const item = recordValue(value)
      const type = stringValue(item?.type)
      const resource = stringValue(item?.resource)
      return type && resource ? [{ type, resource }] : []
    })
  })
  return (
    <Switch>
      <Match when={files().length > 0}>
        <PatchedFiles files={files()} part={props.part} />
      </Match>
      <Match when={applied().length > 0}>
        <box flexDirection="column" gap={1}>
          <For each={applied()}>
            {(file) => (
              <BlockTool
                path={{
                  label: file.type === "add" ? "# Created" : file.type === "delete" ? "# Deleted" : "← Patched",
                  value: pathFormatter.format(file.resource),
                }}
                part={props.part}
              >
                <FilePath
                  value={file.resource}
                  maxWidth={Math.max(2, ctx.width - 5)}
                  fg={file.type === "delete" ? theme.diff.text.removed : theme.text.muted}
                />
              </BlockTool>
            )}
          </For>
        </box>
      </Match>
      <Match when={true}>
        <BlockTool
          path={
            targets().length === 1
              ? {
                  label: props.part.state.status === "error" ? "# Patch failed" : "Patching",
                  value: pathFormatter.format(targets()[0]),
                }
              : undefined
          }
          title={
            targets().length === 1 ? undefined : props.part.state.status === "error" ? "# Patch failed" : "Patching"
          }
          part={props.part}
          spinner={props.part.state.status === "streaming" || props.part.state.status === "running"}
          headerColor={props.part.state.status === "error" ? theme.text.feedback.error.base : undefined}
          errorColor={props.part.state.status === "error" ? theme.text.muted : undefined}
        />
      </Match>
    </Switch>
  )
}

function TodoWrite(props: ToolProps) {
  const theme = useTheme()
  const todos = createMemo(() => parseTodos(props.input.todos))
  return (
    <Switch>
      <Match when={props.part.state.status === "completed" && todos().length > 0}>
        <BlockTool title="# Todos" part={props.part}>
          <box>
            <For each={todos()}>{(todo) => <TodoItem theme={theme} todo={todo} />}</For>
          </box>
        </BlockTool>
      </Match>
      <Match when={true}>
        <InlineTool
          icon="⚙"
          pending="Updating todos…"
          complete={props.part.state.status === "completed" || props.part.state.status === "error"}
          part={props.part}
        >
          {props.part.state.status === "error" ? "Todo update failed" : "Cleared todos"}
        </InlineTool>
      </Match>
    </Switch>
  )
}

function Question(props: ToolProps) {
  const theme = useTheme()
  const questions = createMemo(() => parseQuestions(props.input.questions))
  const answers = createMemo(() => parseQuestionAnswers(props.metadata.answers))
  const count = createMemo(() => questions().length)

  function format(answer?: ReadonlyArray<string>) {
    if (!answer?.length) return "(no answer)"
    return answer.join(", ")
  }

  return (
    <Switch>
      <Match when={answers()}>
        <BlockTool title="# Questions" part={props.part}>
          <box gap={1}>
            <For each={questions()}>
              {(q, i) => (
                <box flexDirection="column">
                  <text fg={theme.text.muted}>{q.question}</text>
                  <text fg={theme.text.base}>{format(answers()?.[i()])}</text>
                </box>
              )}
            </For>
          </box>
        </BlockTool>
      </Match>
      <Match when={true}>
        <InlineTool icon="→" pending="Asking questions…" complete={count()} part={props.part}>
          Asked {count()} question{count() !== 1 ? "s" : ""}
        </InlineTool>
      </Match>
    </Switch>
  )
}

function Skill(props: ToolProps) {
  const name = createMemo(() => stringValue(props.metadata.name) ?? stringValue(props.input.id))
  return (
    <InlineTool icon="→" pending="Loading skill…" complete={name()} part={props.part}>
      Skill "{name()}"
    </InlineTool>
  )
}

function Diagnostics(props: { diagnostics: unknown; filePath: string }) {
  const theme = useTheme()
  const terminalEnvironment = useTuiTerminalEnvironment()
  const errors = createMemo(() => {
    const normalized = normalizePath(
      typeof props.filePath === "string" ? props.filePath : "",
      terminalEnvironment.platform,
    )
    return parseDiagnostics(props.diagnostics, normalized)
  })

  return (
    <Show when={errors().length}>
      <box>
        <For each={errors()}>
          {(diagnostic) => (
            <text fg={theme.text.feedback.error.base}>
              Error [{diagnostic.range.start.line + 1}:{diagnostic.range.start.character + 1}] {diagnostic.message}
            </text>
          )}
        </For>
      </box>
    </Show>
  )
}

function stringValue(value: unknown) {
  return typeof value === "string" ? value : undefined
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
}

export function formatSessionTranscript(
  session: SessionInfo,
  messages: SessionMessageInfo[],
  thinking: boolean,
  tools = true,
  timestamps = false,
) {
  // ACF CP-ocp-070 (UI-19): with session.timestamps "show", each heading carries the wall clock.
  const at = (time: number | undefined) => (timestamps && time ? ` · ${Locale.datetime(time)}` : "")
  const body = messages.flatMap((message) => {
    if (isCarriedCopy(message)) return []
    if (message.type === "user") return [`## User${at(message.time.created)}\n\n${message.text}`]
    if (message.type === "shell")
      return [`## Shell\n\n\`\`\`\n$ ${message.command}\n${message.output?.output ?? ""}\n\`\`\``]
    if (message.type !== "assistant") return []
    const content = message.content.flatMap((item) => {
      if (item.type === "text") return [item.text]
      if (item.type === "reasoning") return thinking ? [`_Thinking:_\n\n${item.text}`] : []
      if (!tools) return []
      const input = typeof item.state.input === "string" ? item.state.input : JSON.stringify(item.state.input, null, 2)
      const output =
        item.state.status === "error"
          ? item.state.error.message
          : item.state.status === "streaming"
            ? ""
            : toolDisplayContent(item.state)
                .flatMap((entry) => (entry.type === "text" ? [entry.text] : [entry.name ?? entry.uri]))
                .join("\n")
      return [`**Tool: ${item.name}**\n\n**Input:**\n\`\`\`json\n${input}\n\`\`\`\n\n${output}`]
    })
    if (content.length === 0) return []
    return [`## Assistant${at(message.time.completed)}\n\n${content.join("\n\n")}`]
  })
  return `# ${withTimestampedFallback(session)}\n\n**Session ID:** ${session.id}\n**Created:** ${new Date(session.time.created).toLocaleString(undefined, Locale.clockOptions())}\n**Updated:** ${new Date(session.time.updated).toLocaleString(undefined, Locale.clockOptions())}\n\n---\n\n${body.join("\n\n---\n\n")}\n`
}

// Files a patch, or a Code Mode script, changed: one block per change with its diff, or its counts when the diff is
// missing (a deleted file, or a script's change past the size cap). A change without counts shows only its path.
// Blocks are kept by position, so a running script's stay put as its changes arrive.
// A script's error and permission request stay on its own row, so its changes take no part.
function PatchedFiles(props: { files: ReturnType<typeof parseScriptChanges>; part?: ToolProps["part"] }) {
  const ctx = use()
  const theme = useTheme()
  const { currentSyntax: syntax } = useThemes()
  const pathFormatter = usePathFormatter()
  const view = createMemo(() => {
    if (ctx.config.diffs?.view === "unified") return "unified"
    if (ctx.config.diffs?.view === "split") return "split"
    return ctx.width > 120 ? "split" : "unified"
  })

  return (
    <box flexDirection="column" gap={1}>
      <Index each={props.files}>
        {(file) => (
          <BlockTool
            path={{
              label: file().type === "add" ? "# Created" : file().type === "delete" ? "# Deleted" : "← Patched",
              value: pathFormatter.format(file().relativePath),
            }}
            part={props.part}
          >
            <Show
              when={file().type !== "delete" && file().patch.includes("@@")}
              fallback={
                <Show when={changeCounts(file())}>
                  {(counts) => (
                    <text>
                      <Show when={counts().additions}>
                        {(text) => <span style={{ fg: theme.diff.text.added }}>{text()}</span>}
                      </Show>
                      <Show when={counts().additions && counts().deletions}> </Show>
                      <Show when={counts().deletions}>
                        {(text) => <span style={{ fg: theme.diff.text.removed }}>{text()}</span>}
                      </Show>
                      {counts().unit}
                    </text>
                  )}
                </Show>
              }
            >
              <box paddingLeft={1} paddingRight={1}>
                <PatchDiff
                  diff={file().patch}
                  hunkFg={theme.diff.text.hunkHeader}
                  view={view()}
                  filetype={filetype(file().relativePath)}
                  syntaxStyle={syntax()}
                  showLineNumbers={true}
                  width="100%"
                  wrapMode={ctx.diffWrapMode()}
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
              </box>
            </Show>
          </BlockTool>
        )}
      </Index>
    </box>
  )
}

/**
 * The line counts a change shows without its diff: "+2 lines", "-40 lines", "+5 -1 lines". Nothing where they are
 * unknown or zero, so a change without counts shows only its path.
 */
export function changeCounts(file: { additions?: number; deletions?: number }) {
  const additions = file.additions ?? 0
  const deletions = file.deletions ?? 0
  if (additions === 0 && deletions === 0) return undefined
  return {
    additions: additions > 0 ? `+${additions}` : "",
    deletions: deletions > 0 ? `-${deletions}` : "",
    unit: additions + deletions === 1 ? " line" : " lines",
  }
}

// A script's changes, like a patch's files, but a change may have no patch and, where nothing could be derived
// without reading the file, no counts.
export function parseScriptChanges(value: unknown) {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    const file = recordValue(item)
    const status = stringValue(file?.status)
    const type =
      status === "added" ? "add" : status === "deleted" ? "delete" : status === "modified" ? "update" : undefined
    const relativePath = stringValue(file?.file)
    if (!file || !type || !relativePath) return []
    return [
      {
        type,
        relativePath,
        filePath: relativePath,
        patch: stringValue(file.patch) ?? "",
        additions: finiteNumber(file.additions),
        deletions: finiteNumber(file.deletions),
        movePath: undefined as string | undefined,
      },
    ]
  })
}

export function parseApplyPatchFiles(value: unknown) {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    const file = recordValue(item)
    if (!file) return []
    const status = stringValue(file.status)
    const type =
      stringValue(file.type) ??
      (status === "added" ? "add" : status === "deleted" ? "delete" : status === "modified" ? "update" : undefined)
    const relativePath = stringValue(file.file) ?? stringValue(file.relativePath)
    const filePath = stringValue(file.filePath) ?? relativePath
    const patch = stringValue(file.patch)
    const additions = finiteNumber(file.additions)
    const deletions = finiteNumber(file.deletions)
    if (
      !type ||
      !relativePath ||
      !filePath ||
      patch === undefined ||
      additions === undefined ||
      deletions === undefined
    )
      return []
    return [{ type, relativePath, filePath, patch, additions, deletions, movePath: stringValue(file.movePath) }]
  })
}

export function parseQuestions(value: unknown) {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    const question = stringValue(recordValue(item)?.question)
    return question ? [{ question }] : []
  })
}

export function parseQuestionAnswers(value: unknown) {
  if (!Array.isArray(value)) return
  return value.map((answer) =>
    Array.isArray(answer) ? answer.filter((item): item is string => typeof item === "string") : [],
  )
}

export function parseDiagnostics(value: unknown, filePath: string) {
  const diagnostics = recordValue(value)?.[filePath]
  if (!Array.isArray(diagnostics)) return []
  return diagnostics
    .flatMap((item) => {
      const diagnostic = recordValue(item)
      const start = recordValue(recordValue(diagnostic?.range)?.start)
      const line = finiteNumber(start?.line)
      const character = finiteNumber(start?.character)
      const message = stringValue(diagnostic?.message)
      if (diagnostic?.severity !== 1 || line === undefined || character === undefined || !message) return []
      return [{ range: { start: { line, character } }, message }]
    })
    .slice(0, 3)
}

/**
 * ACF CP-ocp-104 2.1: the route of a recalled message that Subscribe sends again. Only a composer submission names the
 * terminal: User Tasks and the maintainers' desk read the terminal's route as the person's deliberate act, and this
 * resend is a new admission at a new time, caused by an account action whose dialog does not say it sends anything.
 * So a message OpenCode's command line sent goes again by that route, and any other, typed ones included, goes as an
 * unidentified program's.
 */
function replayRoute(metadata: Readonly<Record<string, unknown>> | undefined): PromptOrigin {
  return AcfOrigin.read(metadata)?.channel === AcfOrigin.channels.command
    ? AcfOrigin.channels.command
    : AcfOrigin.channels.api
}
