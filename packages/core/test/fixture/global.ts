import path from "path"
import { Global } from "@opencode/util/global"
import { Effect, Layer } from "effect"
import { tmpdir } from "./tmpdir"

export const tempGlobalLayer = tempGlobal(false)
export const nestedTempGlobalLayer = tempGlobal(true)

function tempGlobal(nested: boolean) {
  return Layer.unwrap(
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.map((tmp) => {
        const data = path.join(tmp.path, "data")
        const cache = path.join(tmp.path, "cache")
        return Global.layerWith({
          data,
          cache,
          config: path.join(tmp.path, "config"),
          state: path.join(tmp.path, "state"),
          tmp: nested ? path.join(tmp.path, "system-temp", "opencode") : path.join(tmp.path, "tmp"),
          // Keep permission fixtures outside the policy root unless a test deliberately chooses temp.
          systemTmp: path.join(tmp.path, "system-temp"),
          bin: path.join(cache, "bin"),
          log: path.join(data, "log"),
          repos: path.join(data, "repos"),
        })
      }),
    ),
  )
}
