/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { approval, flat, mountApprovals, saved, temporary } from "../fixture/saved-approvals"
import { tmpdir } from "../fixture/fixture"
import { json } from "../fixture/tui-client"
import { Locale } from "../../src/util/locale"

test.each([80, 120])(
  "both sections are shown and temporary removal uses its session endpoint at %i columns",
  async (width) => {
    await using root = await tmpdir()
    const prompt = await mountApprovals(root.path, { width, sessionID: approval.sessionID })
    try {
      await prompt.app.waitForFrame(
        (frame) => frame.includes("Until restart, this conversation") && frame.includes("Saved for this project"),
      )
      expect(flat(prompt.app.captureCharFrame())).toContain("server restarts or you remove this approval.")
      expect(flat(prompt.app.captureCharFrame())).not.toContain("settings reload")
      const listing = prompt.requests.find((request) => request.url.pathname.endsWith("/permission/temporary"))!
      expect(listing.url.pathname).toBe(`/api/experimental/session/${approval.sessionID}/permission/temporary`)
      prompt.app.mockInput.pressKey("d", { ctrl: true })
      await prompt.app.waitForFrame((frame) => frame.includes("Press ctrl+d again"))
      expect(prompt.deletes()).toEqual([])
      expect(prompt.app.captureCharFrame()).toContain(`Resource: ${temporary[0].resource}`)
      prompt.app.mockInput.pressKey("d", { ctrl: true })
      await prompt.app.waitForFrame((frame) => frame.includes(`Resource: ${temporary[1].resource}`))
      expect(prompt.deletes().map((request) => request.url.pathname)).toEqual([
        `/api/experimental/session/${approval.sessionID}/permission/temporary/${temporary[0].id}`,
      ])
      expect(prompt.app.captureCharFrame()).toContain(saved[0].resource)
    } finally {
      prompt.app.renderer.destroy()
    }
  },
)

test("a no-longer-present temporary row reports the mismatch and refreshes, not a false revocation", async () => {
  await using root = await tmpdir()
  const state = { moved: false }
  const prompt = await mountApprovals(root.path, {
    sessionID: approval.sessionID,
    fetch: (url, request) => {
      if (request.method === "DELETE" && url.pathname.includes("/permission/temporary/")) {
        state.moved = true
        return json({ data: false })
      }
      if (state.moved && url.pathname.endsWith("/permission/temporary")) return json({ data: [] })
    },
  })
  try {
    await prompt.app.waitForFrame((frame) => frame.includes(temporary[0].resource))
    prompt.app.mockInput.pressKey("d", { ctrl: true })
    await prompt.app.waitForFrame((frame) => frame.includes("Press ctrl+d again"))
    prompt.app.mockInput.pressKey("d", { ctrl: true })
    await prompt.app.waitForFrame((frame) => flat(frame).includes("Approval was not present in this location"))
    await prompt.app.waitForFrame((frame) => !frame.includes(temporary[0].resource))
    expect(prompt.deletes()).toHaveLength(1)
    expect(
      prompt.requests.filter(
        (request) => request.method === "GET" && request.url.pathname.endsWith("/permission/temporary"),
      ),
    ).toHaveLength(2)
    expect(prompt.app.captureCharFrame()).toContain(saved[0].resource)
  } finally {
    prompt.app.renderer.destroy()
  }
})

