export * as FileAccess from "./file-access.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Array, Context, Effect, Layer, Schema } from "effect"
import path from "path"
import { Config } from "./config.js"
import { Environments } from "./environment/environments.js"
import { Environment } from "./environment/index.js"
import { EnvironmentPath } from "./environment/path.js"
import { Flag } from "./flag.js"
import { Location } from "./location.js"
import { Permission } from "./permission.js"
import { Project } from "./project.js"
import { AbsolutePath } from "./schema.js"
import type { SessionErrors } from "./session/error.js"
import type { Tool } from "./tool.js"
import { WorkDir } from "./work-dir.js"

export const Kind = Schema.Literals(["file", "directory"])
export type Kind = typeof Kind.Type

/** @deprecated Use Environment.Place. Removed in the next minor. */
export const Place = Environment.Place
/** @deprecated Use Environment.Place. Removed in the next minor. */
export type Place = Environment.Place

export const ResolveInput = Schema.Struct({
  path: Schema.String,
  /** Selects the external approval boundary; it does not validate the target type. */
  kind: Kind.pipe(Schema.optional),
  /** The directory and machine the text was written in, for a path derived from an existing target. */
  base: Environment.Place.pipe(Schema.optional),
  /**
   * ACF: `"project"` counts only the project's checkout as inside, not the session's working directory, for a target
   * that becomes the working directory (cd): a folder under an outside working directory asks again.
   */
  inside: Schema.Literal("project").pipe(Schema.optional),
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
  /** Where the target lives. Tools act on the target through this, not through a captured Environment. */
  readonly environment: Environment.Interface
  /** The machine the file is on, when it is not on this server. */
  readonly machine?: Environment.ID
}

export function externalDirectoryRequest(targets: readonly Target[]) {
  const requested = targets.flatMap((target) => (target.externalDirectory ? [target.externalDirectory] : []))
  const external = Array.dedupeWith(requested, (left, right) => left.resource === right.resource)
  if (external.length === 0) return
  return {
    action: "external_directory",
    resources: external.map((item) => item.resource),
    // ACF: CP-ocp-062 DD-1. A folder whose name holds `*` or `?` has no exact rule (`save` undefined), and an Always
    // must cover the complete batch, not silently persist only its representable subset: such a batch offers Once only.
    // Checked before deduplication, so an unsavable entry equal-looking to a savable one (a literal `a[12]` and the
    // PowerShell class `a[12]`) keeps the batch Once-only whichever comes first.
    save: requested.every((item) => item.save !== undefined)
      ? external.flatMap((item) => (item.save === undefined ? [] : [item.save]))
      : [],
  }
}

/**
 * Identifies a target's file: the same path in two environments is two files. The id's length comes first so no
 * id and path can read as another pair's key, and the keys of one environment sort as its paths do.
 */
export const key = (target: { readonly absolute: string; readonly environment: { readonly id: Environment.ID } }) =>
  `${target.environment.id.length}:${target.environment.id}:${target.absolute}`

/** The rule "always" saves for a file action: every file on the target's machine. */
export const always = (target: Target) => (target.machine ? EnvironmentPath.format(target.machine, "*") : "*")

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
  /**
   * Where a typed path points, from its text: no disk is touched and no machine is called. A path on a machine follows
   * the path rules of that machine's live hello, held in memory, and one that starts at its home takes the home from
   * it. It fails when the machine is offline, when the path is not absolute by those rules, and for a home path on an
   * unknown machine.
   */
  readonly locate: (path: string, base?: Environment.Place) => Effect.Effect<Environment.Place, Environment.Failed>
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

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const environment = yield* Environment.Service
    const exists = (file: string) => Environment.exists(environment.files, file)
    const location = yield* Location.Service
    const currentWorkingDirectory = yield* Environment.workingDirectoryResolver
    const permission = yield* Permission.Service
    // ACF: CP-ocp-062 (V2-14) system-temp handling and CP-ocp-112 work-folder guidance, in authorizeExternal.
    const global = yield* Global.Service
    const config = yield* Config.Service
    const refused = new Map<string, Set<string>>()
    const canon = (value: string) => FSUtil.normalizePath(value)
    // Whether a path gets the system-temp exemption is decided by its real (resolved) path on every system, while the
    // configured rules and the `external_directory` request still match the requested, lexically normalized path. So a
    // link under temp (on Windows, also a junction) that leads out of it gets no exemption, and the rules match the
    // path as requested, not its destination. On Windows canon already resolves it.
    const real = (value: string) => (process.platform === "win32" ? canon(value) : FSUtil.resolve(value))
    const flags = yield* Flag.Service
    const environments = yield* Environments.Service
    // Checks `id === Environment.localID` rather than `environment.local` so bare server Locations on runtimes without
    // a host OS (such as workerd) can still address remote workspaces and paired machines, while sandboxed workspace
    // Locations (`wrk_...`) stay confined to their own environment.
    const isServerLocation = environment.id === Environment.localID

    // Nothing on an offline machine is resolved or asked for: its files wait on its worker, and its path rules on the
    // worker's next hello. A cold workspace sandbox is not offline, it wakes on its first operation.
    const reachable = Effect.fnUntraced(function* (id: Environment.ID, text: string) {
      const availability = yield* environments.availability(id)
      if (availability._tag === "Unavailable")
        return yield* new Environment.Failed({ path: text, cause: availability.error })
      return availability._tag === "Ready"
    })

    // The flag and the working directory are read once per operation by `locate` and `resolve`, which both call this.
    const place = Effect.fnUntraced(function* (
      text: string,
      base: Environment.Place | undefined,
      enabled: boolean,
      workingDirectory: Environment.Place,
    ) {
      // Only text the model typed on the server's own Location can address another environment: a sandboxed workspace
      // Location stays confined to its own environment and cannot escape to `local:/...`, paired machines, or other
      // sandboxes. Text derived from a target is always a plain path in that target's environment.
      const crossEnvironment = enabled && isServerLocation
      const parsed =
        !base && crossEnvironment
          ? yield* EnvironmentPath.typed(text, environments.has).pipe(
              Effect.catchTag("Machine.NotAbsolute", (cause) =>
                Effect.flatMap(environments.get(cause.machine), (known) =>
                  Effect.fail(
                    known.path === path.win32
                      ? new EnvironmentPath.NotAbsolute({ machine: cause.machine, windows: true })
                      : cause,
                  ),
                ),
              ),
              Effect.mapError((cause) => new Environment.Failed({ path: text, cause })),
            )
          : undefined
      const from = base ?? workingDirectory
      const id = parsed?.environment ?? from.environment.id
      if (id === environment.id) {
        const written = parsed?.path ?? text
        const origin = parsed ? location.directory : from.absolute
        return {
          absolute: AbsolutePath.make(resolvePath(origin, written)),
          environment: { id },
        } satisfies Environment.Place
      }
      // Another environment's paths follow its own path rules (falling back to POSIX when unknown). Only `~` and `~/`,
      // and `~\` on Windows, are expanded when the target environment exposes `home` (e.g. a paired machine's hello or a
      // sandbox with home). With the flag off no home is asked for, so a base on another machine refuses every `~`.
      const written = parsed?.path ?? text
      const isHome = written === "~" || written.startsWith("~/") || written.startsWith("~\\")
      const target = crossEnvironment
        ? yield* environments
            .lookup(id)
            .pipe(
              Effect.catch((cause) =>
                isHome ? Effect.fail(new Environment.Failed({ path: text, cause })) : Effect.undefined,
              ),
            )
        : undefined
      if (target) yield* reachable(id, text)
      const rules = target ? target.path : path.posix
      const windows = rules === path.win32
      const home =
        crossEnvironment && isHome && target?.home && (windows || !written.startsWith("~\\"))
          ? yield* target.home.pipe(Effect.mapError((cause) => new Environment.Failed({ path: text, cause })))
          : undefined
      const rooted = home !== undefined ? rules.join(home, written.slice(1)) : written
      // A prefixed path must be absolute by its machine's own rules, or it would resolve against this server's working
      // directory (`gpu:C:/x` on a POSIX machine, `ghost:C:/x` on an unknown one) or the worker's current drive
      // (`win:/x`). On Windows only a drive with its root (`C:\`) or a whole UNC share is: a bare drive (`C:sub`)
      // is relative to that drive's own directory, wherever it is written.
      const winRoot = windows ? rules.parse(rooted).root.length : 0
      const absolute = windows ? winRoot > 2 : rules.isAbsolute(rooted)
      if (rooted.startsWith("~") || (parsed && !absolute) || winRoot === 2)
        return yield* new Environment.Failed({
          path: text,
          cause: new EnvironmentPath.NotAbsolute({ machine: id, ...(windows ? { windows } : {}) }),
        })
      // A relative text is relative to the directory it was written in, which is the base when there is one and
      // otherwise the working directory itself: a session cwd in another environment is still a directory there.
      return {
        absolute: AbsolutePath.make(rules.resolve(from.absolute, rooted)),
        environment: { id },
      } satisfies Environment.Place
    })

    const locate = Effect.fn("FileAccess.locate")(function* (text: string, base?: Environment.Place) {
      const enabled = yield* flags.enabled("machines")
      return yield* place(text, base, enabled, yield* currentWorkingDirectory)
    })

    const resolve = Effect.fn("FileAccess.resolve")(function* (input: ResolveInput) {
      const enabled = yield* flags.enabled("machines")
      const workingDirectory = yield* currentWorkingDirectory
      const located = yield* place(input.path, input.base, enabled, workingDirectory)
      // A machine path is another machine's absolute path: it is never internal to this Location and never this server's.
      if (located.environment.id !== environment.id) {
        const rules = workingDirectory.environment.path
        const relative =
          located.environment.id === workingDirectory.environment.id
            ? rules.relative(workingDirectory.absolute, located.absolute)
            : undefined
        const inside =
          input.inside !== "project" &&
          relative !== undefined &&
          relative !== ".." &&
          !relative.startsWith(`..${rules.sep}`) &&
          !rules.isAbsolute(relative)
        return yield* machineTarget(located, input.kind, inside)
      }
      const absolute = located.absolute
      const worktree = path.resolve(location.project.directory)
      // A path that is textually under a cwd on another machine is still this server's own.
      const internal =
        (input.inside !== "project" &&
          located.environment.id === workingDirectory.environment.id &&
          FSUtil.contains(workingDirectory.absolute, absolute)) ||
        (worktree !== path.parse(worktree).root && FSUtil.contains(worktree, absolute))
      if (internal) {
        // The resource stays relative to the directory the path was written in; a cwd on another machine cannot name one.
        const base =
          located.environment.id === workingDirectory.environment.id ? workingDirectory.absolute : location.directory
        const relative = slash(path.relative(base, absolute) || ".")
        return {
          absolute,
          // With cross-environment prefixes on, a local folder can be named like an environment path, so keep it local.
          resource: enabled && isServerLocation ? EnvironmentPath.local(relative) : relative,
          environment,
        } satisfies Target
      }
      const type =
        input.kind ??
        (yield* Environment.typeFollowing(environment.files, absolute).pipe(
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
        environment,
      } satisfies Target
    })

    // A machine path carries the machine name in its resources so its rules never settle a local path's. It is
    // external unless it is inside the Session's own cwd there. Type detection runs over the machine's own files; a
    // saved rule is the directory's own glob, which is what was shown, rather than a search upward from this platform.
    const machineTarget = Effect.fnUntraced(function* (
      place: Environment.Place,
      kind: Kind | undefined,
      insideWorkingDirectory: boolean,
    ) {
      const targetEnvironment = yield* environments
        .lookup(place.environment.id)
        .pipe(Effect.mapError((cause) => new Environment.Failed({ path: place.absolute, cause })))
      const rules = targetEnvironment.path
      // Never wake a cold/lazy sandbox just to stat the approval boundary before permission is granted.
      const ready = yield* reachable(place.environment.id, place.absolute)
      // A Windows machine's resources use forward slashes, as this server's own do on Windows.
      const resource = (value: string) =>
        EnvironmentPath.format(place.environment.id, rules === path.win32 ? slash(value) : value)
      const type =
        kind ??
        (ready
          ? yield* Environment.typeFollowing(targetEnvironment.files, place.absolute).pipe(
              Effect.catchTag("Environment.NotFound", () => Effect.undefined),
            )
          : undefined)
      // When a cold sandbox's target type is unknown, narrow the boundary to the path itself rather than widening
      // to its parent directory (which would save a wider rule such as `wrk_...:*` on "always").
      const narrowCold = !ready && type === undefined
      const directory = AbsolutePath.make(
        type === "directory" || narrowCold ? place.absolute : rules.dirname(place.absolute),
      )
      const contents = resource(narrowCold ? place.absolute : rules.join(directory, "*"))
      // ACF: CP-ocp-062 DD-1, as for a local folder. A literal `*` or `?` in the folder (or, for a cold target, in its
      // exact path) has no exact rule, so the request offers Once only rather than saving a wider one. The `*` added
      // for the folder's contents is the boundary, not path text.
      const save = /[?*]/.test(narrowCold ? place.absolute : directory) ? undefined : contents
      return {
        absolute: place.absolute,
        resource: resource(place.absolute),
        ...(insideWorkingDirectory
          ? {}
          : { externalDirectory: { action: "external_directory", directory, resource: contents, save } }),
        environment: targetEnvironment,
        machine: place.environment.id,
      } satisfies Target
    })

    const authorizeExternal = Effect.fn("FileAccess.authorizeExternal")(function* (
      targets: readonly Target[],
      context: Invocation,
      metadata?: Permission.AssertInput["metadata"],
      options?: ExternalOptions,
    ) {
      // ACF: CP-ocp-062 (V2-14). Under system temp, a read skips the outside-folder ask but never an
      // explicit Deny; a write (or a shell use of a folder that does not exist yet) outside OpenCode's own temp folder is
      // refused once with guidance. Callers that write must pass intent "write"; the default is read.
      const roots =
        location.workspaceID === undefined && global.systemTmp !== undefined
          ? { system: real(global.systemTmp), scratch: real(global.tmp) }
          : undefined
      const reviewed: Target[] = []
      for (const target of targets) {
        if (!target.externalDirectory) continue
        // A machine path is another computer's: this server's system temp says nothing about it.
        if (target.machine !== undefined) {
          reviewed.push(target)
          continue
        }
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
                ...Permission.invocation(context),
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
      const request = externalDirectoryRequest(reviewed)
      if (!request) return
      yield* permission.assert({
        ...request,
        ...(metadata === undefined ? {} : { metadata }),
        ...Permission.invocation(context),
      })
    })

    const authorizeRead = Effect.fn("FileAccess.authorizeRead")(function* (
      file: string,
      context: Invocation,
      options?: ReadOptions,
    ) {
      // A local sibling keeps the Location's resolution exactly as without recovery; a machine's candidate has no
      // Location to resolve against, so it takes the machine and the sibling's directory.
      const base =
        options === undefined || options.siblingOf.environment.id === environment.id
          ? undefined
          : {
              absolute: AbsolutePath.make(options.siblingOf.environment.path.dirname(options.siblingOf.absolute)),
              environment: options.siblingOf.environment,
            }
      const target = yield* resolve({ path: file, base, kind: options ? "file" : undefined })
      const sibling =
        options !== undefined &&
        target.environment.id === options.siblingOf.environment.id &&
        target.environment.path.dirname(target.absolute) ===
          options.siblingOf.environment.path.dirname(options.siblingOf.absolute)

      // Filename recovery shares the directory approval, but checks the recovered file's own read rules.
      if (!sibling) yield* authorizeExternal([target], context)
      yield* permission.assert({
        action: "read",
        resources: [target.resource],
        save: [always(target)],
        ...Permission.invocation(context),
      })
      return target
    })

    return Service.of({ locate, resolve, authorizeExternal, authorizeRead })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Environment.node, Environments.node, Flag.node, Global.node, Location.node, Permission.node, Config.node],
})
