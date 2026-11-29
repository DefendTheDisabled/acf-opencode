import { expect, spyOn, test } from "bun:test"
import { createAppFixture } from "../../fixture/app"
import { tmpdir } from "../../fixture/fixture"
import { json } from "../../fixture/tui-client"

const root = "ses_attention_root"
const a = "ses_attention_a"
const b = "ses_attention_b"
const line = (frame: string, text: string) => frame.split("\n").find((value) => value.includes(text)) ?? ""

function attentionFixture(blocked?: "permission" | "form") {
  const replies = new Map<string, ReturnType<typeof Promise.withResolvers<Response>>>()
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
  return {
    replies,
    create: async () => {
      const state = await tmpdir()
      return createAppFixture({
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
          if (id && id !== "active") return json({ data: records.find((row) => row.id === id) })
          const ask = url.pathname.match(/^\/api\/session\/([^/]+)\/(permission|form)$/)
          if (ask && ask[1] !== root && ask[2] === blocked) {
            const reply = Promise.withResolvers<Response>()
            replies.set(ask[1]!, reply)
            return reply.promise
          }
          if (/^\/api\/session\/[^/]+\/(message|inbox|permission|form)$/.test(url.pathname))
            return json({ data: [], cursor: {} })
          return undefined
        },
      })
    },
  }
}

test("a real pending ask promotes a folded session, and the row stays latched after the reply", async () => {
  const fake = attentionFixture()
  await using app = await fake.create()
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
  await app.waitForFrame((frame) => !frame.includes("Sessions   User Activity   Shell"))
  app.mockInput.pressKey("F6")
  const reopened = await app.waitForFrame((frame) => frame.includes("2 inactive sessions"))
  expect(reopened).not.toContain("Attention 1")
})

for (const resource of ["permission", "form"] as const)
  test(`empty ${resource} replies do not rebuild the real settled tree; real attention still does`, async () => {
    const tree = await import("../../../src/routes/session/dialog-session-tree")
    const context = await import("../../../src/context/data")
    using builds = spyOn(tree, "foldTreeRows")
    using access = spyOn(context, "useData")
    const fake = attentionFixture(resource)
    await using app = await fake.create()
    try {
      await app.ready
      await app.waitForFrame((frame) => frame.includes("Attention root") && frame.includes("ctrl+p commands"))
      const data = access.mock.results.find((item) => item.type === "return")?.value
      expect(data).toBeDefined()
      if (!data) throw new Error("The real Data provider was not observed")
      app.mockInput.pressKey("F6")
      const other = resource === "permission" ? "form" : "permission"
      await app.waitForFrame((frame) => frame.includes("2 inactive sessions") && fake.replies.size === 2)
      // ACF: an empty reply over nothing is not stored, so a read's end shows as its in-flight sync settling, not as a
      // stored empty list. Each call here joins the view's read of that session; it starts none.
      await Promise.all([a, b].map((id) => data.session[other].sync(id)))
      // Positive calibration: this observer must see the production component's actual fold calls, never just zero.
      expect(builds.mock.calls.length).toBeGreaterThan(0)
      const before = builds.mock.calls.length
      for (const reply of fake.replies.values()) reply.resolve(json({ data: [] }))
      await Promise.all([a, b].map((id) => data.session[resource].sync(id)))
      await app.renderOnce()
      expect(builds.mock.calls.length).toBe(before)
      app.events.emit({
        id: `evt_empty_${resource}_positive`,
        created: 10,
        type: "permission.asked",
        data: { id: "per_positive", sessionID: a, action: "shell", resources: ["git status"] },
      } as never)
      await app.waitForFrame((frame) => line(frame, "Attention 1").includes("!"))
      expect(builds.mock.calls.length).toBeGreaterThan(before)
    } finally {
      for (const reply of fake.replies.values()) reply.resolve(json({ data: [] }))
    }
  })

// Associate-Opus's probe A: membership stays {a} while its permission is replaced by a question.
test("a permission replaced by a question on the same session repaints the marker without losing promotion", async () => {
  const fake = attentionFixture()
  await using app = await fake.create()
  await app.ready
  await app.waitForFrame((frame) => frame.includes("Attention root") && frame.includes("ctrl+p commands"))
  app.mockInput.pressKey("F6")
  await app.waitForFrame((frame) => frame.includes("2 inactive sessions"))
  app.events.emit({
    id: "evt_attention_ask",
    created: 5,
    type: "permission.asked",
    data: { id: "per_attention", sessionID: a, action: "shell", resources: ["git status"] },
  } as never)
  const asked = await app.waitForFrame((frame) => line(frame, "Attention 1").includes("!"))
  expect(line(asked, "Attention 1")).not.toContain("?")
  app.events.emit({
    id: "evt_attention_form",
    created: 6,
    type: "form.created",
    location: { directory: "/tmp/opencode" },
    data: { form: { id: "frm_attention", sessionID: a, title: "Input requested", fields: [] } },
  } as never)
  app.events.emit({
    id: "evt_attention_reply",
    created: 7,
    type: "permission.replied",
    data: { sessionID: a, requestID: "per_attention", reply: "once" },
  } as never)
  const swapped = await app.waitForFrame((frame) => line(frame, "Attention 1").includes("?"))
  expect(line(swapped, "Attention 1")).not.toContain("!")
  expect(swapped).not.toContain("2 inactive sessions")
})
