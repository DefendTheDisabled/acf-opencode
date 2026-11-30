import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { interlinkIDs, interlinkWindowFixture, recipientLabel } from "./fixture/interlink-transcript"
import { interlinkPeerLabel, interlinkSent } from "../src/util/interlink-sent"
import { stringWidth } from "../src/util/string-width"

const config = {
  animations: false,
  tabs: { mode: "off" as const },
  // ACF: inspect the sent/received rows directly rather than inside the new default activity group (#63207).
  session: { sidebar: "hide" as const, verbosity: "medium" as const },
}

test.each([140, 60])(
  "Interlink %s: sent/received direction, current title first, one row and no model-written identity",
  async (width) => {
    const fake = interlinkWindowFixture()
    await using app = await createAppFixture({
      width,
      height: 44,
      config,
      args: { sessionID: interlinkIDs.root },
      fetch: fake.handler,
    })
    await app.ready
    const frame = await app.waitForFrame(
      (value) =>
        value.includes("Interlink: message to") &&
        value.includes("Interlink: message from") &&
        value.includes('"Running review"'),
      { maxPasses: 200 },
    )
    expect(frame).not.toContain("MODEL-WRITTEN-DO-NOT-USE")
    expect(frame.split("\n").filter((line) => line.includes("Interlink: message to"))).toHaveLength(1)
    expect(frame.split("\n").filter((line) => line.includes("Interlink: message from"))).toHaveLength(1)
  },
)

test("clicking the sent counterparty opens the validated recipient; clicking the prefix still expands native arguments/output", async () => {
  const fake = interlinkWindowFixture()
  await using app = await createAppFixture({
    width: 140,
    height: 44,
    config,
    args: { sessionID: interlinkIDs.root },
    fetch: fake.handler,
  })
  await app.ready
  await app.waitForFrame((frame) => frame.includes("Interlink: message to") && frame.includes('"Running review"'), {
    maxPasses: 200,
  })
  const rows = () => app.captureCharFrame().split("\n")
  let y = rows().findIndex((line) => line.includes("Interlink: message to"))
  await app.mockMouse.click(rows()[y]!.indexOf("Interlink:") + 1, y)
  await app.waitForFrame(
    (frame) => frame.includes("MODEL-WRITTEN-DO-NOT-USE") && frame.includes("Native receipt output"),
    { maxPasses: 200 },
  )
  y = rows().findIndex((line) => line.includes("Interlink: message to"))
  app.renderer.clearSelection()
  await app.mockMouse.click(rows()[y]!.indexOf('"Running review"') + 3, y)
  await app.waitForFrame((frame) => frame.includes("Recipient's own transcript"), { maxPasses: 200 })
  expect(fake.state.requests).toContain(`/api/session/${interlinkIDs.running}/message`)
})

test.each(["running", "error", "refused"] as const)(
  "Interlink %s keeps ordinary status and the known target, not a fabricated receipt label",
  async (mode) => {
    const fake = interlinkWindowFixture(true, {
      status: mode === "running" ? "running" : "error",
      error: mode === "refused" ? "QuestionRejectedError user dismissed" : undefined,
    })
    await using app = await createAppFixture({
      width: 140,
      height: 44,
      config,
      args: { sessionID: interlinkIDs.root },
      fetch: fake.handler,
    })
    await app.ready
    const frame = await app.waitForFrame((value) => value.includes("Interlink: message to"), { maxPasses: 200 })
    const line = frame.split("\n").find((value) => value.includes("Interlink: message to"))!
    expect(line).toContain(mode === "running" ? "⋯" : "✗")
    expect(frame).not.toContain("MODEL-WRITTEN-DO-NOT-USE")
  },
)

test("a future interlink_parent receipt reuses the row by metadata, not its tool name", async () => {
  const fake = interlinkWindowFixture(true, { tool: "interlink_parent" })
  await using app = await createAppFixture({
    width: 140,
    height: 44,
    config,
    args: { sessionID: interlinkIDs.root },
    fetch: fake.handler,
  })
  await app.ready
  const frame = await app.waitForFrame((value) => value.includes("Interlink: message to"), { maxPasses: 200 })
  expect(frame).not.toContain("interlink_parent [")
})

