import { expect, test } from "bun:test"
import { OpenCode, type SessionInfo, type SessionMessageInfo } from "@opencode/client"
import { InputRenderable } from "@opentui/core"
import { setSpeed, speedLabel } from "../../src/feature-plugins/acf/speed"
import { createAppFixture } from "../fixture/app"
import { directory, json, type FetchHandler } from "../fixture/tui-client"

const location = { directory, project: { id: "project", directory, canonical: directory } }
const selected = { providerID: "openai", id: "gpt-6.1-sol", variant: "max" }
const info = (id: string, metadata: SessionInfo["metadata"] = {}): SessionInfo => ({
  id,
  title: id,
  location: { directory },
  projectID: "project",
  model: selected,
  agent: "build",
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  metadata,
  time: { created: 0, updated: 0 },
})
function fixture(fast = true, running = false) {
  const sessions = [
    info("ses_speed_root", { other: { kept: true }, ...(fast ? { acf_speed: "fast" } : {}) }),
    { ...info("ses_speed_child", { acf_speed: "stale" }), parentID: "ses_speed_root" },
  ]
  const writes: string[] = []
  const interrupted: string[] = []
  const messages: SessionMessageInfo[] = []
  const fetch: FetchHandler = async (url, request) => {
    if (url.pathname === "/api/session") return json({ data: sessions, cursor: {} })
    if (url.pathname === "/api/session/active")
      return json({ data: running ? { ses_speed_child: { type: "running" } } : {} })
    if (url.pathname === "/api/agent")
      return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
    if (url.pathname === "/api/provider") return json({ location, data: [{ id: "openai", name: "OpenAI" }] })
    if (url.pathname === "/api/model")
      return json({
        location,
        data: [
          {
            ...selected,
            modelID: selected.id,
            name: "GPT-6.1 Sol",
            variants: [{ id: "max" }],
            limit: { context: 628000, input: 500000, output: 128000 },
          },
          {
            providerID: "anthropic",
            id: "claude-opus-5-5",
            modelID: "claude-opus-5-5",
            name: "Fixture Claude",
            variants: [{ id: "max" }],
            limit: { context: 628000, input: 628000, output: 128000 },
          },
        ],
      })
    const id = url.pathname.split("/")[3]
    if (/^\/api\/session\/[^/]+\/interrupt$/.test(url.pathname) && request.method === "POST") {
      interrupted.push(id!)
      return json({ interrupted: true })
    }
    if (/^\/api\/session\/[^/]+\/message$/.test(url.pathname)) return json({ data: messages.toReversed(), cursor: {} })
    if (/^\/api\/session\/[^/]+\/(inbox|permission)$/.test(url.pathname)) return json({ data: [] })
    if (/^\/api\/session\/[^/]+$/.test(url.pathname)) {
      const session = sessions.find((item) => item.id === id)
      if (!session) return json({ message: "missing" }, { status: 404 })
      if (request.method === "PATCH") {
        session.metadata = (await request.json()).metadata
        writes.push(id!)
        return new Response(null, { status: 204 })
      }
      return json({ data: session })
    }
  }
  return { sessions, writes, messages, interrupted, fetch }
}

test("two clients use root read-modify-write/read-back, preserve metadata, and idempotent forms", async () => {
  const state = fixture(false)
  state.sessions.push({ ...info("ses_speed_deep"), parentID: "ses_speed_child" })
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => (await state.fetch(new URL(request.url), request)) ?? new Response(null, { status: 404 }),
  })
  try {
    const a = OpenCode.make({ baseUrl: server.url.toString() })
    const b = OpenCode.make({ baseUrl: server.url.toString() })
    for (const [client, command, fast] of [
      [a, "on", true],
      [b, "on", true],
      [a, "off", false],
      [b, "off", false],
      [a, "", true],
      [b, "toggle", false],
    ] as const) {
      expect(await setSpeed(client, "ses_speed_deep", command)).toEqual({ sessionID: "ses_speed_root", fast })
      expect(state.sessions[0]?.metadata).toEqual({ other: { kept: true }, ...(fast ? { acf_speed: "fast" } : {}) })
      expect(state.sessions[1]?.metadata?.acf_speed).toBe("stale")
    }
    const count = state.writes.length
    await expect(setSpeed(a, "ses_speed_child", "turbo")).rejects.toThrow("Use /fast")
    expect(state.writes.length).toBe(count)
    expect(state.writes).toEqual(Array(6).fill("ses_speed_root"))
  } finally {
    await server.stop(true)
  }
})

test("a successful write without a matching read-back is not reported as success", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) =>
      request.method === "PATCH" ? new Response(null, { status: 204 }) : json({ data: info("ses_no_change") }),
  })
  try {
    await expect(setSpeed(OpenCode.make({ baseUrl: server.url.toString() }), "ses_no_change", "on")).rejects.toThrow(
      "did not confirm",
    )
  } finally {
    await server.stop(true)
  }
})

