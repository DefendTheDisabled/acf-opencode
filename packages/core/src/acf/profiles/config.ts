export * as ProfileConfig from "./config.js"

import { isRecord } from "@opencode/util/record"
import { ConfigAgent } from "@opencode/schema/config/agent"
import { Option, Schema } from "effect"
import { ConfigAgentV1 } from "../../v1/config/agent.js"
import type { ProfileAgent } from "./agent.js"
import { ProfileSystem } from "./system.js"

const native = Schema.decodeUnknownOption(ConfigAgent.Info)
const legacy = Schema.decodeUnknownOption(ConfigAgentV1.Info)

/** Preserve malformed non-definition records as a per-ID refusal, never an all-optional empty definition. */
export function retirement(agent: string, input: unknown): ConfigAgent.Retirement | undefined {
  if (!isRecord(input)) return
  const pointer = Object.hasOwn(input, "superseded_by")
  const unavailable = Object.hasOwn(input, "unavailable")
  if (!pointer && !unavailable) return
  const field = pointer ? "superseded_by" : "unavailable"
  const mixed = pointer === unavailable || Object.keys(input).some((key) => key !== field)
  if (mixed)
    return {
      unavailable: `Cannot resolve agent ${agent}: supersession and retirement records cannot contain definition fields.`,
    }
  const value = input[field]
  if (typeof value !== "string" || !value.trim())
    return { unavailable: `Cannot resolve agent ${agent}: ${field} must be nonempty text.` }
  if (value !== value.trim()) return { unavailable: `Cannot resolve agent ${agent}: ${field} must be trimmed text.` }
  return pointer ? { superseded_by: value } : { unavailable: value }
}

export function entries(input: unknown) {
  if (!isRecord(input)) return input
  return Object.fromEntries(Object.entries(input).map(([id, item]) => [id, retirement(id, item) ?? item]))
}

/** A complete later declaration replaces a retirement wholesale; a permissions/mode-only overlay cannot. */
export function replacement(entry: ConfigAgent.Info) {
  return (
    entry.disabled === true ||
    entry.system !== undefined ||
    entry.model !== undefined ||
    entry.model_profiles !== undefined
  )
}

/** Only recognizable declarations are evidence; this is not a replacement for the native config parser. */
export function declarations(input: unknown, source?: string): ProfileAgent.Loss[] {
  if (!isRecord(input)) return []
  return ["agent", "mode", "agents"].flatMap((key) => {
    const entries = input[key]
    if (!isRecord(entries)) return []
    return Object.entries(entries).flatMap(([agent, item]) => declaration(agent, item, source, key))
  })
}

export function declaration(agent: string, input: unknown, source?: string, prefix?: string): ProfileAgent.Loss[] {
  if (!isRecord(input)) return []
  const field =
    Object.hasOwn(input, "model_permissions") && input.model_permissions !== undefined
      ? "model_permissions"
      : ProfileSystem.tagged(
            typeof input.system === "string"
              ? input.system
              : typeof input.prompt === "string"
                ? input.prompt
                : undefined,
          )
        ? "system"
        : undefined
  if (field === undefined) return []
  return [
    {
      agent,
      field,
      source: source && `${source}:${prefix ? `${prefix}.` : ""}${agent}.${field}`,
      reason: "the source decoder did not preserve this feature declaration",
      ...(input.mode === "primary" || input.mode === "subagent" || input.mode === "all" ? { mode: input.mode } : {}),
      ...(typeof input.hidden === "boolean" ? { hidden: input.hidden } : {}),
    },
  ]
}

/** Invalid entries must not silently disappear into the native partial-config fallback. */
export function losses(input: unknown): ProfileAgent.Loss[] {
  if (!isRecord(input)) return []
  return ["agent", "mode", "agents"].flatMap((key) => {
    const entries = input[key]
    if (!isRecord(entries)) return []
    return Object.entries(entries).flatMap(([agent, item]) => {
      const evidence = declaration(agent, item, undefined, key)
      if (!evidence.length) return []
      // Old-shaped inputs deliberately retain native decoding. The new permission map must use native syntax;
      // otherwise V1's unknown-options catch-all would forward it to the provider. Refuse the operation instead.
      if (key !== "agents" && evidence[0].field === "model_permissions")
        return evidence.map((loss) => ({
          ...loss,
          reason: "model_permissions requires native agents/permissions syntax; it is not a provider request option",
        }))
      const options = { errors: "all", onExcessProperty: "ignore" } as const
      const valid = key === "agents" ? Option.isSome(native(item, options)) : Option.isSome(legacy(item, options))
      return valid ? [] : evidence
    })
  })
}

/** Decode the old agent fields independently: a new invalid map must not change the off-path definition. */
export function withoutPermissions(input: unknown) {
  if (!isRecord(input)) return input
  return Object.fromEntries(
    Object.entries(input).map(([id, value]) => {
      if (!isRecord(value) || !Object.hasOwn(value, "model_permissions")) return [id, value]
      const result = { ...value }
      delete result.model_permissions
      return [id, result]
    }),
  )
}
