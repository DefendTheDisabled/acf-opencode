import { expect, spyOn, test } from "bun:test"
import { createAppFixture } from "../../fixture/app"
import { contactMapFixture, type ContactModel } from "../../fixture/interlink-contacts"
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
  await app.waitForFrame(
    (frame) => frame.includes("No running shell commands") && frame.includes("Sessions   User Activity   Shell"),
  )
  expect(fake.calls.contacts).toBe(0)
  expect(headerReads(fake)).toEqual([])
  // CP-ocp-125: User Activity, between Shell and the tree, doesn't start it either.
  app.mockInput.pressTab({ shift: true })
  await app.waitForFrame((frame) => frame.includes("User Activity is off"))
  expect(fake.calls.contacts).toBe(0)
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
  await app.waitForFrame((frame) => !frame.includes("Sessions   User Activity   Shell"))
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
    await app.waitForFrame((frame) => !frame.includes("Sessions   User Activity   Shell"))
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

// CP-ocp-102 x B5. A contact row names its peer from the peer's STORED selection, but only where the root's own
// catalog says role profiles are on. These drive the real dialog and its real formatters over fixture HTTP; the only
// injected facts are the catalog's roleProfiles flag and each contact row's `model`, which Core publishes.
const opus = { providerID: "anthropic", id: "opus-5-5", variant: "xhigh" }
const sol = { providerID: "openai", id: "gpt-6.1-sol", variant: "max" }
const decoy = { providerID: "fixture", id: "decoy-default" }
/** A dialog row's line, found by its title or short ID; never the header line that quotes received tasks. */
const rowOf = (frame: string, needle: string) =>
  frame.split("\n").find((line) => line.includes(needle) && !line.includes("Open tasks:"))
const received = (frame: string) => frame.split("\n").find((line) => line.includes("Open tasks:"))
const labelled = (frame: string, title: string, label: string) =>
  rowOf(frame, title)?.includes(`${title} · ${label}`) === true
const retag = (fake: Fake, id: string, patch: { agent?: string; model?: undefined }) =>
  Object.assign(fake.records.find((item) => item.id === id)!, patch)

test.each([true, false])(
  "contact rows name the stored selection only where the catalog turns role profiles on: profiles %s",
  async (profiles) => {
    const stored = new Map<string, ContactModel>([
      [interlinkIDs.idle, opus],
      [interlinkIDs.caller, sol],
      // Published too, but the hydrated full session speaks for a running contact.
      [interlinkIDs.running, sol],
    ])
    const fake = contactMapFixture({ inactive: 0, profiles, models: (id) => stored.get(id) })
    retag(fake, interlinkIDs.idle, { agent: "principal" })
    retag(fake, interlinkIDs.caller, { agent: "principal" })
    await using app = await open(fake)
    const label = profiles
      ? { idle: "principal:opus-5-5", caller: "principal:gpt-6.1-sol", running: "principal-gpt:model" }
      : { idle: "Principal", caller: "Principal", running: "Principal-Gpt" }
    const frame = await app.waitForFrame(
      (value) =>
        labelled(value, "Idle review", label.idle) &&
        labelled(value, "Requesting review", label.caller) &&
        labelled(value, "Running review", label.running),
      { maxPasses: 200 },
    )
    const rows = [rowOf(frame, "Idle review")!, rowOf(frame, "Requesting review")!, rowOf(frame, "Running review")!]
    if (profiles) {
      // Model IDs verbatim, legacy agent IDs untouched, and no provider or variant in the compact label.
      for (const row of rows) {
        expect(row).not.toContain("anthropic")
        expect(row).not.toContain("openai")
        expect(row).not.toContain("xhigh")
      }
      expect(rows[2]).not.toContain("gpt-6.1-sol")
    }
    if (!profiles)
      // The same published models are ignored without the catalog's signal: the existing titlecased agent, no model.
      for (const row of rows) {
        expect(row).not.toContain("opus-5-5")
        expect(row).not.toContain("gpt-6.1-sol")
        expect(row).not.toContain("principal:")
      }
  },
)

