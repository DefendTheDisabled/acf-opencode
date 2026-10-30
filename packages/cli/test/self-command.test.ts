import { describe, expect, test } from "bun:test"
import os from "node:os"
import path from "node:path"

const fixture = path.join(import.meta.dir, "fixture", "self-command.ts")
const folder = path.dirname(fixture)
const extension = path.extname(process.execPath)
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "BUN_OPTIONS"))

function run(flags: string[], mode = "bun") {
  const child = Bun.spawnSync([process.execPath, ...flags, fixture, mode], {
    cwd: os.tmpdir(),
    env,
    stdout: "pipe",
    stderr: "pipe",
  })
  if (child.exitCode !== 0) throw new Error(child.stderr.toString())
  return JSON.parse(child.stdout.toString()) as string[]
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
