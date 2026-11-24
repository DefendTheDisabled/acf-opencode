import os from "node:os"
import path from "node:path"
import { selfCommand } from "../../src/util/process"

declare global {
  /** Set by self-command-preload.ts when a forwarded --preload runs. */
  var acfSelfCommandPreload: boolean | undefined
}

// Prints selfCommand() after leaving the start folder, as the TUI does when it changes to the project.
const mode = process.argv[2]
const extension = path.extname(process.execPath)
if (mode === "report") {
  console.log(JSON.stringify({ preloaded: globalThis.acfSelfCommandPreload === true, cwd: process.cwd() }))
  process.exit(0)
}
if (mode === "node") process.execPath = path.join(path.dirname(process.execPath), "node" + extension)
if (mode === "compiled") process.execPath = path.join(path.dirname(process.execPath), "opencode" + extension)
process.chdir(os.tmpdir())
// ACF (CP-ocp-118): "spawn" runs the command a respawned service would get, from the folder the TUI changed to.
if (mode === "spawn") {
  const child = Bun.spawnSync([...selfCommand(), "report"], { cwd: os.tmpdir(), stdout: "pipe", stderr: "pipe" })
  process.stdout.write(child.exitCode === 0 ? child.stdout.toString() : JSON.stringify({ error: child.stderr.toString() }))
  process.exit(0)
}
console.log(JSON.stringify(selfCommand()))
