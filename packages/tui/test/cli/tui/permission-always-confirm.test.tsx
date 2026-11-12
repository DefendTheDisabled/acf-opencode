/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { approval, flat, mountApprovals } from "../../fixture/saved-approvals"
import { tmpdir } from "../../fixture/fixture"

function chooseAlways(prompt: Awaited<ReturnType<typeof mountApprovals>>) {
  prompt.app.mockInput.pressArrow("right")
  prompt.app.mockInput.pressArrow("right")
  prompt.app.mockInput.pressEnter()
}

test.each([80, 120])(
  "temporary choice shows its exact scope and sends the new decision at %i columns",
  async (width) => {
    await using root = await tmpdir()
    const prompt = await mountApprovals(root.path, { request: approval, width })
    try {
      await prompt.app.waitForFrame((frame) => frame.includes("Allow until restart"))
      await prompt.app.renderOnce()
      prompt.app.mockInput.pressArrow("right")
      await prompt.app.waitForFrame((frame) => flat(frame).includes("or you remove this approval"))
      const text = flat(prompt.app.captureCharFrame())
      expect(text).toContain("Allow once Allow until restart Always allow Reject")
      expect(text).toContain("This conversation and its subagents here")
      expect(text).not.toContain("settings reload")
      expect(text).not.toContain("hour by default")
      for (const scope of approval.save!) expect(text).toContain(scope)
      expect(prompt.replies()).toEqual([])
      prompt.app.mockInput.pressEnter()
      await prompt.app.waitFor(() => prompt.replies().length === 1)
      expect(prompt.replies()[0].body).toEqual({ decision: "session" })
    } finally {
      prompt.app.renderer.destroy()
    }
  },
)

test.each([80, 120])("Always requires a second confirmation with exact saved scope at %i columns", async (width) => {
  await using root = await tmpdir()
  const prompt = await mountApprovals(root.path, { request: approval, width })
  try {
    chooseAlways(prompt)
    await prompt.app.waitForFrame((frame) => frame.includes("until you remove it."))
    expect(prompt.replies()).toEqual([])
    const text = flat(prompt.app.captureCharFrame())
    expect(text).toContain("Action: external_directory")
    for (const scope of approval.save!) expect(text).toContain(scope)
    expect(text).not.toContain(approval.resources[0])
    expect(text).toContain("Confirm Cancel")
    prompt.app.mockInput.pressEnter()
    await prompt.app.waitFor(() => prompt.replies().length === 1)
    expect(prompt.replies()[0].body).toEqual({ decision: "always" })
    expect(prompt.replies()[0].url.pathname).toContain(`/permission/${approval.id}/reply`)
  } finally {
    prompt.app.renderer.destroy()
  }
})

test.each(["escape", "cancel"])("%s returns to the prompt without any reply or saved grant", async (method) => {
  await using root = await tmpdir()
  const prompt = await mountApprovals(root.path, { request: approval })
  try {
    chooseAlways(prompt)
    await prompt.app.waitForFrame((frame) => frame.includes("until you remove it."))
    if (method === "escape") prompt.app.mockInput.pressEscape()
    if (method === "cancel") {
      prompt.app.mockInput.pressArrow("right")
      prompt.app.mockInput.pressEnter()
    }
    await prompt.app.waitForFrame(
      (frame) => frame.includes("Permission required") && !frame.includes("until you remove it."),
    )
    expect(prompt.replies()).toEqual([])
    prompt.app.mockInput.pressEnter()
    await prompt.app.waitFor(() => prompt.replies().length === 1)
    expect(prompt.replies()[0].body).toEqual({ decision: "once" })
  } finally {
    prompt.app.renderer.destroy()
  }
})

