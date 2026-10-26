import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { OpenCode, type SessionMessageInfo } from "@opencode/client/promise"
import { V1History } from "../../../core/test/fixture/v1-history"
import { createSession, resolveCurrentSession, sessionHistory } from "../../src/mini/session.shared"

afterEach(() => {
  mock.restore()
})

// The importer's own rows, in the shape the server returns them. The cast is typing only; no field is rewritten.
const rows = () =>
  V1History.clients().messages.map((row) => ({
    id: row.id,
    type: row.type,
    ...row.data,
  })) as unknown as SessionMessageInfo[]

test("Mini recalls only typed prompts from an imported session at boot", async () => {
  const client = OpenCode.make({ baseUrl: "https://opencode.test" })
  spyOn(client.message, "list").mockImplementation(() => Promise.resolve({ data: rows().toReversed(), cursor: {} }))
  spyOn(client.session, "get").mockImplementation(() =>
    Promise.resolve({
      id: "ses_1",
      title: "Imported v1 history",
      projectID: "proj_1",
      location: { directory: "/tmp" },
      time: { created: 1, updated: 1 },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }),
  )

  const session = await resolveCurrentSession(client, "ses_1")

  expect(session.first).toBe(false)
  expect(session.turns.map((turn) => turn.prompt.text)).toEqual(["A real typed prompt"])
  expect(sessionHistory(session).map((prompt) => prompt.text)).toEqual(["A real typed prompt"])
})

test("an imported session with no typed prompt is not first and recalls nothing", () => {
  // The command row and the closure record are the only history: both are synthetic, never human input.
  const session = createSession(rows().filter((row) => row.type === "synthetic"))

  expect(session.first).toBe(false)
  expect(session.turns).toEqual([])
  expect(sessionHistory(session)).toEqual([])
})
