import { expect, test } from "bun:test"
import { type Intent, matchIntent, modelConfig, streamResponse } from "./model"

const body = {
  model: "scripted",
  stream: true,
  messages: [{ role: "user", content: [{ type: "text", text: "FixtureCurrent" }] }],
  tools: [
    { type: "function", function: { name: "interlink", parameters: { properties: { service: { type: "string" } } } } },
  ],
}
const task: Intent = {
  label: "FixtureTask",
  cue: { role: "user", text: "FixtureCurrent" },
  reply: { tool: "interlink", args: { kind: "message" } },
  expectRemoteField: true,
}

test("old cue, wrong tool or absent remote field cannot select the send response", () => {
  expect(matchIntent(body, task)).toEqual({ remoteField: true })
  expect(() =>
    matchIntent({ ...body, messages: [...body.messages, { role: "user", content: "FixtureLater" }] }, task),
  ).toThrow("Latest native input")
  expect(() => matchIntent({ ...body, tools: [] }, task)).toThrow("not offered")
  expect(() => matchIntent(body, { ...task, expectRemoteField: false })).toThrow("remote service field")
})

test("tool follow-up accepts the latest matching tool call, not a lookalike result", () => {
  const finish: Intent = {
    label: "FixtureFinish",
    cue: { role: "tool", after: "FixtureTask" },
    reply: { text: "Fixture end" },
  }
  const reply = {
    ...body,
    messages: [...body.messages, { role: "tool", tool_call_id: "FixtureCall7", content: "Fixture success" }],
  }
  expect(matchIntent(reply, finish, 7).remoteField).toBe(true)
  expect(() => matchIntent(reply, finish, 6)).toThrow("Latest native input")
  expect(() =>
    matchIntent({ ...reply, messages: [...reply.messages, { role: "user", content: "FixtureNew" }] }, finish, 7),
  ).toThrow()
})

test("stream has arguments before finish and usage before DONE, with a separate text path", async () => {
  const result = await streamResponse(
    { tool: "interlink", args: { kind: "task", prompt: "Fixture payload" } },
    7,
  ).text()
  const events = result
    .split("\n\n")
    .filter(Boolean)
    .map((line) => line.slice("data: ".length))
  expect(events).toHaveLength(5)
  expect(events[0]).toContain('"id":"FixtureCall7"')
  expect(events[1]).toContain("Fixture payload")
  expect(events[2]).toContain('"finish_reason":"tool_calls"')
  expect(events[3]).toContain('"total_tokens":11')
  expect(events[4]).toBe("[DONE]")
  expect(await streamResponse({ text: "Fixture only" }, 8).text()).not.toContain("tool_calls")
})

test("model config uses built-in provider at the one explicit loopback route", () => {
  const config = modelConfig("http://127.0.0.1:17551", "b", "FixtureSyntheticKey", true)
  expect(config.providers.fixture.package).toBe("@opencode/ai/providers/openai-compatible")
  expect(config.providers.fixture.settings.baseURL).toBe("http://127.0.0.1:17551/b/v1")
  for (const address of ["http://0.0.0.0:17551", "http://localhost:17551", "http://127.0.0.1:17551/Fixture"])
    expect(() => modelConfig(address, "a", "FixtureSyntheticKey", true)).toThrow("explicit loopback")
})
