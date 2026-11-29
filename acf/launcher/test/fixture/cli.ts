// A fake OpenCode CLI for the launcher's tests, copied into each fixture build as packages/cli/src/index.ts.
// It keeps the contracts the launcher relies on: `service start` spawns `serve --service` from its own path (as Core's
// selfCommand does), the service writes a registration and answers /api/info and /api/session/active with its password,
// `service stop` signals the registered PID, and the service applies the build's migrations to OPENCODE_DB at boot.
// Behaviour switches come from the JSON file ACF_FIXTURE_CONTROL, keyed by this build's name; every process records
// its argv, folder and environment under ACF_FIXTURE_RECORDS.

import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import crypto from "node:crypto"
import { spawn } from "node:child_process"
import { Database } from "bun:sqlite"

declare global {
  /** Set by a fixture build's forwarded --preload, so a record shows whether it ran. */
  var acfFixturePreload: boolean | undefined
}

const start = process.cwd()
const entry = path.resolve(process.argv[1])
const root = path.resolve(path.dirname(entry), "..", "..", "..")
const name: string = JSON.parse(fs.readFileSync(path.join(root, "fixture.json"), "utf8")).name
// The launcher's private test start passes no ACF_FIXTURE_* variables; a build can carry its own .fixture-control.json.
const control = (): Record<string, any> => {
  try {
    const all = JSON.parse(fs.readFileSync(process.env.ACF_FIXTURE_CONTROL ?? path.join(root, ".fixture-control.json"), "utf8"))
    return { ...(all["*"] ?? {}), ...(all[name] ?? {}) }
  } catch {
    return {}
  }
}
// The launcher's private test start passes no ACF_FIXTURE_* variables; its records go beside the build.
const record = (kind: string, extra: Record<string, unknown> = {}) => {
  const dir = process.env.ACF_FIXTURE_RECORDS ?? path.join(root, ".fixture-records")
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${Date.now()}-${process.pid}-${kind}.json`)
  // Only the values the tests look at are recorded; for the rest, only the names.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => /^(XDG_|OPENCODE|HOME$|USERPROFILE$|APPDATA$|LOCALAPPDATA$|TEMP$|TMP$|TMPDIR$|HUSKY$|ACF_|ICM_|GIT_|HTTPS?_PROXY$|ALL_PROXY$|NO_PROXY$)/i.test(key)),
  )
  const preloaded = globalThis.acfFixturePreload === true
  fs.writeFileSync(file, JSON.stringify({ name, kind, pid: process.pid, argv: process.argv, execArgv: process.execArgv, cwd: process.cwd(), preloaded, env, names: Object.keys(process.env), ...extra }))
}
const xdg = (variable: string, fallback: string[]) => path.join(process.env[variable] ?? path.join(os.homedir(), ...fallback), "opencode")
const registration = path.join(xdg("XDG_STATE_HOME", [".local", "state"]), "service-local.json")
const settingsFile = path.join(xdg("XDG_CONFIG_HOME", [".config"]), "service-local.json")
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const readJson = (file: string) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return undefined
  }
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
async function probe(reg: any) {
  try {
    const response = await fetch(new URL("/api/info", reg.url), {
      headers: { authorization: "Basic " + Buffer.from("opencode:" + reg.password).toString("base64") },
      signal: AbortSignal.timeout(1000),
    })
    return response.status
  } catch {
    return undefined
  }
}
// As Core's selfCommand forwards Bun's flags (packages/cli/src/util/process.ts): the start folder for --cwd, the env-file
// and install flags, and the pinned bunfig and preloads made absolute.
const forwarded = process.execArgv.flatMap((arg, index, args) => {
  const previous = index > 0 ? args[index - 1] : undefined
  if (previous === "--cwd" || previous === "--preload" || previous === "-r") return []
  if (arg === "--cwd" || arg.startsWith("--cwd=")) return ["--cwd", start]
  if (arg === "--no-env-file" || arg === "--no-install") return [arg]
  if (arg.startsWith("--config=")) return [`--config=${path.resolve(start, arg.slice("--config=".length))}`]
  if (arg === "--preload" || arg === "-r") return args[index + 1] ? ["--preload", path.resolve(start, args[index + 1])] : []
  return []
})
const self = [process.execPath, ...forwarded, entry]

async function ensure() {
  const limit = control().startTimeout ?? 15_000
  const until = Date.now() + limit
  let child: ReturnType<typeof spawn> | undefined
  let exited = false
  for (;;) {
    const reg = readJson(registration)
    if (reg && alive(reg.pid)) {
      const status = await probe(reg)
      if (status === 200) return reg.url as string
      if (status === 500) throw new Error("Background service failed to start")
    } else if (!child) {
      child = spawn(self[0], [...self.slice(1), "serve", "--service"], { detached: true, stdio: "ignore", windowsHide: true })
      child.once("exit", () => (exited = true))
      child.unref()
    } else if (exited) throw new Error("Background service exited before it was ready")
    if (Date.now() > until) throw new Error("Timed out waiting for the background service to start")
    await sleep(100)
  }
}

async function stop() {
  const text = fs.existsSync(registration) ? fs.readFileSync(registration, "utf8") : undefined
  if (!text) return
  const reg = JSON.parse(text)
  try {
    process.kill(reg.pid, "SIGTERM")
  } catch {}
  for (let i = 0; i < 100 && alive(reg.pid); i++) await sleep(50)
  if (fs.existsSync(registration) && fs.readFileSync(registration, "utf8") === text) fs.rmSync(registration, { force: true })
}

function migrate() {
  fs.mkdirSync(path.dirname(process.env.OPENCODE_DB!), { recursive: true })
  const db = new Database(process.env.OPENCODE_DB!, { create: true })
  db.exec("PRAGMA journal_mode = WAL")
  const ids: string[] = JSON.parse(fs.readFileSync(path.join(root, "migrations.json"), "utf8"))
  const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
  if (!tables.some((table) => table.name === "session")) {
    db.exec("CREATE TABLE session (id TEXT PRIMARY KEY)")
    db.exec("CREATE TABLE sentinel (value TEXT)")
    db.exec("CREATE TABLE migration (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL)")
    db.query("INSERT INTO sentinel (value) VALUES ('kept')").run()
  }
  db.exec("CREATE TABLE IF NOT EXISTS migration (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL)")
  const have = new Set((db.query("SELECT id FROM migration").all() as { id: string }[]).map((row) => row.id))
  for (const id of ids) if (!have.has(id)) db.query("INSERT INTO migration (id, time_completed) VALUES (?, ?)").run(id, Date.now())
  db.close()
}

async function serve() {
  const settings = readJson(settingsFile) ?? {}
  const mode: string = control().serve ?? "ready"
  record("serve", { mode })
  if (control().migrate !== false) migrate()
  if (mode === "exit-after-migrate") process.exit(1)
  const password = crypto.randomBytes(16).toString("hex")
  const born = Date.now()
  let answered = 0
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: settings.port ?? 0,
    fetch(request) {
      const auth = request.headers.get("authorization")
      if (auth !== "Basic " + Buffer.from("opencode:" + password).toString("base64")) return new Response("no", { status: 401 })
      const url = new URL(request.url)
      const current: string = control().serve ?? mode
      if (url.pathname === "/api/info") {
        // pause:<ms> answers 503 until that age; flap:<n> and stall:<n> answer 200 to the first n requests, then 500 or 503.
        answered++
        const timed = /^(pause|flap|stall):(\d+)$/.exec(current)
        const after = timed !== null && (timed[1] === "pause" ? Date.now() - born >= Number(timed[2]) : answered > Number(timed[2]))
        const status =
          current === "never" ? 503
          : current === "fail" ? 500
          : timed?.[1] === "pause" ? (after ? 200 : 503)
          : timed?.[1] === "flap" ? (after ? 500 : 200)
          : timed?.[1] === "stall" ? (after ? 503 : 200)
          : 200
        // nopid:<n> answers 200 naming its process to the first n requests, then 200 without naming it.
        const nopid = /^nopid:(\d+)$/.exec(current)
        if (nopid && answered > Number(nopid[1])) return Response.json({ version: "local" }, { status: 200 })
        if (nopid) return Response.json({ version: "local", pid: process.pid }, { status: 200 })
        return Response.json({ version: "local", pid: process.pid }, { status })
      }
      if (url.pathname === "/api/session/active") {
        const active = control().active
        if (active === "bad") return new Response("not json", { status: 200 })
        return Response.json({ data: Object.fromEntries((active ?? []).map((id: string) => [id, { type: "running" }])) })
      }
      return new Response("not found", { status: 404 })
    },
  })
  const info = { id: crypto.randomUUID(), version: "local", url: `http://127.0.0.1:${server.port}`, pid: process.pid, password }
  fs.mkdirSync(path.dirname(registration), { recursive: true })
  const temp = `${registration}.${process.pid}.tmp`
  fs.writeFileSync(temp, JSON.stringify(info))
  fs.renameSync(temp, registration)
  const text = JSON.stringify(info)
  const owned = () => fs.existsSync(registration) && fs.readFileSync(registration, "utf8") === text
  const leave = () => {
    if (owned()) fs.rmSync(registration, { force: true })
    process.exit(0)
  }
  process.on("SIGTERM", leave)
  setInterval(() => {
    if (!owned() && !control().noSelfCheck) process.exit(0)
  }, 500)
}

