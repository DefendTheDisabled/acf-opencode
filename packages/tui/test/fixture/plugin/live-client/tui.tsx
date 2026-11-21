import { Plugin } from "@opencode/plugin/tui"

// ACF fixture: reads a session through the plugin context's client at call time (F2), and through a client the plugin
// held from setup (F3), so a test can tell which connection each read used after a managed reconnect.
export default Plugin.define({
  id: "fixture.live-client",
  setup(context) {
    const held = context.client
    context.ui.slot({
      append: "app",
      render: () => <text>LIVE CLIENT PROBE READY</text>,
    })
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        { bind: "f2", run: () => void context.client.session.get({ sessionID: "ses_live" }).catch(() => undefined) },
        { bind: "f3", run: () => void held.session.get({ sessionID: "ses_held" }).catch(() => undefined) },
      ],
    }))
  },
})
