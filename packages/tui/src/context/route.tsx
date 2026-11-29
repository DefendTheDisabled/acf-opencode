import { createStore, reconcile } from "solid-js/store"
import { batch, createSignal } from "solid-js"
import type { LocationRef } from "@opencode/client"
import { createSimpleContext } from "./helper"
import type { PromptInfo } from "../prompt/history"
import { useTuiStartup } from "./runtime"

export type HomeRoute = {
  type: "home"
  prompt?: PromptInfo
  // Location carried over from the previous session or project picker so a new session lands there.
  location?: LocationRef
}

export type SessionRoute = {
  type: "session"
  sessionID: string
  prompt?: PromptInfo
  // ACF CP-ocp-121 C17: a message to scroll to once the session is open (a User Task's "go to message").
  messageID?: string
  // ACF CP-ocp-121 §14.11: with `messageID`, the call in it to land on. Only the User Tasks list sets it; a message
  // route without it (a plugin's) takes the timeline's ordinary jump.
  partID?: string
  // ACF CP-ocp-123 4.12a: with `messageID`, the open User Task the composer answers once landed (reply mode). Only
  // "go to message" sets it, for a task whose call is not waiting; the landing consumes it with the message.
  reply?: string
}

export type PluginRoute = {
  type: "plugin"
  id: string
  name: string
  title?: string
  data?: Record<string, unknown>
}

export type Route = HomeRoute | SessionRoute | PluginRoute

export const { use: useRoute, provider: RouteProvider } = createSimpleContext({
  name: "Route",
  init: (props: { initialRoute?: Route }) => {
    const startup = useTuiStartup()
    const [store, setStore] = createStore<Route>(
      props.initialRoute ?? initialRoute(startup.initialRoute) ?? { type: "home" },
    )
    const [origin, setOrigin] = createSignal<string>()

    return {
      origin,
      get data() {
        return store
      },
      navigate(route: Route) {
        batch(() => {
          if (store.type === "session") setOrigin(store.sessionID)
          if (route.type === "home") setOrigin(undefined)
          setStore(reconcile(route))
        })
      },
    }
  },
})

function initialRoute(value: unknown): Route | undefined {
  if (!value || typeof value !== "object" || !("type" in value)) return
  if (value.type === "home") return { type: "home" }
  if (value.type === "session" && "sessionID" in value && typeof value.sessionID === "string") {
    return {
      type: "session",
      sessionID: value.sessionID,
      ...("messageID" in value && typeof value.messageID === "string" ? { messageID: value.messageID } : {}),
    }
  }
  if (
    value.type === "plugin" &&
    "id" in value &&
    typeof value.id === "string" &&
    "name" in value &&
    typeof value.name === "string"
  ) {
    const data =
      "data" in value && typeof value.data === "object" && value.data !== null && !Array.isArray(value.data)
        ? (value.data as Record<string, unknown>)
        : undefined
    return {
      type: "plugin",
      id: value.id,
      name: value.name,
      ...("title" in value && typeof value.title === "string" ? { title: value.title } : {}),
      ...(data ? { data } : {}),
    }
  }
}

export function useRouteData<T extends Route["type"]>(type: T) {
  const route = useRoute()
  return route.data as Extract<Route, { type: typeof type }>
}
