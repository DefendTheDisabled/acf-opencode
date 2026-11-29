export * as FileAccess from "./file-access.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Array, Context, Effect, Layer, Schema } from "effect"
import path from "path"
import { Config } from "./config.js"
import { Environment } from "./environment/index.js"
import { Location } from "./location.js"
import { Permission } from "./permission.js"
import { Project } from "./project.js"
import { AbsolutePath } from "./schema.js"
import type { SessionErrors } from "./session/error.js"
import type { Tool } from "./tool.js"
import { WorkDir } from "./work-dir.js"

export const Kind = Schema.Literals(["file", "directory"])
export type Kind = typeof Kind.Type

export const ResolveInput = Schema.Struct({
  path: Schema.String,
  /** Selects the external approval boundary; it does not validate the target type. */
  kind: Kind.pipe(Schema.optional),
})
export type ResolveInput = typeof ResolveInput.Type

export interface ExternalDirectoryAuthorization {
  readonly action: "external_directory"
  /** Lexical directory used as the external approval boundary. */
  readonly directory: AbsolutePath
  readonly resource: string
  readonly save?: string
}

export interface Target {
  readonly absolute: AbsolutePath
  /** Location-relative for internal paths, absolute for external paths. */
  readonly resource: string
  readonly externalDirectory?: ExternalDirectoryAuthorization
}

export type Invocation = Pick<Tool.Context, "sessionID" | "agent" | "messageID" | "id">

export interface ReadOptions {
  /** A target already authorized by this invocation, used for filename recovery. */
  readonly siblingOf: Target
}

export interface ExternalOptions {
  /** Read is the v1 default; shell paths have unknown intent and use the existence fallback. */
  readonly intent: "read" | "write" | "shell"
}

export interface Interface {
  /** Resolve a lexical path and its permission resources, without requesting approval. */
  readonly resolve: (input: ResolveInput) => Effect.Effect<Target, Environment.Failed>
  /** Approve external directories in one batch, preserving first-seen resource order. */
  readonly authorizeExternal: (
    targets: readonly Target[],
    context: Invocation,
    metadata?: Permission.AssertInput["metadata"],
    options?: ExternalOptions,
    // Error: CP-ocp-062 temp-write guidance fails with a plain Error whose message the model must see.
  ) => Effect.Effect<void, Permission.Error | Error | SessionErrors.NotFoundError>
  /** Resolve a read target and obtain external-directory approval before read approval. */
  readonly authorizeRead: (
    file: string,
    context: Invocation,
    options?: ReadOptions,
  ) => Effect.Effect<Target, Environment.Failed | Permission.Error | Error | SessionErrors.NotFoundError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/FileAccess") {}

/** Expand a leading ~ and normalize Windows shell paths before lexical resolution. */
export const resolvePath = (directory: string, input: string, home = Global.Path.home) => {
  const normalized = FSUtil.windowsPath(input)
  return path.resolve(
    directory,
    normalized === "~"
      ? home
      : normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))
        ? path.join(home, normalized.slice(2))
        : normalized,
  )
}

