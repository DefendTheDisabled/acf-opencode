import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"
import { takeDraft } from "../src/component/prompt/draft-stash"

const session = {
  id: "ses_context_managed",
  title: "Managed context",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}
const message = "/compact is disabled while a context-management plugin is active."
const compaction = {
  id: "msg_managed_compact",
  type: "compaction",
  status: "running",
  reason: "manual",
  summary: "",
  time: { created: 1 },
}
const rows = [{ id: "msg_user", type: "user", text: "Continue the work", time: { created: 0 } }]
const common = (url: URL) => {
  if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
  if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
  if ([`/api/session/${session.id}/inbox`, `/api/session/${session.id}/permission`].includes(url.pathname))
    return json({ data: [] })
  if (url.pathname.endsWith("/context/status"))
    return json({ data: { enrolled: true, owner: "icm", status: "active", mode: "managed" } })
}

for (const kind of ["context-managed", "compaction.failed"])
  test(`a running compaction becomes ${kind === "context-managed" ? "an information line" : "an ordinary error"} when its terminal event arrives`, async () => {
    await using setup = await createAppFixture({
      width: 112,
      height: 34,
      config: { animations: false, tabs: { enabled: false } },
      args: { sessionID: session.id },
      fetch: (url) =>
        common(url) ??
        (url.pathname.endsWith("/message") ? json({ data: [compaction, ...rows], cursor: {} }) : undefined),
    })
    await setup.waitForFrame((frame) => frame.includes("Compaction"))
    const text = kind === "context-managed" ? message : "The native summary failed"
    setup.events.emit({
      id: "evt_managed_failed",
      type: "session.compaction.failed",
      created: 2,
      durable: { aggregateID: session.id, seq: 1, version: 1 },
      data: { sessionID: session.id, reason: "manual", inputID: compaction.id, error: { type: kind, message: text } },
    })
    await setup.waitForFrame((frame) => frame.includes(text))
    const frame = setup.captureCharFrame()
    expect(frame.includes("✗")).toBe(kind !== "context-managed")
    if (kind === "context-managed") expect(frame).not.toContain("Compaction")
  }, 20_000)

test("typed /compact stays dispatchable for a managed owner and never becomes a model prompt", async () => {
  takeDraft(session.id)
  const requested = Promise.withResolvers<void>()
  const calls = { compact: 0, prompt: 0 }
  await using setup = await createAppFixture({
    width: 112,
    height: 34,
    config: { animations: false, tabs: { enabled: false } },
    args: { sessionID: session.id },
    fetch: (url, request) => {
      if (url.pathname === `/api/session/${session.id}/compact` && request.method === "POST") {
        calls.compact++
        requested.resolve()
        return json({
          data: {
            id: "msg_next_compact",
            sessionID: session.id,
            type: "compaction",
            payload: {},
            delivery: "steer",
            time: { created: 3 },
          },
        })
      }
      if (url.pathname.endsWith("/prompt") && request.method === "POST") calls.prompt++
      if (url.pathname.endsWith("/message")) return json({ data: rows, cursor: {} })
      return common(url)
    },
  })
  await setup.waitForFrame((frame) => frame.includes("Continue the work"))
  await setup.mockInput.typeText("/compact")
  await setup.waitForVisualIdle({ quietFrames: 3 })
  expect(setup.captureCharFrame()).toContain("Compact session")
  setup.mockInput.pressEnter()
  await requested.promise
  expect(calls).toEqual({ compact: 1, prompt: 0 })
}, 20_000)
