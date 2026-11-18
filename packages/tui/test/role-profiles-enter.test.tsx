import { expect, jest, test } from "bun:test"
import { TextareaRenderable } from "@opentui/core"
import { directory, json } from "./fixture/tui-client"
import { createAppFixture } from "./fixture/app"

// Injected HTTP catalog proof, not proof that Core emits roleProfiles. The director owns that integrated mutant.
async function fixture(
  input: {
    profiles?: boolean
    missing?: boolean
    held?: boolean
    launch?: string
    width?: number
    pointer?: boolean
  } = {},
) {
  const changes: Array<{ type: string; body: unknown }> = []
  const pending = Promise.withResolvers<Response>()
  const requested = Promise.withResolvers<void>()
  const sent = Promise.withResolvers<void>()
  const modelCommitted = Promise.withResolvers<void>()
  const location = { directory, project: { id: "project", directory, canonical: directory } }
  const session = {
    id: `ses_${crypto.randomUUID()}`,
    projectID: "project",
    title: "Profile selection fixture",
    agent: "old",
    model: input.pointer ? undefined : { providerID: "demo", id: "first", variant: "high" },
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const entries = () => ({
    location,
    data: [
      {
        id: "build",
        mode: "primary",
        hidden: false,
        permissions: [],
        ...(input.profiles ? { roleProfiles: true } : {}),
        ...(input.pointer
          ? {
              model: { providerID: "demo", id: "first", variant: "high" },
              modelProfiles: [
                { alias: "first", model: { providerID: "demo", id: "first", variant: "high" } },
                { alias: "second-max", model: { providerID: "demo", id: "second", variant: "max" } },
              ],
              agentResolution: { old: { agent: "build", profile: "second-max" } },
            }
          : undefined),
      },
      ...(!input.missing && !input.pointer
        ? [
            {
              id: "old",
              mode: "subagent",
              hidden: true,
              permissions: [],
              ...(input.profiles ? { roleProfiles: true } : {}),
            },
          ]
        : []),
    ],
  })
  const setup = await createAppFixture({
    width: input.width,
    config: { animations: false },
    args: { sessionID: session.id, agent: input.launch },
    fetch: async (url, request) => {
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/config") return json([])
      if (url.pathname === "/api/agent") {
        requested.resolve()
        return input.held ? pending.promise : json(entries())
      }
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [
            {
              id: "first",
              providerID: "demo",
              name: "First",
              variants: [{ id: "high" }],
              cost: [],
              time: { released: 0 },
            },
            ...(input.pointer
              ? [
                  {
                    id: "second",
                    providerID: "demo",
                    name: "Second",
                    variants: [{ id: "max" }],
                    cost: [],
                    time: { released: 0 },
                  },
                ]
              : []),
          ],
        })
      if (url.pathname === "/api/command") return json({ location, data: [{ name: "review" }] })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      const type = url.pathname.match(/^\/api\/session\/[^/]+\/(agent|model|prompt|command|compact)$/)?.[1]
      if (!type || request.method !== "POST") return
      const body = await request.text()
      changes.push({ type, body: body ? JSON.parse(body) : undefined })
      if (type === "model") modelCommitted.resolve()
      if (type === "prompt" || type === "command" || type === "compact") {
        sent.resolve()
        return json({ data: {} })
      }
      return new Response(null, { status: 204 })
    },
  })
  await setup.ready
  await requested.promise
  await setup.waitForFrame(() => setup.renderer.currentFocusedRenderable instanceof TextareaRenderable)
  return {
    setup,
    changes,
    sent: sent.promise,
    modelCommitted: modelCommitted.promise,
    release: () => pending.resolve(json(entries())),
  }
}

test("an implicit legacy session with no stored model sends only its prompt, preserving the non-first pointer default", async () => {
  const state = await fixture({ profiles: true, pointer: true })
  try {
    await state.setup.waitForFrame((frame) => frame.includes("second") && frame.includes("max"))
    expect(state.changes).toEqual([])
    await state.setup.mockInput.typeText("let Core apply the pointer")
    state.setup.mockInput.pressEnter()
    await state.sent
    expect(state.changes.filter((change) => change.type === "agent" || change.type === "model")).toEqual([])
    expect(state.changes.at(-1)).toMatchObject({ type: "prompt", body: { text: "let Core apply the pointer" } })
  } finally {
    state.release()
    await state.setup[Symbol.asyncDispose]()
  }
})

test("hidden saved ID beats --agent; absent signal retains the native launch/default path", async () => {
  for (const profiles of [true, false]) {
    const state = await fixture({ profiles, launch: "build" })
    try {
      await state.setup.mockInput.typeText("ordinary Enter")
      state.setup.mockInput.pressEnter()
      await state.sent
      expect(state.changes.filter((change) => change.type === "agent")).toEqual(
        profiles ? [] : [{ type: "agent", body: { agent: "build" } }],
      )
      if (profiles)
        expect(state.changes.find((change) => change.type === "model")?.body).toEqual({
          model: { providerID: "demo", id: "first", variant: "high" },
        })
    } finally {
      state.release()
      await state.setup[Symbol.asyncDispose]()
    }
  }
})

