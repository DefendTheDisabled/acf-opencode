import { expect, spyOn, test } from "bun:test"
import path from "node:path"
import { mkdir, writeFile } from "node:fs/promises"
import { createAppFixture } from "../../fixture/app"
import { interlinkIDs, interlinkWindowFixture } from "../../fixture/interlink-window"
import { tmpdir } from "../../fixture/fixture"

const settings = {
  animations: false,
  clock: "24h" as const,
  keybinds: {
    "session.tree": "f6",
    "session.tree.interrupt": "f7",
    "session.interrupt": "f8",
    "session.copy.id": "f9",
    "session.pending_asks": "<leader>p",
  },
}

test("B5 pending asks append the asking partner's held work after the question, never a child's inherited root tasks", async () => {
  const fake = interlinkWindowFixture()
  const state = await windowState()
  await using app = await createAppFixture({
    width: 150,
    height: 44,
    state: state.path,
    config: { ...settings, session: { pending_asks: true } },
    args: { sessionID: interlinkIDs.root },
    fetch: (url, request) =>
      url.pathname === `/api/session/${interlinkIDs.running}/permission`
        ? Promise.resolve(
            Response.json({
              data: [
                { id: "per_b5foreign", sessionID: interlinkIDs.running, action: "read", resources: ["review.txt"] },
              ],
            }),
          )
        : fake.handler(url, request),
  })
  await app.ready
  const frame = await app.waitForFrame(
    (value) => value.includes("review.txt") && value.includes("Open tasks:") && value.includes("principal-opus:model"),
    { maxPasses: 200 },
  )
  const lines = frame.split("\n")
  expect(lines.findIndex((value) => value.includes("review.txt"))).toBeLessThan(
    lines.findIndex((value) => value.includes("Open tasks:")),
  )
  expect(fake.state.requests).toContain(`/api/experimental/interlink/session/${interlinkIDs.running}`)
  expect(fake.state.requests).not.toContain(`/api/experimental/interlink/session/${interlinkIDs.child}`)
})

// The native tab writer can finish after run() has returned. Keep this state in the wrapper-owned run's TEMP until
// its Bun process exits, not the app fixture's early-disposed root. The outer test-run owner retains/disposes it.
async function windowState() {
  const state = await tmpdir()
  const file = path.join(state.path, "test", "tui", "tabs.json")
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify({ global: { tabs: [{ sessionID: interlinkIDs.root }], unread: {} }, cwd: {} }))
  return { path: state.path }
}

for (const width of [120, 60])
  test(`B5 ${width}: current task partners and historical message contacts share the map, not the footer count`, async () => {
    const fake = interlinkWindowFixture()
    const state = await windowState()
    await using app = await createAppFixture({
      width,
      height: 44,
      state: state.path,
      config: settings,
      args: { sessionID: interlinkIDs.root },
      fetch: fake.handler,
    })
    await app.ready
    await app.waitForFrame((frame) => frame.includes("3 sessions"), { maxPasses: 200 })
    app.mockInput.pressKey("F6")
    const frame = await app.waitForFrame(
      (value) =>
        value.includes("Interlink · Reviews") &&
        value.includes("Interlink · B5") &&
        value.includes("◷2") &&
        value.includes('Open tasks: 1 from "Requesting'),
      { maxPasses: 200 },
    )
    expect(frame).toContain("Interlink · B5")
    if (width === 120) expect(frame).toContain("Message-only contact")
    expect(frame).toContain("◷1")
    const own = frame.split("\n").find((line) => line.includes("Open tasks:"))!
    expect(own).toContain("Open tasks: 1 from")
    expect(own).not.toContain("msg_")
    if (width === 120) expect(own).toContain('"Requesting review" · principal-opus:model (3m)')
    if (width === 60) {
      expect(own).toContain('"Requesting')
      expect(own).not.toContain("...")
      expect(frame).toContain("Idle review")
    }
    const running = frame.split("\n").find((line) => line.includes("Running review"))
    const idle = frame.split("\n").find((line) => line.includes("Idle review"))
    if (width === 120) {
      expect(running).toContain("⋯")
      expect(running).toContain("◷2")
      expect(running!.indexOf("Running review")).toBeLessThan(running!.indexOf("Principal-Gpt"))
      expect(idle).not.toContain("⋯")
      expect(idle).toContain("◷1")
    }
    expect(frame).toContain("Sessions")
    expect(frame).not.toContain("User only")
    expect(
      fake.state.requests.filter((path) => path === `/api/experimental/interlink/session/${interlinkIDs.root}`),
    ).toHaveLength(1)
  })