test.each([false, true])(
  "lists the viewed project's approvals and removes only the selected saved ID (new designs: %s)",
  async (newDesigns) => {
    await using root = await tmpdir()
    const prompt = await mountApprovals(root.path, { viewed: `${root.path}/viewed`, newDesigns })
    try {
      await prompt.app.waitForFrame((frame) => frame.includes(saved[0].resource))
      const list = prompt.requests.find((request) => request.url.pathname === "/api/permission/saved")!
      expect(prompt.requests.some((request) => request.url.pathname.endsWith("/permission/temporary"))).toBe(false)
      expect(list.url.searchParams.get("projectID")).toBe("proj_viewed")
      expect(flat(prompt.app.captureCharFrame())).toContain(Locale.datetime(saved[0].time.created))
      prompt.app.mockInput.pressArrow("down")
      await prompt.app.waitForFrame((frame) => frame.includes(`Action: ${saved[1].action}`))
      prompt.app.mockInput.pressKey("d", { ctrl: true })
      await prompt.app.waitForFrame((frame) => frame.includes("Press ctrl+d again"))
      expect(prompt.deletes()).toEqual([])
      prompt.app.mockInput.pressKey("d", { ctrl: true })
      await prompt.app.waitFor(() => prompt.deletes().length === 1)
      await prompt.app.waitForFrame((frame) => !frame.includes(saved[1].resource))
      expect(prompt.deletes()[0].url.pathname).toBe(`/api/permission/saved/${saved[1].id}`)
      expect(prompt.app.captureCharFrame()).toContain(saved[0].resource)
      prompt.app.mockInput.pressEscape()
      await prompt.app.waitForFrame((frame) => !frame.includes("Saved approvals"))
      expect(prompt.deletes()).toHaveLength(1)
    } finally {
      prompt.app.renderer.destroy()
    }
  },
)

test.each(["move", "filter"])("%s disarms removal; Esc never deletes", async (method) => {
  await using root = await tmpdir()
  const prompt = await mountApprovals(root.path)
  try {
    await prompt.app.waitForFrame((frame) => frame.includes(saved[0].resource))
    prompt.app.mockInput.pressKey("d", { ctrl: true })
    await prompt.app.waitForFrame((frame) => frame.includes("Press ctrl+d again"))
    if (method === "move") prompt.app.mockInput.pressArrow("down")
    if (method === "filter") await prompt.app.mockInput.typeText("mcp__")
    await prompt.app.waitForFrame((frame) => !frame.includes("Press ctrl+d again"))
    prompt.app.mockInput.pressKey("d", { ctrl: true })
    await prompt.app.waitForFrame((frame) => frame.includes("Press ctrl+d again"))
    expect(prompt.deletes()).toEqual([])
    prompt.app.mockInput.pressEscape()
    await prompt.app.waitForFrame((frame) => !frame.includes("Saved approvals"))
    expect(prompt.deletes()).toEqual([])
  } finally {
    prompt.app.renderer.destroy()
  }
})

test("removing a middle row keeps details attached to the actual highlighted row", async () => {
  await using root = await tmpdir()
  const third = { ...saved[1], id: "psv_third", action: "grep", resource: "C:/third/*" }
  const prompt = await mountApprovals(root.path, { rows: [...saved, third] })
  try {
    await prompt.app.waitForFrame((frame) => frame.includes(saved[0].resource))
    prompt.app.mockInput.pressArrow("down")
    await prompt.app.waitForFrame((frame) => frame.includes(`Action: ${saved[1].action}`))
    prompt.app.mockInput.pressKey("d", { ctrl: true })
    await prompt.app.waitForFrame((frame) => frame.includes("Press ctrl+d again"))
    prompt.app.mockInput.pressKey("d", { ctrl: true })
    await prompt.app.waitForFrame((frame) => frame.includes("Action: grep"))
    expect(prompt.deletes()[0].url.pathname).toBe(`/api/permission/saved/${saved[1].id}`)
    prompt.app.mockInput.pressKey("d", { ctrl: true })
    await prompt.app.waitForFrame((frame) => frame.includes("Press ctrl+d again"))
    expect(prompt.app.captureCharFrame()).toContain("Resource: C:/third/*")
    prompt.app.mockInput.pressKey("d", { ctrl: true })
    await prompt.app.waitFor(() => prompt.deletes().length === 2)
    expect(prompt.deletes()[1].url.pathname).toBe("/api/permission/saved/psv_third")
  } finally {
    prompt.app.renderer.destroy()
  }
})

