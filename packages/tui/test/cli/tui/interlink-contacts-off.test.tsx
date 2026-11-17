// Ported from Associate-GPT's R4-B5-M01 probe (2026-11-17T05:34:05-06:00).
// Edited by: Partner-GPT 2026-11-17T06:43-06:00 — retain both assertion cases; make artifact capture optional.
// Interlink remains ON; the root catalog lacks roleProfiles. Expected rows are c72's native OFF behavior.
import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { createAppFixture } from "../../fixture/app"
import { contactMapFixture } from "../../fixture/interlink-contacts"
import { interlinkIDs } from "../../fixture/interlink-window"
import { tmpdir } from "../../fixture/fixture"
import { formatSessionIdShort } from "../../../src/util/session-id"

const rowOf = (frame: string, id: string) =>
  frame.split("\n").find((line) => line.includes(formatSessionIdShort(id)) && !line.includes("Open tasks:"))

test.each(["omitted", "failed"] as const)(
  "OFF open-task contact missing from %s history keeps the exact c72 agent-free row",
  async (mode) => {
    const fake = contactMapFixture({ inactive: 0, profiles: false, failContacts: () => mode === "failed" })
    const caller = fake.sessions.findIndex((item) => item.id === interlinkIDs.caller)
    const changed = { ...fake.sessions[caller]!, projectID: "proj_review" }
    fake.sessions[caller] = changed
    fake.records[fake.records.findIndex((item) => item.id === interlinkIDs.caller)] = changed
    fake.members.delete(interlinkIDs.idle)
    fake.members.delete(interlinkIDs.caller)
    const outgoing = fake.view(interlinkIDs.root).tasks.find((task) => task.other.sessionID === interlinkIDs.idle)!
    expect(outgoing.other.identity).toMatchObject({
      agentID: "principal-fable",
      scope: "selection",
      selectedModel: { providerID: "fixture", id: "model" },
    })
    await using state = await tmpdir()
    await using app = await createAppFixture({
      width: 120,
      height: 44,
      state: state.path,
      config: { animations: false, keybinds: { "session.tree": "f6" } },
      args: { sessionID: interlinkIDs.root },
      fetch: fake.handler,
    })
    await app.ready
    await app.waitForFrame((frame) => frame.includes("ctrl+p commands"))
    app.mockInput.pressKey("F6")
    // Wait for known nonempty rows, not the expected caption: a wrong suffix must fail an assertion, not a timer.
    // Open-task rows can precede the history failure; settle that independent signal before checking the frame.
    const frame = await app.waitForFrame(
      (value) =>
        rowOf(value, interlinkIDs.idle) !== undefined &&
        rowOf(value, interlinkIDs.caller) !== undefined &&
        (mode !== "failed" || value.includes("Interlink contacts could not be loaded")),
    )
    const rows = [rowOf(frame, interlinkIDs.idle)!, rowOf(frame, interlinkIDs.caller)!]
    const output = process.env.CP102_AUDIT_OUT
    if (output) {
      await fs.mkdir(output, { recursive: true })
      await Bun.write(
        path.join(output, `off-${mode}.json`),
        JSON.stringify(
          {
            mode,
            rows,
            outgoing: outgoing.other.identity,
            contacts: fake.calls.contacts,
            metadata: fake.calls.metadata,
            headers: fake.calls.requests
              .filter((url) => url.pathname.endsWith("/contact-headers"))
              .map((url) => url.pathname),
          },
          null,
          2,
        ),
      )
    }
    expect(fake.calls.metadata).not.toContain(interlinkIDs.idle)
    expect(fake.calls.metadata).not.toContain(interlinkIDs.caller)
    expect(rows[0]).toContain(`Session ${formatSessionIdShort(interlinkIDs.idle)}`)
    expect(rows[0]).not.toContain("Principal-Fable")
    expect(rows[0]).not.toContain("principal-fable")
    expect(rows[1]).not.toMatch(/principal/i)
    expect(frame.includes("Interlink contacts could not be loaded")).toBe(mode === "failed")
  },
)