async function main() {
  const args = process.argv.slice(2)
  // As OpenCode's command framework does, help is printed and no command runs.
  if (args.includes("--help") || args.includes("-h")) {
    record("help", { args })
    console.log("usage: fixture")
    process.exit(0)
  }
  if (args[0] === "--print-logs") args.shift()
  if (args[0] === "serve" && args[1] === "--service") return serve()
  if (args[0] === "service") {
    record(`service-${args[1]}`)
    // startHold / stopHold: the command waits while that file exists, before it does anything.
    const holdFile = control()[`${args[1]}Hold`]
    if (holdFile) while (fs.existsSync(holdFile)) await sleep(100)
    if (args[1] === "start") {
      try {
        console.log(await ensure())
        process.exit(0)
      } catch (error: any) {
        console.error(error.message)
        process.exit(1)
      }
    }
    // stop: "refuse" stands for OpenCode's stop when it cannot confirm the listening process (Linux without lsof).
    if (args[1] === "stop" && control().stop === "refuse") {
      console.error("fixture: could not confirm which process listens on the service's port; the service was not stopped")
      process.exit(1)
    }
    if (args[1] === "stop") return stop().then(() => process.exit(0))
    // As OpenCode's settings commands do for a port or password: stop whatever is registered, without identifying it.
    if (args[1] === "set" || args[1] === "unset") return stop().then(() => process.exit(0))
    // As OpenCode's restart does: stop whatever is registered, then ensure a service of this build.
    if (args[1] === "restart") {
      await stop()
      // restartMidHold: between the stop and the start.
      const mid = control().restartMidHold
      if (mid) while (fs.existsSync(mid)) await sleep(100)
      try {
        console.log(await ensure())
        process.exit(0)
      } catch (error: any) {
        console.error(error.message)
        process.exit(1)
      }
    }
    if (args[1] === "status") {
      const reg = readJson(registration)
      console.log(reg && alive(reg.pid) ? reg.url : "stopped")
      process.exit(0)
    }
  }
  record("client", { args })
  if (control().clientEnsure) await ensure().catch(() => undefined)
  const hold = process.env.ACF_FIXTURE_HOLD
  if (hold) while (fs.existsSync(hold)) await sleep(100)
  process.exit(control().clientExit ?? 0)
}

main()
