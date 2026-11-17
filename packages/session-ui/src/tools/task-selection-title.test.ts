import { expect, test } from "bun:test"
import { taskSelectionTitle } from "./task-selection"

// Row 4 stage 3a (a6fee87a §6.3): the web Task card's title. Core adds the launch selection only with role profiles on.
const opus = { providerID: "anthropic", id: "opus-5-5", variant: "xhigh" }

test("a complete launch selection titles the card `agent:model`, the model's short ID kept as written", () => {
  expect(taskSelectionTitle({ sessionID: "ses_child", agent: "associate", model: opus })).toBe("associate:opus-5-5")
})

test("old, partial or malformed metadata gives no title, so the card keeps its native agent name", () => {
  for (const metadata of [
    undefined,
    {},
    { sessionID: "ses_child" },
    { agent: "associate" },
    { model: opus },
    { agent: "associate", model: { providerID: 1, id: "opus-5-5" } },
    { agent: 7, model: opus },
  ])
    expect(taskSelectionTitle(metadata)).toBeUndefined()
})
