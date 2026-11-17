// Author: Partner-GPT 2026-10-22T06:17-05:00
// CP-ocp-062: test support only. Production entrypoints must not import this filesystem initializer.
export * as TestTemp from "./test-temp.js"

import fs from "fs/promises"
import os from "os"
import path from "path"
import { GlobalTemp } from "./global-temp.js"

export const TMP_ENV = "OPENCODE_TEST_TMPDIR"
export const testTmpRoot = () => path.join(GlobalTemp.paths("opencode").systemTmp, "opencode-test")
const key = (value: string) => {
  const normalized = path.resolve(value)
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

// Test-generated entries only. Windows handles can outlive teardown; never sweep runtime scratch.
export async function sweepStale(root: string, maxAgeMs = 2 * 60 * 60 * 1000) {
  const now = Date.now()
  const entries = await fs.readdir(root).catch(() => [])
  await Promise.all(
    entries.map(async (entry) => {
      const target = path.join(root, entry)
      const stat = await fs.lstat(target).catch(() => undefined)
      if (!stat || now - stat.mtimeMs < maxAgeMs) return
      await fs.rm(target, { recursive: true, force: true }).catch(() => undefined)
    }),
  )
}

export async function containTemp() {
  // CP-ocp-112: suites run from an agent shell must never write into the real agent work folder.
  delete process.env.OPENCODE_WORK_DIR
  const inherited = process.env[TMP_ENV]
  // A parent test already initialized this container, or supplied a contained private child temp.
  if (inherited && path.isAbsolute(inherited) && key(inherited) === key(os.tmpdir())) return os.tmpdir()
  const root = testTmpRoot()
  await fs.mkdir(root, { recursive: true })
  await sweepStale(root)
  process.env.TEMP = root
  process.env.TMP = root
  process.env.TMPDIR = root
  process.env[TMP_ENV] = root
  return root
}
