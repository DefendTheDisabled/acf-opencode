import { expect, test } from "bun:test"
import { readFile, stat } from "node:fs/promises"
import path from "node:path"
import { InputRenderable } from "@opentui/core"
import { saveDraft, takeDraft } from "../src/component/prompt/draft-stash"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { directory, json } from "./fixture/tui-client"

function info(id: string) {
  return {
    id,
    title: "Snapshot undo",
    projectID: "proj_test",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
}

test.each([false, true])(
  "message-action undo changes the composer only after successful admission (%s)",
  async (success) => {
    const id = `ses_snapshot_dialog_${crypto.randomUUID()}`
    const session = info(id)
    const requested = Promise.withResolvers<void>()
    const response = Promise.withResolvers<Response>()
    const staged = { messageID: "msg_boundary", restoreFiles: [], files: [] }
    const calls: string[] = []
    await using setup = await createAppFixture({
      width: 100,
      height: 30,
      config: { animations: false, tabs: { enabled: false } },
      args: { sessionID: id },
      fetch: (url) => {
        if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
        if (url.pathname === `/api/session/${id}`) return json({ data: session })
        if (url.pathname === `/api/session/${id}/inbox`) return json({ data: [] })
        if (url.pathname === `/api/session/${id}/message`)
          return json({
            data: [{ id: "msg_boundary", type: "user", text: "Earlier input", time: { created: 1 } }],
            cursor: {},
          })
        if (url.pathname === `/api/session/${id}/revert/stage`) {
          calls.push(url.pathname)
          requested.resolve()
          return response.promise
        }
      },
    })
    await setup.ready
    try {
      await setup.waitForFrame((frame) => frame.includes("Earlier input"))
      await setup.mockInput.typeText("Keep this draft")
      await setup.waitForFrame(() => setup.renderer.currentFocusedEditor?.plainText === "Keep this draft")
      const editor = setup.renderer.currentFocusedEditor
      const click = async (text: string) => {
        const frame = await setup.waitForFrame((value) => value.includes(text))
        const lines = frame.split("\n")
        const row = lines.findIndex((line) => line.includes(text))
        await setup.mockMouse.click(lines[row]!.indexOf(text) + 2, row)
      }
      await click("Earlier input")
      await click("Revert")
      await requested.promise
      await setup.waitForVisualIdle({ quietFrames: 1 })
      expect(editor?.plainText).toBe("Keep this draft")
      response.resolve(
        success
          ? json({ data: staged })
          : json(
              {
                _tag: "SnapshotRefusalError",
                reason: "incomplete_coverage",
                sessionID: id,
                message:
                  "Undo refused: Snapshot coverage is incomplete or cannot be verified in the selected range. No files or messages were changed.",
              },
              { status: 409 },
            ),
      )
      // Upstream appends the reverted prompt after the draft in that session's composer (draft-stash).
      const restored = "Keep this draft\n\nEarlier input"
      if (success) await setup.waitForFrame(() => editor?.plainText === restored)
      if (!success) await setup.waitForFrame((frame) => frame.includes("Undo refused"))
      expect(editor?.plainText).toBe(success ? restored : "Keep this draft")
      expect(calls).toHaveLength(1)
      expect(setup.captureCharFrame()).not.toContain("Undo messages only; files will not be restored")
    } finally {
      response.resolve(json({ data: staged }))
    }
  },
)

test.each([
  ["message", "accept"],
  ["message", "cancel"],
  ["command", "accept"],
  ["command", "cancel"],
  ["command", "native"],
  ["message", "pending"],
  ["command", "pending"],
  ["message", "pending-empty"],
  ["command", "pending-empty"],
] as const)("imported-history %s undo requires confirmation (%s)", async (ingress, choice) => {
  const id = `ses_imported_undo_${crypto.randomUUID()}`
  const pending = choice === "pending" || choice === "pending-empty"
  const restores = choice === "pending"
  const accepted = choice === "accept" || pending
  const session = {
    ...info(id),
    ...(pending
      ? {
          revert: {
            messageID: "msg_later",
            snapshot: "a".repeat(40),
            restoreFiles: restores ? ["fixture.txt"] : [],
            files: [],
          },
        }
      : {}),
  }
  const calls: unknown[] = []
  const label = restores ? "earlier pending undo" : "Undo messages only; files will not be restored"
  await using setup = await createAppFixture({
    width: 100,
    height: 35,
    config: { animations: false, tabs: { enabled: false } },
    args: { sessionID: id },
    fetch: async (url, request) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${id}`) return json({ data: session })
      if (url.pathname === `/api/session/${id}/inbox`) return json({ data: [] })
      if (url.pathname === `/api/session/${id}/interrupt`) return json({ interrupted: false })
      if (url.pathname === `/api/experimental/session/${id}/wait`) return new Response(null, { status: 204 })
      if (url.pathname === `/api/session/${id}/message`)
        return json({
          data: [
            ...(pending ? [{ id: "msg_later", type: "user", text: "Later input", time: { created: 2 } }] : []),
            { id: "msg_boundary", type: "user", text: "Earlier input", time: { created: 1 } },
          ],
          cursor: {},
        })
      if (url.pathname !== `/api/session/${id}/revert/stage`) return
      calls.push(await request.json())
      if (calls.length === 1 && choice !== "native")
        return json(
          {
            _tag: "SnapshotRefusalError",
            reason: "imported_history_files",
            sessionID: id,
            message: "Choose files:false",
          },
          { status: 409 },
        )
      return json({ data: { messageID: "msg_boundary", messagesOnly: true, restoreFiles: [], files: [] } })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Earlier input"))
  await setup.mockInput.typeText("Keep this draft")
  await setup.waitForFrame(() => setup.renderer.currentFocusedEditor?.plainText === "Keep this draft")
  const editor = setup.renderer.currentFocusedEditor
  if (ingress === "message") {
    for (const text of ["Earlier input", "Revert"]) {
      const frame = await setup.waitForFrame((value) => value.includes(text))
      const lines = frame.split("\n")
      const row = lines.findIndex((line) => line.includes(text))
      await setup.mockMouse.click(lines[row]!.indexOf(text) + 2, row)
    }
  }
  if (ingress === "command") {
    setup.mockInput.pressKey("p", { ctrl: true })
    await setup.waitForFrame(() => setup.renderer.currentFocusedRenderable instanceof InputRenderable)
    await setup.mockInput.typeText("Undo previous message")
    await setup.waitForFrame((frame) => frame.includes("Undo previous message"))
    setup.mockInput.pressEnter()
  }
  if (choice === "native") {
    await setup.waitForFrame(() => editor?.plainText === "Keep this draft\n\nEarlier input")
    expect(calls).toEqual([{ messageID: "msg_boundary" }])
    expect(setup.captureCharFrame()).not.toContain(label)
    return
  }
  await setup.waitForFrame((frame) => frame.includes(label))
  if (!restores) expect(setup.captureCharFrame()).not.toContain("earlier pending undo")
  expect(calls).toEqual([{ messageID: "msg_boundary" }])
  expect(editor?.plainText).toBe("Keep this draft")
  if (accepted) setup.mockInput.pressEnter()
  if (choice === "cancel") setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes(label))
  if (accepted) await setup.waitForFrame(() => editor?.plainText === "Keep this draft\n\nEarlier input")
  await setup.waitForVisualIdle({ quietFrames: 1 })
  expect(editor?.plainText).toBe(accepted ? "Keep this draft\n\nEarlier input" : "Keep this draft")
  expect(calls).toEqual([
    { messageID: "msg_boundary" },
    ...(accepted ? [{ messageID: "msg_boundary", files: false }] : []),
  ])
})

// UI-10: the composer a revert writes is its own session's, never the one on screen. Leaving A while its revert is
// staged unmounts A's composer and stashes its draft; the prompt then joins that draft, only once staging succeeds.
test.each([false, true])(
  "message-action undo that finishes after moving to another session changes only its own session's draft (%s)",
  async (success) => {
    const id = `ses_snapshot_dialog_${crypto.randomUUID()}`
    const otherID = `ses_snapshot_other_${crypto.randomUUID()}`
    const session = info(id)
    const other = { ...info(otherID), title: "Other session" }
    const requested = Promise.withResolvers<void>()
    const response = Promise.withResolvers<Response>()
    const staged = { messageID: "msg_boundary", restoreFiles: [], files: [] }
    const searched = { done: false }
    // A stashed draft without consuming it: take and put back in one synchronous step.
    const draft = (sessionID: string) => {
      const entry = takeDraft(sessionID)
      if (entry) saveDraft(sessionID, entry)
      return entry?.prompt.text
    }
    await using setup = await createAppFixture({
      width: 100,
      height: 30,
      config: { animations: false, tabs: { enabled: false } },
      args: { sessionID: id },
      fetch: (url) => {
        if (url.pathname === "/api/session") {
          const search = url.searchParams.get("search")
          if (search) searched.done = true
          return json({ data: [session, other].filter((item) => !search || item.title.includes(search)), cursor: {} })
        }
        if (url.pathname === `/api/session/${id}`) return json({ data: session })
        if (url.pathname === `/api/session/${otherID}`) return json({ data: other })
        if (url.pathname === `/api/session/${id}/inbox` || url.pathname === `/api/session/${otherID}/inbox`)
          return json({ data: [] })
        if (url.pathname === `/api/session/${id}/message`)
          return json({
            data: [{ id: "msg_boundary", type: "user", text: "Earlier input", time: { created: 1 } }],
            cursor: {},
          })
        if (url.pathname === `/api/session/${otherID}/message`)
          return json({
            data: [{ id: "msg_other", type: "user", text: "Other work", time: { created: 1 } }],
            cursor: {},
          })
        if (url.pathname === `/api/session/${id}/revert/stage`) {
          requested.resolve()
          return response.promise
        }
      },
    })
    await setup.ready
    try {
      await setup.waitForFrame((frame) => frame.includes("Earlier input"))
      await setup.mockInput.typeText("Keep this draft")
      await setup.waitForFrame(() => setup.renderer.currentFocusedEditor?.plainText === "Keep this draft")
      const click = async (text: string) => {
        const frame = await setup.waitForFrame((value) => value.includes(text))
        const lines = frame.split("\n")
        const row = lines.findIndex((line) => line.includes(text))
        await setup.mockMouse.click(lines[row]!.indexOf(text) + 2, row)
      }
      await click("Earlier input")
      await click("Revert")
      await requested.promise

      // Move to the other session while the revert is still being staged, and start a draft there.
      setup.mockInput.pressKey("x", { ctrl: true })
      setup.mockInput.pressKey("l")
      await setup.waitForFrame((frame) => frame.includes("Other session"))
      await setup.mockInput.typeText("Other")
      await setup.waitForFrame(() => searched.done)
      await setup.waitForVisualIdle({ quietFrames: 2 })
      setup.mockInput.pressEnter()
      await setup.waitForFrame((frame) => frame.includes("Other work") && !frame.includes("Earlier input"))
      expect(draft(id)).toBe("Keep this draft")
      await setup.mockInput.typeText("Other draft")
      await setup.waitForFrame(() => setup.renderer.currentFocusedEditor?.plainText === "Other draft")
      const editor = setup.renderer.currentFocusedEditor

      response.resolve(
        success
          ? json({ data: staged })
          : json(
              {
                _tag: "SnapshotRefusalError",
                reason: "incomplete_coverage",
                sessionID: id,
                message:
                  "Undo refused: Snapshot coverage is incomplete or cannot be verified in the selected range. No files or messages were changed.",
              },
              { status: 409 },
            ),
      )
      // Upstream appends the reverted prompt after the stashed draft of the session it came from.
      const restored = "Keep this draft\n\nEarlier input"
      if (success) await setup.waitForFrame(() => draft(id) === restored)
      if (!success) await setup.waitForFrame((frame) => frame.includes("Undo refused"))
      expect(draft(id)).toBe(success ? restored : "Keep this draft")
      expect(editor?.plainText).toBe("Other draft")
      expect(draft(otherID)).toBeUndefined()
    } finally {
      response.resolve(json({ data: staged }))
    }
  },
)

test.each(["dialog", "permission", "form"] as const)(
  "Snapshot acknowledgement waits for %s, retains recovery, and persists only actual confirmation",
  async (blocker) => {
    await using temporary = await tmpdir()
    const id = `ses_snapshot_ack_${crypto.randomUUID()}`
    const session = info(id)
    const notice = {
      scope: "fixture-scope",
      episode: crypto.randomUUID(),
      ordinal: 1,
      fingerprint: "capture:prepare",
      condition: "capture (prepare)",
      notice: "first" as const,
      text: "Snapshot capture failed — capture (prepare).\nCapture failure prevents /undo from reverting file changes made during this turn.",
      acknowledge: true,
    }
    const user = { id: "msg_boundary", type: "user", text: "Earlier input", time: { created: 0 } }
    const failure = {
      id: "msg_snapshot",
      type: "assistant",
      agent: "build",
      model: { providerID: "test", id: "test" },
      content: [],
      time: { created: 1 },
      snapshotCoverage: { status: "uncovered" },
      snapshotNotice: notice,
    }
    const recovered = {
      ...failure,
      finish: "stop",
      cost: 0,
      tokens: session.tokens,
      time: { created: 1, completed: 2 },
      snapshotNotice: { ...notice, resumed: true },
    }
    const permission = { id: "per_snapshot", sessionID: id, action: "shell", resources: ["fixture-only command"] }
    const form = {
      id: "frm_snapshot",
      sessionID: id,
      title: "Fixture question",
      fields: [{ key: "answer", type: "string", title: "Answer" }],
    }
    let blocked = true
    let registered = false
    let repaired = false
    const fetch = (url: URL) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${id}`) return json({ data: session })
      if (url.pathname === `/api/session/${id}/inbox`) return json({ data: [] })
      if (url.pathname === `/api/session/${id}/message`)
        return json({ data: [user, ...(registered ? [repaired ? recovered : failure] : [])], cursor: {} })
      if (url.pathname === `/api/session/${id}/permission`)
        return json({ data: blocked && blocker === "permission" ? [permission] : [] })
      if (url.pathname === `/api/session/${id}/form`) return json({ data: blocked && blocker === "form" ? [form] : [] })
    }
    const key = JSON.stringify([notice.scope, notice.episode])
    const acknowledgement = path.join(temporary.path, "test", "tui", "snapshot-acknowledgements.json")
    const exists = () =>
      stat(acknowledgement).then(
        () => true,
        () => false,
      )
    const recorded = () =>
      readFile(acknowledgement, "utf8")
        .then((text) => JSON.parse(text) as Record<string, unknown>)
        .catch(() => ({}) as Record<string, unknown>)
    {
      await using setup = await createAppFixture({
        width: 120,
        height: 45,
        state: temporary.path,
        config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
        args: { sessionID: id },
        fetch,
      })
      await setup.ready
      if (blocker === "dialog") {
        const frame = await setup.waitForFrame((frame) => frame.includes("Earlier input"))
        const lines = frame.split("\n")
        const row = lines.findIndex((line) => line.includes("Earlier input"))
        await setup.mockMouse.click(lines[row]!.indexOf("Earlier input") + 2, row)
        await setup.waitForFrame((frame) => frame.includes("Revert"))
      }
      if (blocker !== "dialog")
        await setup.waitForFrame((frame) => frame.includes(blocker === "form" ? form.title : permission.resources[0]!))
      registered = true
      setup.events.emit({
        id: "evt_snapshot_failed",
        created: 1,
        type: "session.step.started",
        durable: { aggregateID: id, seq: 1, version: 1 },
        data: {
          sessionID: id,
          assistantMessageID: failure.id,
          agent: "build",
          model: failure.model,
          started: 1,
          snapshotCoverage: { status: "uncovered" },
          snapshotNotice: notice,
        },
      })
      await setup.waitForFrame((frame) => frame.includes("Snapshot capture failed"))
      expect(setup.captureCharFrame()).not.toContain("Details are in the transcript.")
      expect(await exists()).toBe(false)
      repaired = true
      setup.events.emit({
        id: "evt_snapshot_recovered",
        created: 2,
        type: "session.step.ended",
        durable: { aggregateID: id, seq: 2, version: 1 },
        data: {
          sessionID: id,
          assistantMessageID: failure.id,
          finish: "stop",
          cost: 0,
          tokens: session.tokens,
          snapshotCoverage: { status: "uncovered" },
          snapshotNotice: recovered.snapshotNotice,
        },
      })
      await setup.waitForFrame((frame) => frame.includes("Snapshot capture is working again."))
      expect(setup.captureCharFrame()).not.toContain("Details are in the transcript.")
      expect(await exists()).toBe(false)
      blocked = false
      if (blocker === "dialog") setup.mockInput.pressEscape()
      if (blocker === "permission")
        setup.events.emit({
          id: "evt_permission_replied",
          created: 3,
          type: "permission.replied",
          data: { sessionID: id, requestID: permission.id, reply: "once" },
        })
      if (blocker === "form")
        setup.events.emit({
          id: "evt_form_replied",
          created: 3,
          type: "form.replied",
          data: { sessionID: id, id: form.id, answer: {} },
        })
      await setup.waitForFrame((frame) => frame.includes("Snapshot capture failed and is working again."))
      expect(await exists()).toBe(false)
      setup.mockInput.pressEnter()
      await setup.waitForFrame((frame) => !frame.includes("Snapshot capture failed and is working again."))
      // Persistence is asynchronous disk work, not a frame budget. Wait for its actual atomic file publication.
      const deadline = Date.now() + 2000
      while ((await recorded())[key] !== true && Date.now() < deadline) await Bun.sleep(10)
      expect((await recorded())[key]).toBe(true)
    }
    {
      await using setup = await createAppFixture({
        width: 120,
        height: 45,
        state: temporary.path,
        config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
        args: { sessionID: id },
        fetch,
      })
      await setup.ready
      const frame = await setup.waitForFrame((frame) => frame.includes("Snapshot capture is working again."))
      expect(frame).not.toContain("Snapshot capture failed and is working again.")
      expect(frame).not.toContain("Details are in the transcript.")
    }
  },
)

test.each([
  { name: "unavailable preview", restoreFiles: ["a.ts"], snapshot: "saved", preview: true, messagesOnly: false },
  { name: "known empty preview", restoreFiles: [], files: [], preview: false, messagesOnly: false },
  { name: "messages-only history", restoreFiles: [], files: [], preview: false, messagesOnly: true },
])("renders $name without conflating missing and empty file lists", async (fixture) => {
  const id = `ses_snapshot_preview_${crypto.randomUUID()}`
  const session = {
    ...info(id),
    revert: {
      messageID: "msg_boundary",
      restoreFiles: fixture.restoreFiles,
      files: fixture.files,
      snapshot: fixture.snapshot,
      messagesOnly: fixture.messagesOnly,
    },
  }
  await using setup = await createAppFixture({
    width: 120,
    height: 35,
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
    args: { sessionID: id },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${id}`) return json({ data: session })
      if (url.pathname === `/api/session/${id}/inbox`) return json({ data: [] })
      if (url.pathname === `/api/session/${id}/message`)
        return json({
          data: [{ id: "msg_boundary", type: "user", text: "Earlier input", time: { created: 1 } }],
          cursor: {},
        })
    },
  })
  await setup.ready
  const frame = await setup.waitForFrame((frame) => frame.includes("1 message reverted"))
  expect(frame.includes("File preview unavailable.")).toBe(fixture.preview)
  expect(frame.includes("Only message history was changed; file snapshots were unavailable.")).toBe(
    fixture.messagesOnly,
  )
  if (fixture.preview) expect(frame).toContain("1 selected file.")
})
