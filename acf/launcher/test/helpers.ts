// Test helpers: a fixture clone with fake builds, launcher homes, and a runner for the installed launcher.

import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { Database } from "bun:sqlite"

export const WIN = process.platform === "win32"
// ACF_LAUNCHER_SOURCE runs the process-level tests against another copy, such as a mutant.
export const SOURCE = process.env.ACF_LAUNCHER_SOURCE ?? path.resolve(import.meta.dir, "..", "launcher.ts")
const CLI = path.join(import.meta.dir, "fixture", "cli.ts")
const ROOT = process.env.ACF_LAUNCHER_TEST_ROOT ?? os.tmpdir()
const RUN = fs.mkdtempSync(path.join(fs.realpathSync.native(ROOT), "acf-launcher-test-"))
// Called once after every test file (test/setup.ts); ACF_LAUNCHER_KEEP=1 keeps the folders to look at after a failure.
export function removeRun() {
  if (process.env.ACF_LAUNCHER_KEEP === "1") return void console.error(`acf-launcher tests: kept ${RUN}`)
  try {
    fs.rmSync(RUN, { recursive: true, force: true })
  } catch (error) {
    console.error(`acf-launcher tests: could not remove ${RUN}: ${error instanceof Error ? error.message : String(error)}`)
  }
}
export const TIMING = { quiet: 1200, limit: 8000, answer: 1000, poll: 150, start: 25000, stop: 20000, exit: 10000, smoke: 25000 }

let count = 0
export function dir(label: string) {
  const folder = path.join(RUN, `${String(++count).padStart(2, "0")}-${label}`)
  fs.mkdirSync(folder, { recursive: true })
  return folder
}

