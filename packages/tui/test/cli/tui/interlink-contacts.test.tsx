import { expect, spyOn, test } from "bun:test"
import { createAppFixture } from "../../fixture/app"
import { contactMapFixture } from "../../fixture/interlink-contacts"
import { interlinkIDs } from "../../fixture/interlink-window"
import { tmpdir } from "../../fixture/fixture"
import { formatSessionIdShort } from "../../../src/util/session-id"

const settings = {
  animations: false,
  keybinds: { "session.tree": "f6", "session.shells": "f5", "session.tree.interrupt": "f7", "session.copy.id": "f9" },
}
type Fake = ReturnType<typeof contactMapFixture>
async function open(fake: Fake, view = "sessions") {
  // Owned by this qualified run's private TEMP: the native tab writer can finish after the app's task returns.
  const state = await tmpdir()
  const app = await createAppFixture({
    width: 120,
    height: 44,
    state: state.path,
    config: settings,
    args: { sessionID: interlinkIDs.root },
    fetch: fake.handler,
  })
  await app.ready
  await app.waitForFrame((frame) => frame.includes("ctrl+p commands"))
  app.mockInput.pressKey(view === "shell" ? "F5" : "F6")
  return app
}
const headerReads = (fake: Fake) => fake.calls.requests.filter((url) => url.pathname.endsWith("/contact-headers"))
const receipt = (sessionID: string, other: string, serial: number) => ({
  id: `evt_contacts${serial}`,
  created: serial,
  durable: { aggregateID: sessionID, seq: serial, version: 2 },
  type: "session.tool.success" as const,
  data: {
    sessionID,
    assistantMessageID: "msg_unloaded",
    id: `call_contacts${serial}`,
    metadata: { acf_interlink: { sessions: [sessionID, other] } },
    executed: true,
    content: [{ type: "text" as const, text: "Accepted" }],
  },
})

test("the map keeps all-inactive projects, pages display rows in 50s without another read, and leaves footer/family native", async () => {
  const fake = contactMapFixture()
  await using app = await open(fake)
  await app.waitForFrame((frame) => frame.includes("Interlink · Z history (120)") && frame.includes("Running review"))
  expect(app.captureCharFrame()).toContain("120 inactive sessions")
  expect(app.captureCharFrame()).not.toContain("History 119")
  // Native server.connected hydration reads an unknown running session (client/solid/data.ts), map or no map.
  expect(
    fake.calls.metadata.filter((id) => ![interlinkIDs.root, interlinkIDs.child, interlinkIDs.running].includes(id)),
  ).toEqual([])
  expect(fake.calls.requests.some((url) => url.searchParams.get("location[directory]") === "/cold/history")).toBe(false)
  expect(fake.calls.contacts).toBe(1)
  expect(app.captureCharFrame()).toContain("3 sessions")
  app.mockInput.pressKey("END")
  app.mockInput.pressArrow("right")
  await app.waitForFrame((frame) => frame.includes("History 119"))
  app.mockInput.pressKey("END")
  await app.waitForFrame((frame) => frame.includes("70 more inactive contacts"))
  const copied = spyOn(app.renderer, "copyToClipboardOSC52").mockReturnValue(true)
  try {
    app.mockInput.pressKey("F7")
    app.mockInput.pressKey("F9")
    await app.renderOnce()
    expect(fake.state.stopped).toEqual([])
    expect(copied).not.toHaveBeenCalled()
  } finally {
    copied.mockRestore()
  }
  app.mockInput.pressEnter()
  await app.renderOnce()
  app.mockInput.pressKey("END")
  await app.waitForFrame((frame) => frame.includes("20 more inactive contacts"))
  app.mockInput.pressArrow("left")
  await app.waitForFrame((frame) => frame.includes("120 inactive sessions") && !frame.includes("History 119"))
  app.mockInput.pressKey("a", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("fold inactive") && frame.includes("History 119"))
  app.mockInput.pressKey("END")
  await app.waitForFrame((frame) => frame.includes("20 more inactive contacts"))
  app.mockInput.pressEnter()
  await app.renderOnce()
  app.mockInput.pressKey("END")
  await app.waitForFrame((frame) => frame.includes("History 000"))
  expect(app.captureCharFrame()).not.toContain("more inactive contacts")
  expect(headerReads(fake)).toEqual([])
  expect(fake.calls.contacts).toBe(1)
  expect(fake.calls.metadata.filter((id) => id.startsWith("ses_contact"))).toEqual([])
})