test("on a role-profile root a cached contact's missing model is not filled from its header, and a contact with none is not filled from the catalog's default", async () => {
  const stored = new Map<string, ContactModel>([
    [interlinkIDs.running, sol],
    [interlinkIDs.idle, opus],
  ])
  const fake = contactMapFixture({ inactive: 0, profiles: true, catalogModel: decoy, models: (id) => stored.get(id) })
  // The hydrated full session wins over its header even when it has no model. A family child with none shows the
  // catalog's default, which proves the decoy reaches the native formatter that contact rows must not use.
  retag(fake, interlinkIDs.running, { model: undefined })
  retag(fake, interlinkIDs.child, { model: undefined })
  await using app = await open(fake)
  const frame = await app.waitForFrame(
    (value) =>
      value.includes("general:decoy-default") &&
      labelled(value, "Idle review", "principal-fable:opus-5-5") &&
      labelled(value, "Running review", "principal-gpt") &&
      rowOf(value, "Running review")?.includes("principal-gpt:") === false &&
      labelled(value, "Requesting review", "principal-opus"),
    { maxPasses: 200 },
  )
  expect(rowOf(frame, "Running review")).not.toContain("gpt-6.1-sol")
  // No stored model published for the caller: its agent stands alone, never completed with the catalog's default.
  expect(rowOf(frame, "Requesting review")).not.toContain("principal-opus:")
  expect(rowOf(frame, "Requesting review")).not.toContain("decoy-default")
  expect(rowOf(frame, "Idle review")).not.toContain("decoy-default")
})

test("open-task counterparts missing from the contact read: the outgoing selection names the peer, an incoming attempt's frozen agent and served model never do", async () => {
  const fake = contactMapFixture({ inactive: 0, profiles: true })
  fake.members.delete(interlinkIDs.idle)
  fake.members.delete(interlinkIDs.caller)
  await using app = await open(fake)
  const idle = formatSessionIdShort(interlinkIDs.idle)
  const caller = formatSessionIdShort(interlinkIDs.caller)
  const frame = await app.waitForFrame(
    (value) =>
      rowOf(value, idle)?.includes("principal-fable:model") === true &&
      rowOf(value, caller) !== undefined &&
      value.includes("Open tasks: 1 from principal-opus:model"),
    { maxPasses: 200 },
  )
  // Positive control: the frozen attempt (agent principal-opus, served model "model") is in the loaded view and the
  // received-task line shows it. The contact row, which has only that snapshot for this peer, shows neither.
  expect(received(frame)).toContain("Open tasks: 1 from principal-opus:model")
  const row = rowOf(frame, caller)!
  // The synthetic title of a counterpart with neither header nor cached session anchors the check on the row itself.
  const from = row.indexOf("Session ses_")
  expect(from).toBeGreaterThanOrEqual(0)
  const tail = row.slice(from)
  expect(tail).not.toMatch(/principal/i)
  expect(tail).not.toContain(":model")
  expect(fake.calls.metadata).not.toContain(interlinkIDs.idle)
  expect(fake.calls.metadata).not.toContain(interlinkIDs.caller)
})

