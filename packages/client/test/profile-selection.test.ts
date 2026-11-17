import { expect, test } from "bun:test"
import { taskSelection } from "../src/profile-selection.js"

test("task metadata preserves the selected role and full launch model, including effort", () => {
  const model = { providerID: "openai", id: "gpt-6.1-sol", variant: "max" }
  expect(taskSelection({ agent: "partner", model, sessionID: "ses_child", description: "Review" })).toEqual({
    agent: "partner",
    model,
  })
})

test("old or partial task metadata has no fabricated selection", () => {
  for (const metadata of [
    undefined,
    null,
    {},
    { agent: "associate" },
    { model: { providerID: "anthropic", id: "opus-5-5" } },
  ])
    expect(taskSelection(metadata)).toBeUndefined()
})

test("malformed task models cannot become launch-selection facts", () => {
  expect(taskSelection({ agent: "associate", model: { providerID: 1, id: "opus-5-5" } })).toBeUndefined()
  expect(taskSelection({ agent: false, model: { providerID: "anthropic", id: "opus-5-5" } })).toBeUndefined()
  expect(
    taskSelection({ agent: "associate", model: { providerID: "anthropic", id: "opus-5-5", variant: 1 } }),
  ).toBeUndefined()
})
