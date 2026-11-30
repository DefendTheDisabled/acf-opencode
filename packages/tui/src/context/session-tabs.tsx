import { batch, createEffect, createMemo, createSignal, createUniqueId, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { useKeyboard, useRenderer } from "@opentui/solid"
import { isDeepEqual } from "remeda"
import { createSimpleContext } from "./helper"
import { useClient } from "./client"
import { locationKey, useData } from "./data"
import { withTimestampedFallback } from "@opencode/util/session-title-fallback"
import { useEvent } from "./event"
import { useRoute, type PluginRoute } from "./route"
import { useConfig } from "../config"
import { useLocation } from "./location"
import { useStorage } from "./storage"
import { useTuiPaths } from "./runtime"
import { newSessionLocation } from "../config/new-session-location"
import { createSessionRetention } from "@opencode/client/solid"
import { createProgramStatus, type PendingSession } from "./program-status"
import { anchorKey, type AnchorTarget } from "../routes/session/anchors"
import {
  closeSessionTab,
  cycleSessionTab,
  moveSessionTab,
  moveSessionTabHistory,
  NEW_SESSION_TAB_TITLE,
  openSessionTab,
  recordClosedSessionTab,
  recordSessionTabHistory,
  reopenSessionTab,
  type ClosedSessionTab,
  type SessionTab,
  type SessionTabHistory,
} from "./session-tabs-model"

type TabsState = {
  tabs: SessionTab[]
  // Kept empty for rollback compatibility with clients that still read this field.
  unread: Record<string, unknown>
}

type PersistedState = {
  global: TabsState
  cwd: Record<string, TabsState>
}

// ACF: the shape the tab code reads: a global scope and a map of folder scopes, each holding tabs that name a session.
// Other fields, such as the kept-empty `unread`, are left to their readers.
function validLayout(value: object) {
  if (!("global" in value) || !("cwd" in value) || !record(value.cwd)) return false
  return [value.global, ...Object.values(value.cwd)].every(
    (scope) =>
      record(scope) &&
      "tabs" in scope &&
      Array.isArray(scope.tabs) &&
      scope.tabs.every(
        (tab) =>
          record(tab) &&
          "sessionID" in tab &&
          typeof tab.sessionID === "string" &&
          (!("title" in tab) || tab.title === undefined || typeof tab.title === "string"),
      ),
  )
}

function record(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// ACF: whether `next` keeps at least as many tabs as `saved` in every scope `saved` has. A total would let a folder's
// loss hide behind tabs opened in another.
function covers(next: PersistedState, saved: PersistedState) {
  return (
    next.global.tabs.length >= saved.global.tabs.length &&
    Object.entries(saved.cwd).every(([folder, scope]) => (next.cwd[folder]?.tabs.length ?? 0) >= scope.tabs.length)
  )
}

// Presentation keys never enter saved session tabs, retention or server APIs.
type PluginTab = SessionTab & { route: PluginRoute }

export type ScrollAnchor = {
  target: AnchorTarget
  screenY: number
}

const empty = (): TabsState => ({ tabs: [], unread: {} })

// Deliberately after connect settles: the visible session's mount syncs win the first slots.
const TAB_PREFETCH_DELAY = 300
const VIEW_RETRY_DELAY = 250
const VIEW_RETRY_MAX_DELAY = 5_000

export const { use: useSessionTabs, provider: SessionTabsProvider } = createSimpleContext({
  name: "SessionTabs",
  init: () => {
    const route = useRoute()
    const client = useClient()
    const data = useData()
    const event = useEvent()
    const config = useConfig().data
    const location = useLocation()
    const paths = useTuiPaths()
    const renderer = useRenderer()
    const storage = useStorage()
    const enabled = () => config.tabs.enabled
    const [focused, setFocused] = createSignal<boolean>()
    // Keyed reconcile keeps tab object identity across reorders, so strip rows move instead of
    // mutating in place, which per-row animations and drag state depend on.
    const [store, updateStore] = storage.store<PersistedState>("tabs", {
      initial: {
        global: empty(),
        cwd: {},
      },
      key: "sessionID",
      // ACF: the saved layout is never written over while unreadable, and its fullest recent version is kept aside.
      guard: { valid: validLayout, covers },
    })
    const fallback = empty()
    const [promptPulses, setPromptPulses] = createSignal<Record<string, number>>({})
    let history: SessionTabHistory = { entries: [], index: -1 }
    // User-closed tabs eligible for reopening; in-memory like history, deleted sessions pruned.
    const [closedTabs, setClosedTabs] = createSignal<ClosedSessionTab[]>([])
    // Storage mutations apply against the on-disk draft under a file lock, so
    // a registration queued by the route effect can land AFTER a removal that
    // ran while the write was still in flight — resurrecting a tab that was
    // just closed. Removing a tab marks it cancelled so any late-applying
    // registration becomes a no-op; navigating to the session again clears
    // the mark.
    const cancelledTabs = new Set<string>()
    const scrollAnchors = new Map<string, ScrollAnchor>()
    const [expandedGroups, setExpandedGroups] = createStore<Record<string, Record<string, boolean> | undefined>>({})

    const onFocus = () => setFocused(true)
    const onBlur = () => setFocused(false)
    useKeyboard(onFocus)
    renderer.on("focus", onFocus)
    renderer.on("blur", onBlur)
    onCleanup(() => {
      renderer.off("focus", onFocus)
      renderer.off("blur", onBlur)
    })

    function state() {
      if (config.tabs.scope === "cwd") return store.cwd[paths.cwd] ?? fallback
      return store.global
    }

    function update(mutation: (draft: TabsState) => void) {
      const scope = config.tabs.scope
      void updateStore((draft) => mutation(scope === "cwd" ? (draft.cwd[paths.cwd] ??= empty()) : draft.global)).catch(
        // Failed writes lose only tab layout, but silence would hide tabs resetting every launch.
        (error) => console.error("Failed to persist session tabs", error),
      )
    }

    const root = (sessionID: string) => data.session.root(sessionID)
    const title = (sessionID: string, persisted?: string, fallback?: string) => {
      const session = data.session.get(sessionID)
      return session?.title ?? persisted ?? fallback ?? (session ? withTimestampedFallback(session) : undefined)
    }
    const isUnread = (sessionID: string) => {
      const info = data.session.get(sessionID)
      return info?.time.idle !== undefined && (info.time.viewed === undefined || info.time.idle > info.time.viewed)
    }
    const family = (sessionID: string) => {
      const session = root(sessionID)
      const members = data.session.family(session)
      return members.includes(session) ? members : [session, ...members]
    }
    const normalize = (value: TabsState) => ({
      tabs: value.tabs.reduce<SessionTab[]>((tabs, tab) => {
        const sessionID = root(tab.sessionID)
        return openSessionTab(tabs, { sessionID, title: title(sessionID, tab.title) })
      }, []),
      unread: {},
    })
    const current = () => (route.data.type === "session" ? root(route.data.sessionID) : undefined)
    const [pages, setPages] = createSignal<PluginTab[]>([])
    const [selected, setSelected] = createSignal<string>()
    const plugin = (key: string | undefined) => pages().find((tab) => tab.sessionID === key)
    const tabs = createMemo(() => [...state().tabs, ...pages()])
    const active = () => (route.data.type === "plugin" ? selected() : current())
    // Reconcile adopts route data; copy all three transfers so tabs never alias it.
    const copy = (value: PluginRoute): PluginRoute => JSON.parse(JSON.stringify(value))
    const show = (tab: PluginTab) =>
      batch(() => {
        setSelected(tab.sessionID)
        route.navigate(copy(tab.route))
      })
    createEffect(() => {
      const tab = plugin(selected())
      if (route.data.type !== "plugin" || tab?.route.id !== route.data.id) {
        setSelected(undefined)
        return
      }
      const target = copy(route.data)
      if (isDeepEqual(tab.route, target)) return
      setPages((pages) =>
        pages.map((item) => (item === tab ? { ...tab, route: target, title: target.title ?? target.name } : item)),
      )
    })
    createSessionRetention({
      session: data.session,
      current: () =>
        route.data.type === "session" && route.data.sessionID !== "dummy" ? route.data.sessionID : undefined,
      keep: () => (enabled() ? state().tabs.map((tab) => tab.sessionID) : []),
      limit: 3,
    })
    const newTab = createMemo((open = false) => {
      if (route.data.type === "home") return true
      if (!open) return false
      const sessionID = current()
      return sessionID !== undefined && !state().tabs.some((tab) => tab.sessionID === sessionID)
    }, false)
    // ACF: the sessions that have a permission request, a question, or work. Tab and terminal-title status test the
    // family's members against these sets instead of reading every member's requests and inbox on each store write;
    // with none pending, a family is not walked at all. A set changes only when a session enters or leaves it.
    const pendingSet = (sessions: () => string[]) =>
      createMemo(() => new Set(sessions()), new Set<string>(), {
        equals: (before, after) => before.size === after.size && [...before].every((id) => after.has(id)),
      })
    const permissionSessions = pendingSet(() => data.session.permission.sessions())
    const formSessions = pendingSet(() => data.session.form.sessions())
    // Parked synthetic context (user shells, plan reminders) stays pending without execution; only work counts as busy.
    const busySessions = pendingSet(() => [
      ...data.session.active(),
      ...data.session.pending
        .sessions()
        .filter((id) => data.session.pending.list(id).some((item) => item.type !== "synthetic")),
    ])
    const pending = (sessions: ReadonlySet<string>, session: string) =>
      sessions.size > 0 && family(session).some((id) => sessions.has(id))

    // Where the viewed session's tab last sat. Another TUI sharing the tab list can close it while
    // this one keeps showing the session; closing it here then still moves to a neighbour.
    const currentTab = createMemo<{ sessionID: string; index: number } | undefined>((previous) => {
      const sessionID = current()
      if (!sessionID) return
      const index = state().tabs.findIndex((tab) => tab.sessionID === sessionID)
      if (index !== -1) return { sessionID, index }
      if (previous?.sessionID === sessionID) return previous
    })
    const status = (sessionID: string) => {
      if (plugin(sessionID))
        return {
          unread: undefined,
          promptPulse: 0,
          attention: false as const,
          busy: false,
          renaming: false,
        }
      const session = root(sessionID)
      return {
        // Unread reads the root session only: background subagent completions wake the parent,
        // whose own idle transition then carries the signal.
        unread: !isUnread(session)
          ? undefined
          : data.session.get(session)?.outcome === "failed"
            ? ("error" as const)
            : ("activity" as const),
        promptPulse: promptPulses()[session] ?? 0,
        attention: pending(permissionSessions(), session)
          ? ("permission" as const)
          : pending(formSessions(), session)
            ? ("question" as const)
            : (false as const),
        busy: pending(busySessions(), session),
        renaming: data.session.title.pending(session),
      }
    }

    createProgramStatus({
      renderer,
      sessions: () => {
        const viewed = route.data.type === "session" && route.data.sessionID !== "dummy" ? current() : undefined
        const tabs = enabled() ? state().tabs.map((tab) => tab.sessionID) : []
        return Array.from(new Set(viewed ? [...tabs, viewed] : tabs)).flatMap((sessionID): PendingSession[] => {
          const session = status(sessionID)
          if (session.attention)
            return [
              {
                id: sessionID,
                title: title(sessionID),
                state: "blocked",
                kind: session.attention,
                message: session.attention === "permission" ? "Permission needs input" : "Input needs response",
              },
            ]
          if (session.busy) return [{ id: sessionID, title: title(sessionID), state: "working" }]
          return []
        })
      },
    })

    // Shared storage updates must not re-admit a tab unless this client changes route or scope.
    createEffect(
      on(
        [
          () => (enabled() && route.data.type === "session" ? route.data.sessionID : undefined),
          () => config.tabs.scope,
        ],
        ([routed]) => {
          if (!routed || routed === "dummy") return
          const sessionID = root(routed)
          cancelledTabs.delete(sessionID)
          history = recordSessionTabHistory(history, sessionID)
          if (state().tabs.some((tab) => tab.sessionID === sessionID)) return
          const fallback = newTab() ? NEW_SESSION_TAB_TITLE : undefined
          update((draft) => {
            if (cancelledTabs.has(sessionID)) return
            const tab = {
              sessionID,
              title: title(sessionID, draft.tabs.find((tab) => tab.sessionID === sessionID)?.title, fallback),
            }
            draft.tabs = openSessionTab(draft.tabs, tab)
          })
        },
      ),
    )

    // Viewed state is server-global, so acknowledgement runs even with tabs disabled: other
    // clients rely on this client reporting what its user has seen.
    const acknowledged = new Map<string, number>()
    const [viewRetry, setViewRetry] = createSignal(0)
    let viewRetryTimer: ReturnType<typeof setTimeout> | undefined
    let viewRetryAttempt = 0
    onCleanup(() => clearTimeout(viewRetryTimer))
    createEffect(() => {
      viewRetry()
      if (focused() !== true) return
      if (route.data.type !== "session" || route.data.sessionID === "dummy") return
      const sessionID = root(route.data.sessionID)
      const idle = data.session.get(sessionID)?.time.idle
      if (idle === undefined || !isUnread(sessionID) || acknowledged.get(sessionID) === idle) return
      // Record before the request so event-driven re-runs don't re-post the same watermark.
      acknowledged.set(sessionID, idle)
      void client.api.session.view({ sessionID, idle }).then(
        () => {
          clearTimeout(viewRetryTimer)
          viewRetryTimer = undefined
          viewRetryAttempt = 0
        },
        () => {
          if (acknowledged.get(sessionID) !== idle) return
          acknowledged.delete(sessionID)
          if (viewRetryTimer) return
          const delay = Math.min(VIEW_RETRY_DELAY * 2 ** viewRetryAttempt, VIEW_RETRY_MAX_DELAY)
          viewRetryAttempt++
          viewRetryTimer = setTimeout(() => {
            viewRetryTimer = undefined
            setViewRetry((value) => value + 1)
          }, delay)
        },
      )
    })

    createEffect(() => {
      if (!enabled()) return
      const next = normalize(state())
      if (isDeepEqual(next, state())) return
      update((draft) => {
        const next = normalize(draft)
        draft.tabs = next.tabs
        draft.unread = next.unread
      })
    })

    // Load lightweight session and location metadata concurrently so persisted tabs can resolve
    // their project and branch labels. Delay the heavier per-tab data so the visible session keeps
    // the first connection slots and switches still render from a warm cache.
    const openTabSessions = createMemo(() =>
      state()
        .tabs.map((tab) => tab.sessionID)
        .sort()
        .join("\n"),
    )
    createEffect(() => {
      if (!enabled()) return
      if (client.connection.status() !== "connected") return
      const signature = openTabSessions()
      if (signature === "") return
      const sessionIDs = signature.split("\n")
      let stale = false
      void (async () => {
        await Promise.allSettled(sessionIDs.map((sessionID) => data.session.sync(sessionID, { children: true })))
        if (stale) return
        const locations = new Map(
          sessionIDs
            .map((sessionID) => data.session.get(sessionID)?.location)
            .filter((location) => location !== undefined)
            .map((location) => [locationKey(location), location]),
        )
        await Promise.allSettled(
          Array.from(locations.values(), (location) =>
            Promise.all([data.location.syncInfo(location), data.location.vcs.sync(location)]),
          ),
        )
      })()
      const timer = setTimeout(async () => {
        const sessions = state()
          .tabs.map((tab) => tab.sessionID)
          .filter((sessionID) => sessionID !== current())
        for (const sessionID of sessions) {
          if (stale) return
          await Promise.allSettled([
            data.session.message.sync(sessionID),
            data.session.pending.sync(sessionID),
            data.session.permission.sync(sessionID),
            data.session.form.sync(sessionID),
          ])
        }
      }, TAB_PREFETCH_DELAY)
      onCleanup(() => {
        stale = true
        clearTimeout(timer)
      })
    })

    onCleanup(
      event.on("session.moved", (evt) => {
        if (!enabled() || !state().tabs.some((tab) => tab.sessionID === root(evt.data.sessionID))) return
        void Promise.allSettled([data.location.syncInfo(evt.data.location), data.location.vcs.sync(evt.data.location)])
      }),
    )
    onCleanup(
      event.on("session.inbox.enqueued", (evt) => {
        if (!enabled() || evt.data.item.type !== "user") return
        const sessionID = root(evt.data.sessionID)
        if (current() === sessionID || !state().tabs.some((tab) => tab.sessionID === sessionID)) return
        setPromptPulses((pulses) => ({ ...pulses, [sessionID]: (pulses[sessionID] ?? 0) + 1 }))
      }),
    )
    onCleanup(
      event.on("session.deleted", (evt) => {
        const target = root(evt.data.sessionID)
        setClosedTabs((entries) => entries.filter((entry) => entry.tab.sessionID !== target))
        remove(evt.data.sessionID, enabled())
      }),
    )

    function remove(sessionID: string, navigate: boolean) {
      const target = root(sessionID)
      cancelledTabs.add(target)
      family(target).forEach((id) => {
        scrollAnchors.delete(id)
        setExpandedGroups(id, undefined)
      })
      const known = currentTab()
      const closed = closeSessionTab(state().tabs, target, known?.sessionID === target ? known.index : undefined)
      const selected = navigate && current() === target
      if (closed.tabs === state().tabs && !selected) return
      const previous = selected
        ? moveSessionTabHistory(recordSessionTabHistory(history, target), closed.tabs, target, -1)
        : { history, sessionID: undefined }
      const next = previous.sessionID ?? closed.next
      history = previous.history
      update((draft) => {
        draft.tabs = closeSessionTab(draft.tabs, target).tabs
      })
      setPromptPulses((pulses) => {
        if (pulses[target] === undefined) return pulses
        const next = { ...pulses }
        delete next[target]
        return next
      })
      if (selected) route.navigate(next ? { type: "session", sessionID: next } : { type: "home" })
    }

    function select(sessionID: string) {
      if (!enabled()) return
      const tab = plugin(sessionID)
      if (tab) return show(tab)
      route.navigate({ type: "session", sessionID: root(sessionID) })
    }

    const api = {
      enabled,
      openPlugin(destination: PluginRoute) {
        if (!enabled()) return false
        const target = copy(destination)
        const existing = pages().find((tab) =>
          isDeepEqual({ ...tab.route, title: undefined }, { ...target, title: undefined }),
        )
        const tab = existing ?? {
          sessionID: `plugin:${createUniqueId()}`,
          title: target.title ?? target.name,
          route: target,
        }
        if (!existing) setPages((pages) => [...pages, tab])
        show(tab)
        return true
      },
      scopes() {
        return {
          global: store.global.tabs.map((tab) => tab.sessionID),
          cwd: Object.fromEntries(
            Object.entries(store.cwd).map(([cwd, value]) => [cwd, value.tabs.map((tab) => tab.sessionID)]),
          ),
        }
      },
      tabs() {
        return state().tabs
      },
      recentlyClosed() {
        return closedTabs()
          .filter((entry) => !state().tabs.some((tab) => tab.sessionID === entry.tab.sessionID))
          .toReversed()
          .map((entry) => ({
            ...entry.tab,
            title: data.session.get(entry.tab.sessionID)?.title ?? entry.tab.title,
          }))
      },
      newTab() {
        return newTab()
      },
      current,
      // ACF CP-ocp-070 C17: the session on screen, which may be a subagent inside the current tab.
      viewed: () =>
        route.data.type === "session" && route.data.sessionID !== "dummy" ? route.data.sessionID : undefined,
      status,
      scrollAnchor(sessionID: string) {
        const target = root(sessionID)
        if (!state().tabs.some((tab) => tab.sessionID === target)) return
        return scrollAnchors.get(sessionID)
      },
      setScrollAnchor(sessionID: string, anchor: ScrollAnchor | undefined) {
        const target = root(sessionID)
        if (anchor === undefined || !state().tabs.some((tab) => tab.sessionID === target)) {
          scrollAnchors.delete(sessionID)
          return
        }
        const current = scrollAnchors.get(sessionID)
        if (current && anchorKey(current.target) === anchorKey(anchor.target) && current.screenY === anchor.screenY)
          return
        scrollAnchors.set(sessionID, anchor)
      },
      groupExpanded(sessionID: string, groupID: string) {
        return expandedGroups[sessionID]?.[groupID]
      },
      setGroupExpanded(sessionID: string, groupID: string, expanded: boolean) {
        setExpandedGroups(sessionID, (current) => ({ ...current, [groupID]: expanded }))
      },
      select,
      open(sessionID: string) {
        if (!enabled()) return
        const session = root(sessionID)
        if (state().tabs.some((tab) => tab.sessionID === session)) return
        cancelledTabs.delete(session)
        update((draft) => {
          draft.tabs = openSessionTab(draft.tabs, { sessionID: session, title: title(session) })
        })
      },
      add() {
        if (!enabled()) return
        const sessionID = current()
        const currentLocation = (sessionID ? data.session.get(sessionID)?.location : undefined) ?? location.ref
        route.navigate({
          type: "home",
          location: newSessionLocation(
            config.session.new_location,
            data.location.default().directory,
            currentLocation,
            location.error?.location,
          ),
        })
      },
      close(sessionID?: string) {
        if (!enabled()) return
        const page = plugin(sessionID ?? active())
        if (page) {
          const next = closeSessionTab(tabs(), page.sessionID).next
          const shown = active() === page.sessionID
          batch(() => {
            setPages((pages) => pages.filter((tab) => tab !== page))
            if (shown) next ? select(next) : route.navigate({ type: "home" })
          })
          return
        }
        const target = sessionID ? root(sessionID) : current()
        if (!target) {
          const previous = moveSessionTabHistory(history, state().tabs, undefined, -1)
          history = previous.history
          const session = previous.sessionID ?? state().tabs.at(-1)?.sessionID
          if (route.data.type === "home" && session) route.navigate({ type: "session", sessionID: session })
          return
        }
        const index = state().tabs.findIndex((tab) => tab.sessionID === target)
        const tab = state().tabs[index]
        if (tab) setClosedTabs((entries) => recordClosedSessionTab(entries, tab, index))
        remove(target, true)
      },
      reopen(sessionID?: string) {
        if (!enabled()) return
        const result = reopenSessionTab(closedTabs(), state().tabs, sessionID)
        setClosedTabs(result.stack)
        const tabs = result.tabs
        if (!tabs || !result.sessionID) return
        cancelledTabs.delete(result.sessionID)
        update((draft) => {
          draft.tabs = tabs
        })
        route.navigate({ type: "session", sessionID: result.sessionID })
      },
      move(sessionID: string, index: number) {
        if (!enabled()) return
        if (plugin(sessionID)) {
          setPages((pages) => moveSessionTab(pages, sessionID, index - state().tabs.length))
          return
        }
        const session = root(sessionID)
        if (moveSessionTab(state().tabs, session, index) === state().tabs) return
        update((draft) => {
          draft.tabs = moveSessionTab(draft.tabs, session, index)
        })
      },
      cycle(direction: 1 | -1) {
        if (!enabled()) return
        const tab = cycleSessionTab(tabs(), active(), direction)
        if (tab) select(tab.sessionID)
      },
      cycleUnread(direction: 1 | -1) {
        if (!enabled()) return
        const tab = cycleSessionTab(state().tabs, current(), direction, (tab) =>
          Boolean(status(tab.sessionID).unread || status(tab.sessionID).attention),
        )
        if (tab) route.navigate({ type: "session", sessionID: tab.sessionID })
      },
      selectIndex(index: number) {
        if (!enabled()) return
        const tab = tabs()[index]
        if (tab) select(tab.sessionID)
      },
    }
    return {
      ...api,
      strip: {
        ...api,
        tabs,
        current: active,
        plugin: (key: string) => Boolean(plugin(key)),
        clamp: (key: string, index: number) =>
          plugin(key) ? Math.max(state().tabs.length, index) : Math.min(state().tabs.length - 1, index),
      },
    }
  },
})
