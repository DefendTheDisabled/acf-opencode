// CP-ocp-115: the programmatic test carrier's own check of a fixture home's provenance. Node built-ins only, so the
// controller's unit tests can exercise exactly what the carrier runs.
import { lstat, readFile, realpath } from "node:fs/promises"
import path from "node:path"

/**
 * The child's own check that `dir` is a fixture home the controller of this marked run created: a plain folder directly
 * in the run root whose tuple (data, state and config, each with its `opencode` folder) resolves to itself, with no
 * link anywhere in it, and whose saved service config is exactly the controller's shape naming that home's own
 * database. The controller separately binds the same target to its own records (`Homes.bindOperands`); a sibling that
 * merely carries a `Fixture` name, or a tuple that resolves elsewhere, is not one.
 */
export async function createdFixtureHome(runRoot: string, dir: string, serviceConfig: string) {
  const plain = async (folder: string) => {
    const info = await lstat(folder).catch(() => undefined)
    return info !== undefined && info.isDirectory() && !info.isSymbolicLink() &&
      path.relative(folder, await realpath(folder)) === ""
  }
  if (!path.isAbsolute(dir) || path.dirname(dir) !== runRoot) return false
  for (const folder of [dir, ...["data", "state", "config"].flatMap((root) => [path.join(dir, root), path.join(dir, root, "opencode")])])
    if (!(await plain(folder))) return false
  const file = path.join(dir, "config", "opencode", serviceConfig)
  const info = await lstat(file).catch(() => undefined)
  if (!info?.isFile() || info.nlink !== 1) return false
  const saved: unknown = JSON.parse(await readFile(file, "utf8"))
  if (typeof saved !== "object" || saved === null || Array.isArray(saved)) return false
  const { hostname, port, password, env, ...rest } = saved as Record<string, unknown>
  const database = typeof env === "object" && env !== null ? (env as Record<string, unknown>) : {}
  return Object.keys(rest).length === 0 && hostname === "127.0.0.1" && typeof port === "number" && typeof password === "string" &&
    Object.keys(database).length === 1 && database.OPENCODE_DB === path.join(dir, "data", "opencode", "Fixture.db")
}
