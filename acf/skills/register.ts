import { lstat, mkdir, readdir, realpath, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"

// Run before the manual first-run home starts; never change an existing installation.
const home = process.env.ACF_HOME
const config = process.env.XDG_CONFIG_HOME
if (!home || !isAbsolute(home) || home !== resolve(home) || config !== join(home, "config")) {
  throw new Error("Set ACF_HOME to an absolute new home and XDG_CONFIG_HOME to its config folder first.")
}
if (["OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT"].some((name) => process.env[name] !== undefined)) {
  throw new Error("Clear the OpenCode config overrides listed in the first-run guide before registration.")
}
const samePath = (a: string, b: string) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b
const parent = dirname(home)
const realParent = await realpath(parent)
if (parent === home || !samePath(realParent, parent)) {
  throw new Error(`Use a new home below an existing, non-redirected parent (resolved parent: ${realParent}).`)
}
const skills = await realpath(import.meta.dir)
if (!(await lstat(join(skills, "sub-instance-interlink", "SKILL.md"))).isFile()) {
  throw new Error("This checkout does not contain the bundled Interlink skill.")
}
try {
  await mkdir(home, { mode: 0o700 })
} catch (error) {
  if (!(error && typeof error === "object" && "code" in error && error.code === "EEXIST")) throw error
}
if (!(await lstat(home)).isDirectory() || !samePath(await realpath(home), home) || (await readdir(home)).length) {
  throw new Error("The first-run home must be empty. To keep an existing home, add the bundled directory to its skills list manually.")
}
await mkdir(config, { mode: 0o700 })
const directory = join(config, "opencode")
await mkdir(directory, { mode: 0o700 })
await writeFile(join(directory, "opencode.jsonc"), JSON.stringify({ skills: [skills] }, null, 2) + "\n", {
  flag: "wx",
  mode: 0o600,
})
