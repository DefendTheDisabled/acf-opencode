import { expect, test } from "bun:test"
import { toolOutput } from "./assert"

test("only a terminal native success supplies metadata; refusal retains its native error text", () => {
  const metadata = { kind: "task", id: "msg_000000Fixture" }
  const content = [{ type: "text", text: "Fixture success" }]
  expect(toolOutput({ status: "completed", content, metadata })).toEqual({
    state: "completed",
    output: "Fixture success",
    metadata,
  })
  expect(toolOutput({ status: "error", error: { message: "Fixture refusal" }, content, metadata })).toEqual({
    state: "error",
    output: "Fixture refusal",
  })
  expect(() => toolOutput({ status: "running", content, metadata })).toThrow("did not complete")
  expect(() => toolOutput({ status: "error", error: { message: "" }, content })).toThrow("refusal text")
})
