import { Effect, FileSystem } from "effect"
import { appendFileSync } from "node:fs"
import path from "node:path"
import { Global } from "@opencode/util/global"
import type { Config } from "../../src/config"
import { sidebarBackend, sidebarSessions } from "./plugin-sidebar-backend"
import { createEventStream, createFetch } from "./tui-client"

// Entry for the CP-ocp-099 native terminal walk: the production TUI app on a real terminal, against an in-process fake
// backend and the sidebar fixture plugin. The caller supplies an owned root with an otherwise empty environment and
// runs this from <root>/project. Nothing here reads real configuration, credentials, a Core server or a database, and
// it refuses to start unless every path it uses lies inside that root.
const root = path.dirname(process.cwd())
if (path.basename(process.cwd()) !== "project") throw new Error("Run from the owned root's project directory")

function owned(name: string) {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set`)
  const relative = path.relative(root, value)
  if (!path.isAbsolute(value) || relative.startsWith("..") || path.isAbsolute(relative))
    throw new Error(`${name} is outside the owned native root`)
  return value
}

// Only used to prove the child database is isolated; the fake backend never opens it.
owned("OPENCODE_DB")
const data = path.join(owned("XDG_DATA_HOME"), "opencode")
const cache = path.join(owned("XDG_CACHE_HOME"), "opencode")
const tmp = owned("TMPDIR")
const log = path.join(tmp, "native.log")

const sessions = sidebarSessions()
const events = createEventStream()
const calls = createFetch(sidebarBackend(sessions), events)
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) =>
    calls.fetch(request).catch((error) => {
      appendFileSync(log, `backend ${request.method} ${request.url}: ${error}\n`)
      throw error
    }),
})
const config: Config.Info = {
  animations: false,
  tabs: { mode: "off" },
  plugins: [path.join(import.meta.dir, "plugin", "sidebar")],
  keybinds: { "session.sidebar.toggle": "ctrl+b" },
}

const { run } = await import("../../src/app")
const code = await Effect.runPromise(
  run({
    app: { name: "test", version: "test", channel: "test" },
    server: { endpoint: { url: server.url.toString() } },
    config: {
      get: async () => structuredClone(config),
      update: async (mutate) => {
        mutate(config)
        return structuredClone(config)
      },
    },
    packages: { prepare: async () => ({ directory: "" }) },
    args: { sessionID: sessions.root.id },
    log: (level, message, tags) => appendFileSync(log, `${level} ${message} ${JSON.stringify(tags)}\n`),
  }).pipe(
    Effect.provide(
      Global.layerWith({
        home: owned("HOME"),
        data,
        cache,
        config: path.join(owned("XDG_CONFIG_HOME"), "opencode"),
        state: path.join(owned("XDG_STATE_HOME"), "opencode"),
        bin: path.join(cache, "bin"),
        log: path.join(data, "log"),
        repos: path.join(data, "repos"),
        tmp,
      }),
    ),
    Effect.provide(FileSystem.layerNoop({})),
  ),
).then(
  () => 0,
  (error) => {
    appendFileSync(log, `run failed: ${error}\n`)
    return 1
  },
)
await server.stop(true)
process.exit(code)
