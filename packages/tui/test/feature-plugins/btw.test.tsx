/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { ConfigProvider } from "../../src/config"
import { ClientProvider } from "../../src/context/client"
import { DataProvider } from "../../src/context/data"
import { Keymap } from "../../src/context/keymap"
import { RouteProvider } from "../../src/context/route"
import { TuiAppProvider } from "../../src/context/runtime"
import { StorageProvider } from "../../src/context/storage"
import { ThemeProvider } from "../../src/context/theme"
import { Answer } from "../../src/feature-plugins/prompt/btw"
import { DialogProvider } from "../../src/ui/dialog"
import { ToastProvider } from "../../src/ui/toast"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { waitForHighlightedFrame } from "../fixture/frame"
import { createApi, createFetch } from "../fixture/tui-client"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

const path = "C:\\fixture\\repo\\_agent-worktrees"
const unc = "\\\\server\\share\\_draft.txt"

// ACF V2-90: the real answer panel uses the native renderer. No session.generate, listener or provider is needed.
for (const [label, answer, drawn] of [
  ["plain prose", `Saved ${path} now; keep \\*literal\\*.`, `Saved ${path} now; keep *literal*.`],
  ["table cell", `| Location | Path |\n| --- | --- |\n| Working tree | ${path} |`, path],
  ["UNC path", `Open ${unc} now.`, `Open ${unc} now.`],
  ["inline code", `Saved \`${path}\` now.`, `Saved ${path} now.`],
  ["ordinary escape", "Keep \\*literal\\* here.", "Keep *literal* here."],
] as const) {
  test(`CRC-1 /btw keeps ${label}`, async () => {
    await using state = await tmpdir()
    const api = createApi(createFetch().fetch)
    await using app = await testRender(
      () => (
        <TestTuiContexts directory={state.path} paths={{ state: state.path }}>
          <TuiAppProvider value={{ name: "test", version: "test", channel: "test" }}>
            <StorageProvider>
              <ConfigProvider config={createTuiResolvedConfig({ experimental: { "new-designs": true } })}>
                <RouteProvider initialRoute={{ type: "session", sessionID: "ses_btw_fixture" }}>
                  <ClientProvider api={api}>
                    <DataProvider directory={state.path}>
                      <ThemeProvider mode="dark" source={emptyThemeSource}>
                        <Keymap.Provider>
                          <ToastProvider>
                            <DialogProvider>
                              <Answer question="Where is it?" answer={answer} markdown={() => undefined} />
                            </DialogProvider>
                          </ToastProvider>
                        </Keymap.Provider>
                      </ThemeProvider>
                    </DataProvider>
                  </ClientProvider>
                </RouteProvider>
              </ConfigProvider>
            </StorageProvider>
          </TuiAppProvider>
        </TestTuiContexts>
      ),
      { width: 110, height: 30 },
    )
    app.renderer.start()
    const frame = await waitForHighlightedFrame(app, (frame) => frame.includes(drawn))
    expect(frame).toContain("Where is it?")
    expect(frame).toContain(drawn)
  })
}
