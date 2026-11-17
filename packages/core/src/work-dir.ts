export * as WorkDir from "./work-dir.js"

import fs from "fs"
import path from "path"
import { Effect } from "effect"
import type { Document, Entry } from "@opencode/schema/config"
import type { Global } from "@opencode/util/global"

// CP-ocp-112: the agent work folder, the default place for agents' working files.
export const ENV = "OPENCODE_WORK_DIR"

// Keyed by configured value and OS temp folder, so repeated requests do no filesystem work and a
// rejected value warns once. A folder removed while the process runs is not recreated.
const cache = new Map<string, string | undefined>()

/**
 * The canonical work folder, or undefined. The environment overrides config, so a nested OpenCode
 * started in an agent shell uses its parent's folder. Local placements only: callers gate on it.
 */
export const resolve = Effect.fnUntraced(function* (entries: readonly Entry[], global: Global.Interface) {
  const value = process.env[ENV] || configured(entries)
  // workerd has no OS temp folder to keep the work folder apart from, and no local agent shells.
  if (!value || global.systemTmp === undefined) return undefined
  const system = global.systemTmp
  const key = `${value}\0${system}`
  if (cache.has(key)) return cache.get(key)
  const result = yield* canonical(value, system)
  cache.set(key, result)
  return result
})

function configured(entries: readonly Entry[]) {
  return entries.findLast(
    (entry): entry is Document => entry.type === "document" && entry.info.experimental?.work_dir !== undefined,
  )?.info.experimental?.work_dir
}

const canonical = Effect.fnUntraced(function* (value: string, system: string) {
  if (!path.isAbsolute(value)) return yield* ignored(value, "not an absolute path")
  // Check the configured path first so an overlapping value never creates a folder inside OS temp.
  if (overlaps(path.resolve(value), system)) return yield* ignored(value, "overlaps the OS temp folder")
  const real = yield* Effect.tryPromise(async () => {
    await fs.promises.mkdir(value, { recursive: true })
    return fs.promises.realpath(value)
  }).pipe(Effect.orElseSucceed(() => undefined))
  if (real === undefined) return yield* ignored(value, "could not be created")
  if (overlaps(real, system)) return yield* ignored(value, "overlaps the OS temp folder")
  return real
})

function ignored(value: string, reason: string) {
  return Effect.logWarning("agent work folder ignored", { value, reason }).pipe(Effect.as(undefined))
}

/** Equal to, inside, or containing the OS temp folder. win32 path.relative compares case-insensitively. */
function overlaps(work: string, system: string) {
  return inside(system, work) || inside(work, system)
}

function inside(parent: string, child: string) {
  const relative = path.relative(parent, child)
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}
