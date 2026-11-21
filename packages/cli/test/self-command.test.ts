import { afterAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const fixture = path.join(import.meta.dir, "fixture", "self-command.ts")
const folder = path.dirname(fixture)
const extension = path.extname(process.execPath)
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "BUN_OPTIONS"))

const config = path.join(folder, "self-command.bunfig.toml")
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "self-command-"))
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }))
const preload = path.join(folder, "self-command-preload.ts")

function start(flags: string[], mode: string, cwd: string) {
  const child = Bun.spawnSync([process.execPath, ...flags, fixture, mode], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  })
  if (child.exitCode !== 0) throw new Error(child.stderr.toString())
  return JSON.parse(child.stdout.toString())
}

function run(flags: string[], mode = "bun", cwd = os.tmpdir()) {
  return start(flags, mode, cwd) as string[]
}

describe("selfCommand", () => {
  test("a Bun run from source forwards its start folder and env-file/install flags", () => {
    const flags = ["--cwd", folder, "--no-env-file", "--no-install", "--smol", "--conditions=browser"]
    expect(run(flags)).toEqual([process.execPath, "--cwd", folder, "--no-env-file", "--no-install", fixture])
    expect(run([`--cwd=${folder}`, "--no-env-file"])).toEqual([
      process.execPath,
      "--cwd",
      folder,
      "--no-env-file",
      fixture,
    ])
  })

  test("DTD's daily line gives the same service command as before", () => {
    expect(run(["--cwd", folder, "--no-env-file", "--no-install"])).toEqual([
      process.execPath,
      "--cwd",
      folder,
      "--no-env-file",
      "--no-install",
      fixture,
    ])
  })

  // ACF (CP-ocp-118): the launcher keeps the caller's working folder and names bunfig and the preload instead.
  test("a launcher-style start forwards its pinned bunfig and preload as absolute paths", () => {
    expect(run([`--config=${config}`, "--preload", preload, "--no-env-file", "--no-install"])).toEqual([
      process.execPath,
      `--config=${config}`,
      "--preload",
      preload,
      "--no-env-file",
      "--no-install",
      fixture,
    ])
    const relative = ["--config=./self-command.bunfig.toml", "--preload=./self-command-preload.ts", "--no-env-file"]
    expect(run(relative, "bun", folder)).toEqual([
      process.execPath,
      `--config=${config}`,
      "--preload",
      preload,
      "--no-env-file",
      fixture,
    ])
    expect(run(["-c=./self-command.bunfig.toml", "-r", "./self-command-preload.ts"], "bun", folder)).toEqual([
      process.execPath,
      `--config=${config}`,
      "--preload",
      preload,
      fixture,
    ])
  })

  test("the command a launcher-style start respawns runs its preload from another folder", () => {
    const flags = ["--config=./self-command.bunfig.toml", "--preload", "./self-command-preload.ts", "--no-env-file"]
    expect(start(flags, "spawn", folder)).toEqual({ preloaded: true, cwd: os.tmpdir() })
    expect(start(["--no-env-file"], "spawn", folder)).toEqual({ preloaded: false, cwd: os.tmpdir() })
  })

  // ACF (CP-ocp-118): a value is a value however it looks; an empty --config= names no file.
  test("a folder named like a flag stays the value of --cwd, and an empty --config= is not forwarded", () => {
    const named = path.join(scratch, "--preload")
    fs.mkdirSync(named, { recursive: true })
    expect(run(["--cwd", "--preload", "--no-env-file", "--no-install"], "bun", scratch)).toEqual([
      process.execPath,
      "--cwd",
      named,
      "--no-env-file",
      "--no-install",
      fixture,
    ])
    expect(run(["--config=", "--no-env-file"])).toEqual([process.execPath, "--no-env-file", fixture])
  })

  test("a value of another Bun option that looks like --preload keeps the CP-ocp-091 forwarding", () => {
    // --conditions takes a value; here that value is "--preload", which must not become a forwarded preload.
    expect(run(["--conditions", "--preload", "--no-env-file", "--no-install"])).toEqual([
      process.execPath,
      "--no-env-file",
      "--no-install",
      fixture,
    ])
  })

  test("a preload given as a package name is resolved from the start folder, where Bun found it", () => {
    const project = path.join(scratch, "project")
    const pkg = path.join(project, "node_modules", "acf-self-command-preload")
    fs.mkdirSync(pkg, { recursive: true })
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "acf-self-command-preload", main: "index.js" }))
    fs.writeFileSync(path.join(pkg, "index.js"), 'Reflect.set(globalThis, "acfSelfCommandPreload", true)\n')
    const resolved = fs.realpathSync(path.join(pkg, "index.js"))
    expect(run(["--preload", "acf-self-command-preload"], "bun", project)).toEqual([
      process.execPath,
      "--preload",
      resolved,
      fixture,
    ])
    // The respawned command runs from the temporary folder, which has no such package.
    expect(start(["--preload", "acf-self-command-preload"], "spawn", project)).toEqual({ preloaded: true, cwd: os.tmpdir() })
  })

  test("a plain Bun run forwards nothing", () => {
    expect(run([])).toEqual([process.execPath, fixture])
  })

  test("Node keeps only its own flags", () => {
    const node = path.join(path.dirname(process.execPath), "node" + extension)
    expect(run(["--cwd", folder, "--no-env-file", "--conditions=browser"], "node")).toEqual([
      node,
      "--conditions=browser",
      fixture,
    ])
  })

  test("a compiled binary runs itself", () => {
    const binary = path.join(path.dirname(process.execPath), "opencode" + extension)
    expect(run(["--cwd", folder, "--no-env-file"], "compiled")).toEqual([binary])
  })
})
