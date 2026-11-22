/** @jsxImportSource @opentui/solid */
// ACF: an empty permission or form reply over nothing notifies none of the TUI data store's readers, so reading a
// large family's members does not re-run them once per member.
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
  const pending = new Set<string>()
  const calls = createFetch((url) => {
    if (url.pathname === "/api/session") {
      const parent = url.searchParams.get("parentID")
      return json({ data: records.filter((item) => item.parentID === parent), cursor: {} })
    }
    const id = url.pathname.match(/^\/api\/session\/([^/]+)$/)?.[1]
    if (id && id !== "active") return json({ data: records.find((item) => item.id === id) })
    const ask = url.pathname.match(/^\/api\/session\/([^/]+)\/permission$/)?.[1]
    if (ask && pending.has(ask))
      return json({ data: [{ id: `per_${ask}`, sessionID: ask, action: "shell", resources: ["ls"] }] })
    const question = url.pathname.match(/^\/api\/session\/([^/]+)\/form$/)?.[1]
    if (question && pending.has(question))
      return json({ data: [{ id: `frm_${question}`, sessionID: question, title: "Input requested", fields: [] }] })
    return undefined
  }, createEventStream())
  let data!: ReturnType<typeof useData>
  let client!: ReturnType<typeof useClient>
  // Readers like the tab status and the tree: each counts the updates it sees.
  const seen = { permission: 0, form: 0, sessions: 0 }
  function Probe() {
    data = useData()
    client = useClient()
    createComputed(() => {
      data.session.permission.sessions()
      seen.permission++
    })
    createComputed(() => {
      data.session.form.sessions()
      seen.form++
    })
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
  return { data: () => data, seen, pending, destroy: () => app.renderer.destroy() }
}

test("empty permission and form replies over nothing notify no reader; a pending one does", async () => {
  const setup = await render()
  try {
    const data = setup.data()
    const before = { ...setup.seen }
    await Promise.all(level.flatMap((id) => [data.session.permission.sync(id), data.session.form.sync(id)]))
    expect(setup.seen.permission - before.permission).toBe(0)
    expect(setup.seen.form - before.form).toBe(0)
    // Control: a reply with a pending request is recorded and seen.
    setup.pending.add("ses_writesroot")
    await data.session.permission.sync("ses_writesroot")
    expect(setup.seen.permission - before.permission).toBe(1)
    expect(data.session.permission.sessions()).toEqual(["ses_writesroot"])
    expect(setup.seen.form - before.form).toBe(0)
    await data.session.form.sync("ses_writesroot")
    expect(setup.seen.form - before.form).toBe(1)
    expect(data.session.form.sessions()).toEqual(["ses_writesroot"])
  } finally {
    setup.destroy()
  }
})
