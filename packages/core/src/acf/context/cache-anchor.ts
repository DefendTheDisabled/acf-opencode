import type { Message } from "@opencode/ai/effect"
import { AnthropicMessages } from "@opencode/ai/protocols"
import type { StreamOptions } from "@opencode/ai/route"
import type { Sources } from "@opencode/plugin/effect/acf-context"

export type CacheAnchorKey = NonNullable<StreamOptions["cacheAnchor"]>

/** Resolve on the exact array `project` saw, before tool-history normalization can change its positions. */
export const resolveCacheAnchor = (
  declaration: unknown,
  messages: readonly Message[],
  sources: Sources,
): CacheAnchorKey | undefined => {
  if (
    typeof declaration !== "object" ||
    declaration === null ||
    Array.isArray(declaration) ||
    !("row" in declaration) ||
    typeof declaration.row !== "string"
  )
    return
  const row = declaration.row
  const candidate = messages.findLastIndex((message) => sources.get(message)?.row === row)
  if (candidate < 0) return
  const cutoff = messages.findIndex((message) => message.requestOnly === true)
  if (cutoff >= 0 && candidate >= cutoff) return

  for (let i = candidate; i >= 0; i--) {
    const message = messages[i]!
    const part = message.content.findLast(
      (part) =>
        AnthropicMessages.emits(part, message.role) && (part.type !== "tool-result" || part.providerExecuted !== true),
    )
    if (!part) continue
    if (part.type === "tool-result") return { toolResult: part.id }
    if (message.id !== undefined) return { message: message.id }
  }
}