test("clearing a filter keeps details on the actual first row", async () => {
  await using root = await tmpdir()
  const prompt = await mountApprovals(root.path)
  try {
    await prompt.app.waitForFrame((frame) => frame.includes(saved[0].resource))
    await prompt.app.mockInput.typeText("mcp__")
    await prompt.app.waitForFrame((frame) => frame.includes(`Action: ${saved[1].action}`))
    prompt.app.mockInput.pressKey("u", { ctrl: true })
    await prompt.app.waitForFrame((frame) => frame.includes("Action: external_directory"))
    prompt.app.mockInput.pressKey("d", { ctrl: true })
    await prompt.app.waitForFrame((frame) => frame.includes("Press ctrl+d again"))
    expect(prompt.app.captureCharFrame()).toContain(`Resource: ${saved[0].resource}`)
    expect(prompt.deletes()).toEqual([])
  } finally {
    prompt.app.renderer.destroy()
  }
})

test("empty, loading and failed list states are distinct", async () => {
  await using root = await tmpdir()
  for (const kind of ["empty", "pending", "error"] as const) {
    const pending = Promise.withResolvers<Response>()
    const prompt = await mountApprovals(root.path, {
      rows: [],
      fetch: (url) => {
        if (url.pathname !== "/api/permission/saved") return
        if (kind === "pending") return pending.promise
        return kind === "error" ? new Response("list unavailable", { status: 500 }) : json({ data: [] })
      },
    })
    try {
      const expected =
        kind === "empty"
          ? "No saved approvals"
          : kind === "pending"
            ? "Loading saved approvals"
            : "Could not load saved approvals"
      await prompt.app.waitForFrame((frame) => frame.includes(expected))
      prompt.app.mockInput.pressKey("d", { ctrl: true })
      await prompt.app.renderOnce()
      expect(prompt.deletes()).toEqual([])
    } finally {
      pending.resolve(json({ data: [] }))
      prompt.app.renderer.destroy()
    }
  }
})

test("a failed removal keeps its row and reports the API error", async () => {
  await using root = await tmpdir()
  const prompt = await mountApprovals(root.path, {
    fetch: (url, input) =>
      input.method === "DELETE" ? new Response("remove unavailable", { status: 500 }) : undefined,
  })
  try {
    await prompt.app.waitForFrame((frame) => frame.includes(saved[0].resource))
    prompt.app.mockInput.pressKey("d", { ctrl: true })
    await prompt.app.waitForFrame((frame) => frame.includes("Press ctrl+d again"))
    prompt.app.mockInput.pressKey("d", { ctrl: true })
    await prompt.app.waitForFrame((frame) => frame.includes("Could not remove approval"))
    expect(prompt.deletes()).toHaveLength(1)
    expect(prompt.app.captureCharFrame()).toContain(saved[0].resource)
  } finally {
    prompt.app.renderer.destroy()
  }
})

test.each([80, 120])("the selected full scope is not shortened at %i columns", async (width) => {
  await using root = await tmpdir()
  const resource = `C:/named[folder]/${"very-long-exact-path/".repeat(6)}END_OF_SAVED_SCOPE?.txt`
  const prompt = await mountApprovals(root.path, { width, rows: [{ ...saved[0], resource }] })
  try {
    await prompt.app.waitForFrame((frame) =>
      frame.replace(/[│┃\u2580-\u259f\s]/g, "").includes("END_OF_SAVED_SCOPE?.txt"),
    )
    expect(prompt.app.captureCharFrame().replace(/[│┃\u2580-\u259f\s]/g, "")).toContain(resource)
  } finally {
    prompt.app.renderer.destroy()
  }
})

test("long selected scopes remain keyboard-scrollable", async () => {
  await using root = await tmpdir()
  const resource = `C:/named/${"long-scope-segment/".repeat(35)}END_OF_SAVED_SCOPE`
  const prompt = await mountApprovals(root.path, { width: 80, rows: [{ ...saved[0], resource }] })
  try {
    await prompt.app.waitForFrame((frame) => frame.includes("Resource:"))
    expect(prompt.app.captureCharFrame()).not.toContain("END_OF_SAVED_SCOPE")
    for (let index = 0; index < 6; index++) {
      prompt.app.mockInput.pressKey("\x1b[6~")
      await prompt.app.renderOnce()
    }
    await prompt.app.waitForFrame((frame) => frame.replace(/[│┃\s]/g, "").includes("END_OF_SAVED_SCOPE"))
    expect(prompt.deletes()).toEqual([])
  } finally {
    prompt.app.renderer.destroy()
  }
})
