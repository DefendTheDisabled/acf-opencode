// CP-ocp-104 §2.1 B1 fixture: an Effect-API plugin command that reads its invocation's `origin` through the public SDK
// and forwards it, beside one that does not. No Core import. Prompts are queued without waking the session.
import { Effect } from "effect"
import { Plugin } from "@opencode/plugin/effect"

export default Plugin.define({
  id: "origin-effect",
  effect: (ctx) =>
    ctx.command.transform((editor) => {
      editor.add({
        name: "effect-forward",
        execute: (input) =>
          ctx.session
            .prompt({
              sessionID: input.sessionID,
              text: `effect forwarded ${input.prompt.text}`,
              resume: false,
              delivery: "queue",
              ...(input.origin === undefined ? {} : { metadata: { acf: { origin: input.origin } } }),
            })
            .pipe(Effect.asVoid),
      })
      editor.add({
        name: "effect-drop",
        execute: (input) =>
          ctx.session
            .prompt({
              sessionID: input.sessionID,
              text: `effect dropped ${input.prompt.text}`,
              resume: false,
              delivery: "queue",
            })
            .pipe(Effect.asVoid),
      })
    }),
})
