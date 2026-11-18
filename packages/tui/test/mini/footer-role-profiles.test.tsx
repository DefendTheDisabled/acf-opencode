import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { RunModelSelectBody, RUN_COMMAND_PANEL_ROWS } from "../../src/mini/footer.command"
import { RUN_THEME_FALLBACK } from "../../src/mini/theme"
import { runProviders } from "../../src/mini/catalog.shared"
import type { RunAgent, RunInput } from "../../src/mini/types"
import { catalogModel, catalogProvider } from "./fixture/catalog"

test.each([true, false])(
  "Mini's one native model list annotates profile membership only with the derived signal: %p",
  async (enabled) => {
    const providers = runProviders(
      [catalogProvider("demo", "Demo")],
      [
        catalogModel({ id: "zeta", providerID: "demo", name: "Zeta native model", variants: ["low", "high"] }),
        catalogModel({ id: "alpha", providerID: "demo", name: "Alpha native model", variants: ["low", "high"] }),
      ],
    )
    const agent: RunAgent = {
      id: "retained",
      name: "Retained",
      hidden: true,
      mode: "subagent",
      ...(enabled ? { roleProfiles: true } : {}),
      // Deliberately opposite native order: annotation must not turn this into a profile picker.
      modelProfiles: [
        { alias: "zeta-profile", model: { providerID: "demo", id: "zeta", variant: "high" } },
        { alias: "alpha-profile", model: { providerID: "demo", id: "alpha", variant: "low" } },
      ],
    }
    const selected: NonNullable<RunInput["model"]>[] = []
    const app = await testRender(
      () => (
        <box width={100} height={RUN_COMMAND_PANEL_ROWS}>
          <RunModelSelectBody
            theme={() => RUN_THEME_FALLBACK.footer}
            providers={() => providers}
            current={() => ({ providerID: "demo", modelID: "zeta" })}
            agent={() => agent}
            onClose={() => {}}
            onSelect={(model) => selected.push(model)}
          />
        </box>
      ),
      { width: 100, height: RUN_COMMAND_PANEL_ROWS + 1 },
    )
    try {
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame.match(/Alpha native model/g)).toHaveLength(1)
      expect(frame.match(/Zeta native model/g)).toHaveLength(1)
      expect(frame.indexOf("Alpha native model")).toBeLessThan(frame.indexOf("Zeta native model"))
      expect(frame).toContain("current")
      expect(frame.includes("alpha-profile · low")).toBe(enabled)
      expect(frame.includes("zeta-profile · high")).toBe(enabled)
      app.mockInput.pressEnter()
      await app.renderOnce()
      expect(selected).toEqual([{ providerID: "demo", modelID: "zeta" }])
    } finally {
      app.renderer.currentFocusedRenderable?.blur()
      app.renderer.currentFocusedEditor?.blur()
      app.renderer.destroy()
    }
  },
)
