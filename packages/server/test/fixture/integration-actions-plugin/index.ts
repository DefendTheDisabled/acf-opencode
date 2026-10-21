import { Plugin } from "@opencode/plugin"

// CP-ocp-058 S1: a Promise plugin with integration actions, for the HTTP route test (integration-action.test.ts).
const integrationID = "cp058-actions"

export default Plugin.define({
  id: "test.integration-actions",
  async setup(ctx) {
    await ctx.integration.transform((editor) => {
      editor.method.update({
        integrationID,
        method: { id: "sign-in", type: "oauth", label: "Sign in" },
        async authorize() {
          throw new Error("unused authorize")
        },
      })
      editor.action.update({
        integrationID,
        action: { id: "ok", label: "OK" },
        run: async () => ({ message: "done", title: "Fixture", report: "report text" }),
      })
      editor.action.update({
        integrationID,
        action: {
          id: "ask",
          label: "Ask",
          form: [{ type: "string", key: "name", title: "Name", required: true }],
        },
        run: async (answer) => ({ message: `hello ${String(answer.name)}` }),
      })
      editor.action.update({
        integrationID,
        action: { id: "fail", label: "Fail" },
        run: async () => {
          throw new Error("account store unreadable")
        },
      })
      // The plugin-facing invocation: what a plugin receives from ctx.integration.action.run.
      editor.action.update({
        integrationID,
        action: { id: "relay", label: "Relay" },
        run: async () => ({
          message: JSON.stringify(await ctx.integration.action.run({ integrationID, actionID: "ok" })),
        }),
      })
    })
  },
})
