export * as CacheHoldCaches from "./caches.js"

import { createHmac, randomBytes } from "node:crypto"
import type { LanguageModel } from "@opencode/ai"

// ACF: CP-ocp-116. What a delegation cache hold may re-send, by wire format. A protocol without a row is never held.

// Destinations are kept only as keyed fingerprints: a URL an authentication step or hook produced can carry a
// credential under a name no list recognises, and a hold needs only to know that it would go to the same place.
const key = randomBytes(32)
/** A process-keyed fingerprint of a URL, for equality only. */
export const fingerprint = (value: string) => createHmac("sha256", key).update(value).digest("base64url")
/**
 * A process-keyed seal of a finished HTTP request (method, full URL, headers and an in-memory body), so a hold's
 * client can tell it is handed exactly the request the fence approved. A request whose body is not already in memory
 * has none and is never sent. Equality only: nothing of the request can be read back from it.
 */
export const seal = (request: {
  readonly method: string
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: { readonly _tag: string; readonly body?: unknown }
}) => {
  const body = request.body
  const bytes =
    body._tag === "Uint8Array" || body._tag === "Raw"
      ? body.body instanceof Uint8Array || typeof body.body === "string"
        ? body.body
        : undefined
      : undefined
  if (bytes === undefined) return undefined
  // Framed, not delimited: header strings are not validated here, so a value carrying a line break must not be able
  // to stand in for two headers. JSON escapes every control character, so a NUL cannot occur inside the head.
  const names = Object.keys(request.headers).sort()
  const head = JSON.stringify([request.method, request.url, names.map((name) => [name, request.headers[name]])])
  return createHmac("sha256", key).update(head).update("\0").update(bytes).digest("base64url")
}

type Json = Record<string, unknown>

export const record = (value: unknown): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const items = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])

/**
 * The body as the HTTP transport sends it: a configured overlay merged in as `mergeJsonRecords` merges it, and keys
 * whose value is `undefined` dropped, as the JSON encoder drops them. Untouched values are shared, not copied.
 */
export const wire = (body: Json, overlay?: Json): Json => {
  const result: Json = {}
  for (const item of overlay === undefined ? [body] : [body, overlay])
    for (const [key, value] of Object.entries(item)) {
      if (value === undefined) continue
      const previous = result[key]
      result[key] = record(previous) && record(value) ? wire(previous, value) : value
    }
  return result
}
const present = (body: Json, key: string) => body[key] !== undefined

const UNITS: Readonly<Record<string, number>> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }
const FIVE_MINUTES = 300_000

/** Milliseconds for a protocol lifetime such as "5m" or "1h"; undefined when it cannot be parsed. */
export const duration = (value: unknown) => {
  const match = typeof value === "string" ? /^(\d+)(ms|s|m|h|d)$/.exec(value) : null
  return match ? Number(match[1]) * UNITS[match[2]] : undefined
}

/** A marker's lifetime, `undefined` for no marker, or `null` for a malformed one. */
type Marker = number | undefined | null

const control = (value: unknown, kind: string): Marker => {
  if (value === undefined) return undefined
  if (!record(value) || value.type !== kind) return null
  if (value.ttl === undefined) return FIVE_MINUTES
  return duration(value.ttl) ?? null
}

/** Lifetimes of every marker in the given slots; undefined when any marker is malformed. */
const lifetimes = (markers: readonly Marker[]) => {
  if (markers.some((marker) => marker === null)) return undefined
  return markers.filter((marker): marker is number => typeof marker === "number")
}

const content = (body: Json) =>
  items(body.messages).flatMap((message) => (record(message) ? items(message.content) : []))

export interface Row {
  /** Top-level fields of the effective wire body that may be re-sent; any other declines. */
  readonly allowed: ReadonlySet<string>
  /** Fields that would make a re-send start remote work, for Core's body and for a hook's replacement. */
  readonly declined: (body: Json) => boolean
  /** Lifetimes in milliseconds of every marker in a real cache slot; undefined when a marker is malformed. */
  readonly lifetimes: (body: Json) => readonly number[] | undefined
  /** The body with the ping appended, or undefined when it has no message list. */
  readonly ping: (body: Json, text: string) => Json | undefined
  /** Whether a model's settings let a reply be classified at all. */
  readonly model?: (model: LanguageModel) => boolean
}

/** Overlay keys that would change what the cached prefix is made of. */
export const protectedKeys: ReadonlySet<string> = new Set([
  "messages",
  "system",
  "tools",
  "toolConfig",
  "model",
  "modelId",
])

const anthropic: Row = {
  allowed: new Set([
    "model",
    "anthropic_version",
    "system",
    "messages",
    "tools",
    "tool_choice",
    "stream",
    "max_tokens",
    "temperature",
    "top_p",
    "top_k",
    "stop_sequences",
    "thinking",
    "output_config",
    "context_management",
    "inference_geo",
    "metadata",
    "service_tier",
    "speed",
  ]),
  declined: (body) =>
    present(body, "cache_control") ||
    // `container: null` is still sent, so it declines too.
    present(body, "container") ||
    present(body, "mcp_servers") ||
    // Context-management edits ask the provider to compact: remote work a hold must not start.
    (present(body, "context_management") &&
      !(
        record(body.context_management) &&
        Array.isArray(body.context_management.edits) &&
        body.context_management.edits.length === 0
      )) ||
    items(body.tools).some((tool) => !record(tool) || (tool.type !== undefined && tool.type !== "custom")),
  lifetimes: (body) =>
    lifetimes([
      ...items(body.system).map((block) => (record(block) ? control(block.cache_control, "ephemeral") : undefined)),
      ...items(body.tools).map((tool) => (record(tool) ? control(tool.cache_control, "ephemeral") : undefined)),
      ...content(body).map((block) => (record(block) ? control(block.cache_control, "ephemeral") : undefined)),
    ]),
  ping: (body, text) =>
    Array.isArray(body.messages)
      ? { ...body, messages: [...body.messages, { role: "user", content: [{ type: "text", text }] }] }
      : undefined,
}