test("a stored-model change relabels the contact row on the next read while the received snapshot stays frozen", async () => {
  const stored = new Map<string, ContactModel>([
    [interlinkIDs.idle, opus],
    [interlinkIDs.caller, opus],
  ])
  const fake = contactMapFixture({ inactive: 0, profiles: true, models: (id) => stored.get(id) })
  await using app = await open(fake)
  const frozen = '"Requesting review" · principal-opus:model'
  const before = await app.waitForFrame(
    (value) =>
      labelled(value, "Idle review", "principal-fable:opus-5-5") &&
      labelled(value, "Requesting review", "principal-opus:opus-5-5") &&
      received(value)?.includes(frozen) === true,
    { maxPasses: 200 },
  )
  expect(received(before)).toContain(frozen)
  stored.set(interlinkIDs.idle, sol)
  stored.set(interlinkIDs.caller, sol)
  const reads = fake.calls.contacts
  app.events.emit({ id: "evt_stored_model", created: 30, type: "server.connected", data: {} } as never)
  const after = await app.waitForFrame(
    (value) =>
      fake.calls.contacts > reads &&
      labelled(value, "Idle review", "principal-fable:gpt-6.1-sol") &&
      labelled(value, "Requesting review", "principal-opus:gpt-6.1-sol"),
    { maxPasses: 200 },
  )
  // The caller's received task was frozen at its issuing response; the contact's new selection never repaints it.
  expect(received(after)).toContain(frozen)
  expect(received(after)).not.toContain("gpt-6.1-sol")
})

test("at 60 columns a contact row keeps its title first when the identity suffix cannot fit", async () => {
  const stored = new Map<string, ContactModel>([
    [interlinkIDs.idle, opus],
    [interlinkIDs.caller, sol],
  ])
  const fake = contactMapFixture({ inactive: 0, profiles: true, models: (id) => stored.get(id) })
  for (const [id, title] of [
    [interlinkIDs.idle, "IDLESUBJ"],
    [interlinkIDs.caller, "ASKSUBJ"],
  ])
    Object.assign(fake.records.find((item) => item.id === id)!, { title, agent: "principal" })
  const state = await tmpdir()
  await using app = await createAppFixture({
    width: 60,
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
    (value) => rowOf(value, "IDLESUBJ") !== undefined && rowOf(value, "ASKSUBJ") !== undefined,
    { maxPasses: 200 },
  )
  // A full role:model placed first pushes even these short subjects out of the narrow title cell.
  for (const title of ["IDLESUBJ", "ASKSUBJ"]) {
    const row = rowOf(frame, title)!
    const suffix = row.indexOf("principal")
    expect(suffix === -1 || suffix > row.indexOf(title)).toBe(true)
  }
})

// Two launches and a paging walk, on top of the cold app import.
test("role-profile labels add no peer request beyond the plain dialog, and history stays display headers in 50-row pages", async () => {
  const peerAgents = (fake: Fake) => [
    ...new Set(
      fake.calls.requests
        .filter((url) => url.pathname === "/api/agent")
        .map((url) => url.searchParams.get("location[directory]"))
        .filter((directory) => directory !== null && directory !== "/work/b5"),
    ),
  ]
  const run = async (profiles: boolean) => {
    const fake = contactMapFixture({ profiles, models: () => opus })
    await using app = await open(fake)
    await app.waitForFrame(
      (frame) => frame.includes("Interlink · Z history (120)") && frame.includes("Running review"),
      { maxPasses: 200 },
    )
    expect(app.captureCharFrame()).toContain("120 inactive sessions")
    expect(app.captureCharFrame()).not.toContain("History 119")
    app.mockInput.pressKey("END")
    app.mockInput.pressArrow("right")
    await app.waitForFrame((frame) => frame.includes("History 119"), { maxPasses: 200 })
    app.mockInput.pressKey("END")
    await app.waitForFrame((frame) => frame.includes("70 more inactive contacts"), { maxPasses: 200 })
    expect(fake.calls.contacts).toBe(1)
    expect(headerReads(fake)).toEqual([])
    expect(fake.calls.metadata.filter((id) => id.startsWith("ses_contact"))).toEqual([])
    expect(fake.calls.requests.some((url) => url.searchParams.get("location[directory]") === "/cold/history")).toBe(
      false,
    )
    return peerAgents(fake)
  }
  const plain = await run(false)
  const profiled = await run(true)
  expect(profiled.filter((directory) => !plain.includes(directory))).toEqual([])
}, 60_000)
