export * as PluginSourceDirectory from "./source-directory.js"

import { FSUtil } from "@opencode/util/fs-util"
import { Effect, Option } from "effect"
import path from "path"

export const names = ["plugin", "plugins"] as const

export const discover = Effect.fn("PluginSourceDirectory.discover")(function* (
  fs: FSUtil.Interface,
  directory: string,
  unreadable?: (directory: string) => void,
) {
  const children = (yield* Effect.forEach(names, (source) =>
    fs.readDirectoryEntries(path.join(directory, source)).pipe(
      // ACF: V2-48 removal evidence. Only a missing directory is absent; any other failure is reported as unreadable.
      // v2.4.3 reads directories through the platform file system, whose only failure is a PlatformError.
      Effect.orElseSucceed((error) => {
        if (error.reason._tag !== "NotFound") unreadable?.(path.join(directory, source))
        return []
      }),
      Effect.map((entries) => entries.map((entry) => ({ ...entry, target: path.join(directory, source, entry.name) }))),
    ),
  ))
    .flat()
    .sort((a, b) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0))
  const targets = yield* Effect.forEach(children, (entry) =>
    Effect.gen(function* () {
      const source = entry.target.endsWith(".ts") || entry.target.endsWith(".js")
      if (entry.type === "File" && source) return Option.some(entry.target)
      if (entry.type === "Directory") return Option.some(entry.target)
      if (entry.type !== "SymbolicLink") return Option.none<string>()
      // ACF: V2-48 removal evidence. One stat, so a link whose target cannot be read is reported as unreadable rather
      // than read as absent (which could count as the plugin's removal).
      const target = yield* fs.stat(entry.target).pipe(
        Effect.orElseSucceed(() => {
          unreadable?.(entry.target)
          return undefined
        }),
      )
      if (target?.type === "Directory" || (source && target?.type === "File")) return Option.some(entry.target)
      return Option.none<string>()
    }),
  )
  return targets.flatMap(Option.toArray)
})
