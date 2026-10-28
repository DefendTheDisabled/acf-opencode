export * as CacheHoldSettings from "./settings.js"

import type { Entry } from "@opencode/schema/config"
import { Option, Schema } from "effect"
import { Config } from "../../config.js"

export interface Policy {
  readonly enabled: boolean
  readonly interval: number
  readonly maxHolds: number
  readonly source: string
}
export const defaults: Policy = { enabled: false, interval: 3_000_000, maxHolds: 3, source: "default" }
const decode = Schema.decodeUnknownOption(
  Schema.Struct({
    enabled: Schema.optional(Schema.Boolean),
    interval_seconds: Schema.optional(Schema.Number),
    max_holds: Schema.optional(Schema.Number),
  }),
)

export const resolve = (entries: readonly Entry[]) => {
  // Resolve this child key, not the last entire experimental block.
  const entry = entries.findLast(
    (entry) => entry.type === "document" && entry.info.experimental?.cache_hold !== undefined,
  )
  const source = entry?.type === "document" ? (entry.path ?? "virtual-config") : "default"
  const value = decode(entry?.type === "document" ? entry.info.experimental?.cache_hold : {})
  const interval = Option.isSome(value) ? (value.value.interval_seconds ?? 3_000) : 3_000
  const maxHolds = Option.isSome(value) ? (value.value.max_holds ?? 3) : 3
  const invalid =
    Option.isNone(value) ||
    !Number.isFinite(interval) ||
    interval < 1 ||
    interval > 21_600 ||
    !Number.isInteger(maxHolds) ||
    maxHolds < 1 ||
    maxHolds > 8
  return {
    policy: {
      enabled: !invalid && Option.isSome(value) && value.value.enabled === true,
      interval: interval * 1000,
      maxHolds,
      source,
    },
    invalid,
    warming: Boolean(Config.latest(entries, "warming")),
  }
}
