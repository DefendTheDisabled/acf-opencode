/** @jsxImportSource @opentui/solid */
// ACF: after a reconnect, a family read's child list can wait for the list it replaces while the family read's own
// session read has already returned. The session read keeps the deletion marks of when it began, so a session deleted
// in between stays deleted, and a revert staged in between stays staged.
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { ConfigProvider } from "../../../src/config"
import { ClientProvider, useClient } from "../../../src/context/client"
import { DataProvider, useData } from "../../../src/context/data"
import { createApi, createEventStream, createFetch, json } from "../../fixture/tui-client"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

async function wait(fn: () => boolean, timeout = 5000) {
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

test("a session deleted between a family read's session read and its waiting list stays deleted", async () => {
  const events = createEventStream()
  const gate = Promise.withResolvers<void>()
  const counts = { get: 0, list: 0 }
  const records = [info("ses_rc_root"), info("ses_rc_p", "ses_rc_root"), info("ses_rc_c", "ses_rc_p")]
  const calls = createFetch(async (url) => {
    if (url.pathname === "/api/session") {
      const parent = url.searchParams.get("parentID")
      if (parent === "ses_rc_p" && ++counts.list === 1) await gate.promise
      return json({ data: records.filter((item) => item.parentID === parent), cursor: {} })
    }
    const id = url.pathname.match(/^\/api\/session\/([^/]+)$/)?.[1]
    if (id === "ses_rc_p") counts.get++
    if (id && id !== "active") {
      const found = records.find((item) => item.id === id)
      return found ? json({ data: found }) : json({ _tag: "SessionNotFoundError", sessionID: id }, { status: 404 })
    }
    return undefined
  }, events)
  let data!: ReturnType<typeof useData>
  let client!: ReturnType<typeof useClient>
  function Probe() {
    data = useData()
    client = useClient()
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
  try {
    await wait(() => client.connection.status() === "connected")
    await data.session.sync("ses_rc_p")
    // The window's list of P is held; the connection then drops and returns.
    const window = data.session.children.sync(["ses_rc_p"])
    await wait(() => counts.list === 1)
    events.disconnect()
    await wait(() => client.connection.status() !== "connected")
    await wait(() => client.connection.status() === "connected")
    // A family read of P: its session read returns at once, while its list waits for the held one.
    const view = data.session.sync("ses_rc_p", { children: true })
    await wait(() => counts.get === 2)
    await Bun.sleep(20)
    // P is deleted (its subagent first, as the server deletes) before the held list returns.
    records.splice(1, 2)
    events.emit({
      id: "evt_rc_p_deleted",
      created: 1,
      type: "session.deleted",
      durable: { aggregateID: "ses_rc_p", seq: 1, version: 2 },
      data: { sessionID: "ses_rc_p" },
    } as never)
    await wait(() => data.session.get("ses_rc_p") === undefined)
    gate.resolve()
    await Promise.allSettled([window, view])
    await wait(() => counts.list === 2)
    await Bun.sleep(50)
    expect(data.session.get("ses_rc_p")).toBeUndefined()
    expect(data.session.get("ses_rc_c")).toBeUndefined()
  } finally {
    gate.resolve()
    app.renderer.destroy()
  }
})

test("a revert staged between a family read's session read and its waiting list stays staged", async () => {
  const events = createEventStream()
  const gate = Promise.withResolvers<void>()
  const counts = { get: 0, list: 0 }
  const records = [info("ses_rv_root"), info("ses_rv_p", "ses_rv_root"), info("ses_rv_c", "ses_rv_p")]
  const calls = createFetch(async (url) => {
    if (url.pathname === "/api/session") {
      const parent = url.searchParams.get("parentID")
      if (parent === "ses_rv_p" && ++counts.list === 1) await gate.promise
      return json({ data: records.filter((item) => item.parentID === parent), cursor: {} })
    }
    const id = url.pathname.match(/^\/api\/session\/([^/]+)$/)?.[1]
    if (id === "ses_rv_p") counts.get++
    if (id && id !== "active") return json({ data: records.find((item) => item.id === id) })
    return undefined
  }, events)
  let data!: ReturnType<typeof useData>
  let client!: ReturnType<typeof useClient>
  function Probe() {
    data = useData()
    client = useClient()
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
  try {
    await wait(() => client.connection.status() === "connected")
    await data.session.sync("ses_rv_p")
    const window = data.session.children.sync(["ses_rv_p"])
    await wait(() => counts.list === 1)
    events.disconnect()
    await wait(() => client.connection.status() !== "connected")
    await wait(() => client.connection.status() === "connected")
    // The family read's session read returns P without a revert, while its list waits for the held one.
    const view = data.session.sync("ses_rv_p", { children: true })
    await wait(() => counts.get === 2)
    await Bun.sleep(20)
    events.emit({
      id: "evt_rv_staged",
      created: 1,
      type: "session.revert.staged",
      durable: { aggregateID: "ses_rv_p", seq: 1, version: 1 },
      data: { sessionID: "ses_rv_p", revert: { messageID: "msg_rv_cut" } },
    } as never)
    await wait(() => data.session.get("ses_rv_p")?.revert?.messageID === "msg_rv_cut")
    gate.resolve()
    await Promise.allSettled([window, view])
    await wait(() => counts.list === 2)
    await Bun.sleep(50)
    expect(data.session.get("ses_rv_p")?.revert?.messageID).toBe("msg_rv_cut")
    expect(data.session.get("ses_rv_c")).toBeDefined()
  } finally {
    gate.resolve()
    app.renderer.destroy()
  }
})
