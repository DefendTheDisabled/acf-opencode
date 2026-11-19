export * as CacheHoldSettings from "./settings.js"

import type { Entry } from "@opencode/schema/config"
import { Option, Schema } from "effect"
import { Config } from "../../config.js"
import { CacheHoldCaches } from "./caches.js"

export interface ProviderPolicy {
  /** Absent leaves the default: only `anthropic` on Anthropic Messages qualifies without a setting. */
  readonly enabled?: boolean
  /** Milliseconds; absent uses the global interval. */
  readonly interval?: number
  /** An invalid entry disables only that provider. */
  readonly invalid?: true
}

export interface Policy {
  /** The default for every agent without its own `cache_hold`. */
  readonly enabled: boolean
  /** False when the global block is invalid: nothing holds, agents set to true included. */
  readonly valid: boolean
  readonly interval: number
  readonly maxHolds: number
  readonly providers: Readonly<Record<string, ProviderPolicy>>
  readonly source: string
}
export const defaults: Policy = {
  enabled: false,
  valid: true,
  interval: 3_000_000,
  maxHolds: 3,
  providers: {},
  source: "default",
}
const decode = Schema.decodeUnknownOption(
  Schema.Struct({
    enabled: Schema.optional(Schema.Boolean),
    interval_seconds: Schema.optional(Schema.Number),
    max_holds: Schema.optional(Schema.Number),
    providers: Schema.optional(Schema.Unknown),
  }),
)
const decodeProvider = Schema.decodeUnknownOption(
  Schema.Struct({ enabled: Schema.optional(Schema.Boolean), interval_seconds: Schema.optional(Schema.Number) }),
)
const seconds = (value: number) => Number.isFinite(value) && value >= 1 && value <= 21_600

const providerPolicy = (value: unknown): ProviderPolicy => {
  const entry = decodeProvider(value)
  if (Option.isNone(entry)) return { invalid: true }
  const interval = entry.value.interval_seconds
  if (interval !== undefined && !seconds(interval)) return { invalid: true }
  return {
    ...(entry.value.enabled === undefined ? {} : { enabled: entry.value.enabled }),
    ...(interval === undefined ? {} : { interval: interval * 1000 }),
  }
}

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
    Option.isNone(value) || !seconds(interval) || !Number.isInteger(maxHolds) || maxHolds < 1 || maxHolds > 8
  // ACF: CP-ocp-116. Provider entries are checked one by one; a malformed container is ignored with a warning.
  const container = Option.isSome(value) ? value.value.providers : undefined
  const providers =
    !invalid && CacheHoldCaches.record(container)
      ? Object.fromEntries(Object.entries(container).map(([id, item]) => [id, providerPolicy(item)]))
      : {}
  const warnings = invalid
    ? []
    : [
        ...(container !== undefined && !CacheHoldCaches.record(container) ? ["providers"] : []),
        ...Object.entries(providers).flatMap(([id, item]) => (item.invalid ? [`providers.${id}`] : [])),
      ]
  return {
    policy: {
      enabled: !invalid && Option.isSome(value) && value.value.enabled === true,
      valid: !invalid,
      interval: interval * 1000,
      maxHolds,
      providers,
      source,
    } satisfies Policy,
    invalid,
    warnings,
    warming: Boolean(Config.latest(entries, "warming")),
  }
}

/** The interval a provider's holds use on this protocol, or undefined when that provider does not qualify. */
export const provider = (policy: Policy, providerID: string, protocol: string) => {
  if (!CacheHoldCaches.rows[protocol]) return undefined
  const entry = policy.providers[providerID]
  if (entry?.invalid || entry?.enabled === false) return undefined
  if (entry?.enabled !== true && !(providerID === "anthropic" && protocol === "anthropic-messages")) return undefined
  return entry?.interval ?? policy.interval
}

/** Whether an agent with this setting holds under the policy. */
export const holds = (policy: Policy, setting: boolean | undefined) => policy.valid && (setting ?? policy.enabled)