test("B5 off: native rows/footer and zero Interlink reads, despite retained open work", async () => {
  const fake = interlinkWindowFixture(false)
  const state = await windowState()
  await using app = await createAppFixture({
    width: 120,
    height: 44,
    state: state.path,
    config: settings,
    args: { sessionID: interlinkIDs.root },
    fetch: fake.handler,
  })
  await app.ready
  await app.waitForFrame((frame) => frame.includes("1 session"), { maxPasses: 200 })
  app.mockInput.pressKey("F6")
  const frame = await app.waitForFrame((value) => value.includes("Sessions") && value.includes("Check source"), {
    maxPasses: 200,
  })
  expect(frame).not.toContain("Interlink ·")
  expect(frame).not.toContain("◷")
  expect(frame).not.toContain("Open tasks:")
  // B5's own reads (view and contacts). The service-wide User Tasks list (CP-ocp-121 C20) is read by every window,
  // whatever the viewed location's switch, and is not B5's.
  expect(fake.state.requests.some((path) => path.startsWith("/api/experimental/interlink/session/"))).toBe(false)
})

test("B5 refresh: success metadata without a loaded tool row adds a partner and rebuilds the cached options", async () => {
  const fake = interlinkWindowFixture()
  const state = await windowState()
  await using app = await createAppFixture({
    width: 120,
    height: 44,
    state: state.path,
    config: settings,
    args: { sessionID: interlinkIDs.root },
    fetch: fake.handler,
  })
  await app.ready
  await app.waitForFrame((frame) => frame.includes("3 sessions"), { maxPasses: 200 })
  app.mockInput.pressKey("F6")
  await app.waitForFrame((frame) => frame.includes("Interlink · Reviews"), { maxPasses: 200 })
  expect(app.captureCharFrame()).not.toContain("Later review")
  fake.state.tasks.push({ id: "msg_b5later001HHHHHHH", sender: interlinkIDs.root, holder: interlinkIDs.later })
  app.events.emit({
    id: "evt_b5metadata",
    created: 1,
    durable: { aggregateID: interlinkIDs.root, seq: 1, version: 2 },
    type: "session.tool.success",
    data: {
      sessionID: interlinkIDs.root,
      assistantMessageID: "msg_not_loaded",
      id: "call_not_loaded",
      metadata: { acf_interlink: { sessions: [interlinkIDs.root, interlinkIDs.later] } },
      executed: true,
      content: [{ type: "text", text: "Accepted" }],
    },
  })
  const frame = await app.waitForFrame((value) => value.includes("Later review"), { maxPasses: 200 })
  expect(frame).toContain("◷1")
})

