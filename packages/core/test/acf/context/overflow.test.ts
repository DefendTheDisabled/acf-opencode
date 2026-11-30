import { expect, test } from "bun:test"
import { AIError } from "@opencode/ai/effect"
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

test("XR-2 the attested Anthropic maximum wins over catalog and unknown windows", () => {
  // Actual terminal error from a real session on 2026-01-19T22:05:18.060Z (System Error Message).
  // Independent existing v1 fixture: packages/opencode/test/session/message-v2.test.ts:1902,
  // upstream 99ea1351ce701e9b186ab9f76e84a7848869a829 (#12777), uses 213462 / 200000.
  const message = "prompt is too long: 202279 tokens > 200000 maximum"
  const error = failure(message)
  for (const window of [1000000, 0, Number.NaN, Number.POSITIVE_INFINITY])
    expect(ContextOverflow.counts(error, window)).toEqual({ input: 202279, limit: 200000, unit: "tokens" })
  expect(ContextOverflow.counts(failure("prompt is too long: 202279 tokens > 0 maximum"), 1000000)).toBeUndefined()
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

// ACF: v2.4.3. Upstream #60812 removed the provider-error stream event; a provider error is an AIError failure, so
// a record shaped like the old event is no longer an overflow carrier.
test("only an AIError carries an overflow; the retired provider-event shape gives no counts", () => {
  const retired = { type: "provider-error", message: fixtures[0][0], classification: "context-overflow" }
  expect(ContextOverflow.counts(retired, 1)).toBeUndefined()
  expect(ContextOverflow.counts(failure(fixtures[0][0]), 1)).toEqual({ input: 600010, limit: 131071, unit: "tokens" })
})