test("family rows appear while a contact read is unresolved; off never makes a contact or header request", async () => {
  const gate = { release: () => {} }
  const blocked = new Promise<void>((resolve) => {
    gate.release = resolve
  })
  const fake = contactMapFixture({ contacts: () => blocked })
  await using app = await open(fake)
  try {
    const frame = await app.waitForFrame(
      (value) => value.includes("Check source") && value.includes("Loading Interlink contacts"),
    )
    expect(frame).toContain("Sessions")
    expect(fake.calls.contacts).toBe(1)
  } finally {
    gate.release()
  }
  await app.waitForFrame((frame) => frame.includes("Interlink · Z history (120)"))
  const off = contactMapFixture({ on: false })
  await using native = await open(off)
  const frame = await native.waitForFrame((value) => value.includes("Check source") && value.includes("Sessions"))
  expect(frame).not.toContain("Interlink ·")
  expect(frame).not.toContain("Loading Interlink")
  expect(off.calls.contacts).toBe(0)
  expect(headerReads(off)).toEqual([])
})

test("opening Shell does not start the window's contact map even when Interlink is enabled", async () => {
  const fake = contactMapFixture()
  await using app = await open(fake, "shell")
  await app.waitForFrame((frame) => frame.includes("No running shell commands") && frame.includes("Sessions   Shell"))
  expect(fake.calls.contacts).toBe(0)
  expect(headerReads(fake)).toEqual([])
  app.mockInput.pressTab({ shift: true })
  await app.waitForFrame((frame) => frame.includes("Interlink · Z history (120)"))
  expect(fake.calls.contacts).toBe(1)
})

test("new committed contacts and reconnect refresh membership, attention promotes locally, and closed windows do no history work", async () => {
  const fake = contactMapFixture({ inactive: 3 })
  await using app = await open(fake)
  await app.waitForFrame((frame) => frame.includes("3 inactive sessions") && frame.includes("Running review"))
  const before = fake.calls.contacts
  app.events.emit(receipt(interlinkIDs.root, interlinkIDs.running, 1) as never)
  app.events.emit({
    id: "evt_contact_start",
    created: 2,
    type: "session.execution.started",
    data: { sessionID: fake.history[0]!.id },
  } as never)
  app.events.emit({
    id: "evt_contact_ask",
    created: 3,
    type: "permission.asked",
    data: { id: "per_contact", sessionID: fake.history[1]!.id, action: "shell", resources: ["git status"] },
  } as never)
  await app.waitForFrame((frame) => frame.includes("History 000") && frame.includes("History 001"))
  expect(fake.calls.contacts).toBe(before)
  app.events.emit({
    id: "evt_contact_reply",
    created: 4,
    type: "permission.replied",
    data: { sessionID: fake.history[1]!.id, requestID: "per_contact", reply: "once" },
  } as never)
  await app.waitForFrame((frame) => frame.includes("History 001"))
  fake.members.add(interlinkIDs.later)
  app.events.emit(receipt(interlinkIDs.later, interlinkIDs.root, 5) as never)
  await app.waitForFrame((frame) => frame.includes("Later review"))
  expect(fake.calls.contacts).toBe(before + 1)
  app.events.emit({ id: "evt_contacts_connected", created: 6, type: "server.connected", data: {} } as never)
  await app.waitForFrame(() => fake.calls.contacts === before + 2)
  fake.removed.add(fake.history[0]!.id)
  app.events.emit({
    id: "evt_contact_deleted",
    created: 7,
    type: "session.deleted",
    data: { sessionID: fake.history[0]!.id },
  } as never)
  await app.waitForFrame((frame) => !frame.includes("History 000") && frame.includes("History 001"))
  expect(fake.calls.contacts).toBe(before + 2)
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Sessions   Shell"))
  app.events.emit(receipt(interlinkIDs.root, "ses_newafterclosedHHHHHHHH", 8) as never)
  await app.renderOnce()
  expect(fake.calls.contacts).toBe(before + 2)
})

