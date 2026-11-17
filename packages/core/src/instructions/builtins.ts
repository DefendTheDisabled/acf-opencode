export * as InstructionBuiltIns from "./builtins.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, DateTime, Effect, Layer, Schema } from "effect"
import { Global } from "@opencode/util/global"
import { Config } from "../config.js"
import { Location } from "../location.js"
import { WorkDir } from "../work-dir.js"
import { Instructions } from "./index.js"

export interface Interface {
  readonly load: () => Effect.Effect<Instructions.List>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/InstructionBuiltIns") {}

/** ACF (CP-ocp-094): the date source's key and v1's wording. The front's date line is the session's start. */
export const dateKey = Instructions.Key.make("core/date")
export const started = (date: string) => `Session started: ${date}`
export const dated = (date: string) => `Date is now: ${date}`

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const global = yield* Global.Service
    const location = yield* Location.Service
    const config = yield* Config.Service
    return Service.of({
      load: () =>
        Effect.succeed(
          Instructions.combine([
            Instructions.make({
              key: dateKey,
              codec: Schema.toCodecJson(Schema.String),
              read: DateTime.nowAsDate.pipe(Effect.map((date) => date.toDateString())),
              render: {
                initial: started,
                changed: (_previous, date) => dated(date),
              },
            }),
            Instructions.make({
              key: Instructions.Key.make("core/environment"),
              codec: Schema.toCodecJson(Schema.String),
              read: Effect.gen(function* () {
                const work =
                  location.workspaceID === undefined
                    ? yield* WorkDir.resolve(yield* config.entries(), global)
                    : undefined
                return [
                  "<env>",
                  `  Working directory: ${location.directory}`,
                  `  Workspace root folder: ${location.project.directory}`,
                  `  Is directory a git repo: ${location.vcs?.type === "git" ? "yes" : "no"}`,
                  `  Platform: ${process.platform}`,
                  ...(work === undefined
                    ? [
                        `  Prefer ${global.tmp} over generic system temporary directories such as /tmp; it is pre-created and approved for external access.`,
                      ]
                    : [
                        `  Working files: ${work} is the default for your working files: run roots and their outputs and dependencies, notes, data copies and evidence. Project deliverables and worktrees keep their usual places. OpenCode does not age-clean this folder or back it up: save files you cannot regenerate to durable, backed-up storage.`,
                        `  Temporary files: ${global.tmp} is for programs' own temporary files and files you delete in the same command; the operating system may remove its contents.`,
                      ]),
                  "</env>",
                ].join("\n")
              }),
              render: {
                initial: (environment) =>
                  ["Here is some useful information about the environment you are running in:", environment].join("\n"),
                changed: (_previous, environment) =>
                  ["The environment you are running in is now:", environment].join("\n"),
              },
            }),
          ]),
        ),
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [Global.node, Location.node, Config.node] })
