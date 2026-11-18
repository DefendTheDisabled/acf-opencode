import { afterAll, expect, test } from "bun:test"
import { createComponent } from "solid-js"
import { createRequire } from "node:module"

// The real browser component already omits the suffix. Isolate its DOM lifetime from other unit files.
// Compile production TSX with the same Solid presets as Vite, as the app's model-selection fixture does.
const require = createRequire(import.meta.url)

const solid = createRequire(require.resolve("vite-plugin-solid"))

const { transformSync } = solid("@babel/core")

Bun.plugin({
  name: "task-card-solid-context",
  setup(build) {
    build.onLoad({ filter: /\.tsx$/ }, async (args) => ({
      contents: transformSync(await Bun.file(args.path).text(), {
        filename: args.path,
        presets: [solid.resolve("babel-preset-solid"), solid.resolve("@babel/preset-typescript")],
      }).code,
      loader: "js",
    }))
  },
})

const { render } = await import("solid-js/web")

const { DataProvider } = await import("../../../session-ui/src/context/data")

const { ToolRegistry } = await import("../../../session-ui/src/tools/tool-renderer")

const opus = { providerID: "anthropic", id: "opus-5-5", variant: "xhigh" }

const captures: { name: string; html: string }[] = []

afterAll(async () => {
  if (process.env.ROW4_F3_CAPTURE_ROOT)
    await Bun.write(`${process.env.ROW4_F3_CAPTURE_ROOT}/web-cards.json`, JSON.stringify(captures, null, 2))
})

const cases = [
  { name: "full launch selection", metadata: { agent: "associate", model: opus }, title: "associate:opus-5-5" },
  { name: "legacy metadata absent", metadata: {}, title: "Associate-Opus" },
  { name: "partial launch selection", metadata: { agent: "associate" }, title: "Associate-Opus" },
  { name: "malformed launch selection", metadata: { agent: "associate", model: { id: 1 } }, title: "Associate-Opus" },
  { name: "missing description", metadata: { agent: "associate", model: opus }, title: "associate:opus-5-5" },
] as const

for (const input of cases) {
  test(`web task card is already suffix-free: ${input.name}`, () => {
    const component = ToolRegistry.render("subagent")

    if (!component) throw new Error("Missing native subagent renderer")

    const args =
      input.name === "missing description"
        ? { agent: "associate-opus" }
        : { agent: "associate-opus", description: "Review" }

    const host = document.createElement("div")
    document.body.append(host)

    const dispose = render(
      () =>
        createComponent(DataProvider, {
          directory: "C:/row4-card-fixture",
          data: { agent: [{ name: "Associate-Opus" }], session: [], session_status: {}, session_diff: {} },
          get children() {
            return createComponent(component, {
              tool: "subagent",
              input: args,
              metadata: input.metadata,
              status: "completed",
            })
          },
        }),
      host,
    )

    try {
      const card = host.querySelector('[data-component="task-tool-card"]')
      expect(card).not.toBeNull()
      expect(card?.querySelector('[data-component="task-tool-title"]')?.textContent).toBe(input.title)
      expect(card?.textContent).not.toContain("Subagent")

      if (input.name === "missing description")
        expect(card?.querySelector('[data-slot="basic-tool-tool-subtitle"]')).toBeNull()
      captures.push({ name: input.name, html: card?.outerHTML ?? "" })
    } finally {
      dispose()
      host.remove()
    }
  })
}
