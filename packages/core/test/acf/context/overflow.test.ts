import { expect, test } from "bun:test"
import { AIError, ProviderErrorEvent } from "@opencode/ai/effect"
import { classifyProviderFailure } from "../../../../ai/src/provider-error"
import { ContextOverflow } from "@opencode/core/acf/context/overflow"

const failure = (message: string) => new AIError({ reason: classifyProviderFailure({ message, status: 400 }) })
// Exact upstream fixtures: packages/ai/test/provider-error.test.ts:11-19.
const fixtures = [
  ["Requested input length 600010 exceeds maximum input length 131071", 600010, 131071],
  ["Input length (265330) exceeds model's maximum context length (262144).", 265330, 262144],
  ["Input length 131393 exceeds the maximum allowed input length of 131040 tokens.", 131393, 131040],
  ["The input (516368 tokens) is longer than the model's context length (262144 tokens).", 516368, 262144],
  ["Prompt has 5,958,968 tokens, but the configured context size is 256,000 tokens", 5958968, 256000],
  [
    "Input validation error: `inputs` tokens + `max_new_tokens` must be <= 131073. Given: 600035 `inputs` tokens and 16 `max_new_tokens`",
    600035,
    131073,
  ],
] as const

for (const [message, input, limit] of fixtures)
  test(`parse classified upstream overflow counts: ${message}`, () => {
    expect(ContextOverflow.counts(failure(message), 999999)).toEqual({ input, limit, unit: "tokens" })
  })

test("upstream Anthropic input-only count uses only a known effective input window", () => {
  // packages/ai/test/provider/anthropic-messages.test.ts:2170,2179.
  const error = failure("invalid_request_error: prompt is too long: 210000 tokens")
  expect(ContextOverflow.counts(error, 200000)).toEqual({ input: 210000, limit: 200000, unit: "tokens" })
  for (const window of [0, Number.POSITIVE_INFINITY, Number.NaN])
    expect(ContextOverflow.counts(error, window)).toBeUndefined()
})

test("a limit-only fixture, malformed comma groups and a non-overflow failure give no counts", () => {
  expect(
    ContextOverflow.counts(
      failure("Requested token count exceeds the model's maximum context length of 131072 tokens."),
      200000,
    ),
  ).toBeUndefined()
  expect(
    ContextOverflow.counts(
      failure("Prompt has 5,95,968 tokens, but the configured context size is 256,000 tokens"),
      200000,
    ),
  ).toBeUndefined()
  expect(ContextOverflow.counts(failure("Rate limit exceeded, please retry after 30 seconds."), 200000)).toBeUndefined()
  expect(ContextOverflow.counts(new Error(fixtures[0][0]), 200000)).toBeUndefined()
})

test("the provider-event path uses the same classifier and facts parser", () => {
  const event = ProviderErrorEvent.make({ message: fixtures[0][0], classification: "context-overflow" })
  expect(ContextOverflow.counts(event, 1)).toEqual({ input: 600010, limit: 131071, unit: "tokens" })
})
