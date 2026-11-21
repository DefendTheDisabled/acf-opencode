/** @jsxImportSource @opentui/solid */
// ACF: child lists that arrive together, as a level of a family the Sessions window loads does, reach the TUI data
// store's readers as one update rather than one per session.
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { createComputed } from "solid-js"
import { ConfigProvider } from "../../../src/config"
import { ClientProvider, useClient } from "../../../src/context/client"
import { DataProvider, useData } from "../../../src/context/data"
import { createApi, createEventStream, createFetch, json } from "../../fixture/tui-client"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

async function wait(fn: () => boolean, timeout = 2000) {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeout) throw new Error("timed out waiting for condition")
    await Bun.sleep(10)
  }
}

const info = (id: string, parentID?: string) => ({
  id,
  parentID,
  title: id,
  projectID: "proj_test",
  location: { directory: "/tmp/opencode" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 1 },
})
const level = Array.from({ length: 20 }, (_, index) => `ses_writes${index}`)
const records = [
  info("ses_writesroot"),
  ...level.map((id) => info(id, "ses_writesroot")),
  ...level.flatMap((id) => [0, 1, 2].map((child) => info(`${id}_child${child}`, id))),
]

async function render() {
  const calls = createFetch((url) => {
    if (url.pathname === "/api/session") {
      const parent = url.searchParams.get("parentID")
      return json({ data: records.filter((item) => item.parentID === parent), cursor: {} })
    }
    const id = url.pathname.match(/^\/api\/session\/([^/]+)$/)?.[1]
    if (id && id !== "active") return json({ data: records.find((item) => item.id === id) })
    return undefined
  }, createEventStream())
  let data!: ReturnType<typeof useData>
  let client!: ReturnType<typeof useClient>
  // A reader like the tree: it counts the updates it sees.
  const seen = { sessions: 0 }
  function Probe() {
    data = useData()
    client = useClient()
    createComputed(() => {
      data.session.list()
      seen.sessions++
    })
    return <box />
  }
  const app = await testRender(() => (
    <TestTuiContexts>
      <ConfigProvider config={createTuiResolvedConfig()}>
        <ClientProvider api={createApi(calls.fetch)}>
          <DataProvider directory={process.cwd()}>
            <Probe />
          </DataProvider>
        </ClientProvider>
      </ConfigProvider>
    </TestTuiContexts>
  ))
  await wait(() => client.connection.status() === "connected")
  return { data: () => data, seen, destroy: () => app.renderer.destroy() }
}

test("a level's child lists arriving together reach readers as one update; one after another, as many", async () => {
  const together = await render()
  try {
    const data = together.data()
    await data.session.children.sync(["ses_writesroot"])
    const before = together.seen.sessions
    await data.session.children.sync(level)
    expect(together.seen.sessions - before).toBe(1)
    expect(data.session.list()).toHaveLength(80)
  } finally {
    together.destroy()
  }
  // Control: the same lists arriving one after another update readers once each.
  const apart = await render()
  try {
    const data = apart.data()
    await data.session.children.sync(["ses_writesroot"])
    const before = apart.seen.sessions
    for (const id of level) await data.session.children.sync([id])
    expect(apart.seen.sessions - before).toBe(level.length)
    expect(data.session.list()).toHaveLength(80)
  } finally {
    apart.destroy()
  }
})