test.each(["ordinary Enter", "", "/review selected input", "/compact"])(
  "missing saved ID refuses %j before switches/admission and retains its draft",
  async (text) => {
    const state = await fixture({ profiles: true, missing: true })
    try {
      if (text) await state.setup.mockInput.typeText(text)
      if (text === "/compact") await state.setup.waitForFrame((frame) => frame.includes("Compact session"))
      if (text.startsWith("/") && text !== "/compact") state.setup.mockInput.pressEscape()
      state.setup.mockInput.pressEnter()
      await state.setup.waitForFrame((frame) => frame.includes("Agent not found: old"))
      expect(state.changes).toEqual([])
      expect((state.setup.renderer.currentFocusedRenderable as TextareaRenderable).plainText).toBe(text)
    } finally {
      state.release()
      await state.setup[Symbol.asyncDispose]()
    }
  },
)

for (const profiles of [false, true]) {
  test.each(["keep this draft", "", "/review saved draft"])(
    `unknown catalog keeps native Enter/no-op and draft before later profiles=${profiles}: %j`,
    async (text) => {
      const state = await fixture({ profiles, held: true })
      try {
        if (text) await state.setup.mockInput.typeText(text)
        if (text.startsWith("/")) state.setup.mockInput.pressEscape()
        // Native Textarea Enter double-defers the IME submit. Complete those zero-delay callbacks BEFORE
        // releasing the catalog, rather than letting a late callback look like an automatic held-send replay.
        jest.useFakeTimers()
        try {
          ;(state.setup.renderer.currentFocusedRenderable as TextareaRenderable).submit()
          jest.advanceTimersByTime(0)
          await Promise.resolve()
          jest.advanceTimersByTime(0)
          await Promise.resolve()
        } finally {
          jest.useRealTimers()
        }
        await state.setup.renderOnce()
        expect(state.changes).toEqual([])
        expect(state.setup.captureCharFrame()).not.toContain("Agent catalog loading")
        expect(state.setup.captureCharFrame()).not.toContain("Agent not found")
        expect(state.setup.captureCharFrame()).not.toContain("old · not found")
        expect(state.setup.captureCharFrame()).not.toContain("loading/unavailable")
        state.release()
        await state.setup.waitForFrame((frame) => frame.includes(profiles ? "Old · first" : "Build"))
        expect(state.changes).toEqual([])
        expect((state.setup.renderer.currentFocusedRenderable as TextareaRenderable).plainText).toBe(text)
      } finally {
        state.release()
        await state.setup[Symbol.asyncDispose]()
      }
    },
  )

  test(`unknown catalog keeps native Compact without an agent switch, later profiles=${profiles}`, async () => {
    const state = await fixture({ profiles, held: true })
    try {
      await state.setup.mockInput.typeText("/compact")
      await state.setup.waitForFrame((frame) => frame.includes("Compact session"))
      state.setup.mockInput.pressEnter()
      await state.sent
      expect(state.changes.filter((change) => change.type === "compact")).toHaveLength(1)
      expect(state.changes.filter((change) => change.type === "agent" || change.type === "prompt")).toEqual([])
      expect(state.setup.captureCharFrame()).not.toContain("Agent catalog loading")
      state.release()
      await state.setup.waitForFrame((frame) => frame.includes(profiles ? "Old · first" : "Build"))
      expect(state.changes.filter((change) => change.type === "compact")).toHaveLength(1)
    } finally {
      state.release()
      await state.setup[Symbol.asyncDispose]()
    }
  })
}

test.each([40, 100])("missing identity remains visible before submission at %i columns", async (width) => {
  const state = await fixture({ profiles: true, missing: true, width })
  try {
    await state.setup.waitForFrame((frame) => frame.includes("old · not found"))
    expect(state.changes).toEqual([])
  } finally {
    state.release()
    await state.setup[Symbol.asyncDispose]()
  }
})

test.each(["", "/review chosen input", "/compact"])(
  "ready hidden identity preserves native %j commits",
  async (text) => {
    const state = await fixture({ profiles: true, launch: "build" })
    try {
      if (text) await state.setup.mockInput.typeText(text)
      if (text === "/compact") await state.setup.waitForFrame((frame) => frame.includes("Compact session"))
      if (text.startsWith("/") && text !== "/compact") state.setup.mockInput.pressEscape()
      state.setup.mockInput.pressEnter()
      await (text ? state.sent : state.modelCommitted)
      expect(state.changes.filter((change) => change.type === "agent")).toEqual([])
      expect(state.changes.find((change) => change.type === "model")?.body).toEqual({
        model: { providerID: "demo", id: "first", variant: "high" },
      })
      if (text) expect(state.changes.at(-1)?.type).toBe(text === "/compact" ? "compact" : "command")
    } finally {
      state.release()
      await state.setup[Symbol.asyncDispose]()
    }
  },
)
