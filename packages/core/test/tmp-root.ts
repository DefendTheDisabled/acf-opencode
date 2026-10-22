import fs from "fs/promises"
import path from "path"
import { GlobalTemp } from "@opencode/util/global-temp"

export const testTmpRoot = () => path.join(GlobalTemp.paths("opencode").systemTmp, "opencode-test")

// Test-generated entries only. A fresh process can remove leftovers whose Windows handles outlived teardown.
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
  const root = testTmpRoot()
  await fs.mkdir(root, { recursive: true })
  await sweepStale(root)
  process.env.TEMP = root
  process.env.TMP = root
  process.env.TMPDIR = root
  return root
}
