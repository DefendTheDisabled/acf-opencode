export * as ContextOverflow from "./overflow.js"

import { AIError, isContextOverflowFailure } from "@opencode/ai/effect"

// Each grammar comes from packages/ai/test/provider-error.test.ts:11-19.
// The comma-bearing grammar is that file's literal Prompt-has fixture, not a new overflow classifier.
const pairs = [
  /requested input length (?<input>\d+) exceeds maximum input length (?<limit>\d+)/i,
  /input length \((?<input>\d+)\) exceeds model's maximum context length \((?<limit>\d+)\)/i,
  /input length (?<input>\d+) exceeds the maximum allowed input length of (?<limit>\d+) tokens/i,
  /the input \((?<input>\d+) tokens\) is longer than the model's context length \((?<limit>\d+) tokens\)/i,
  /prompt has (?<input>\d{1,3}(?:,\d{3})+|\d+) tokens?, but the configured context size is (?<limit>\d{1,3}(?:,\d{3})+|\d+) tokens?/i,
  /`inputs` tokens \+ `max_new_tokens` must be <= (?<limit>\d+)\. Given: (?<input>\d+) `inputs` tokens/i,
]
const number = (text: string | undefined) => {
  if (text === undefined) return
  const value = Number(text.replaceAll(",", ""))
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/** Facts only. The owner converts its projection and decides every late target/margin. */
export const counts = (
  rejected: unknown,
  window: number,
): { readonly input: number; readonly limit: number; readonly unit: "tokens" } | undefined => {
  // v2.4.3: a provider error reaches the runner as an AIError failure; upstream #60812 removed the provider-error
  // stream event, which this also accepted.
  if (!(rejected instanceof AIError) || !isContextOverflowFailure(rejected)) return
  const message = rejected.reason.message
  for (const pattern of pairs) {
    const match = pattern.exec(message)
    if (!match) continue
    const input = number(match.groups?.input)
    const limit = number(match.groups?.limit)
    return input !== undefined && limit !== undefined ? { input, limit, unit: "tokens" } : undefined
  }
  // The short upstream fixture states input only; the attested long form states the enforced maximum.
  // See core/test/acf/context/overflow.test.ts for the retained error report and v1 fixture citations.
  const match = /prompt is too long: (?<input>\d+) tokens\b(?:\s*>\s*(?<limit>\d+)\s*maximum\b)?/i.exec(message)
  const input = number(match?.groups?.input)
  const limit =
    match?.groups?.limit !== undefined
      ? number(match.groups.limit)
      : Number.isFinite(window) && window > 0
        ? window
        : undefined
  return input !== undefined && limit !== undefined ? { input, limit, unit: "tokens" } : undefined
}