const BEDROCK_FIELDS = new Set([
  "top_k",
  "thinking",
  "output_config",
  "reasoning_effort",
  "reasoning",
  "reasoningConfig",
  "anthropic_beta",
])
const point = (block: unknown): Marker => (record(block) ? control(block.cachePoint, "default") : undefined)

const bedrock: Row = {
  allowed: new Set([
    "modelId",
    "messages",
    "system",
    "inferenceConfig",
    "toolConfig",
    "additionalModelRequestFields",
    "serviceTier",
    "guardrailConfig",
    "outputConfig",
    "requestMetadata",
  ]),
  declined: (body) => {
    const fields = body.additionalModelRequestFields
    if (fields !== undefined && !record(fields)) return true
    if (record(fields) && Object.keys(fields).some((key) => fields[key] !== undefined && !BEDROCK_FIELDS.has(key)))
      return true
    const tools = record(body.toolConfig) ? items(body.toolConfig.tools) : []
    return tools.some(
      (tool) =>
        !record(tool) ||
        Object.keys(tool).some((key) => tool[key] !== undefined && key !== "toolSpec" && key !== "cachePoint"),
    )
  },
  lifetimes: (body) =>
    lifetimes([
      ...items(body.system).map(point),
      ...(record(body.toolConfig) ? items(body.toolConfig.tools).map(point) : []),
      ...content(body).map(point),
    ]),
  // The encoder merges a trailing user turn; the ping does the same.
  ping: (body, text) => {
    if (!Array.isArray(body.messages)) return undefined
    const last = body.messages.at(-1)
    if (record(last) && last.role === "user" && Array.isArray(last.content))
      return { ...body, messages: [...body.messages.slice(0, -1), { ...last, content: [...last.content, { text }] }] }
    return { ...body, messages: [...body.messages, { role: "user", content: [{ text }] }] }
  },
}

const openrouter: Row = {
  allowed: new Set([
    "model",
    "messages",
    "tools",
    "tool_choice",
    "stream",
    "stream_options",
    "store",
    "prompt_cache_key",
    "prompt_cache_retention",
    "prompt_cache_options",
    "reasoning_effort",
    "verbosity",
    "service_tier",
    "parallel_tool_calls",
    "metadata",
    "safety_identifier",
    "tool_stream",
    "max_completion_tokens",
    "max_tokens",
    "temperature",
    "top_p",
    "frequency_penalty",
    "presence_penalty",
    "seed",
    "stop",
    "provider",
    "usage",
    "reasoning",
  ]),
  declined: (body) =>
    (present(body, "store") && body.store !== false) ||
    ["models", "plugins", "preset", "web_search_options"].some((key) => present(body, key)) ||
    (typeof body.model === "string" &&
      (body.model.includes("@preset/") || body.model.endsWith(":online") || body.model === "openrouter/auto")) ||
    items(body.tools).some((tool) => !record(tool) || tool.type !== "function"),
  lifetimes: (body) =>
    lifetimes([
      ...items(body.tools).map((tool) => (record(tool) ? control(tool.cache_control, "ephemeral") : undefined)),
      ...content(body).map((part) => (record(part) ? control(part.cache_control, "ephemeral") : undefined)),
    ]),
  ping: (body, text) =>
    Array.isArray(body.messages)
      ? { ...body, messages: [...body.messages, { role: "user", content: text }] }
      : undefined,
  // Without a required finish reason the parser can report a finish the wire never sent.
  model: (model) => model.compatibility?.requireFinishReason !== false,
}

export const rows: Readonly<Record<string, Row>> = {
  "anthropic-messages": anthropic,
  "bedrock-converse": bedrock,
  "openrouter-chat": openrouter,
}

/** Header names that carry credentials; a configured one makes a request not holdable. */
export const credentialHeaders: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "x-amz-security-token",
  "cf-aig-authorization",
  "cookie",
])

/** Query names that carry credentials. */
export const credentialQuery: ReadonlySet<string> = new Set([
  "key",
  "api_key",
  "apikey",
  "token",
  "access_token",
  "sig",
])

/** A URL a hold may keep and send to: parseable, with no user information and no credential-named query field. */
export const safeURL = (value: string) => {
  const url = URL.parse(value)
  if (!url || url.username !== "" || url.password !== "") return false
  return ![...url.searchParams.keys()].some((key) => credentialQuery.has(key.toLowerCase()))
}

/** Where a plugin's hooks sent one observed real request; written only by that request's tap. */
export interface Post {
  /** The post-hook URL's fingerprint, never the URL. */
  url?: string
  failed: boolean
}

/** Records the post-hook URL's fingerprint; an unsafe, missing or changing URL makes the observation not holdable. */
export const tap = (post: Post, url: string | undefined) => {
  if (post.failed) return
  const print = url === undefined || !safeURL(url) ? undefined : fingerprint(url)
  if (print === undefined || (post.url !== undefined && post.url !== print)) {
    post.failed = true
    post.url = undefined
    return
  }
  post.url = print
}