test.each(["untitled", "unknown"] as const)(
  "a %s recipient uses only its native label and never makes a title read",
  async (mode) => {
    const fake = interlinkWindowFixture(
      true,
      mode === "untitled" ? { title: "" } : { recipient: "ses_b5unknownZZZZZZZZ" },
    )
    await using app = await createAppFixture({
      width: 140,
      height: 44,
      config,
      args: { sessionID: interlinkIDs.root },
      fetch: fake.handler,
    })
    await app.ready
    const frame = await app.waitForFrame(
      (value) => value.includes("Interlink: message to") && value.includes("After Interlink"),
      { maxPasses: 200 },
    )
    const row = frame.split("\n").find((line) => line.includes("Interlink: message to"))!
    expect(row).toContain("principal-gpt:model@Reviews:")
    expect(row).not.toContain('"Running review"')
    expect(fake.state.requests).not.toContain("/api/session/ses_b5unknownZZZZZZZZ")
  },
)

test("the received From link keeps native navigation with the title shown", async () => {
  const fake = interlinkWindowFixture()
  await using app = await createAppFixture({
    width: 140,
    height: 44,
    config,
    args: { sessionID: interlinkIDs.root },
    fetch: fake.handler,
  })
  await app.ready
  await app.waitForFrame((frame) => frame.includes("Interlink: message from") && frame.includes('"Running review"'), {
    maxPasses: 200,
  })
  let rows = app.captureCharFrame().split("\n")
  let y = rows.findIndex((line) => line.includes("Interlink: message from"))
  await app.mockMouse.click(rows[y]!.indexOf("Interlink:") + 1, y)
  await app.waitForFrame((frame) => frame.includes('From "Running review"'), { maxPasses: 200 })
  rows = app.captureCharFrame().split("\n")
  y = rows.findIndex((line) => line.includes('From "Running review"'))
  app.renderer.clearSelection()
  await app.mockMouse.click(rows[y]!.indexOf("From") + 6, y)
  await app.waitForFrame((frame) => frame.includes("Recipient's own transcript"), { maxPasses: 200 })
})

test("Interlink off keeps M's generic sent tool and original received heading despite cached titles", async () => {
  const fake = interlinkWindowFixture(false)
  await using app = await createAppFixture({
    width: 140,
    height: 44,
    config,
    args: { sessionID: interlinkIDs.root },
    fetch: fake.handler,
  })
  await app.ready
  const frame = await app.waitForFrame((value) => value.includes("After Interlink") && value.includes("interlink ["), {
    maxPasses: 200,
  })
  expect(frame).toContain(`Interlink: message ${recipientLabel}`)
  expect(frame).not.toContain("Interlink: message to")
  expect(frame).not.toContain("Interlink: message from")
  expect(frame).not.toContain('"Running review"')
})

test("receipt discrimination and title quoting/width: old, new-session, cancel, untitled and unknown targets", () => {
  const native = { kind: "task", recipient: "ses_new", acf_interlink: { sessions: [interlinkIDs.root, "ses_new"] } }
  expect(interlinkSent("interlink_parent", {}, native)).toMatchObject({
    kind: "task",
    recipient: "ses_new",
    label: "ses_new",
    verified: true,
  })
  expect(interlinkSent("interlink", { cancel: "msg_task" }, { ...native, kind: "cancel" })?.kind).toBe("cancel")
  expect(interlinkSent("session_status", {}, native)).toBeUndefined()
  expect(interlinkSent("other_tool", {}, { kind: "message", recipient: "ses_new" })).toBeUndefined()
  expect(interlinkSent("interlink", { sessionID: "ses_attempt", description: "forged" }, {})?.label).toBe("ses_attempt")
  expect(interlinkPeerLabel("native-label", undefined, 40)).toBe("native-label")
  expect(interlinkPeerLabel("native-label", "", 40)).toBe("native-label")
  const titled = interlinkPeerLabel("long-native-label".repeat(4), 'A "quoted"\ncurrent title', 50)
  expect(titled.startsWith(JSON.stringify('A "quoted" current title'))).toBe(true)
  expect(titled).not.toContain("\n")
  expect(stringWidth(titled)).toBeLessThanOrEqual(50)
})
