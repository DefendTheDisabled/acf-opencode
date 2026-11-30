import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing"
import { Effect, FileSystem } from "effect"
import path from "node:path"
import { Global } from "@opencode/util/global"
import type { TuiInput } from "../../src/app"
import type { Config } from "../../src/config"
import { tmpdir } from "./fixture"
import { createEventStream, createFetch, type FetchHandler } from "./tui-client"

const endpoint = (url: string, password: string) => ({
  url,
  auth: { type: "basic" as const, username: "opencode", password },
})

function managed(url: string, passwords: { first: string; next: string }) {
  return {
    endpoint: endpoint(url, passwords.first),
    service: { reconnect: async () => endpoint(url, passwords.next), restart: async () => {} },
  }
}

export async function createAppFixture(
  input: {
    width?: number
    height?: number
    state?: string
    config?: Config.Info
    args?: TuiInput["args"]
    fetch?: FetchHandler
    // A renderer whose owner already set up its terminal, such as the simulation renderer.
    setup?: TestRendererSetup
    // Seconds the fixture server keeps an idle connection open (Bun's default, 10 s, when absent; 0 = no limit).
    idleTimeout?: number
    // ACF: a managed service whose reconnect answers with other credentials, so requests show which client sent them.
    reconnect?: { first: string; next: string }
  } = {},
) {
  const { run } = await import("../../src/app")
  const root = await tmpdir()
  const setup =
    input.setup ??
    (await createTestRenderer({
      width: input.width ?? 100,
      height: input.height ?? 30,
      kittyKeyboard: true,
    }))
  if (!input.setup) await setup.renderer.setupTerminal()
  setup.renderer.start()
  const ready = Promise.withResolvers<void>()
  const events = createEventStream()
  const calls = createFetch(input.fetch, events)
  // Updates apply to a copy, as a config file would, so preference writes persist for the rest of the test.
  // Tests were written for the previous designs and theme, so they keep new designs off and use
  // opencode-classic unless they choose otherwise.
  const base = input.config ?? { animations: false }
  let config: Config.Info = structuredClone({
    ...base,
    experimental: { "new-designs": false, ...base.experimental },
    theme: { name: "opencode-classic", ...base.theme },
  })
  // ACF: fixture traffic is loopback-only; reconnect tests can hold mock requests open.
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    ...(input.idleTimeout === undefined ? {} : { idleTimeout: input.idleTimeout }),
    fetch: (request) => calls.fetch(request),
  })
  const task = Effect.runPromise(
    run({
      app: { name: "test", version: "test", channel: "test" },
      server: input.reconnect
        ? managed(server.url.toString(), input.reconnect)
        : { endpoint: { url: server.url.toString() } },
      config: {
        get: async () => config,
        update: async (mutate) => {
          const next = structuredClone(config)
          mutate(next)
          config = next
          return next
        },
      },
      packages: { prepare: async () => ({ directory: "" }) },
      terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: ready.resolve }),
      args: input.args ?? {},
      log: () => {},
    }).pipe(
      Effect.provide(
        Global.layerWith({
          home: path.join(root.path, "home"),
          data: path.join(root.path, "data"),
          cache: path.join(root.path, "cache"),
          config: path.join(root.path, "config"),
          state: input.state ?? path.join(root.path, "state"),
          bin: path.join(root.path, "cache", "bin"),
          log: path.join(root.path, "data", "log"),
          repos: path.join(root.path, "data", "repos"),
          tmp: path.join(root.path, "tmp"),
        }),
      ),
      Effect.provide(FileSystem.layerNoop({})),
    ),
  )
  return {
    ...setup,
    events,
    config: () => config,
    ready: ready.promise,
    async [Symbol.asyncDispose]() {
      try {
        if (!setup.renderer.isDestroyed) setup.renderer.destroy()
        await task
      } finally {
        await server.stop()
        await root[Symbol.asyncDispose]()
      }
    },
  }
}
