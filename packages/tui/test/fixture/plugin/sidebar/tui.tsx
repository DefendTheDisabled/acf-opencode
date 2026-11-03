import { Plugin } from "@opencode/plugin/tui"
import { createSignal, onCleanup } from "solid-js"

// CP-ocp-099 fixture: pages A, B and `field` (which holds a focused input) opt in to the native session layout,
// `default` does not, and keys reach every route kind. Session IDs come from the plugin options; the native walk
// passes none and uses these defaults.
export default Plugin.define({
  id: "fixture.sidebar",
  setup(context) {
    const ids = { root: "ses_cp099_root", other: "ses_cp099_other", child: "ses_cp099_child", ...context.options }
    // Page renders and cleanups in order, shown in the app slot so a test can count them across route changes.
    const [events, setEvents] = createSignal<string[]>([])
    const log = (event: string) => setEvents((current) => [...current, event])

    const page = (name: string, text: string, options: { layout?: "session"; field?: boolean } = {}) =>
      context.ui.router.register({
        name,
        ...(options.layout ? { layout: options.layout } : {}),
        render: (input) => {
          const [escapes, setEscapes] = createSignal(0)
          // What the page was given: the keys of its render input and of the current route, and the route data.
          const shape = JSON.stringify({
            input: Object.keys(input).sort(),
            route: Object.keys(context.ui.router.current()).sort(),
            data: input.data,
          })
          log(`render:${name}`)
          onCleanup(() => log(`cleanup:${name}`))
          // A layer made while rendering ends with the page and follows the native input scope.
          context.keymap.layer(() => ({
            commands: [
              {
                bind: "escape",
                run: () => {
                  setEscapes((value) => value + 1)
                },
              },
            ],
          }))
          const field = options.field ? <input id="cp099-input" focused placeholder="CP099 INPUT" /> : undefined
          return (
            <box id="cp099-page" flexGrow={1} flexDirection="column">
              <text>{text}</text>
              <text id="cp099-escapes">{`escapes ${escapes()}`}</text>
              <text id="cp099-shape">{shape}</text>
              {field}
            </box>
          )
        },
      })

    const unregisterA = page("page-a", "PLUGIN PAGE A", { layout: "session" })
    page("page-b", "PLUGIN PAGE B", { layout: "session" })
    page("field", "PLUGIN PAGE FIELD", { layout: "session", field: true })
    page("default", "PLUGIN PAGE DEFAULT")

    // A page's return route is plugin-owned data, as in ISC's console: the route it was opened from.
    const open = (name: string, title?: string) => () => {
      const route = context.ui.router.current()
      const returnRoute =
        route.type === "session"
          ? { type: "session", sessionID: route.sessionID }
          : route.type === "plugin"
            ? { type: "plugin", id: route.id, name: route.name, ...(route.data ? { data: { ...route.data } } : {}) }
            : { type: "home" }
      context.ui.router.navigate({ type: "plugin", name, ...(title ? { title } : {}), data: { returnRoute } })
    }
    const back = () => {
      const route = context.ui.router.current()
      context.ui.router.navigate(
        route.type === "plugin" && route.data?.returnRoute ? route.data.returnRoute : { type: "home" },
      )
    }
    const session = (sessionID: string) => () => context.ui.router.navigate({ type: "session", sessionID })

    context.ui.slot({
      append: "app",
      render: () => (
        <box flexShrink={0} flexDirection="column">
          <text>SIDEBAR PROBE READY</text>
          <text id="cp099-events">{events().join(",")}</text>
        </box>
      ),
    })
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        { bind: "f2", run: open("field") },
        { bind: "f3", run: unregisterA },
        { bind: "f4", run: () => context.keymap.dispatch("app.exit") },
        { bind: "f5", run: session(ids.root) },
        { bind: "f6", run: () => context.ui.router.navigate({ type: "home" }) },
        { bind: "f7", run: open("page-a") },
        { bind: "f8", run: open("page-b", "Sidebar B") },
        { bind: "f9", run: open("default") },
        { bind: "f10", run: back },
        { bind: "f11", run: session(ids.child) },
        { bind: "f12", run: session(ids.other) },
      ],
    }))
  },
})