export function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync({ cmd: ["git", ...args], cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

export const ids = (...names: string[]) => names.map((name, i) => `2026010100000${i}_${name}`)

export type Clone = { root: string; build: (name: string, migrations: string[], tag?: string, extra?: (root: string) => void) => string }

export function clone(): Clone {
  const root = dir("clone")
  git(root, "init", "--quiet", "-b", "main")
  git(root, "config", "user.name", "Test")
  git(root, "config", "user.email", "test@example.invalid")
  git(root, "config", "core.autocrlf", "false")
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture", private: true, packageManager: `bun@${Bun.version}` }, null, 2))
  fs.mkdirSync(path.join(root, "packages", "cli", "src"), { recursive: true })
  fs.copyFileSync(CLI, path.join(root, "packages", "cli", "src", "index.ts"))
  fs.mkdirSync(path.join(root, "acf", "launcher"), { recursive: true })
  fs.copyFileSync(SOURCE, path.join(root, "acf", "launcher", "launcher.ts"))
  fs.writeFileSync(path.join(root, ".gitignore"), "node_modules/\nacf/launcher/\n.fixture-records/\n")
  return {
    root,
    build(name, migrations, tag, extra) {
      fs.writeFileSync(path.join(root, "fixture.json"), JSON.stringify({ name }))
      fs.writeFileSync(path.join(root, "migrations.json"), JSON.stringify(migrations))
      const db = path.join(root, "packages", "core", "src", "database")
      fs.rmSync(path.join(db, "migration"), { recursive: true, force: true })
      fs.mkdirSync(path.join(db, "migration"), { recursive: true })
      const lines = ['import type { DatabaseMigration } from "./migration.js"']
      migrations.forEach((id, i) => {
        lines.push(`import m${String(i).padStart(2, "0")} from "./migration/${id}.js"`)
        fs.writeFileSync(
          path.join(db, "migration", `${id}.ts`),
          `import type { DatabaseMigration } from "../migration.js"\n\nconst migration: DatabaseMigration.Migration = {\n  id: "${id}",\n  up() {},\n}\n\nexport default migration\n`,
        )
      })
      lines.push("", "export const migrations = [", ...migrations.map((_, i) => `  m${String(i).padStart(2, "0")},`), "] satisfies DatabaseMigration.Migration[]", "")
      fs.writeFileSync(path.join(db, "migration.gen.ts"), lines.join("\n"))
      extra?.(root)
      git(root, "add", "-A")
      git(root, "commit", "--quiet", "--allow-empty", "-m", name)
      if (tag) git(root, "tag", tag)
      return git(root, "rev-parse", "HEAD")
    },
  }
}

export type Home = {
  home: string
  user: string
  control: string
  records: string
  hooks: string
  env: Record<string, string>
  setControl: (value: Record<string, unknown>) => void
  run: (args: string[], options?: { env?: Record<string, string>; stdin?: string; timeout?: number }) => Promise<{ code: number; out: string }>
  start: (args: string[], options?: { env?: Record<string, string> }) => Bun.Subprocess
  install: (clone: Clone, ref: string, args?: string[]) => Promise<{ code: number; out: string }>
  state: () => any
  records_: (kind?: string) => any[]
  ledger: () => string[] | undefined
  sentinel: () => string[]
  stopAll: () => Promise<void>
}

export function home(label: string, extraEnv: Record<string, string> = {}): Home {
  const base = dir(label)
  const homeDir = path.join(base, "home")
  const user = path.join(base, "user")
  const control = path.join(base, "control.json")
  const records = path.join(base, "records")
  const hooks = path.join(base, "hooks")
  for (const folder of [user, records, hooks]) fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(control, "{}")
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (/^(OPENCODE|OPENCODE_.*|XDG_.*|ISC_.*|ACF_.*)$/i.test(key)) continue
    env[key] = value
  }
  Object.assign(env, {
    HOME: user,
    USERPROFILE: user,
    ACF_LAUNCHER_TIMING: JSON.stringify(TIMING),
    ACF_FIXTURE_CONTROL: control,
    ACF_FIXTURE_RECORDS: records,
    ACF_LAUNCHER_TEST_HOOKS: hooks,
    ...extraEnv,
  })
  const entry = path.join(homeDir, "launcher", "launcher.ts")
  const cmd = (args: string[]) => [process.execPath, "--cwd", path.join(homeDir, "launcher"), "--no-env-file", "--no-install", entry, ...args]
  const self: Home = {
    home: homeDir,
    user,
    control,
    records,
    hooks,
    env,
    setControl: (value) => fs.writeFileSync(control, JSON.stringify(value)),
    async run(args, options = {}) {
      const child = Bun.spawn({
        cmd: cmd(args),
        env: { ...env, ...options.env },
        stdin: options.stdin === undefined ? "ignore" : new Blob([options.stdin]),
        stdout: "pipe",
        stderr: "pipe",
      })
      const timer = setTimeout(() => child.kill(), options.timeout ?? 120_000)
      const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
      const code = await child.exited
      clearTimeout(timer)
      return { code, out: out + err }
    },
    start(args, options = {}) {
      return Bun.spawn({ cmd: cmd(args), env: { ...env, ...options.env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    },
    async install(c, ref, args = []) {
      const child = Bun.spawn({
        cmd: [process.execPath, "--no-env-file", "--no-install", path.join(c.root, "acf", "launcher", "launcher.ts"), "install", ref, "--home", homeDir, ...args],
        cwd: c.root,
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      })
      const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
      return { code: await child.exited, out: out + err }
    },
    state: () => JSON.parse(fs.readFileSync(path.join(homeDir, "launcher", "state.json"), "utf8")),
    records_: (kind) =>
      [records, ...["a", "b"].map((slot) => path.join(homeDir, "slots", slot, ".fixture-records"))]
        .filter((folder) => fs.existsSync(folder))
        .flatMap((folder) => fs.readdirSync(folder).map((file) => ({ file, folder })))
        .sort((x, y) => (x.file < y.file ? -1 : 1))
        .map((item) => JSON.parse(fs.readFileSync(path.join(item.folder, item.file), "utf8")))
        .filter((item) => kind === undefined || item.kind === kind),
    ledger() {
      const file = path.join(homeDir, "data", "acf.db")
      if (!fs.existsSync(file)) return undefined
      const db = new Database(file, { readonly: true })
      const rows = (db.query("SELECT id FROM migration ORDER BY id").all() as { id: string }[]).map((row) => row.id)
      db.close()
      return rows
    },
    sentinel() {
      const db = new Database(path.join(homeDir, "data", "acf.db"), { readonly: true })
      const rows = (db.query("SELECT value FROM sentinel").all() as { value: string }[]).map((row) => row.value)
      db.close()
      return rows
    },
    async stopAll() {
      for (const slot of ["a", "b"]) {
        const cli = path.join(homeDir, "slots", slot, "packages", "cli")
        if (!fs.existsSync(cli)) continue
        Bun.spawnSync({
          cmd: [process.execPath, "--cwd", cli, "--no-env-file", "--no-install", path.join(cli, "src", "index.ts"), "service", "stop"],
          env: { ...env, XDG_STATE_HOME: path.join(homeDir, "state"), XDG_CONFIG_HOME: path.join(homeDir, "config") },
        })
      }
    },
  }
  return self
}

export function pause(h: Home, point: string) {
  fs.writeFileSync(path.join(h.hooks, `${point}.pause`), "")
  return {
    reached: async (limit = 60_000) => {
      const until = Date.now() + limit
      while (!fs.existsSync(path.join(h.hooks, `${point}.reached`))) {
        if (Date.now() > until) throw new Error(`hook ${point} not reached`)
        await Bun.sleep(50)
      }
    },
    release: () => fs.rmSync(path.join(h.hooks, `${point}.pause`), { force: true }),
  }
}

export function exitAt(h: Home, point: string) {
  fs.writeFileSync(path.join(h.hooks, `${point}.exit`), "")
  return () => fs.rmSync(path.join(h.hooks, `${point}.exit`), { force: true })
}

// Starts a slot's service directly with the home's layout, as a client of that build would.
export function startSlotService(h: Home, slot: string) {
  const cli = path.join(h.home, "slots", slot, "packages", "cli")
  return Bun.spawnSync({
    cmd: [process.execPath, "--cwd", cli, "--no-env-file", "--no-install", path.join(cli, "src", "index.ts"), "service", "start"],
    env: { ...h.env, XDG_STATE_HOME: path.join(h.home, "state"), XDG_CONFIG_HOME: path.join(h.home, "config"), XDG_DATA_HOME: path.join(h.home, "data"), OPENCODE_DB: path.join(h.home, "data", "acf.db") },
  }).exitCode
}

export const registration = (h: Home) => {
  const file = path.join(h.home, "state", "opencode", "service-local.json")
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined
}
