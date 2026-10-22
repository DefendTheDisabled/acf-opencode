export * as GlobalTemp from "./global-temp.js"

import os from "os"
import path from "path"

export const SYSTEM_TMP_ENV = "OPENCODE_SYSTEM_TMPDIR"

/** A nested OpenCode keeps its parent's scratch only when the handoff matches the inherited temp. */
export function paths(app: string) {
  const current = os.tmpdir()
  const inherited = process.env[SYSTEM_TMP_ENV]
  const key = (directory: string) =>
    process.platform === "win32" ? path.resolve(directory).toLowerCase() : path.resolve(directory)
  if (inherited && path.isAbsolute(inherited) && key(path.join(inherited, app)) === key(current)) {
    return { systemTmp: path.dirname(path.resolve(current)), tmp: path.resolve(current) }
  }
  return { systemTmp: current, tmp: path.join(current, app) }
}
