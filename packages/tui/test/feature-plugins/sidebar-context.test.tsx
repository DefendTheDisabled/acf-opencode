/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import type { Context } from "@opencode/plugin/tui/context"
import type { SessionInfo } from "@opencode/client"
import { createSignal } from "solid-js"
import { SidebarContext } from "../../src/feature-plugins/sidebar/context"

function context(options?: { cost?: number; tokens?: number; figure?: () => SessionInfo["acfContextFigure"] }) {
  const color = RGBA.fromInts(200, 200, 200)
  return {
    theme: { text: { base: color, muted: color } },
    data: {
      session: {
        get: () => ({ location: { directory: "/workspace" }, acfContextFigure: options?.figure?.() }),
        cost: () => options?.cost ?? 0,
        message: {
          list: () =>
            options?.tokens
              ? [
                  {
                    id: "message",
                    type: "assistant",
                    model: { providerID: "provider", id: "model" },
                    tokens: {
                      input: options.tokens,
                      output: 0,
                      reasoning: 0,
                      cache: { read: 0, write: 0 },
                    },
                  },
                ]
              : [],
        },
      },
      location: {
        model: { list: () => [] },
      },
    },
  } as unknown as Context
}

test("sidebar omits context before usage is available", async () => {
  const app = await testRender(() => <SidebarContext context={context()} sessionID="session" />, {
    width: 42,
    height: 8,
  })

  try {
    await app.renderOnce()
    expect(app.captureCharFrame()).not.toContain("Context")
    expect(app.captureCharFrame()).not.toContain("Not measured")
  } finally {
    app.renderer.destroy()
  }
})

test("sidebar shows available context usage", async () => {
  const app = await testRender(() => <SidebarContext context={context({ tokens: 1234 })} sessionID="session" />, {
    width: 42,
    height: 8,
  })

  try {
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("Context")
    expect(app.captureCharFrame()).toContain("1,234 tokens")
  } finally {
    app.renderer.destroy()
  }
})

test("sidebar renders the owner figure and status, updates reactively and falls back when absent", async () => {
  const [figure, set] = createSignal<SessionInfo["acfContextFigure"]>({ figure: 4200, limit: 10000, status: "failing" })
  const app = await testRender(
    () => <SidebarContext context={context({ tokens: 1234, figure })} sessionID="session" />,
    { width: 52, height: 10 },
  )
  try {
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("4,200 tokens")
    expect(app.captureCharFrame()).toContain("42% used")
    expect(app.captureCharFrame()).toContain("Context management: failing")
    set({ figure: 1000, limit: 10000, status: "absent" })
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("1,000 tokens")
    expect(app.captureCharFrame()).toContain("Context management: absent")
    if (process.env.CP097_METER_COST === "1") {
      const samples: number[] = []
      for (const i of Array.from({ length: 220 }, (_, i) => i)) {
        const start = performance.now()
        set({ figure: 4000 + i, limit: 10000, status: i % 2 ? "active" : "failing" })
        await app.renderOnce()
        if (i >= 20) samples.push(performance.now() - start)
      }
      samples.sort((a, b) => a - b)
      expect(app.captureCharFrame()).toContain("4,219 tokens")
      expect(app.captureCharFrame()).toContain("Context management: active")
      console.info(
        "CP097_METER_COST " +
          JSON.stringify({
            scope: "Solid figure update through native renderOnce; excludes transport/deserialization",
            warmup: 20,
            samples: samples.length,
            p50_ms: samples[99],
            p95_ms: samples[189],
            max_ms: samples.at(-1),
          }),
      )
    }
    set(undefined)
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("1,234 tokens")
    expect(app.captureCharFrame()).not.toContain("Context management:")
  } finally {
    app.renderer.destroy()
  }
})
