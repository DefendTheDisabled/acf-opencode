// ACF: CP-int-014b — exercise the public accessor against the real LocalProvider, not a copy of its colour rule.
import { expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { createPluginContext, type Registry, type usePluginHost } from "../src/plugin/api"
import { agent, renderLocal } from "./fixture/local"

type Setup = Awaited<ReturnType<typeof renderLocal>>

function pluginAgent(setup: Setup) {
  // Unrelated, eagerly read host services only need a shape; colour inputs are the real native providers.
  const host = {
    app: {},
    client: {},
    keymap: {},
    shortcuts: {},
    keymapState: {},
    sessionTabs: {},
    local: setup.local,
    data: setup.data,
    location: setup.location,
    themes: setup.themes,
  } as unknown as ReturnType<typeof usePluginHost>
  const registry: Registry = { has: () => false, set() {}, remove() {}, active: () => true }
  return createPluginContext({ host, id: "test", options: undefined, owned: [], registry }).ui.agent
}

test.each([false, true])(
  "configured, visible-list palette and unknown colours match native resolution for a raw server list (new designs: %s)",
  async (enabled) => {
    let reads = 0
    await using setup = await renderLocal({
      agents: [
        { ...agent("hidden"), hidden: true, color: "#abcdef" },
        agent("first"),
        { ...agent("child"), mode: "subagent" },
        { ...agent("configured"), color: "#123456" },
        agent("last"),
      ],
      config: { experimental: { "new-designs": enabled } },
      fetch: () => {
        reads++
        return undefined
      },
    })
    const api = pluginAgent(setup)
    const raw = setup.data.location.agent.list()!
    const before = JSON.stringify(raw)
    const count = reads
    const step = enabled ? 400 : 200
    const palette = setup.themes.currentTokens().categorical
    const second = palette.find((scale) => !scale[step].equals(palette[0][step]))!

    expect(api.color("configured").equals(RGBA.fromHex("#123456"))).toBeTrue()
    expect(api.color("first").equals(palette[0][step])).toBeTrue()
    // A subagent is visible for colouring; a hidden agent never consumes a palette position.
    expect(api.color("child").equals(second[step])).toBeTrue()
    expect(api.color("missing").equals(palette[0][step])).toBeTrue()
    expect(api.color("hidden").equals(palette[0][step])).toBeTrue()
    for (const id of ["first", "child", "configured", "last", "hidden", "missing"]) {
      const native = setup.local.agent.color(id)
      expect(api.color(id).equals(native)).toBeTrue()
      expect(api.color(id, raw).equals(native)).toBeTrue()
    }
    // An explicit empty catalog is not the omitted/current-location default.
    expect(api.color("configured", []).equals(palette[0][step])).toBeTrue()
    expect(api.color("configured", []).equals(api.color("configured"))).toBeFalse()
    expect(JSON.stringify(raw)).toBe(before)
    expect(reads).toBe(count)
    // Discrimination: using the legacy step is not an equivalent result under the experiment.
    if (enabled) expect(api.color("first").equals(palette[0][200])).toBeFalse()
  },
)

test.each([false, true])(
  "a caller-held raw catalog uses that project's order without changing the current location (new designs: %s)",
  async (enabled) => {
    const config = { experimental: { "new-designs": enabled } }
    await using current = await renderLocal({
      config,
      agents: [{ ...agent("shared"), color: "#123456" }, agent("other")],
    })
    await using foreign = await renderLocal({
      config,
      agents: [{ ...agent("hidden"), hidden: true }, agent("other"), agent("shared")],
    })
    const api = pluginAgent(current)
    const raw = foreign.data.location.agent.list()!
    const before = JSON.stringify(raw)
    expect(api.color("shared").equals(RGBA.fromHex("#123456"))).toBeTrue()
    expect(api.color("shared", raw).equals(foreign.local.agent.color("shared"))).toBeTrue()
    expect(api.color("shared", raw).equals(api.color("shared"))).toBeFalse()
    expect(api.color("other", raw).equals(foreign.local.agent.color("other"))).toBeTrue()
    expect(api.color("hidden", raw).equals(foreign.local.agent.color("hidden"))).toBeTrue()
    expect(api.color("missing", raw).equals(foreign.local.agent.color("missing"))).toBeTrue()
    expect(JSON.stringify(raw)).toBe(before)
    expect(current.location.ref).toBeUndefined()
  },
)