const slash = (value: string) => value.replaceAll("\\", "/")
const invocation = (context: Invocation) => ({
  sessionID: context.sessionID,
  agent: context.agent,
  source: { type: "tool" as const, messageID: context.messageID, id: context.id },
})

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { files } = yield* Environment.Service
    const exists = (file: string) => Environment.exists(files, file)
    const location = yield* Location.Service
    const permission = yield* Permission.Service
    const global = yield* Global.Service
    const config = yield* Config.Service
    const refused = new Map<string, Set<string>>()
    const canon = (value: string) => FSUtil.normalizePath(value)
    // Whether a path is under system temp goes by its real path on every system: a link under temp (on Windows, also a
    // junction) that leads out of it is checked as the outside path it reaches. On Windows canon already resolves it.
    const real = (value: string) => (process.platform === "win32" ? canon(value) : FSUtil.resolve(value))

    const resolve = Effect.fn("FileAccess.resolve")(function* (input: ResolveInput) {
      const absolute = AbsolutePath.make(resolvePath(location.directory, input.path))
      const worktree = path.resolve(location.project.directory)
      const internal =
        FSUtil.contains(location.directory, absolute) ||
        (worktree !== path.parse(worktree).root && FSUtil.contains(worktree, absolute))
      if (internal) {
        return {
          absolute,
          resource: slash(path.relative(location.directory, absolute) || "."),
        } satisfies Target
      }
      const type =
        input.kind ??
        (yield* Environment.typeFollowing(files, absolute).pipe(
          Effect.catchTag("Environment.NotFound", () => Effect.undefined),
        ))
      const directory = AbsolutePath.make(type === "directory" ? absolute : path.dirname(absolute))
      return {
        absolute,
        resource: slash(absolute),
        externalDirectory: {
          action: "external_directory",
          directory,
          resource: slash(path.join(directory, "*")),
          // There is no native escape syntax for literal * or ? in a directory name (possible on POSIX).
          save: /[?*]/.test(directory)
            ? undefined
            : slash(path.join((yield* Project.root({ exists }, directory)) ?? directory, "*")),
        },
      } satisfies Target
    })

    const authorizeExternal = Effect.fn("FileAccess.authorizeExternal")(function* (
      targets: readonly Target[],
      context: Invocation,
      metadata?: Permission.AssertInput["metadata"],
      options?: ExternalOptions,
    ) {
      const roots =
        location.workspaceID === undefined && global.systemTmp !== undefined
          ? { system: real(global.systemTmp), scratch: real(global.tmp) }
          : undefined
      const reviewed: Target[] = []
      for (const target of targets) {
        if (!target.externalDirectory) continue
        const intent = options?.intent ?? "read"
        const full = roots ? real(target.absolute) : target.absolute
        if (roots && FSUtil.contains(roots.system, full)) {
          // Read-only temp access skips the external-directory ask, never an explicit Deny (a configured rule or a
          // plugin's evaluate hook) and never the tool's own permission. Unattended is cleared for this check so that
          // an unattended run's unanswerable ask is not turned into a Deny here.
          if (intent === "read") {
            yield* permission
              .assertNotDenied({
                action: "external_directory",
                resources: [target.externalDirectory.resource],
                ...(metadata === undefined ? {} : { metadata }),
                ...invocation(context),
              })
              .pipe(Effect.provideService(Permission.Unattended, undefined))
            continue
          }
          if (!FSUtil.contains(roots.scratch, full)) {
            const candidate = intent === "write" ? full : canon(target.externalDirectory.directory)
            const present = intent === "shell" && (yield* exists(candidate).pipe(Effect.orElseSucceed(() => false)))
            const key = process.platform === "win32" ? candidate.toLowerCase() : candidate
            const seen = refused.get(context.sessionID) ?? new Set<string>()
            if (!present && !seen.has(key)) {
              if (seen.size >= 64) seen.clear()
              seen.add(key)
              refused.set(context.sessionID, seen)
              const work = yield* WorkDir.resolve(yield* config.entries(), global)
              return yield* Effect.fail(
                new Error(
                  [
                    `Refusing to write inside the shared OS temp root: ${candidate}`,
                    "",
                    ...(work === undefined
                      ? [
                          `${global.tmp} is the directory agents are authorized to use for temporary files,`,
                          "and is where $TMPDIR / %TEMP% already resolve.",
                          `Retry with ${path.join(global.tmp, path.basename(candidate))}, or another path beneath it.`,
                        ]
                      : [
                          `${work} is the default for working files, and ${global.tmp} for programs' temporary files`,
                          "(where $TMPDIR / %TEMP% already resolve).",
                          `Retry with ${path.join(work, path.basename(candidate))}, or another path beneath either folder.`,
                        ]),
                    "",
                    "If this exact path is genuinely required, repeat the identical request.",
                    "It will follow the configured permission rules, including user review when approval is required.",
                  ].join("\n"),
                ),
              )
            }
          }
        }
        reviewed.push(target)
      }
      const external = Array.dedupeWith(
        reviewed.flatMap((target) => (target.externalDirectory ? [target.externalDirectory] : [])),
        (left, right) => left.resource === right.resource,
      )
      if (external.length === 0) return
      yield* permission.assert({
        action: "external_directory",
        resources: external.map((item) => item.resource),
        // An Always must cover the complete batch, not silently persist only its representable subset.
        save: reviewed.every((target) => target.externalDirectory?.save !== undefined)
          ? external.flatMap((item) => (item.save === undefined ? [] : [item.save]))
          : [],
        ...(metadata === undefined ? {} : { metadata }),
        ...invocation(context),
      })
    })

    const authorizeRead = Effect.fn("FileAccess.authorizeRead")(function* (
      file: string,
      context: Invocation,
      options?: ReadOptions,
    ) {
      const target = yield* resolve({ path: file, kind: options ? "file" : undefined })
      const sibling = options && path.dirname(target.absolute) === path.dirname(options.siblingOf.absolute)

      // Filename recovery shares the directory approval, but checks the recovered file's own read rules.
      if (!sibling) yield* authorizeExternal([target], context)
      yield* permission.assert({
        action: "read",
        resources: [target.resource],
        save: ["*"],
        ...invocation(context),
      })
      return target
    })

    return Service.of({ resolve, authorizeExternal, authorizeRead })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Environment.node, Global.node, Location.node, Permission.node, Config.node],
})
