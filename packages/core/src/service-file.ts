export * as ServiceFile from "./service-file.js"

import path from "path"
import { Context, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"

// ACF: CP-int-015. The managed service's own registration file, which agent shells receive as a path.
// Plugins that reach the service that runs them read this instead of re-deriving Core's state-root and
// filename rules. A shell never receives the file's contents.
export const ENV = "OPENCODE_SERVICE_FILE"

export interface Info {
  /** Absolute path of the registration file this service wrote; undefined when it has none. */
  readonly file: string | undefined
}

export const Metadata = Context.Reference<Info>("@opencode/ServiceFile", {
  defaultValue: () => ({ file: undefined }),
})

export function make(file?: string): Info {
  return { file: file !== undefined && path.isAbsolute(file) ? file : undefined }
}

export const layer = (file?: string) => Layer.succeed(Metadata, make(file))

export const configured = (file?: string) => makeGlobalNode({ service: Metadata, layer: layer(file), deps: [] })

export const node = configured()
