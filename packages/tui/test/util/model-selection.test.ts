import { expect, test } from "bun:test"
import { ModelSelection } from "../../src/util/model-selection"

const intent = { sessionID: "ses_1", agent: "build", providerID: "anthropic", modelID: "opus-5-5" }

test("attaches the selection only to a prompt of the same session, agent and model", () => {
  expect(ModelSelection.metadataFor(intent, intent)).toEqual({
    content_filter_selection: { providerID: "anthropic", modelID: "opus-5-5" },
  })
  expect(ModelSelection.metadataFor(undefined, intent)).toBeUndefined()
  expect(ModelSelection.metadataFor(intent, { ...intent, sessionID: "ses_2" })).toBeUndefined()
  expect(ModelSelection.metadataFor(intent, { ...intent, agent: "plan" })).toBeUndefined()
  expect(ModelSelection.metadataFor(intent, { ...intent, modelID: "opus-5" })).toBeUndefined()
  expect(ModelSelection.metadataFor(intent, { ...intent, providerID: "other" })).toBeUndefined()
})

test("an intent stays current only in its session and agent", () => {
  expect(ModelSelection.stillCurrent(intent, { sessionID: "ses_1", agent: "build" })).toBe(true)
  expect(ModelSelection.stillCurrent(intent, { sessionID: undefined, agent: "build" })).toBe(false)
  expect(ModelSelection.stillCurrent(intent, { sessionID: "ses_1", agent: "plan" })).toBe(false)
})
