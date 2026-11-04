import { Effect, FileSystem } from "effect"
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { Global } from "@opencode/util/global"
import type { Config } from "../../src/config"
import { sidebarBackend, sidebarSessions } from "./plugin-sidebar-backend"
import { createEventStream, createFetch } from "./tui-client"

// Entry for the CP-ocp-100 native terminal walk: the production TUI app on a real terminal, against an in-process fake
// backend and the tabs fixture plugin. The caller supplies an owned root with an otherwise empty environment and runs
// this from <root>/project. Nothing here reads real configuration, credentials, a Core server or a database, and it
// refuses to start unless every path it uses lies inside that root.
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
const state = path.join(owned("XDG_STATE_HOME"), "opencode")
const tmp = owned("TMPDIR")
const log = path.join(tmp, "native.log")

const sessions = sidebarSessions()
// The walk looks for this text to know the session is on screen.
sessions.root.message.text = "CP100 ROOT MESSAGE"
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

// Saved layouts of two other scopes, written before the app starts: the global strip, and a directory's of its own
// under the owned root. The selected scope (this project's directory) starts empty; the app adds the root session.
const foreignDirectory = path.join(root, "foreign")
const tabs = path.join(state, "test", "tui", "tabs.json")
mkdirSync(path.dirname(tabs), { recursive: true })
writeFileSync(
  tabs,
  JSON.stringify({
    global: { tabs: [{ sessionID: "ses_saved_global" }], unread: {} },
    cwd: { [foreignDirectory]: { tabs: [{ sessionID: "ses_saved_foreign" }], unread: {} } },
  }),
)

const config: Config.Info = {
  animations: false,
  tabs: { mode: "on", layout: "horizontal" },
  plugins: [
    {
      package: path.join(import.meta.dir, "plugin", "tabs"),
      options: { root: sessions.root.id, foreignDirectory },
    },
  ],
  // Native tab commands, so the walk can select tabs 1-3 and close the one on screen.
  keybinds: {
    "session.tab.select.1": "f1",
    "session.tab.select.2": "f2",
    "session.tab.select.3": "f3",
    "session.tab.close": "ctrl+w",
  },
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
        state,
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
