// CP-ocp-104 §2.1, slice B1: the terminal's own client names its route with `x-acf-client: tui`, on its first
// connection and on every managed reconnect. Header transmission is tested here, apart from server stamping (CP-104/105
// recheck F-01); a server records it only where Interlink is on (server/test/interlink-origin.test.ts).
import { expect, test } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"
import { Effect, FileSystem } from "effect"
import { Global } from "@opencode/util/global"
import { Writable } from "node:stream"
import { createEventStream, createFetch } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"

const basic = (password: string) => "Basic " + Buffer.from(`opencode:${password}`).toString("base64")

test("the first client and the managed reconnect client both send x-acf-client: tui", async () => {
  await using state = await tmpdir()
  // As the SIGHUP lifecycle test does: buffered output, so the terminal closes without a real stdout.
  const setup = await createTestRenderer({
    width: 80,
    height: 24,
    bufferedOutput: "stdout",
    stdout: new Writable({
      write(_chunk, _encoding, callback) {
        callback()
      },
    }) as NodeJS.WriteStream,
  })
  await setup.renderer.setupTerminal()
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })
  const setTitle = setup.renderer.setTerminalTitle.bind(setup.renderer)
  setup.renderer.setTerminalTitle = (title) => {
    if (title === "OpenCode") started()
    setTitle(title)
  }
  const events = createEventStream()
  const calls = createFetch(undefined, events)
  const seen: { path: string; client: string | null; authorization: string | null }[] = []
  const reconnected = Promise.withResolvers<void>()
  const streams = { count: 0 }
  const server = Bun.serve({
    port: 0,
    fetch: (request) => {
      const url = new URL(request.url)
      seen.push({
        path: url.pathname,
        client: request.headers.get("x-acf-client"),
        authorization: request.headers.get("authorization"),
      })
      if (url.pathname === "/api/event") {
        streams.count++
        // The first stream ends at once, so the connection asks the managed service for its endpoint again.
        if (streams.count === 1) return new Response("", { headers: { "content-type": "text/event-stream" } })
        reconnected.resolve()
      }
      return calls.fetch(request)
    },
  })
  // The reconnect endpoint carries other credentials, so its requests are told apart from the first client's.
  const endpoint = (password: string) => ({
    url: server.url.toString(),
    auth: { type: "basic" as const, username: "opencode", password },
  })
  try {
    const { run } = await import("../src/app")
    const task = Effect.runPromise(
      run({
        app: { name: "test", version: "test", channel: "test" },
        server: {
          endpoint: endpoint("first"),
          service: { reconnect: async () => endpoint("second"), restart: async () => {} },
        },
        config: { get: async () => ({}), update: async () => ({}) },
        packages: { prepare: async () => ({ directory: "" }) },
        terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: () => {} }),
        args: {},
        log: () => {},
      }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
    )
    await ready
    await Promise.race([
      reconnected.promise,
      Bun.sleep(10_000).then(() => {
        throw new Error("the managed reconnect never opened a second event stream")
      }),
    ])
    process.emit("SIGHUP")
    await task

    const first = seen.filter((item) => item.authorization === basic("first"))
    const second = seen.filter((item) => item.authorization === basic("second"))
    expect(first.length).toBeGreaterThan(0)
    expect(second.map((item) => item.path)).toContain("/api/event")
    // Every request either client sent names the route; none went without it.
    expect([...first, ...second].every((item) => item.client === "tui")).toBe(true)
    expect(seen.every((item) => item.client === "tui")).toBe(true)
  } finally {
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    await setup.renderer.closed
    await server.stop()
  }
})
