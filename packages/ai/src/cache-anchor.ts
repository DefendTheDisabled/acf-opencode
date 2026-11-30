import { DEFAULT_BASE_URL, emits } from "./protocols/anthropic-marker.js"
import {
  AssistantMessage,
  SystemMessage,
  ToolMessage,
  UserMessage,
  type ContentPart,
  type LLMRequest,
  type Message,
} from "./schema/messages.js"
import type { CacheHint } from "./schema/options.js"

/** ACF: CP-ocp-126. A compile-local key survives tool-history normalization; an array offset would not. */
export type CacheAnchorKey = { readonly message: NonNullable<Message["id"]> } | { readonly toolResult: string }

interface Position {
  readonly message: number
  readonly part: number
}

const endpoint = (messages: readonly Message[], key: CacheAnchorKey): Position | undefined => {
  let found: Position | undefined
  for (const [index, message] of messages.entries()) {
    if ("message" in key) {
      if ((message.role !== "user" && message.role !== "assistant") || message.id !== key.message) continue
      if (found) return
      found = { message: index, part: message.content.findLastIndex((part) => emits(part, message.role)) }
      continue
    }
    if (message.role !== "tool") continue
    for (const [position, part] of message.content.entries()) {
      if (!emits(part, "tool") || part.providerExecuted === true || part.id !== key.toolResult) continue
      if (found) return
      found = { message: index, part: position }
    }
  }
  return found
}

const marked = (part: ContentPart) => "cache" in part && part.cache !== undefined

/** Move one slot in the completed AUTO layout. The caller has ruled out manual hints, so a conversation mark here is
 * AUTO's actual tail, not just the last message. These arrays are the only differences from that ordinary layout. */
export const moveCacheAnchor = (
  request: LLMRequest,
  system: LLMRequest["system"],
  messages: LLMRequest["messages"],
  key: CacheAnchorKey,
) => {
  const route = request.model.route
  if (
    route.id !== "anthropic-messages" ||
    request.model.provider !== "anthropic" ||
    route.endpoint.baseURL?.replace(/\/+$/, "") !== DEFAULT_BASE_URL ||
    request.model.compatibility?.cacheFormat !== undefined ||
    (request.http?.body && Object.keys(request.http.body).length > 0)
  )
    return

  const donor = system[0]
  const last = system.at(-1)
  if (
    system.length < 2 ||
    !donor?.cache ||
    !last?.cache ||
    !emits(donor, "system-prompt") ||
    !emits(last, "system-prompt")
  )
    return

  const tailIndex = messages.findLastIndex((message) => message.content.some(marked))
  const tail = messages[tailIndex]
  if (!tail) return
  const tailPartIndex = tail.content.findLastIndex(marked)
  const tailPart = tail.content[tailPartIndex]
  if (!tailPart || !emits(tailPart, tail.role)) return

  const position = endpoint(messages, key)
  if (!position || position.message > tailIndex || (position.message === tailIndex && position.part >= tailPartIndex))
    return
  const target = messages[position.message]!
  const part = target.content[position.part]
  if (!part || !emits(part, target.role) || part.cache !== undefined) return

  const result = messages.slice()
  result[position.message] = cachedAt(target, position.part, donor.cache)
  return { system: [{ ...donor, cache: undefined }, ...system.slice(1)], messages: result }
}

// v2.4.3 splits Message by role; rebuild the target's own class, as `cache-policy.ts` `cachePartAt` does.
const cachedAt = (message: Message, index: number, cache: CacheHint): Message => {
  const at = <Part extends ContentPart>(content: ReadonlyArray<Part>) =>
    content.map((part, i) => (i === index ? { ...part, cache } : part))
  switch (message.role) {
    case "system":
      return new SystemMessage({ ...message, content: at(message.content) })
    case "user":
      return new UserMessage({ ...message, content: at(message.content) })
    case "assistant":
      return new AssistantMessage({ ...message, content: at(message.content) })
    case "tool":
      return new ToolMessage({ ...message, content: at(message.content) })
  }
}
