import { Plugin } from "@opencode/plugin/tui"

export default Plugin.define({
  id: "fixture.display",
  setup(context) {
    context.ui.router.register({
      name: "display",
      render: () => <text>Plugin clock: {context.clock ?? "unset"}</text>,
    })
    context.ui.slot({ append: "app", render: () => <text>Display plugin ready</text> })
    context.keymap.layer(() => ({
      commands: [
        {
          id: "fixture.display.name",
          bind: "f7",
          run: () => context.ui.router.navigate({ type: "plugin", name: "display" }),
        },
        {
          id: "fixture.display.title",
          bind: "f8",
          run: () => context.ui.router.navigate({ type: "plugin", name: "display", title: "ISC jobs" }),
        },
      ],
    }))
  },
})
