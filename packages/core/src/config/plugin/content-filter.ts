export * as ConfigContentFilterPlugin from "./content-filter.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { Config } from "../../config.js"
import { SessionContentFilter } from "../../session/content-filter.js"
import { ConfigEntryObserver } from "./entry-observer.js"

/** Configures ACF content-filter recovery from `content_filter_fallback` (CP-ocp-053 C-6; top level since CP-ocp-117). */
export const Plugin = define({
  id: "opencode.config.content-filter",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const filter = yield* SessionContentFilter.Service
    const loaded = yield* ConfigEntryObserver.observe(config, ctx.event, filter.reload())
    yield* filter.transform((editor) => {
      for (const entry of loaded.entries) {
        const setting = entry.type === "document" ? entry.info.content_filter_fallback : undefined
        if (setting) editor.configure(setting)
      }
    })
  }),
})
