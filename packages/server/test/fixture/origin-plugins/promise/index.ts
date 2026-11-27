// CP-ocp-104 §2.1 B1 fixture: a Promise-API plugin command that reads its invocation's `origin` through the public SDK
// and forwards it, beside one that does not. No Core import. Prompts are queued without waking the session.
import { Plugin } from "@opencode/plugin"

export default Plugin.define({
  id: "origin-promise",
  async setup(ctx) {
    await ctx.command.transform((editor) => {
      editor.add({
        name: "promise-forward",
        execute: async (input) => {
          await ctx.session.prompt({
            sessionID: input.sessionID,
            text: `promise forwarded ${input.prompt.text}`,
            resume: false,
            delivery: "queue",
            ...(input.origin === undefined ? {} : { metadata: { acf: { origin: input.origin } } }),
          })
        },
      })
      editor.add({
        name: "promise-drop",
        execute: async (input) => {
          await ctx.session.prompt({
            sessionID: input.sessionID,
            text: `promise dropped ${input.prompt.text}`,
            resume: false,
            delivery: "queue",
          })
        },
      })
      editor.add({
        name: "promise-withdraw-notice",
        execute: async ({ sessionID, prompt }) => {
          const denied = await ctx.session.withdrawNotice?.({ sessionID, noticeID: prompt.text, key: "from-http" })
          const local = await ctx.session.synthetic({
            sessionID,
            text: "local plugin owns this notice",
            metadata: { stored_notice: { producer: "origin-promise", key: "local", kind: "event" } },
          })
          const own = await ctx.session.withdrawNotice?.({ sessionID, noticeID: local.id, key: "local" })
          await ctx.session.synthetic({
            sessionID,
            text: `plugin withdrawal: ${denied?.status ?? "unavailable"}; own: ${own?.status ?? "unavailable"}`,
            resume: false,
          })
        },
      })
    })
  },
})
