/** @jsxImportSource @opentui/solid */
import { RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { PromptInterruptStatus } from "../../../src/component/prompt"

test("armed interrupt status renders visible warning text", async () => {
  const text = RGBA.fromHex("#ffffff")
  const subdued = RGBA.fromHex("#808080")
  const warning = RGBA.fromHex("#fbbf24")
  const app = await testRender(() => <PromptInterruptStatus armed text={text} subdued={subdued} warning={warning} />, {
    width: 30,
    height: 1,
  })

  try {
    await app.renderOnce()
    const line = app.renderer.currentRenderBuffer.getSpanLines()[0]!

    expect(line.spans.map((span) => span.text).join("")).toContain("esc again to interrupt")
    expect(line.spans.filter((span) => span.text.trim()).every((span) => span.fg.equals(warning))).toBeTrue()
  } finally {
    app.renderer.destroy()
  }
})

test("the interrupt status names the configured key (ACF CP-ocp-070)", async () => {
  const text = RGBA.fromHex("#ffffff")
  const app = await testRender(
    () => <PromptInterruptStatus armed={false} shortcut="ctrl+x k" text={text} subdued={text} warning={text} />,
    { width: 30, height: 1 },
  )
  try {
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("ctrl+x k interrupt")
    expect(app.captureCharFrame()).not.toContain("esc")
  } finally {
    app.renderer.destroy()
  }
})

test("an unbound interrupt names no key (ACF CP-ocp-070)", async () => {
  const text = RGBA.fromHex("#ffffff")
  const app = await testRender(
    () => <PromptInterruptStatus armed={false} shortcut="" text={text} subdued={text} warning={text} />,
    { width: 30, height: 1 },
  )
  try {
    await app.renderOnce()
    expect(app.captureCharFrame().trim()).toBe("interrupt")
  } finally {
    app.renderer.destroy()
  }
})

// ACF CP-ocp-122: while subagents run under the idle session, the hint names them, in the same present form.
test.each([
  [false, "ctrl+x k interrupt subagents"],
  [true, "esc again to interrupt subagents"],
] as const)("the interrupt status names subagents (armed %p)", async (armed, expected) => {
  const text = RGBA.fromHex("#ffffff")
  const app = await testRender(
    () => (
      <PromptInterruptStatus
        armed={armed}
        subagents
        shortcut={armed ? "esc" : "ctrl+x k"}
        text={text}
        subdued={text}
        warning={text}
      />
    ),
    { width: 40, height: 1 },
  )
  try {
    await app.renderOnce()
    expect(app.captureCharFrame().trim()).toBe(expected)
  } finally {
    app.renderer.destroy()
  }
})
