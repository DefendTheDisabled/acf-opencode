import { Plugin } from "@opencode/plugin/tui"

// CP-ocp-100 fixture: a plugin that opens its own `job` route in native tabs and reads the saved tab layouts through
// the public API. Global keys: F7 and F8 open jobs A and B in tabs, F9 moves the job on screen to its plan in place,
// F6 navigates in place without opening a tab, F10 unregisters the route and F4 exits. Tab selection and close stay
// the host's own commands. The root session and a directory with saved tabs of its own come from the plugin options;
// the tests and the native walk both supply them.
export type TabsControl = { context?: Plugin.Context }

function Keys(props: { context: Plugin.Context; commands: Record<string, () => void> }) {
  // A global layer made while rendering ends with the slot, and the slot is mounted on every route.
  props.context.keymap.layer(() => ({
    mode: "global",
    commands: Object.entries(props.commands).map(([bind, run]) => ({
      bind,
      run: () => {
        run()
      },
    })),
  }))
  return (
    <box flexShrink={0} flexDirection="column">
      <text>CP100 READY</text>
    </box>
  )
}

export default Plugin.define({
  id: "fixture.tabs",
  setup(context) {
    const root = String(context.options.root)
    const foreign = String(context.options.foreignDirectory)
    // A test may ask for the context, to call the public API where no key reaches it. Absent: nothing changes.
    const control = (globalThis as { __cp100?: TabsControl }).__cp100
    if (control) control.context = context

    // The shape of ISC's console pages: nested objects without ids, and the session to return to.
    const data = (job: string, extra: Record<string, unknown> = {}) => ({
      job,
      ...extra,
      archive: false,
      returnRoute: { type: "session", sessionID: root },
    })

    const unregister = context.ui.router.register({
      name: "job",
      render: (input) => {
        const saved = () => {
          const scopes = context.ui.tabs.scopes()
          return `global=${scopes.global.join(",")} foreign=${(scopes.cwd[foreign] ?? []).join(",")}`
        }
        const sessions = () => {
          const open = context.ui.tabs.list()
          const active = open.find((tab) => tab.active)?.sessionID ?? "none"
          return `sessions=${open.map((tab) => tab.sessionID).join(",")} active=${active} root=${root}`
        }
        return (
          <box id="cp100-page" flexGrow={1} flexDirection="column">
            <text>{`PAGE ${String(input.data?.job)}${input.data?.view === "plan" ? " PLAN" : ""}`}</text>
            <text id="cp100-route">{JSON.stringify(context.ui.router.current())}</text>
            <text id="cp100-scopes">{saved()}</text>
            <text id="cp100-sessions">{sessions()}</text>
          </box>
        )
      },
    })

    const job = (name: string) => () => {
      context.ui.tabs.openRoute({ type: "plugin", name: "job", title: `Job ${name}`, data: data(name) })
    }
    context.ui.slot({
      append: "app",
      render: () => (
        <Keys
          context={context}
          commands={{
            f4: () => context.keymap.dispatch("app.exit"),
            f6: () =>
              context.ui.router.navigate({ type: "plugin", name: "job", title: "Ordinary C", data: { job: "C" } }),
            f7: job("A"),
            f8: job("B"),
            f9: () =>
              context.ui.router.navigate({
                type: "plugin",
                name: "job",
                title: "Plan A",
                data: data("A", { view: "plan" }),
              }),
            f10: () => unregister(),
          }}
        />
      ),
    })
  },
})
