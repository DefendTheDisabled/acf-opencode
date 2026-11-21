import type { PanelPresentation } from "@opencode/plugin/tui/context"
import {
  batch,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  on,
  useContext,
  type ParentProps,
} from "solid-js"
import { useConfig } from "../config"
import { SESSION_PANEL_SPLIT_MIN_WIDTH } from "../ui/layout"

export type PanelTarget = {
  readonly plugin: string
  readonly name: string
  readonly sessionID: string
}

export function createPanelState() {
  const [current, setCurrent] = createSignal<PanelTarget>()
  const [requested, setRequested] = createSignal<PanelPresentation>("panel")
  const [width, setWidth] = createSignal(0)
  // ACF: the sidebar toggle is this window's choice, not a change to the shared TUI config that every open window
  // follows; undefined means the Settings value applies. It lives here, with the window's other right-pane state, so
  // it outlasts a session frame (one per session).
  const [sidebar, setSidebar] = createSignal<"auto" | "hide">()
  const canSplit = () => width() >= SESSION_PANEL_SPLIT_MIN_WIDTH
  const presentation = createMemo(() => (canSplit() ? requested() : "fullscreen"))
  return {
    current,
    width,
    canSplit,
    presentation,
    setWidth,
    sidebar,
    setSidebar,
    open(target: PanelTarget, presentation: PanelPresentation = "panel") {
      batch(() => {
        setRequested(presentation)
        setCurrent((current) =>
          current?.plugin === target.plugin && current.name === target.name && current.sessionID === target.sessionID
            ? current
            : target,
        )
      })
    },
    close: () => setCurrent(),
    release(plugin: string) {
      if (current()?.plugin !== plugin) return
      setCurrent()
    },
    toggleFullscreen() {
      if (!canSplit()) return
      setRequested((current) => (current === "panel" ? "fullscreen" : "panel"))
    },
  }
}

const Context = createContext<ReturnType<typeof createPanelState>>()

export function PanelProvider(props: ParentProps) {
  const state = createPanelState()
  const config = useConfig()
  // ACF: a change to the Sidebar setting, made in this window or another, replaces this window's toggle choice.
  createEffect(
    on(
      () => config.data.session?.sidebar,
      () => state.setSidebar(undefined),
      { defer: true },
    ),
  )
  return <Context.Provider value={state}>{props.children}</Context.Provider>
}

export function usePanel() {
  const value = useContext(Context)
  if (!value) throw new Error("usePanel must be used within a PanelProvider")
  return value
}

export function useOptionalPanel() {
  return useContext(Context)
}
