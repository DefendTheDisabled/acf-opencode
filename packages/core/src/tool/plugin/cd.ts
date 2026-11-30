export * as CdTool from "./cd.js"

import path from "path"
import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { AbsolutePath } from "@opencode/schema/schema"
import { FSUtil } from "@opencode/util/fs-util"
import { Effect, Schema } from "effect"
import { Environment } from "../../environment/index.js"
import { FileAccess } from "../../file-access.js"
import { Flag } from "../../flag.js"
import { Session } from "../../session.js"
import { SessionCwd } from "../../session/cwd.js"

export const Input = Schema.Struct({
  path: Schema.NullOr(Schema.String).annotate({
    description:
      "Target directory: a path in the current working directory's environment (absolute, relative, or ~/…), an explicit computer path (`local:/path`, `gpu:/work/app`, `gpu:~/project`, or `wrk_…:/workspace`), or `null` to reset to the session's default directory.",
  }),
})

const Output = Schema.Struct({
  cwd: Schema.NullOr(Schema.String),
  environment: Schema.NullOr(Environment.ID),
})

export const Plugin = {
  id: "opencode.tool.cd",
  effect: Effect.fn("CdTool.Plugin")(function* (ctx: Context) {
    if (!(yield* Flag.enabled("machines"))) return
    const access = yield* FileAccess.Service
    const environment = yield* Environment.Service
    const sessions = yield* Session.Service
    const fs = yield* FSUtil.Service
    // ACF: the real folder a path on this server reaches, or undefined when it is not an existing directory or its real
    // folder can't be found. Windows keeps the spelling it was given when the real path differs only in case.
    const realDirectory = (value: string) =>
      Effect.gen(function* () {
        const info = yield* fs.stat(value).pipe(Effect.orElseSucceed(() => undefined))
        if (info?.type !== "Directory") return undefined
        const found = yield* fs.realPath(value).pipe(Effect.orElseSucceed(() => undefined))
        if (found === undefined) return undefined
        return AbsolutePath.make(
          process.platform === "win32" && found.toLowerCase() === value.toLowerCase() ? value : found,
        )
      })
    // ACF: inside the project's checkout by its real folder too, so a project opened through a link counts. A project at a
    // filesystem root (the global project) counts no further, as in FileAccess.
    const inProject = (directory: string) =>
      Effect.gen(function* () {
        const project = path.resolve(ctx.location.project.directory)
        if (project === path.parse(project).root) return false
        const root = yield* realDirectory(project)
        return root !== undefined && FSUtil.contains(root, directory)
      })

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: "cd",
          description: [
            "Change this session's working directory. Plain paths resolve in the current working directory's environment; use `local:/path` (or `null` to reset to the session default) to return to the server host, `gpu:/work/app` for a paired computer, or `wrk_…:/workspace` for a sandbox.",
            "Takes effect from the next step (other tool calls in the same step keep the current working directory). Loads the new directory's AGENTS.md automatically; project .opencode/ plugins stay with the session's Location.",
          ].join(" "),
          input: Input,
          output: Output,
          options: { codemode: true },
          execute: (input, context) =>
            Effect.gen(function* () {
              if (input.path === null) {
                yield* sessions.setCwd({ sessionID: context.sessionID, cwd: undefined })
                return {
                  output: { cwd: null, environment: null },
                  content: "Reset working directory to the session default from the next step.",
                }
              }

              const trimmed = input.path.trim()
              if (trimmed === "")
                return yield* new ToolFailure({ message: "Working directory path must not be empty." })

              const target = yield* access.resolve({ path: trimmed, kind: "directory" })
              // ACF: on this server the decision is made on the real folder the path reaches, links (on Windows, also
              // junctions) resolved, as model session_move does: everything under the new working directory counts
              // as inside the session afterwards. A path that is not an existing directory is decided as written, so
              // a denied call learns nothing about an outside path. Other machines' paths are decided as written.
              const local = target.machine === undefined && target.environment.local
              const decided = local ? yield* realDirectory(target.absolute) : undefined
              // ACF: inside means inside the project's checkout, nothing else. Every other folder asks: a project
              // worktree's (upstream exempted a folder under a stored worktree row, but a row alone does not show the
              // folder is that checkout), and one under a working directory approved outside the project before.
              const boundary = yield* access.resolve({
                path: decided ?? target.absolute,
                kind: "directory",
                base: { absolute: decided ?? target.absolute, environment: { id: target.environment.id } },
                inside: "project",
              })
              // Authorize leaving the current boundary before probing the target filesystem so denied calls
              // cannot probe external paths or cold-wake a lazy sandbox.
              if (boundary.externalDirectory && !(decided !== undefined && (yield* inProject(decided))))
                // ACF: CP-ocp-062. So the shared OS temp root's read exemption must not apply to it either. The shell
                // intent asks for an existing folder there (a cd target exists), where a write would be refused as one.
                yield* access.authorizeExternal([boundary], context, { cd: true }, { intent: "shell" })

              const type = yield* Environment.typeFollowing(target.environment.files, target.absolute).pipe(
                Effect.catchTag("Environment.NotFound", () =>
                  Effect.fail(new ToolFailure({ message: `Working directory does not exist: ${trimmed}` })),
                ),
              )
              if (type !== "directory")
                return yield* new ToolFailure({ message: `Working directory is not a directory: ${trimmed}` })

              // ACF: the path is resolved again just before the change and must still reach the folder decided on, so a
              // change while the ask was open refuses it. A link swapped in after this re-check is a remaining gap.
              const absolute = local ? yield* realDirectory(target.absolute) : target.absolute
              if (absolute === undefined || (local && absolute !== decided))
                return yield* new ToolFailure({
                  message: `${trimmed} no longer leads to the folder that was checked, so the working directory was not changed.`,
                })

              yield* sessions.setCwd({
                sessionID: context.sessionID,
                cwd: { absolute, environment: { id: target.environment.id } },
              })

              const formatted = SessionCwd.describe({ absolute, environment: target.environment }, environment.id).path
              return {
                output: { cwd: formatted, environment: target.environment.id },
                content: `Working directory set to ${formatted} from the next step. Other tool calls in this step still use the previous working directory.`,
              }
            }).pipe(
              Effect.mapError((error) => {
                if (error instanceof ToolFailure) return error
                return new ToolFailure({
                  message: `Unable to change working directory to ${input.path ?? "default"}`,
                  error,
                })
              }),
            ),
        })
      })
      .pipe(Effect.orDie)
  }),
}