test("labels use stored served tier, not the requested one, and current provider/model/config", () => {
  const row: SessionMessageInfo = {
    type: "assistant",
    id: "msg_served",
    agent: "build",
    model: selected,
    time: { created: 1, completed: 2 },
    finish: "stop",
    native: { serviceTier: "default" },
    content: [],
  }
  const input = { fast: true, model: selected, messages: [row] }
  expect(speedLabel(input)).toBe("FAST (last served: default)")
  expect(speedLabel({ ...input, messages: [{ ...row, native: { serviceTier: "priority" } }] })).toBe("FAST")
  expect(speedLabel({ ...input, messages: [{ ...row, native: undefined }] })).toBe("FAST")
  expect(speedLabel({ ...input, model: { ...selected, providerID: "anthropic" } })).toBe("FAST (not for this model)")
  expect(speedLabel({ ...input, models: [] })).toBe("FAST (not for this model)")
  expect(speedLabel({ ...input, fast: false })).toBeUndefined()
  const pending = { ...row, id: "msg_pending", time: { created: 3 }, finish: undefined, native: undefined }
  expect(speedLabel({ ...input, messages: [row, pending] })).toBe("FAST (last served: default)")
  const streamed = { ...pending, time: { created: 3, streamed: 4 } }
  expect(speedLabel({ ...input, messages: [row, streamed] })).toBe("FAST (last served: default)")
  expect(speedLabel({ ...input, messages: [row, { ...streamed, time: { ...streamed.time, completed: 5 } }] })).toBe(
    "FAST",
  )
  expect(
    speedLabel({
      ...input,
      messages: [row, { ...row, model: { ...selected, providerID: "anthropic" }, native: { serviceTier: "flex" } }],
    }),
  ).toBe("FAST (last served: default)")
  expect(
    speedLabel({
      ...input,
      messages: [row, { ...row, model: { ...selected, id: "small" }, native: { serviceTier: "flex" } }],
    }),
  ).toBe("FAST (last served: default)")
})

test.each([44, 60, 68, 120])(
  "running Claude child keeps Fast bounded and preserves controls at %s×40",
  async (width) => {
    const state = fixture(true, true)
    const child = state.sessions[1]!
    child.agent = "partner-opus"
    child.model = { ...selected, providerID: "anthropic", id: "claude-opus-5-5" }
    child.cost = 1.25
    state.messages.push({
      type: "assistant",
      id: "msg_usage",
      agent: child.agent,
      model: child.model!,
      finish: "stop",
      time: { created: 1, completed: 2 },
      cost: 1.25,
      tokens: { input: 214000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      content: [{ type: "text", text: "Fixture response with usage" }],
    })
    await using setup = await createAppFixture({
      width,
      height: 40,
      args: { sessionID: child.id },
      config: { animations: false, session: { subagents: "tree" } },
      fetch: state.fetch,
    })
    await setup.ready
    const frame = await setup.waitForFrame((value) => value.includes("FAST") && value.includes("214.0K"))
    expect(frame.split("\n").find((line) => line.includes("FAST"))).toContain("ses_…ed_child")
    expect(setup.renderer.currentFocusedEditor).not.toBeInstanceOf(InputRenderable)
    if (width === 44) return // At this width the unmodified navigation fitter already drops Interrupt.
    expect(frame).toContain("Interrupt")
    const lines = frame.split("\n")
    const row = lines.findIndex((line) => line.includes("Interrupt"))
    await setup.mockMouse.click(lines[row]!.indexOf("Interrupt") + 1, row)
    await setup.waitFor(() => state.interrupted.length === 1, { maxPasses: 120 })
    expect(state.interrupted).toEqual([child.id])
    expect(setup.renderer.currentFocusedEditor).not.toBeInstanceOf(InputRenderable)
    if (width !== 120) return
    setup.mockInput.pressKey("p", { ctrl: true })
    await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof InputRenderable)
    await setup.mockInput.typeText("Fast for this conversation")
    await setup.waitForFrame((value) => value.includes("Fast for this conversation"))
    setup.mockInput.pressEnter()
    await setup.waitForFrame((value) => value.includes("Fast off for this"))
    expect(state.sessions[0]?.metadata?.acf_speed).toBeUndefined()
  },
)

test.each([120, 44])("Fast root footer and subagent header at %s×40; no child prompt/footer", async (width) => {
  for (const child of [false, true]) {
    const state = fixture()
    await using setup = await createAppFixture({
      width,
      height: 40,
      args: { sessionID: state.sessions[child ? 1 : 0]!.id },
      config: { animations: false, session: { subagents: "tree" } },
      fetch: state.fetch,
    })
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("FAST"))
    const lines = setup.captureCharFrame().split("\n")
    const row = lines.findIndex((line) => line.includes("FAST"))
    expect(child ? row < 8 : row > 25).toBe(true)
    expect(lines.filter((line) => line.includes("FAST"))).toHaveLength(1)
    if (child) expect(setup.renderer.currentFocusedEditor).not.toBeInstanceOf(InputRenderable)
    if (child) continue
    await setup.mockInput.typeText("/fast off")
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("Fast off for this"))
    expect(state.sessions[0]?.metadata?.acf_speed).toBeUndefined()
    setup.mockInput.pressKey("p", { ctrl: true })
    await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof InputRenderable)
    await setup.mockInput.typeText("Fast for this conversation")
    await setup.waitForFrame((frame) => frame.includes("Fast for this conversation"))
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("Fast on for this"))
    expect(state.sessions[0]?.metadata?.acf_speed).toBe("fast")
  }
})

test("a second TUI follows another client's root metadata event immediately", async () => {
  const state = fixture(false)
  await using setup = await createAppFixture({
    width: 120,
    height: 40,
    args: { sessionID: "ses_speed_child" },
    config: { animations: false, session: { subagents: "tree" } },
    fetch: state.fetch,
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("ses_speed"))
  expect(setup.captureCharFrame()).not.toContain("FAST")
  for (const fast of [true, false]) {
    const metadata = { other: { kept: true }, ...(fast ? { acf_speed: "fast" } : {}) }
    state.sessions[0]!.metadata = metadata
    setup.events.emit({
      id: "evt_speed",
      type: "session.metadata.updated",
      created: 1,
      durable: { aggregateID: "ses_speed_root", seq: fast ? 1 : 2, version: 1 },
      data: { sessionID: "ses_speed_root", metadata },
    })
    await setup.waitForFrame((frame) => frame.includes("FAST") === fast)
  }
})
