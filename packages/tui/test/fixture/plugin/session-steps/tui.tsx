import { Plugin } from "@opencode/plugin/tui"

// Records each session step with the route the TUI showed when it ran, and lets a test hold or fail
// the step through globalThis.__sessionSteps (absent: the plugin registers nothing).
export type SessionStepsControl = {
  context?: Plugin.Context
  calls: { kind: "beforeCreate" | "afterFork"; input: unknown; route: unknown }[]
  beforeCreate?: (input: { sessionID: string }) => void | Promise<void>
  afterFork?: (input: { sessionID: string; sourceID: string }) => void | Promise<void>
}

export default Plugin.define({
  id: "fixture.session-steps",
  setup(context) {
    const control = (globalThis as { __sessionSteps?: SessionStepsControl }).__sessionSteps
    if (!control) return
    control.context = context
    context.session.beforeCreate((input) => {
      control.calls.push({ kind: "beforeCreate", input, route: context.ui.router.current() })
      return control.beforeCreate?.(input)
    })
    context.session.afterFork((input) => {
      control.calls.push({ kind: "afterFork", input, route: context.ui.router.current() })
      return control.afterFork?.(input)
    })
  },
})
