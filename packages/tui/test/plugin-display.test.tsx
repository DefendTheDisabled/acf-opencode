import { afterEach, expect, spyOn, test } from "bun:test"
import { InputRenderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import path from "node:path"
import { ConfigProvider, resolve, useConfig } from "../src/config"
import { RouteProvider, useRoute } from "../src/context/route"
import { TuiStartupProvider } from "../src/context/runtime"
import { createPluginContext, type Registry, type usePluginHost } from "../src/plugin/api"
import { createAppFixture } from "./fixture/app"
import { Locale } from "../src/util/locale"

const plugin = path.join(import.meta.dir, "fixture", "plugin", "display")

afterEach(() => Locale.setClock(undefined))

test("plugin route uses a supplied display title and preserves the titleless bytes", async () => {
  await using setup = await createAppFixture({ config: { animations: false, plugins: [plugin] } })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Display plugin ready"))
  const title = spyOn(setup.renderer, "setTerminalTitle")
  try {
    await setup.mockInput.pressKey("F7")
    await setup.waitForFrame((frame) => frame.includes("Plugin clock: unset"))
    expect(Buffer.from(title.mock.calls.at(-1)![0])).toEqual(Buffer.from("OC | display"))

    await setup.mockInput.pressKey("F8")
    await setup.renderOnce()
    expect(title.mock.calls.at(-1)?.[0]).toBe("OC | ISC jobs")

    await setup.mockInput.pressKey("F7")
    await setup.renderOnce()
    expect(Buffer.from(title.mock.calls.at(-1)![0])).toEqual(Buffer.from("OC | display"))
  } finally {
    title.mockRestore()
  }
})

test("plugin clock preserves unset and follows native Settings without a restart", async () => {
  await using setup = await createAppFixture({
    config: { animations: false, plugins: [plugin], keybinds: { "opencode.settings": "f6" } },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Display plugin ready"))
  await setup.mockInput.pressKey("F7")
  await setup.waitForFrame((frame) => frame.includes("Plugin clock: unset"))
  expect(setup.config().clock).toBeUndefined()
  const seen: string[] = []
  for (const _ of [0, 1]) {
    await setup.mockInput.pressKey("F6")
    await setup.waitForFrame((frame) => frame.includes("Settings"))
    await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof InputRenderable)
    await setup.mockInput.typeText("Clock")
    await setup.waitForFrame((frame) => /Clock\s+(12|24)-hour/.test(frame))
    await setup.mockInput.pressEnter()
    await setup.waitForFrame(() => setup.config().clock !== undefined && setup.config().clock !== seen.at(-1))
    const clock = setup.config().clock!
    seen.push(clock)
    await setup.mockInput.pressEscape()
    await setup.waitForFrame((frame) => frame.includes(`Plugin clock: ${clock}`))
  }
  expect(seen.toSorted()).toEqual(["12h", "24h"])
})

test("the clock getter is read-only and returns undefined again when the preference is cleared", async () => {
  let current: ReturnType<typeof usePluginHost>["config"] | undefined
  let context: ReturnType<typeof createPluginContext> | undefined
  function Consumer() {
    current = useConfig()
    const host = {
      app: {},
      client: {},
      keymap: {},
      shortcuts: {},
      keymapState: {},
      sessionTabs: {},
      config: current,
    } as unknown as ReturnType<typeof usePluginHost>
    const registry: Registry = { has: () => false, set() {}, remove() {}, active: () => true }
    context = createPluginContext({ host, id: "test", options: undefined, owned: [], registry })
    return <text>{context.clock ?? "unset"}</text>
  }
  const app = await testRender(
    () => (
      <ConfigProvider
        config={resolve({ clock: "24h" }, { terminalSuspend: true })}
        service={{ get: async () => ({}), update: async () => ({}) }}
      >
        <Consumer />
      </ConfigProvider>
    ),
    { width: 30, height: 5 },
  )
  try {
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("24h")
    expect(Object.getOwnPropertyDescriptor(context, "clock")?.get).toBeFunction()
    expect(Object.getOwnPropertyDescriptor(context, "clock")?.set).toBeUndefined()
    if (!current) throw new Error("Config missing")
    await current.update(() => {})
    await app.renderOnce()
    expect(context?.clock).toBeUndefined()
    expect(app.captureCharFrame()).toContain("unset")
  } finally {
    app.renderer.destroy()
  }
})

test.each([{ title: "ISC jobs", data: { job: "test" } }, { title: "" }, {}, { title: 42 }])(
  "startup plugin route retains only a string display title: %j",
  async (input) => {
    const initialRoute = { type: "plugin", id: "fixture.display", name: "display", ...input }
    const actual: Record<string, unknown>[] = []
    function Consumer() {
      actual.push({ ...useRoute().data })
      return <text>ready</text>
    }
    const app = await testRender(
      () => (
        <TuiStartupProvider value={{ initialRoute, skipInitialLoading: false }}>
          <RouteProvider>
            <Consumer />
          </RouteProvider>
        </TuiStartupProvider>
      ),
      { width: 30, height: 5 },
    )
    try {
      await app.renderOnce()
      expect(actual).toEqual([
        {
          type: "plugin",
          id: "fixture.display",
          name: "display",
          ...(typeof input.title === "string" ? { title: input.title } : {}),
          ...("data" in input ? { data: input.data } : {}),
        },
      ])
      expect(Object.hasOwn(actual[0]!, "title")).toBe(typeof input.title === "string")
      expect(Object.hasOwn(actual[0]!, "data")).toBe("data" in input)
    } finally {
      app.renderer.destroy()
    }
  },
)
