export * as InstructionBuiltIns from "./builtins.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, DateTime, Effect, Layer, Schema } from "effect"
import { Global } from "@opencode/util/global"
import { Config } from "../config.js"
import { Location } from "../location.js"
import { WorkDir } from "../work-dir.js"
import { Instructions } from "./index.js"

/** A session's working directory as the model writes it, when one is set. */
export interface Cwd {
  /** A path on this server, or `machine:/path` for a paired machine. */
  readonly path: string
  /** The machine holding the directory, when it is not this server. */
  readonly machine?: string
}

export interface Interface {
  /** Loads the built-in instructions, with the session's working directory when it has one. */
  readonly load: (input?: { readonly cwd?: Cwd }) => Effect.Effect<Instructions.List>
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
      load: (input) =>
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
                // ACF (CP-ocp-112): Work describes this server's local session, not a workspace or paired machine.
                const work =
                  location.workspaceID === undefined && input?.cwd?.machine === undefined
                    ? yield* WorkDir.resolve(yield* config.entries(), global)
                    : undefined
                return environment(input?.cwd, {
                  directory: location.directory,
                  projectDirectory: location.project.directory,
                  git: location.vcs?.type === "git" ? "yes" : "no",
                  platform: process.platform,
                  temporary: global.tmp,
                  work,
                })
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

/**
 * The environment block. A cwd on a paired machine is a different computer, so this server's
 * workspace, repository and platform are left out rather than claimed for it.
 */
function environment(
  cwd: Cwd | undefined,
  local: {
    readonly directory: string
    readonly projectDirectory: string
    readonly git: string
    readonly platform: string
    readonly temporary: string
    readonly work?: string
  },
) {
  if (!cwd || (cwd.machine === undefined && cwd.path === local.directory))
    return box([
      `  Working directory: ${local.directory}`,
      `  Workspace root folder: ${local.projectDirectory}`,
      `  Is directory a git repo: ${local.git}`,
      `  Platform: ${local.platform}`,
      ...storageGuidance(local.temporary, local.work),
    ])
  if (cwd.machine)
    return box([
      `  Working directory: ${cwd.path}`,
      `  Machine: ${cwd.machine}`,
      `  Commands and relative paths run on ${cwd.machine}, not on this server.`,
    ])
  return box([
    `  Working directory: ${cwd.path}`,
    `  Platform: ${local.platform}`,
    ...storageGuidance(local.temporary, local.work),
  ])
}

const box = (lines: ReadonlyArray<string>) => ["<env>", ...lines, "</env>"].join("\n")

// ACF (CP-ocp-112): keep the direction and disposal warning byte-identical for an unchanged local session.
const storageGuidance = (temporary: string, work: string | undefined) =>
  work === undefined
    ? [
        `  Prefer ${temporary} over generic system temporary directories such as /tmp; it is pre-created and approved for external access.`,
      ]
    : [
        `  Working files: ${work} is the default for your working files: run roots and their outputs and dependencies, notes, data copies and evidence. Project deliverables and worktrees keep their usual places. OpenCode does not age-clean this folder or back it up: save files you cannot regenerate to durable, backed-up storage.`,
        `  Temporary files: ${temporary} is for programs' own temporary files and files you delete in the same command; the operating system may remove its contents.`,
      ]

export const node = makeLocationNode({ service: Service, layer, deps: [Global.node, Location.node, Config.node] })