test("a replacement request with no save cannot inherit the old confirmation", async () => {
  await using root = await tmpdir()
  const prompt = await mountApprovals(root.path, { request: approval })
  try {
    chooseAlways(prompt)
    await prompt.app.waitForFrame((frame) => frame.includes("until you remove it."))
    prompt.setRequest({ ...approval, id: "per_replacement", save: [] })
    await prompt.app.waitForFrame((frame) => frame.includes("Permission required") && !frame.includes("Always allow"))
    expect(prompt.app.captureCharFrame()).not.toContain("Allow until restart")
    prompt.app.mockInput.pressEnter()
    await prompt.app.waitFor(() => prompt.replies().length === 1)
    expect(prompt.replies()[0].body).toEqual({ decision: "once" })
    expect(prompt.replies()[0].url.pathname).toContain("per_replacement")
  } finally {
    prompt.app.renderer.destroy()
  }
})

test("expiry removes the confirmation without sending a reply", async () => {
  await using root = await tmpdir()
  const prompt = await mountApprovals(root.path, { request: approval })
  try {
    chooseAlways(prompt)
    await prompt.app.waitForFrame((frame) => frame.includes("until you remove it."))
    prompt.setRequest(undefined)
    await prompt.app.waitForFrame((frame) => !frame.includes("Confirm"))
    prompt.app.mockInput.pressEnter()
    await prompt.app.renderOnce()
    expect(prompt.replies()).toEqual([])
  } finally {
    prompt.app.renderer.destroy()
  }
})

test("confirmation fullscreen exposes more scope and Esc still cancels directly", async () => {
  await using root = await tmpdir()
  const scopes = Array.from({ length: 15 }, (_, index) => `C:/named/scope-${index}/*`)
  const prompt = await mountApprovals(root.path, { request: { ...approval, save: scopes }, width: 80 })
  try {
    chooseAlways(prompt)
    await prompt.app.waitForFrame((frame) => frame.includes("until you remove it."))
    prompt.app.mockInput.pressKey("f", { ctrl: true })
    await prompt.app.waitForFrame((frame) => frame.includes(scopes.at(-1)!))
    prompt.app.mockInput.pressEscape()
    await prompt.app.waitForFrame(
      (frame) => frame.includes("Permission required") && !frame.includes("until you remove it."),
    )
    expect(prompt.replies()).toEqual([])
  } finally {
    prompt.app.renderer.destroy()
  }
})

test.each(["once", "reject"] as const)(
  "unchanged control: %s sends one reply without an Always confirmation",
  async (decision) => {
    await using root = await tmpdir()
    const prompt = await mountApprovals(root.path, { request: approval })
    try {
      if (decision === "reject") {
        prompt.app.mockInput.pressArrow("right")
        prompt.app.mockInput.pressArrow("right")
        prompt.app.mockInput.pressArrow("right")
      }
      prompt.app.mockInput.pressEnter()
      await prompt.app.waitFor(() => prompt.replies().length === 1)
      expect(prompt.replies()[0].body).toEqual({ decision })
      expect(prompt.app.captureCharFrame()).not.toContain("until you remove it.")
    } finally {
      prompt.app.renderer.destroy()
    }
  },
)

test("MCP Always uses the same confirmation and wildcard action scope", async () => {
  await using root = await tmpdir()
  const prompt = await mountApprovals(root.path, {
    request: {
      ...approval,
      action: "mcp__database_query",
      save: ["*"],
      metadata: { reason: "Read the test database" },
    },
  })
  try {
    await prompt.app.waitForFrame((frame) => frame.includes("Read the test database"))
    chooseAlways(prompt)
    await prompt.app.waitForFrame((frame) => frame.includes("until you remove it."))
    expect(flat(prompt.app.captureCharFrame())).toContain(
      "This will always allow mcp__database_query for this project.",
    )
    expect(prompt.replies()).toEqual([])
    const confirm = prompt.app.renderer.root.findDescendantById("session.permission.action.confirm")!
    await prompt.app.mockMouse.click(confirm.x + 1, confirm.y)
    await prompt.app.waitFor(() => prompt.replies().length === 1)
    expect(prompt.replies()[0].body).toEqual({ decision: "always" })
  } finally {
    prompt.app.renderer.destroy()
  }
})
