export * as ConfigRetryPlugin from "./retry.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { Config } from "../../config.js"
import { SessionRetrySettings } from "../../session/retry-settings.js"
import { ConfigEntryObserver } from "./entry-observer.js"

export const Plugin = define({
  id: "opencode.config.retry",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const retry = yield* SessionRetrySettings.Service
    const loaded = yield* ConfigEntryObserver.observe(config, ctx.event, retry.reload())
    yield* retry.transform((editor) => {
      for (const entry of loaded.entries) {
        if (entry.type !== "document" || !entry.info.retry) continue
        editor.configure({
          ...(entry.info.retry.persistent === undefined ? {} : { persistent: entry.info.retry.persistent }),
          ...(entry.info.retry.give_up_after === undefined ? {} : { giveUpAfter: entry.info.retry.give_up_after }),
        })
      }
    })
  }),
})