test("B5 partner rows retain native Stop guards, copy ID and open by ID", async () => {
  const fake = interlinkWindowFixture()
  const state = await windowState()
  await using app = await createAppFixture({
    width: 120,
    height: 44,
    state: state.path,
    config: settings,
    args: { sessionID: interlinkIDs.root },
    fetch: fake.handler,
  })
  await app.ready
  await app.waitForFrame((frame) => frame.includes("3 sessions"), { maxPasses: 200 })
  app.mockInput.pressKey("F6")
  await app.waitForFrame((frame) => frame.includes("Running review") && frame.includes("Interlink · Reviews"), {
    maxPasses: 200,
  })
  // Running contacts get their native held activity rank: caller, message, running partner, then idle partner.
  for (let index = 0; index < 4; index++) app.mockInput.pressArrow("down")
  app.mockInput.pressKey("F7")
  await app.renderOnce()
  expect(fake.state.stopped).toEqual([])
  app.mockInput.pressArrow("up")
  app.mockInput.pressKey("F7")
  await app.waitForFrame(() => fake.state.stopped.length === 1, { maxPasses: 200 })
  expect(fake.state.stopped).toEqual([interlinkIDs.running])
  const copied = spyOn(app.renderer, "copyToClipboardOSC52").mockReturnValue(true)
  try {
    app.mockInput.pressKey("F9")
    await app.waitForFrame((frame) => frame.includes("Session ID copied"), { maxPasses: 200 })
    expect(copied.mock.calls[0]?.[0]).toBe(interlinkIDs.running)
  } finally {
    copied.mockRestore()
  }
  for (let index = 0; index < 4; index++) app.mockInput.pressArrow("up")
  app.mockInput.pressKey("F7")
  await app.renderOnce()
  expect(fake.state.stopped).toEqual([interlinkIDs.running])
  // The same native option ID opens the partner; there is no Interlink-specific navigation or interrupt route.
  for (let index = 0; index < 4; index++) app.mockInput.pressArrow("down")
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => !frame.includes("Interlink · Reviews") && frame.includes("Running review"), {
    maxPasses: 200,
  })
  expect(fake.state.requests).toContain(`/api/session/${interlinkIDs.running}`)
})

test.each(["return", "cancel", "stop"] as const)(
  "B5 footer: %s closes a holder's last sent task; incoming and message-only work never count",
  async (reason) => {
    const fake = interlinkWindowFixture()
    const state = await windowState()
    await using app = await createAppFixture({
      width: 120,
      height: 44,
      state: state.path,
      config: settings,
      args: { sessionID: interlinkIDs.root },
      fetch: fake.handler,
    })
    await app.ready
    await app.waitForFrame((frame) => frame.includes("3 sessions"), { maxPasses: 200 })
    // A running or admitted holder is the same one holder, not an extra session for each task or execution state.
    fake.state.active.add(interlinkIDs.idle)
    fake.state.tasks.splice(
      0,
      fake.state.tasks.length,
      ...fake.state.tasks.filter((task) => task.holder !== interlinkIDs.idle),
    )
    app.events.emit({
      id: `evt_b5_${reason}`,
      created: 2,
      durable: { aggregateID: interlinkIDs.root, seq: 2, version: 2 },
      type: "session.tool.success",
      data: {
        sessionID: interlinkIDs.root,
        assistantMessageID: "msg_unloaded",
        id: "call_unloaded",
        metadata: { acf_interlink: { sessions: [interlinkIDs.root, interlinkIDs.idle] } },
        executed: true,
        content: [{ type: "text", text: reason }],
      },
    })
    await app.waitForFrame((frame) => frame.includes("2 sessions") && !frame.includes("3 sessions"), { maxPasses: 200 })
    // Remove the other outgoing holder too. Incoming caller/task context remains, but only the native child counts.
    fake.state.tasks.splice(
      0,
      fake.state.tasks.length,
      ...fake.state.tasks.filter((task) => task.sender !== interlinkIDs.root),
    )
    app.events.emit({
      id: `evt_b5_closed_${reason}`,
      created: 3,
      durable: { aggregateID: interlinkIDs.root, seq: 3, version: 2 },
      type: "session.tool.success",
      data: {
        sessionID: interlinkIDs.root,
        assistantMessageID: "msg_unloaded",
        id: "call_unloaded",
        metadata: { acf_interlink: { sessions: [interlinkIDs.root, interlinkIDs.running] } },
        executed: true,
        content: [{ type: "text", text: reason }],
      },
    })
    await app.waitForFrame((frame) => frame.includes("1 session") && !frame.includes("2 sessions"), { maxPasses: 200 })
    // B5's own view reads; the service-wide User Tasks list (CP-ocp-121 C20) is not one of them.
    expect(fake.state.requests.filter((path) => path.startsWith("/api/experimental/interlink/session/"))).toHaveLength(3)
  },
)