test("a late read from a disposed window cannot replace the next window's map", async () => {
  const gate = { release: () => {} }
  const blocked = new Promise<void>((resolve) => {
    gate.release = resolve
  })
  const fake = contactMapFixture({
    inactive: 2,
    contacts: () => (fake.calls.contacts === 1 ? blocked : Promise.resolve()),
  })
  await using app = await open(fake)
  try {
    await app.waitForFrame(() => fake.calls.contacts === 1)
    app.mockInput.pressEscape()
    await app.waitForFrame((frame) => !frame.includes("Sessions   Shell"))
    fake.removed.add(fake.history[0]!.id)
    app.mockInput.pressKey("F6")
    await app.waitForFrame((frame) => frame.includes("Interlink · Z history (1)") && frame.includes("History 001"))
    gate.release()
    const frame = await app.waitForFrame(
      (value) => value.includes("History 001") && !value.includes("Loading Interlink"),
    )
    expect(frame).not.toContain("History 000")
    expect(fake.calls.contacts).toBe(2)
  } finally {
    gate.release()
  }
})

test("contact failures disclose the failed read without hiding the native family", async () => {
  const fake = contactMapFixture({ failContacts: () => true })
  await using app = await open(fake)
  const frame = await app.waitForFrame((value) => value.includes("Interlink contacts could not be loaded"))
  expect(frame).toContain("Check source")
  expect(headerReads(fake)).toEqual([])
})

test.each(["omitted", "failed", "gated"] as const)(
  "open-task counterparts absent from a %s contacts read stay visible and active",
  async (mode) => {
    const fake = contactMapFixture({
      inactive: 0,
      failContacts: () => mode === "failed",
      gated: () => mode === "gated",
    })
    // Put two idle, bilateral-open counterparts in one project. If they were inactive they would fold together.
    const caller = fake.sessions.findIndex((item) => item.id === interlinkIDs.caller)
    const changed = { ...fake.sessions[caller]!, projectID: "proj_review" }
    fake.sessions[caller] = changed
    fake.records[fake.records.findIndex((item) => item.id === interlinkIDs.caller)] = changed
    fake.members.delete(interlinkIDs.idle)
    fake.members.delete(interlinkIDs.caller)
    await using app = await open(fake)
    const frame = await app.waitForFrame(
      (value) =>
        value.includes("Interlink · Reviews (3)") &&
        value.includes(formatSessionIdShort(interlinkIDs.idle)) &&
        !value.includes("Loading Interlink contacts"),
    )
    expect(frame).toContain(formatSessionIdShort(interlinkIDs.caller))
    expect(frame).not.toContain("2 inactive sessions")
    expect(frame).toContain("3 sessions")
    expect(frame.includes("Interlink contacts could not be loaded")).toBe(mode === "failed")
    expect(fake.calls.metadata).not.toContain(interlinkIDs.idle)
    expect(fake.calls.metadata).not.toContain(interlinkIDs.caller)
    expect(headerReads(fake)).toEqual([])
  },
)

test("an idle-unloaded root needs no second header read on expand, and a gated empty refresh never means deleted", async () => {
  const gate = { cold: false }
  const fake = contactMapFixture({ inactive: 2, gated: () => gate.cold })
  await using app = await open(fake)
  await app.waitForFrame(
    (frame) => frame.includes("Interlink · Z history (2)") && frame.includes("2 inactive sessions"),
  )
  gate.cold = true
  app.mockInput.pressKey("a", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("History 000") && frame.includes("History 001"))
  expect(fake.calls.contacts).toBe(1)
  expect(headerReads(fake)).toEqual([])
  app.events.emit({ id: "evt_cold_refresh", created: 10, type: "server.connected", data: {} } as never)
  await app.waitForFrame(
    (frame) =>
      fake.calls.contacts === 2 && !frame.includes("Interlink · Z history") && !frame.includes("Loading Interlink"),
  )
  expect(app.captureCharFrame()).toContain(formatSessionIdShort(interlinkIDs.idle))
  gate.cold = false
  app.events.emit({ id: "evt_warm_refresh", created: 11, type: "server.connected", data: {} } as never)
  await app.waitForFrame((frame) => frame.includes("History 000") && frame.includes("History 001"))
  expect(fake.calls.contacts).toBe(3)
  expect(headerReads(fake)).toEqual([])
})
