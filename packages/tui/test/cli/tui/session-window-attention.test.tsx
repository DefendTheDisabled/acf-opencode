import { expect, test } from "bun:test"
import { createAppFixture } from "../../fixture/app"
import { tmpdir } from "../../fixture/fixture"
import { json } from "../../fixture/tui-client"

test("a real pending ask promotes a folded session, and the row stays latched after the reply", async () => {
  const root = "ses_attention_root"
  const a = "ses_attention_a"
  const b = "ses_attention_b"
  const records = [root, a, b].map((id, index) => ({
    id,
    ...(index ? { parentID: root, agent: "general" } : {}),
    title: index ? `Attention ${index}` : "Attention root",
    projectID: "proj_test",
    location: { directory: "/tmp/opencode" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: index + 1, updated: index + 1 },
  }))
  await using state = await tmpdir()
  await using app = await createAppFixture({
    width: 120,
    height: 40,
    state: state.path,
    config: { animations: false, keybinds: { "session.tree": "f6" } },
    args: { sessionID: root },
    fetch: (url) => {
      if (url.pathname === "/api/session") {
        const parent = url.searchParams.get("parentID")
        return json({
          data: records.filter((row) => (row.parentID ?? null) === (parent === "null" ? null : parent)),
          cursor: {},
        })
      }
      const id = url.pathname.match(/^\/api\/session\/([^/]+)$/)?.[1]
      if (id) return json({ data: records.find((row) => row.id === id) })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission|form)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      return undefined
    },
  })
  await app.ready
  await app.waitForFrame((frame) => frame.includes("Attention root") && frame.includes("ctrl+p commands"))
  app.mockInput.pressKey("F6")
  const folded = await app.waitForFrame((frame) => frame.includes("2 inactive sessions"))
  expect(folded).not.toContain("Attention 1")
  expect(folded).not.toContain("Attention 2")
  app.events.emit({
    id: "evt_attention_ask",
    created: 5,
    type: "permission.asked",
    data: { id: "per_attention", sessionID: a, action: "shell", resources: ["git status"] },
  } as never)
  const promoted = await app.waitForFrame((frame) => frame.includes("Attention 1") && frame.includes("Attention 2"))
  expect(promoted).not.toContain("2 inactive sessions")
  app.events.emit({
    id: "evt_attention_reply",
    created: 6,
    type: "permission.replied",
    data: { sessionID: a, requestID: "per_attention", reply: "once" },
  } as never)
  const latched = await app.waitForFrame((frame) => frame.includes("Attention 1") && frame.includes("Attention 2"))
  expect(latched).not.toContain("2 inactive sessions")
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Sessions   Shell"))
  app.mockInput.pressKey("F6")
  const reopened = await app.waitForFrame((frame) => frame.includes("2 inactive sessions"))
  expect(reopened).not.toContain("Attention 1")
})
