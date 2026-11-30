export * as Git from "./git.js"

import os from "os"
import path from "path"
import { Cause, Context, Deferred, Effect, Exit, Layer, Option, Schedule, Schema } from "effect"
import { ChildProcess } from "effect/process"
import type { PlatformError } from "effect/PlatformError"
import { AbsolutePath, RelativePath } from "./schema.js"
import { FSUtil } from "@opencode/util/fs-util"
import { AppProcess } from "@opencode/util/process"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { FileDiff } from "@opencode/schema/file-diff"
import { Snapshot as SnapshotSchema } from "@opencode/schema/snapshot"
import { KeyedMutex } from "./effect/keyed-mutex.js"
import { VcsPatch } from "./vcs/patch.js"
import { gitExecutable } from "./util/git-executable.js"
import { GitEnvironment } from "./git-environment.js"

export class Repository extends Schema.Class<Repository>("Git.Repository")({
  worktree: AbsolutePath,
  gitDirectory: AbsolutePath,
  commonDirectory: AbsolutePath,
}) {}

// Included from $GIT_DIR/config via include.path (git >= 1.7.10); OpenCode owns
// this file entirely, so updates are plain rewrites with no config parsing.
const snapshotConfigFile = "opencode.gitconfig"
const snapshotConfigInclude = `[include]
	path = ${snapshotConfigFile}
`
const snapshotConfig = `[core]
	autocrlf = false
	longpaths = true
	symlinks = true
	fsmonitor = false
	untrackedCache = true
	# A split index cannot name its shared file once manyFiles skips index checksums.
	splitIndex = false
[feature]
	manyFiles = true
[index]
	version = 4
	threads = true
`

export const TreeID = Schema.String.pipe(Schema.brand("Git.TreeID"))
export type TreeID = typeof TreeID.Type

const temporaryIndexPrefix = "index.opencode-"
// Like `git gc --auto`, pack once loose objects accumulate, and combine packs before lookups slow down.
// Room for paths on one Git command line after the Git path, repository flags, and quoting. Windows caps a command
// line at 32,767 characters. macOS caps arguments plus environment at 1 MiB, and Linux caps them at 2 MiB by default.
const argumentBudget = process.platform === "win32" ? 24_000 : 128 * 1024
const looseObjectLimit = 2048
const packCountLimit = 16

export interface CaptureInput {
  readonly repository: Repository
  readonly scopes: readonly RelativePath[]
  /**
   * Source repository whose ignore rules decide which paths are recorded. Its index also
   * rebuilds an unreadable snapshot index without rehashing every tracked file.
   */
  readonly ignores?: Repository
  readonly maximumUntrackedFileBytes?: number
}

export class OperationError extends Schema.TaggedError<OperationError>()("Git.OperationError", {
  operation: Schema.Literals([
    "clone",
    "fetch",
    "checkout",
    "reset",
    "create",
    "refresh",
    "write_tree",
    "list_files",
    "diff",
    "restore",
    "pack",
  ]),
  message: Schema.String,
  directory: Schema.optional(AbsolutePath),
  cause: Schema.optional(Schema.Defect()),
  /** Set only when a restore was refused before it changed any file. */
  refusal: Schema.optional(SnapshotSchema.Refusal),
}) {}

/** Git could not answer: the spawn failed or it exited with an unexpected status. */
export class CommandError extends Schema.TaggedError<CommandError>()("Git.CommandError", {
  args: Schema.Array(Schema.String),
  exitCode: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {}

export class Worktree extends Schema.Class<Worktree>("Git.Worktree")({
  directory: AbsolutePath,
  kind: Schema.Literals(["main", "linked"]),
}) {}

export class WorktreeError extends Schema.TaggedError<WorktreeError>()("Git.WorktreeError", {
  operation: Schema.Literals(["create", "remove", "list"]),
  message: Schema.String,
  directory: Schema.optional(AbsolutePath),
  forceRequired: Schema.optional(Schema.Boolean),
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface Interface {
  readonly repo: {
    readonly discover: (input: AbsolutePath) => Effect.Effect<Repository | undefined>
    /**
     * Spawn-free stamp of the metadata that `discover`, `remote.get` and `history.rootCommits`
     * read for the `.git` entry at `dotGit`: undefined when it isn't a readable repository.
     */
    readonly fingerprint: (dotGit: AbsolutePath) => Effect.Effect<string | undefined>
    readonly clone: (input: {
      remote: string
      directory: AbsolutePath
      branch?: string
      depth?: number
    }) => Effect.Effect<Repository, OperationError>
    readonly create: (input: {
      worktree: AbsolutePath
      gitDirectory: AbsolutePath
      seed?: Repository
    }) => Effect.Effect<Repository, OperationError>
  }
  readonly remote: {
    /** Undefined when the remote doesn't exist. */
    readonly get: (repository: Repository, name?: string) => Effect.Effect<string | undefined, CommandError>
  }
  readonly history: {
    readonly head: (repository: Repository) => Effect.Effect<string | undefined>
    readonly branch: (repository: Repository) => Effect.Effect<string | undefined>
    readonly defaultRemoteBranch: (repository: Repository, remote?: string) => Effect.Effect<string | undefined>
    /** Empty when HEAD is unborn. */
    readonly rootCommits: (repository: Repository) => Effect.Effect<readonly string[], CommandError>
  }
  readonly sync: {
    readonly fetchRemotes: (repository: Repository, input?: { prune?: boolean }) => Effect.Effect<void, OperationError>
    readonly fetchBranch: (
      repository: Repository,
      input: { remote?: string; branch: string; force?: boolean },
    ) => Effect.Effect<void, OperationError>
    readonly checkoutRemoteBranch: (
      repository: Repository,
      input: { remote?: string; branch: string; reset?: boolean },
    ) => Effect.Effect<void, OperationError>
    readonly resetHard: (repository: Repository, revision: string) => Effect.Effect<void, OperationError>
  }
  readonly worktree: {
    readonly create: (input: {
      repository: Repository
      directory: AbsolutePath
      ref?: string
    }) => Effect.Effect<Repository, WorktreeError>
    readonly remove: (input: {
      repository: Repository
      directory: AbsolutePath
      force: boolean
    }) => Effect.Effect<void, WorktreeError>
    /**
     * ACF: with exact, only Git's NUL-separated listing (Git 2.36 or later) is read, and an older Git fails the call
     * instead of falling back to the newline listing, which cannot represent every path.
     */
    readonly list: (
      repository: Repository,
      options?: { readonly exact?: boolean },
    ) => Effect.Effect<readonly Worktree[], WorktreeError>
  }
  readonly index: {
    /** Refresh only the requested project-relative scope, preserving all other entries. */
    readonly refresh: (input: {
      repository: Repository
      scope: RelativePath
      ignores?: Repository
      maximumUntrackedFileBytes?: number
    }) => Effect.Effect<{ readonly skipped: readonly RelativePath[] }, OperationError>
    readonly ignored: (input: {
      repository: Repository
      paths: readonly RelativePath[]
    }) => Effect.Effect<ReadonlySet<RelativePath>, OperationError>
  }
  readonly tree: {
    readonly capture: (input: CaptureInput) => Effect.Effect<TreeID, OperationError>
    readonly write: (repository: Repository) => Effect.Effect<TreeID, OperationError>
    readonly files: (input: {
      repository: Repository
      from: TreeID
      to: TreeID
    }) => Effect.Effect<readonly RelativePath[], OperationError>
    readonly diff: (input: {
      repository: Repository
      from: TreeID
      to: TreeID
      context?: number
      paths?: readonly RelativePath[]
    }) => Effect.Effect<readonly FileDiff.Info[], OperationError>
    readonly restore: (input: {
      repository: Repository
      files: ReadonlyMap<RelativePath, TreeID>
    }) => Effect.Effect<void, OperationError>
  }
  readonly objects: {
    /**
     * Pack loose objects and combine small packs without dropping any object,
     * reachable or not. Returns without work below the thresholds; safe to run
     * concurrently with captures and with other processes.
     */
    readonly pack: (repository: Repository) => Effect.Effect<void, OperationError>
  }
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Git") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const proc = yield* AppProcess.Service
    const locks = KeyedMutex.makeUnsafe<string>()
    const locked = <A, E, R>(repository: Repository, effect: Effect.Effect<A, E, R>) =>
      locks.withLock(repository.gitDirectory)(effect)

    const discover = Effect.fn("Git.repo.discover")(function* (input: AbsolutePath) {
      const dotgit = yield* fs.up({ targets: [".git"], start: input, mode: "first" }).pipe(
        Effect.map((matches) => matches[0]),
        Effect.orElseSucceed(() => undefined),
      )
      if (!dotgit) return undefined

      const cwd = path.dirname(dotgit)
      const result = yield* run(cwd, proc, ["rev-parse", "--git-dir", "--git-common-dir", "--show-toplevel"])
      const [gitDir, commonDir, topLevel] = result.text.split(/\r?\n/)
      if (!gitDir || !commonDir) return undefined

      return new Repository({
        worktree: AbsolutePath.make(topLevel ? resolvePath(cwd, topLevel) : cwd),
        gitDirectory: AbsolutePath.make(resolvePath(cwd, gitDir)),
        commonDirectory: AbsolutePath.make(resolvePath(cwd, commonDir)),
      })
    })

    const stamp = (target: string) =>
      fs.stat(target).pipe(
        Effect.map((info) =>
          [info.type, Option.getOrUndefined(info.ino), info.size, Option.getOrUndefined(info.mtime)?.getTime()].join(
            ":",
          ),
        ),
        Effect.orElseSucceed(() => "missing"),
      )
    const readText = (target: string) => fs.readFileStringSafe(target).pipe(Effect.orElseSucceed(() => undefined))

    // Covers linked worktrees (gitdir file + commondir), HEAD and the ref it points at,
    // loose/packed/reftable refs, repository/worktree/global/XDG/system config, and the
    // cached `opencode` project id, so external `git init`, a first commit or `git remote`
    // edits change the stamp.
    const fingerprint = Effect.fn("Git.repo.fingerprint")(function* (dotGit: AbsolutePath) {
      const dot = yield* fs.stat(dotGit).pipe(Effect.orElseSucceed(() => undefined))
      if (!dot || (dot.type !== "File" && dot.type !== "Directory")) return undefined
      const gitFile = dot.type === "File" ? (yield* readText(dotGit))?.match(/^gitdir:\s*(.+)$/m)?.[1]?.trim() : ""
      if (gitFile === undefined) return undefined
      const gitDir = gitFile ? yield* fs.resolve(path.resolve(path.dirname(dotGit), gitFile)) : dotGit
      const commondir = (yield* readText(path.join(gitDir, "commondir")))?.trim()
      const commonDir = commondir ? yield* fs.resolve(path.resolve(gitDir, commondir)) : gitDir
      const head = (yield* readText(path.join(gitDir, "HEAD")))?.trim()
      if (head === undefined) return undefined
      const ref = head.startsWith("ref:") ? head.slice(4).trim() : undefined

      const home = process.env.HOME || os.homedir()
      const nosystem = ["1", "true", "yes", "on"].includes((process.env.GIT_CONFIG_NOSYSTEM ?? "").toLowerCase())
      const files = [
        path.join(gitDir, "HEAD"),
        path.join(commonDir, "config"),
        path.join(commonDir, "config.worktree"),
        path.join(gitDir, "config.worktree"),
        path.join(commonDir, "packed-refs"),
        path.join(commonDir, "reftable", "tables.list"),
        path.join(commonDir, "opencode"),
        ...(ref ? [path.join(commonDir, ref), path.join(gitDir, ref)] : []),
        process.env.GIT_CONFIG_GLOBAL || path.join(home, ".gitconfig"),
        path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "git", "config"),
        ...(nosystem ? [] : [process.env.GIT_CONFIG_SYSTEM || "/etc/gitconfig"]),
      ]
      const stamps = yield* Effect.forEach([dotGit, ...files], stamp, { concurrency: "unbounded" })
      return [gitDir, commonDir, head, ...files, ...stamps].join("\0")
    })

    const command = (cwd: string, args: string[]) =>
      execute(cwd, proc, args).pipe(Effect.mapError((cause) => new CommandError({ args, cause })))

    const remote = Effect.fn("Git.remote.get")(function* (repository: Repository, name = "origin") {
      const args = ["remote", "get-url", name]
      const result = yield* command(repository.worktree, args)
      // Exit 2: no such remote.
      if (result.exitCode === 2) return undefined
      if (result.exitCode !== 0) return yield* new CommandError({ args, exitCode: result.exitCode })
      return result.text.trim() || undefined
    })

    const roots = Effect.fn("Git.history.rootCommits")(function* (repository: Repository) {
      const args = ["rev-list", "--max-parents=0", "HEAD"]
      const result = yield* command(repository.worktree, args)
      if (result.exitCode === 0)
        return result.text
          .split("\n")
          .map((item) => item.trim())
          .filter(Boolean)
          .toSorted()
      // `rev-parse -q --verify` exits 1 only when HEAD doesn't resolve, i.e. it is unborn.
      const verify = yield* command(repository.worktree, ["rev-parse", "-q", "--verify", "HEAD"])
      if (verify.exitCode === 1) return []
      return yield* new CommandError({ args, exitCode: result.exitCode })
    })

    const head = Effect.fn("Git.history.head")(function* (repository: Repository) {
      const result = yield* run(repository.worktree, proc, ["rev-parse", "HEAD"])
      if (result.exitCode !== 0) return undefined
      return result.text.trim() || undefined
    })

    const branch = Effect.fn("Git.history.branch")(function* (repository: Repository) {
      const result = yield* run(repository.worktree, proc, ["symbolic-ref", "--quiet", "--short", "HEAD"])
      if (result.exitCode !== 0) return undefined
      return result.text.trim() || undefined
    })

    const remoteHead = Effect.fn("Git.history.defaultRemoteBranch")(function* (
      repository: Repository,
      remoteName = "origin",
    ) {
      const result = yield* run(repository.worktree, proc, ["symbolic-ref", `refs/remotes/${remoteName}/HEAD`])
      if (result.exitCode !== 0) return undefined
      return result.text.trim().replace(new RegExp(`^refs/remotes/${remoteName}/`), "") || undefined
    })

    const operation = Effect.fnUntraced(function* (
      operation: OperationError["operation"],
      directory: AbsolutePath,
      args: string[],
    ) {
      const result = yield* execute(directory, proc, args).pipe(
        Effect.mapError((cause) => new OperationError({ operation, directory, message: cause.message, cause })),
      )
      if (result.exitCode === 0) return
      return yield* new OperationError({
        operation,
        directory,
        message: result.stderr.trim() || result.text.trim() || `Git ${operation} failed`,
      })
    })

    const clone = Effect.fn("Git.repo.clone")(function* (input: {
      remote: string
      directory: AbsolutePath
      branch?: string
      depth?: number
    }) {
      yield* operation("clone", AbsolutePath.make(path.dirname(input.directory)), [
        "clone",
        "--depth",
        String(input.depth ?? 100),
        ...(input.branch ? ["--branch", input.branch] : []),
        "--",
        input.remote,
        input.directory,
      ])
      const repository = yield* discover(input.directory)
      if (repository) return repository
      return yield* new OperationError({
        operation: "clone",
        directory: input.directory,
        message: "Cloned repository could not be opened",
      })
    })

    const fetch = Effect.fn("Git.sync.fetchRemotes")(function* (
      repository: Repository,
      input: { prune?: boolean } = {},
    ) {
      yield* operation("fetch", repository.worktree, ["fetch", "--all", ...(input.prune === false ? [] : ["--prune"])])
    })

    const fetchBranch = Effect.fn("Git.sync.fetchBranch")(function* (
      repository: Repository,
      input: { remote?: string; branch: string; force?: boolean },
    ) {
      const remoteName = input.remote ?? "origin"
      const spec = `refs/heads/${input.branch}:refs/remotes/${remoteName}/${input.branch}`
      yield* operation("fetch", repository.worktree, ["fetch", remoteName, input.force === false ? spec : `+${spec}`])
    })

    const checkout = Effect.fn("Git.sync.checkoutRemoteBranch")(function* (
      repository: Repository,
      input: { remote?: string; branch: string; reset?: boolean },
    ) {
      const remoteName = input.remote ?? "origin"
      yield* operation("checkout", repository.worktree, [
        "checkout",
        ...(input.reset === false ? [input.branch] : ["-B", input.branch, `${remoteName}/${input.branch}`]),
      ])
    })

    const reset = Effect.fn("Git.sync.resetHard")(function* (repository: Repository, revision: string) {
      yield* operation("reset", repository.worktree, ["reset", "--hard", revision])
    })

    const repositoryArgs = (repository: Repository, args: string[]) => [
      "--git-dir",
      repository.gitDirectory,
      "--work-tree",
      repository.worktree,
      ...args,
    ]

    const repositoryOperation = Effect.fnUntraced(function* (
      operationName: OperationError["operation"],
      repository: Repository,
      args: string[],
      options?: { stdin?: string | Uint8Array; env?: Record<string, string>; maxOutputBytes?: number; index?: string },
    ) {
      const result = yield* proc
        .run(
          ChildProcess.make(gitExecutable(), repositoryArgs(repository, args), {
            cwd: repository.worktree,
            env: GitEnvironment.gitEnvironment(
              process.env,
              options?.index ? { ...options.env, GIT_INDEX_FILE: options.index } : options?.env,
            ),
            extendEnv: false,
          }),
          { stdin: options?.stdin, maxOutputBytes: options?.maxOutputBytes },
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new OperationError({
                operation: operationName,
                directory: repository.worktree,
                message: cause.message,
                cause,
              }),
          ),
        )
      const text = result.stdout.toString("utf8")
      if (result.exitCode === 0)
        return { text, stderr: result.stderr.toString("utf8"), truncated: result.stdoutTruncated }
      return yield* new OperationError({
        operation: operationName,
        directory: repository.worktree,
        message: result.stderr.toString("utf8").trim() || text.trim() || `Git ${operationName} failed`,
      })
    })

    /**
     * On Windows, Git exits non-zero instead of reusing a loose object that another process is finalizing at the
     * same moment. Objects are content-addressed, so one of at most two retries finds that copy in place. Only a Git
     * exit is retried, never a failure to start Git, and other platforms fail on the first attempt.
     */
    const retryConcurrentObjectWrite = <A, R>(effect: Effect.Effect<A, OperationError, R>) =>
      process.platform === "win32"
        ? effect.pipe(
            Effect.retry({
              times: 2,
              schedule: Schedule.spaced("50 millis"),
              while: (error) => error.cause === undefined,
            }),
          )
        : effect

    /**
     * A new store is initialized in a temporary sibling directory and renamed into
     * place, so processes racing to create the same store never observe or write a
     * half-initialized one; the loser discards its copy and adopts the winner's.
     */
    const create = Effect.fn("Git.repo.create")(function* (input: {
      worktree: AbsolutePath
      gitDirectory: AbsolutePath
      seed?: Repository
    }) {
      const repository = new Repository({
        worktree: input.worktree,
        gitDirectory: input.gitDirectory,
        commonDirectory: input.gitDirectory,
      })
      if (yield* fs.existsSafe(path.join(input.gitDirectory, "HEAD"))) {
        yield* initRepository({ ...input, directory: input.gitDirectory })
        return repository
      }
      const temporaryDirectory = AbsolutePath.make(`${input.gitDirectory}.init-${uniqueSuffix()}`)
      yield* Effect.gen(function* () {
        yield* initRepository({ ...input, directory: temporaryDirectory })
        const renamed = yield* fs.rename(temporaryDirectory, input.gitDirectory).pipe(Effect.exit)
        if (Exit.isSuccess(renamed) || (yield* fs.existsSafe(path.join(input.gitDirectory, "HEAD")))) return
        return yield* new OperationError({
          operation: "create",
          directory: input.gitDirectory,
          message: "Failed to move Git storage into place",
          cause: Cause.squash(renamed.cause),
        })
      }).pipe(Effect.ensuring(fs.remove(temporaryDirectory, { recursive: true, force: true }).pipe(Effect.ignore)))
      return repository
    })

    const initRepository = Effect.fnUntraced(function* (input: {
      worktree: AbsolutePath
      gitDirectory: AbsolutePath
      directory: AbsolutePath
      seed?: Repository
    }) {
      const operationError = (message: string) => (cause: unknown) =>
        new OperationError({ operation: "create", directory: input.gitDirectory, message, cause })
      yield* fs.ensureDir(input.directory).pipe(Effect.mapError(operationError("Failed to create Git storage")))
      yield* repositoryOperation(
        "create",
        new Repository({ worktree: input.worktree, gitDirectory: input.directory, commonDirectory: input.directory }),
        ["init"],
      )
      yield* Effect.gen(function* () {
        yield* fs.writeFileString(path.join(input.directory, snapshotConfigFile), snapshotConfig)
        const config = path.join(input.directory, "config")
        const current = yield* fs.readFileString(config)
        if (current.includes(snapshotConfigInclude)) return
        yield* fs.writeFileString(config, `${current.endsWith("\n") ? "\n" : "\n\n"}${snapshotConfigInclude}`, {
          flag: "a",
        })
      }).pipe(Effect.mapError(operationError("Failed to configure Git storage")))
      if (!input.seed) return
      yield* fs
        .ensureDir(path.join(input.directory, "objects", "info"))
        .pipe(Effect.mapError(operationError("Failed to configure shared Git objects")))
      yield* fs
        .writeFileString(
          path.join(input.directory, "objects", "info", "alternates"),
          path.join(input.seed.commonDirectory, "objects") + "\n",
        )
        .pipe(Effect.mapError(operationError("Failed to configure shared Git objects")))
      const index = path.join(input.directory, "index")
      yield* seedIndex(
        new Repository({ worktree: input.worktree, gitDirectory: input.directory, commonDirectory: input.directory }),
        input.seed,
        index,
      ).pipe(
        Effect.catchIf(missingIndex, () => Effect.void),
        Effect.mapError(operationError("Failed to seed the snapshot index")),
      )
    })

    /**
     * Both commands only read the index, so they never take `index.lock`. Two parallel processes beat one combined
     * `ls-files -m -o`, whose lstat pass is not threaded like diff-files'.
     */
    const listChanges = Effect.fnUntraced(function* (
      repository: Repository,
      scope: RelativePath,
      index?: string,
      excludeFrom?: string,
    ) {
      const list = (args: string[]) =>
        repositoryOperation("refresh", repository, args, { index }).pipe(
          // Embedded repositories are listed as `dir/`; update-index records them as gitlinks.
          Effect.map((result) => nuls(result.text).map((file) => RelativePath.make(file.replace(/\/$/, "")))),
        )
      const [tracked, untracked] = yield* Effect.all(
        [
          list(["diff-files", "--name-only", "-z", "--", literalPathspec(scope)]),
          list([
            "ls-files",
            "--others",
            ...(excludeFrom ? [`--exclude-from=${excludeFrom}`] : []),
            "--exclude-standard",
            "-z",
            "--",
            literalPathspec(scope),
          ]),
        ],
        { concurrency: 2 },
      )
      return { tracked, untracked }
    })

    const updateIndex = Effect.fnUntraced(function* (input: {
      repository: Repository
      changes: { tracked: readonly RelativePath[]; untracked: readonly RelativePath[] }
      ignores?: Repository
      maximumUntrackedFileBytes?: number
      index?: string
      excluded?: ReadonlySet<RelativePath>
    }) {
      const candidates = [...input.changes.tracked, ...input.changes.untracked]
      if (!candidates.length) return { skipped: [] }
      const excluded =
        input.excluded ??
        (input.ignores ? yield* ignored({ repository: input.ignores, paths: candidates }) : new Set<RelativePath>())
      const maximum = input.maximumUntrackedFileBytes
      const oversized = maximum
        ? (yield* Effect.forEach(
            input.changes.untracked.filter((item) => !excluded.has(item)),
            (item) =>
              fs.stat(path.join(input.repository.worktree, item)).pipe(
                Effect.map((info) => (info.type === "File" && Number(info.size) > maximum ? item : undefined)),
                Effect.orElseSucceed(() => undefined),
              ),
            { concurrency: 8 },
          )).filter((item): item is RelativePath => item !== undefined)
        : []
      const skipped =
        input.ignores && oversized.length
          ? yield* Effect.gen(function* () {
              const source = input.ignores!
              const args = ["--literal-pathspecs", "ls-files", "--others", "--full-name", "-z", "--"]
              const budget =
                argumentBudget -
                [gitExecutable(), ...repositoryArgs(source, args)].reduce((length, arg) => length + arg.length + 3, 0)
              if (oversized.some((file) => file.length + 3 > budget))
                return yield* new OperationError({
                  operation: "list_files",
                  directory: source.worktree,
                  message: "Source-index path exceeds the Git argument budget",
                })
              const untracked = new Set<RelativePath>()
              for (const group of pathGroups(oversized, budget)) {
                // Use the SOURCE index, not this operation's GIT_INDEX_FILE. --others respects core.ignorecase.
                const result = yield* repositoryOperation("list_files", source, [...args, ...group])
                if (result.truncated)
                  return yield* new OperationError({
                    operation: "list_files",
                    directory: source.worktree,
                    message: "Source-index membership output was truncated",
                  })
                for (const file of nuls(result.text)) untracked.add(RelativePath.make(file))
              }
              return oversized.filter((file) => untracked.has(file))
            })
          : oversized
      const skip = new Set(skipped)
      const added = candidates.filter((item) => !excluded.has(item) && !skip.has(item))
      // Untracked paths are not in the index, so only tracked paths that are now ignored need removing.
      const removed = input.changes.tracked.filter((item) => excluded.has(item))
      // update-index takes literal paths, so large lists avoid add's quadratic pathspec matching.
      if (removed.length)
        yield* repositoryOperation("refresh", input.repository, ["update-index", "--force-remove", "-z", "--stdin"], {
          stdin: removed.join("\0") + "\0",
          index: input.index,
        })
      // update-index drops a tracked file replaced by an embedded repository; a second line for the same path,
      // in the same call, records its gitlink. For a path that already is a gitlink the repeat is a no-op.
      const embedded = (yield* Effect.forEach(
        input.changes.tracked.filter((item) => !excluded.has(item)),
        (item) =>
          fs
            .existsSafe(path.join(input.repository.worktree, item, ".git"))
            .pipe(Effect.map((found) => (found ? item : undefined))),
        { concurrency: 8 },
      )).filter((item): item is RelativePath => item !== undefined)
      if (added.length)
        yield* retryConcurrentObjectWrite(
          repositoryOperation(
            "refresh",
            input.repository,
            ["update-index", "--add", "--remove", "--replace", "-z", "--stdin"],
            { stdin: [...added, ...embedded].join("\0") + "\0", index: input.index },
          ),
        )
      return { skipped }
    })

    const refresh = Effect.fn("Git.index.refresh")(function* (input: {
      repository: Repository
      scope: RelativePath
      ignores?: Repository
      maximumUntrackedFileBytes?: number
    }) {
      return yield* updateIndex({ ...input, changes: yield* listChanges(input.repository, input.scope) })
    })

    const ignored = Effect.fn("Git.index.ignored")(function* (input: {
      repository: Repository
      paths: readonly RelativePath[]
    }) {
      if (!input.paths.length) return new Set<RelativePath>()
      const result = yield* proc
        .run(
          ChildProcess.make(
            gitExecutable(),
            repositoryArgs(input.repository, ["check-ignore", "--no-index", "--stdin", "-z"]),
            {
              cwd: input.repository.worktree,
              env: GitEnvironment.gitEnvironment(process.env),
              extendEnv: false,
            },
          ),
          { stdin: input.paths.join("\0") + "\0" },
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new OperationError({
                operation: "list_files",
                directory: input.repository.worktree,
                message: cause.message,
                cause,
              }),
          ),
        )
      if (result.exitCode !== 0 && result.exitCode !== 1)
        return yield* new OperationError({
          operation: "list_files",
          directory: input.repository.worktree,
          message: result.stderr.toString("utf8").trim() || "Failed to check ignored paths",
        })
      return new Set(nuls(result.stdout.toString("utf8")).map((file) => RelativePath.make(file)))
    })

    const writeTree = Effect.fn("Git.tree.write")(function* (repository: Repository, index?: string) {
      const tree = (yield* retryConcurrentObjectWrite(
        repositoryOperation("write_tree", repository, ["write-tree"], { index }),
      )).text.trim()
      if (/^[0-9a-f]{40,64}$/.test(tree)) return TreeID.make(tree)
      return yield* new OperationError({
        operation: "write_tree",
        directory: repository.worktree,
        message: `Invalid tree ID: ${tree}`,
      })
    })

    const indexFile = (repository: Repository) => path.join(repository.gitDirectory, "index")
    /** Git only replaces an index by renaming a new file into place, so every write changes its inode. */
    const indexFingerprint = (file: string) =>
      fs.stat(file).pipe(
        Effect.map((info) =>
          [Option.getOrUndefined(info.ino), info.size, Option.getOrUndefined(info.mtime)?.getTime()].join(":"),
        ),
        Effect.orElseSucceed(() => undefined),
      )

    /** A copied index must keep the timestamp Git uses to detect racily clean entries. */
    const copyIndex = Effect.fnUntraced(function* (from: string, to: string) {
      const info = yield* fs.stat(from)
      yield* fs.copyFile(from, to)
      const mtime = Option.getOrUndefined(info.mtime)
      if (mtime)
        yield* fs.utimes(
          to,
          Option.getOrElse(info.atime, () => mtime),
          mtime,
        )
    })

    /**
     * Copy the source index into the store. A split index names a shared index file in
     * its own Git directory, so those files are linked in just long enough to rewrite the
     * copy as a complete index.
     */
    const seedIndex = Effect.fnUntraced(function* (store: Repository, source: Repository, target: string) {
      yield* copyIndex(path.join(source.gitDirectory, "index"), target)
      const shared = (yield* fs.readDirectory(source.gitDirectory)).filter((entry) => entry.startsWith("sharedindex."))
      if (shared.length === 0) return
      yield* Effect.forEach(shared, (entry) => {
        const from = path.join(source.gitDirectory, entry)
        const to = path.join(store.gitDirectory, entry)
        return fs.link(from, to).pipe(Effect.catch(() => fs.copyFile(from, to)))
      }).pipe(
        Effect.andThen(repositoryOperation("refresh", store, ["update-index", "--no-split-index"], { index: target })),
        Effect.ensuring(
          Effect.forEach(shared, (entry) =>
            fs.remove(path.join(store.gitDirectory, entry), { force: true }).pipe(Effect.ignore),
          ),
        ),
      )
    })

    /**
     * Run index writes against a temporary index, then rename it over the store's
     * index. Processes never contend on `index.lock`, an interrupted or killed
     * writer cannot leave a partial index behind, and a stale lock is irrelevant.
     * Git never writes an index in place, it writes a lock file and renames it over
     * the temporary name, so a hard-linked temporary index leaves the store's index
     * untouched; a copy is the fallback when linking fails. The index is only a stat
     * cache over the object store; when writers race, the last rename wins and the
     * next capture reconciles against the worktree.
     */
    const withTemporaryIndex = <A, E, R>(repository: Repository, use: (index: string) => Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Effect.gen(function* () {
          const current = indexFile(repository)
          const index = temporaryIndex(repository)
          if (!(yield* fs.existsSafe(current))) return index
          const linked = yield* fs.link(current, index).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          )
          if (linked) return index
          yield* copyIndex(current, index).pipe(
            Effect.mapError(
              (cause) =>
                new OperationError({
                  operation: "refresh",
                  directory: repository.gitDirectory,
                  message: "Failed to prepare a temporary index",
                  cause,
                }),
            ),
          )
          return index
        }),
        (index) =>
          Effect.gen(function* () {
            const value = yield* use(index)
            const installed = yield* Effect.uninterruptible(
              Effect.gen(function* () {
                // Fingerprint before the rename, so a concurrent writer's index can never be paired with this tree.
                const fingerprint = yield* indexFingerprint(index)
                const renamed = yield* fs.rename(index, indexFile(repository)).pipe(
                  // Windows reports a transient sharing violation while another process reads the index.
                  Effect.retry({ times: 3, schedule: Schedule.spaced("20 millis") }),
                  Effect.as(true),
                  Effect.orElseSucceed(() => false),
                )
                return renamed ? fingerprint : undefined
              }),
            )
            return { value, installed }
          }),
        (index) => fs.remove(index, { force: true }).pipe(Effect.ignore),
      )

    // A clean capture returns the tree last written from the exact index it scanned.
    const lastCaptures = new Map<string, { readonly fingerprint: string; readonly tree: TreeID }>()
    const preparedStores = new Set<string>()
    const pendingCaptures = new Map<string, Deferred.Deferred<TreeID, OperationError>>()
    // Untracked files skipped for size, by path, with the stamp they had when skipped.
    const oversizedFiles = new Map<string, Map<RelativePath, string>>()

    /**
     * Changes are listed against the temporary index they are written to, never the
     * store's index, which another process may replace at any moment. Each tree is
     * therefore exactly its own index plus the worktree changes against it.
     */
    const attemptCapture = Effect.fnUntraced(function* (input: CaptureInput) {
      const sourceExclude = input.ignores ? path.join(input.ignores.commonDirectory, "info", "exclude") : undefined
      const excludeFrom = sourceExclude && (yield* fs.existsSafe(sourceExclude)) ? sourceExclude : undefined
      const result = yield* withTemporaryIndex(input.repository, (index) =>
        Effect.gen(function* () {
          const scanned = yield* indexFingerprint(index)
          const changes = yield* Effect.forEach(
            input.scopes,
            (scope) => listChanges(input.repository, scope, index, excludeFrom),
            { concurrency: "unbounded" },
          )
          const last = lastCaptures.get(input.repository.gitDirectory)
          const untracked = changes.flatMap((change) => change.untracked)
          // Source tracking can change while the worktree bytes and stat stamp stay unchanged.
          const oversized = input.ignores ? undefined : oversizedFiles.get(input.repository.gitDirectory)
          const stillOversized = new Set(
            oversized
              ? (yield* Effect.forEach(
                  untracked.filter((file) => oversized.has(file)),
                  (file) =>
                    oversizedStamp(input, file).pipe(
                      Effect.map((current) => (current && current === oversized.get(file) ? file : undefined)),
                    ),
                  { concurrency: 8 },
                )).filter((file): file is RelativePath => file !== undefined)
              : [],
          )
          // Paths the source ignores are listed as untracked on every scan; they leave the index unchanged.
          const excluded =
            scanned && last?.fingerprint === scanned && changes.every((change) => !change.tracked.length)
              ? input.ignores
                ? yield* ignored({
                    repository: input.ignores,
                    paths: untracked.filter((file) => !stillOversized.has(file)),
                  })
                : new Set<RelativePath>()
              : undefined
          if (last && excluded && untracked.every((file) => excluded.has(file) || stillOversized.has(file)))
            return last.tree
          const skipped = (yield* Effect.forEach(changes, (change) =>
            updateIndex({ ...input, changes: change, index, excluded }),
          )).flatMap((update) => update.skipped)
          oversizedFiles.set(
            input.repository.gitDirectory,
            new Map(
              (yield* Effect.forEach(
                skipped,
                (file) => oversizedStamp(input, file).pipe(Effect.map((value) => [file, value] as const)),
                { concurrency: 8 },
              )).filter((entry): entry is readonly [RelativePath, string] => entry[1] !== undefined),
            ),
          )
          return yield* writeTree(input.repository, index)
        }),
      )
      if (result.installed)
        lastCaptures.set(input.repository.gitDirectory, { fingerprint: result.installed, tree: result.value })
      if (!result.installed) lastCaptures.delete(input.repository.gitDirectory)
      return result.value
    })

    const oversizedStamp = (input: CaptureInput, file: RelativePath) =>
      fs.stat(path.join(input.repository.worktree, file)).pipe(
        Effect.map((info) =>
          input.maximumUntrackedFileBytes && info.type === "File" && Number(info.size) > input.maximumUntrackedFileBytes
            ? `${info.size}:${Option.getOrUndefined(info.mtime)?.getTime()}`
            : undefined,
        ),
        Effect.orElseSucceed(() => undefined),
      )

    /**
     * Callers queued behind a running capture share the next one, which starts after they all asked, so it still
     * sees every change made before each call.
     */
    const captureTree = Effect.fn("Git.tree.capture")(function* (input: CaptureInput) {
      const key = JSON.stringify([
        input.repository.gitDirectory,
        input.repository.worktree,
        input.scopes,
        input.ignores?.gitDirectory,
        input.maximumUntrackedFileBytes,
      ])
      const pending = pendingCaptures.get(key)
      if (pending) {
        const exit = yield* Effect.exit(Deferred.await(pending))
        if (Exit.isSuccess(exit) || !Cause.hasInterruptsOnly(exit.cause)) return yield* exit
      }
      const deferred = Deferred.makeUnsafe<TreeID, OperationError>()
      const release = () => {
        if (pendingCaptures.get(key) === deferred) pendingCaptures.delete(key)
      }
      return yield* Effect.uninterruptibleMask((restore) => {
        pendingCaptures.set(key, deferred)
        return restore(captureLocked(input, release)).pipe(
          Effect.onExit((exit) => {
            release()
            return Deferred.done(deferred, exit)
          }),
        )
      })
    })

    const captureLocked = (input: CaptureInput, onStart: () => void) =>
      locked(
        input.repository,
        Effect.gen(function* () {
          onStart()
          if (!preparedStores.has(input.repository.gitDirectory)) {
            preparedStores.add(input.repository.gitDirectory)
            yield* sweepTemporaryIndexes(input.repository)
            yield* ensureSnapshotConfig(input.repository)
          }
          return yield* attemptCapture(input).pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                if (!(yield* isIndexUnreadable(input.repository))) return yield* error
                yield* Effect.logWarning("rebuilding unreadable snapshot index", {
                  directory: input.repository.gitDirectory,
                  message: error.message,
                })
                yield* rebuildIndex(input.repository, input.ignores)
                return yield* attemptCapture(input)
              }),
            ),
          )
        }),
      )

    /**
     * Only an index Git itself cannot read is rebuilt, decided by exit status rather
     * than by localized messages. Other failures, such as an unreadable worktree
     * file or a process that could not start, surface unchanged.
     */
    const isIndexUnreadable = Effect.fnUntraced(function* (repository: Repository) {
      if (!(yield* fs.existsSafe(indexFile(repository)))) return false
      return yield* repositoryOperation("refresh", repository, [
        "ls-files",
        "-z",
        "--",
        literalPathspec(".opencode-probe"),
      ]).pipe(Effect.match({ onSuccess: () => false, onFailure: (error) => error.cause === undefined }))
    })

    const rebuildIndex = Effect.fnUntraced(function* (repository: Repository, source?: Repository) {
      lastCaptures.delete(repository.gitDirectory)
      const temporary = temporaryIndex(repository)
      const failed = (cause: PlatformError | OperationError) =>
        new OperationError({
          operation: "refresh",
          directory: repository.gitDirectory,
          message: "Failed to rebuild the snapshot index",
          cause,
        })
      // The source's stat cache and cache-tree spare recovery from rehashing every tracked file.
      const copied = source
        ? yield* seedIndex(repository, source, temporary).pipe(
            Effect.as(true),
            Effect.catchIf(missingIndex, () => Effect.succeed(false)),
            Effect.mapError(failed),
          )
        : false
      yield* (
        copied ? fs.rename(temporary, indexFile(repository)) : fs.remove(indexFile(repository), { force: true })
      ).pipe(Effect.mapError(failed), Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore)))
    })

    // Stores created by earlier releases would otherwise keep their original settings; only OpenCode's include file is rewritten, never `config`.
    const ensureSnapshotConfig = Effect.fnUntraced(function* (repository: Repository) {
      const file = path.join(repository.gitDirectory, snapshotConfigFile)
      const current = yield* fs.readFileStringSafe(file).pipe(Effect.orElseSucceed(() => undefined))
      if (current === undefined || current === snapshotConfig) return
      // Concurrent Git processes must never read a partially written file.
      const temporary = `${file}.${uniqueSuffix()}`
      yield* fs
        .writeFileString(temporary, snapshotConfig)
        .pipe(
          Effect.andThen(fs.rename(temporary, file)),
          Effect.ignore,
          Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
        )
    })

    const temporaryIndex = (repository: Repository) =>
      path.join(repository.gitDirectory, `${temporaryIndexPrefix}${Date.now()}-${uniqueSuffix()}`)

    /**
     * Temporary indexes left by killed processes. Age comes from the creation time in
     * the name, because a hard-linked index keeps the store index's old mtime; live
     * captures finish long before the cutoff.
     */
    const sweepTemporaryIndexes = Effect.fnUntraced(function* (repository: Repository) {
      const cutoff = Date.now() - 60 * 60 * 1000
      const entries = yield* fs.readDirectory(repository.gitDirectory).pipe(Effect.orElseSucceed(() => []))
      yield* Effect.forEach(
        entries.filter(
          (entry) =>
            entry.startsWith(temporaryIndexPrefix) &&
            Number(entry.slice(temporaryIndexPrefix.length).split("-")[0]) < cutoff,
        ),
        (entry) => fs.remove(path.join(repository.gitDirectory, entry), { force: true }).pipe(Effect.ignore),
        { discard: true },
      )
    })

    const treeFiles = Effect.fn("Git.tree.files")(function* (input: {
      repository: Repository
      from: TreeID
      to: TreeID
    }) {
      // Undo needs both paths of a rename, not only its destination.
      return nuls(
        (yield* repositoryOperation("list_files", input.repository, [
          "diff",
          "--name-only",
          "--no-renames",
          "-z",
          input.from,
          input.to,
        ])).text,
      ).map((file) => RelativePath.make(file))
    })

    const treeDiff = Effect.fn("Git.tree.diff")(function* (input: {
      repository: Repository
      from: TreeID
      to: TreeID
      context?: number
      paths?: readonly RelativePath[]
    }) {
      if (input.paths?.length === 0) return []
      const groups = input.paths ? pathGroups(input.paths) : [undefined]
      const diffs: FileDiff.Info[] = []
      let patchBudget = VcsPatch.MAX_TOTAL_PATCH_BYTES
      for (const paths of groups) {
        const group = yield* diffGroup({ ...input, paths }, patchBudget)
        diffs.push(...group.diffs)
        patchBudget = group.truncated ? 0 : patchBudget - group.patchBytes
      }
      return diffs
    })

    const diffGroup = Effect.fnUntraced(function* (
      input: { repository: Repository; from: TreeID; to: TreeID; context?: number; paths?: readonly RelativePath[] },
      patchBudget: number,
    ) {
      const args = ["--no-renames", input.from, input.to, "--", ...(input.paths ?? [])]
      // Patch headers have no -z form: unquoted paths keep chunksByFile matching non-ASCII names.
      const [names, numbers, patch] = yield* Effect.all(
        [
          repositoryOperation("diff", input.repository, [
            "--literal-pathspecs",
            "diff",
            "--name-status",
            "-z",
            ...args,
          ]),
          repositoryOperation("diff", input.repository, ["--literal-pathspecs", "diff", "--numstat", "-z", ...args]),
          patchBudget > 0
            ? repositoryOperation(
                "diff",
                input.repository,
                [
                  "--literal-pathspecs",
                  "-c",
                  "core.quotepath=false",
                  "diff",
                  "--no-ext-diff",
                  `--unified=${input.context ?? 3}`,
                  ...args,
                ],
                { maxOutputBytes: patchBudget },
              )
            : Effect.succeed({ text: "", stderr: "", truncated: true }),
        ],
        { concurrency: 3 },
      )
      const statuses = nuls(names.text)
      const files = statuses.flatMap((code, index) => {
        const file = statuses[index + 1]
        if (index % 2 !== 0 || !file) return []
        return [
          {
            file: RelativePath.make(file),
            status: code.startsWith("A") ? "added" : code.startsWith("D") ? "deleted" : "modified",
          } as const,
        ]
      })
      const stats = new Map(
        nuls(numbers.text).flatMap((line) => {
          const [additions, deletions, ...file] = line.split("\t")
          if (!additions || !deletions || file.length === 0) return []
          return [
            [
              file.join("\t"),
              additions === "-" || deletions === "-"
                ? { binary: true, additions: 0, deletions: 0 }
                : { binary: false, additions: Number(additions), deletions: Number(deletions) },
            ] as const,
          ]
        }),
      )
      const patches = VcsPatch.chunksByFile(patch, (index) => files[index]?.file)
      return {
        diffs: files.map((entry) => {
          const stat = stats.get(entry.file)
          return {
            ...entry,
            additions: stat?.additions ?? 0,
            deletions: stat?.deletions ?? 0,
            patch: stat?.binary ? "" : (patches.get(entry.file) ?? VcsPatch.emptyPatch(entry.file)),
          } satisfies FileDiff.Info
        }),
        patchBytes: Buffer.byteLength(patch.text),
        truncated: patch.truncated,
      }
    })

    const refused = (repository: Repository, reason: SnapshotSchema.RefusalReason, file?: string, cause?: unknown) =>
      new OperationError({
        operation: "restore",
        directory: repository.worktree,
        message: `Restore refused (${reason})${file === undefined ? "" : `: ${file}`}`,
        cause,
        refusal: {
          reason,
          ...(file !== undefined && Array.from(file).length <= maximumRestorePathLength ? { path: file } : {}),
        },
      })

    /**
     * Normalize every selected path to one strict descendant of the worktree. The first entry for each path
     * identity wins, with its source tree; one unsafe path refuses the whole request.
     */
    const admit = Effect.fnUntraced(function* (repository: Repository, files: ReadonlyMap<RelativePath, TreeID>) {
      const targets = new Map<string, RestoreTarget>()
      for (const [file, tree] of files) {
        const key = restoreKey(repository.worktree, file)
        if (key === undefined) return yield* refused(repository, "invalid_restore_target")
        const identity = restoreIdentity(key)
        if (!targets.has(identity)) targets.set(identity, { file: RelativePath.make(key), tree })
      }
      return [...targets.values()]
    })

    /**
     * True only when nothing exists at `file`, not even a link. A name the directory listing lacks can still reach
     * an existing entry through a Windows short name, or on a case-insensitive or normalizing filesystem.
     */
    const absent = (file: string) => {
      const missing = <A>(probe: Effect.Effect<A, PlatformError>) =>
        probe.pipe(
          Effect.as(false),
          Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound")),
        )
      return Effect.all([missing(fs.stat(file)), missing(fs.readLink(file))]).pipe(
        Effect.map((results) => results.every(Boolean)),
      )
    }

    /**
     * Walk each target's current path without following links. A link or special entry, a non-directory
     * ancestor, a directory target, and any directory holding a `.git` entry refuse; a missing component ends
     * the walk, because restore may create it, but only once nothing at all answers to that name. The `.git`
     * check comes first so the reason names the repository.
     */
    const inspectWorktree = Effect.fnUntraced(function* (repository: Repository, targets: readonly RestoreTarget[]) {
      const listings = new Map<string, readonly FSUtil.DirEntry[] | undefined>()
      const list = (directory: string) =>
        listings.has(directory)
          ? Effect.succeed(listings.get(directory))
          : fs.readDirectoryEntries(directory).pipe(
              Effect.orElseSucceed(() => undefined),
              Effect.tap((entries) => Effect.sync(() => listings.set(directory, entries))),
            )
      for (const target of targets) {
        const names = target.file.split("/")
        let directory: string = repository.worktree
        for (const [index, name] of names.entries()) {
          const entries = yield* list(directory)
          if (!entries) return yield* refused(repository, "invalid_restore_target", target.file)
          const matches = entries.filter((entry) => restoreIdentity(entry.name) === restoreIdentity(name))
          if (matches.length > 1) return yield* refused(repository, "invalid_restore_target", target.file)
          const found = matches[0]
          if (!found) {
            if (yield* absent(path.join(directory, name))) break
            return yield* refused(repository, "invalid_restore_target", target.file)
          }
          const last = index === names.length - 1
          if (found.type === "symlink" || found.type === "other")
            return yield* refused(repository, "invalid_restore_target", target.file)
          if (found.type === "file") {
            if (!last) return yield* refused(repository, "invalid_restore_target", target.file)
            break
          }
          directory = path.join(directory, found.name)
          const children = yield* list(directory)
          if (!children) return yield* refused(repository, "invalid_restore_target", target.file)
          if (children.some((entry) => restoreIdentity(entry.name) === ".git"))
            return yield* refused(repository, "nested_repository_boundary", `${names.slice(0, index + 1).join("/")}/`)
          if (last) return yield* refused(repository, "invalid_restore_target", target.file)
        }
      }
    })

    /** A complete recursive listing of one source tree; anything short of exactly well-formed refuses, never reads as absent. */
    const listTree = Effect.fnUntraced(function* (repository: Repository, tree: TreeID, file: RelativePath) {
      const result = yield* repositoryOperation("restore", repository, [
        "ls-tree",
        "-r",
        "-t",
        "-z",
        "--full-tree",
        tree,
      ]).pipe(Effect.mapError((cause) => refused(repository, "invalid_restore_target", file, cause)))
      if (result.truncated || (result.text && !result.text.endsWith("\0")))
        return yield* refused(repository, "invalid_restore_target", file)
      const entries = new Map<string, TreeEntry[]>()
      for (const record of result.text ? result.text.slice(0, -1).split("\0") : []) {
        const match = /^(\d{6}) (blob|tree|commit) (?:[0-9a-f]{40}|[0-9a-f]{64})\t([\s\S]+)$/.exec(record)
        if (!match || !treeEntryKinds.has(`${match[1]} ${match[2]}`))
          return yield* refused(repository, "invalid_restore_target", file)
        const identity = restoreIdentity(match[3]!)
        entries.set(identity, [...(entries.get(identity) ?? []), { mode: match[1]!, path: match[3]! }])
      }
      return entries
    })

    /**
     * Find each target in its source tree, matching by path identity. A present target is checked out under the
     * tree's own spelling, so a case-only rename restores its file instead of reading as absent and deleting it.
     */
    const planTrees = Effect.fnUntraced(function* (repository: Repository, targets: readonly RestoreTarget[]) {
      const listings = new Map<TreeID, ReadonlyMap<string, readonly TreeEntry[]>>()
      for (const target of targets)
        if (!listings.has(target.tree)) listings.set(target.tree, yield* listTree(repository, target.tree, target.file))
      // Each tree's names under the wide fold, built once per tree and only when that tree plans a removal.
      const folded = new Map<TreeID, ReadonlySet<string>>()
      const twin = (tree: TreeID, prefix: string) => {
        const names =
          folded.get(tree) ??
          new Set([...listings.get(tree)!.values()].flat().map((entry) => looseRestoreIdentity(entry.path)))
        folded.set(tree, names)
        return names.has(looseRestoreIdentity(prefix))
      }
      const steps: RestoreStep[] = []
      for (const target of targets) {
        const entries = listings.get(target.tree)!
        const names = target.file.split("/")
        let found: TreeEntry | undefined
        for (const index of names.keys()) {
          const prefix = names.slice(0, index + 1).join("/")
          const matches = entries.get(restoreIdentity(prefix)) ?? []
          if (matches.length > 1) return yield* refused(repository, "invalid_restore_target", target.file)
          found = matches[0]
          if (!found) {
            // The tree lacks this spelling, so the path would be removed. When it exists now and the tree spells
            // it another way that a case-insensitive or normalizing filesystem treats as the same name, the
            // removal could delete the very file the tree records: refuse rather than guess the host's rules.
            if (twin(target.tree, prefix) && !(yield* absent(path.join(repository.worktree, target.file))))
              return yield* refused(repository, "invalid_restore_target", target.file)
            break
          }
          if (found.mode === "160000") return yield* refused(repository, "gitlink_pointer", `${found.path}/`)
          const last = index === names.length - 1
          if (last ? found.mode === "040000" : found.mode !== "040000")
            return yield* refused(repository, "invalid_restore_target", target.file)
        }
        steps.push({ ...target, checkout: found?.path })
      }
      // A file or link restored at one selected path cannot also hold another selected path beneath it. An outer
      // path absent from its tree is harmless: inspection already refused a file or directory there, so it is
      // missing now and its removal does nothing, whatever is restored or removed beneath it.
      const byIdentity = new Map(steps.map((step) => [restoreIdentity(step.file), step] as const))
      for (const step of steps) {
        const parts = step.file.split("/")
        const outer = parts
          .slice(1)
          .map((_, index) => byIdentity.get(restoreIdentity(parts.slice(0, index + 1).join("/"))))
          .find((entry) => entry?.checkout !== undefined)
        if (outer) return yield* refused(repository, "invalid_restore_target", outer.file)
      }
      return steps
    })

    /** Removes exactly the admitted leaf; unlike recursive removal, it fails on a directory instead of emptying it. */
    const unlinkPath = (repository: Repository, file: RelativePath) =>
      fs.unlink(path.join(repository.worktree, file)).pipe(
        Effect.mapError(
          (cause) =>
            new OperationError({
              operation: "restore",
              directory: repository.worktree,
              message: `Failed to remove ${file}`,
              cause,
            }),
        ),
      )

    /** One planned path at a time, for selections whose operations do not commute. */
    const restoreStep = (repository: Repository, step: RestoreStep) => {
      const checkout = step.checkout
      if (checkout === undefined) return unlinkPath(repository, step.file)
      return withTemporaryIndex(repository, (index) =>
        repositoryOperation("restore", repository, ["checkout", step.tree, "--", literalPathspec(checkout)], { index }),
      ).pipe(Effect.asVoid)
    }

    /**
     * The whole selection is checked before any file changes. Batched paths then cost one checkout per source
     * tree instead of two processes per file.
     */
    const restore = Effect.fn("Git.tree.restore")(
      (input: { repository: Repository; files: ReadonlyMap<RelativePath, TreeID> }) =>
        locked(
          input.repository,
          Effect.gen(function* () {
            if (!input.files.size) return
            const targets = yield* admit(input.repository, input.files)
            yield* inspectWorktree(input.repository, targets)
            const plan = yield* planTrees(input.repository, targets)
            const batched = canBatchRestore(plan.map((step) => step.checkout ?? step.file))
            // Every removal runs before any checkout, so no removal can pass through a link or directory that
            // this restore itself created. A failed removal is reported after the checkouts, so it cannot stop
            // the other files from being restored.
            const removals = yield* Effect.forEach(
              plan.filter((step) => step.checkout === undefined),
              (step) => unlinkPath(input.repository, step.file).pipe(Effect.exit),
              { concurrency: batched ? 16 : 1 },
            )
            if (!batched)
              yield* Effect.forEach(
                plan.filter((step) => step.checkout !== undefined),
                (step) => restoreStep(input.repository, step),
                { discard: true },
              )
            const checkouts = new Map<TreeID, string[]>()
            for (const step of batched ? plan : [])
              if (step.checkout !== undefined)
                checkouts.set(step.tree, [...(checkouts.get(step.tree) ?? []), step.checkout])
            if (checkouts.size)
              yield* withTemporaryIndex(input.repository, (index) =>
                Effect.forEach(
                  checkouts,
                  ([tree, files]) =>
                    repositoryOperation(
                      "restore",
                      input.repository,
                      ["checkout", tree, "--pathspec-from-file=-", "--pathspec-file-nul"],
                      { stdin: files.map(literalPathspec).join("\0") + "\0", index },
                    ),
                  { discard: true },
                ),
              )
            const failed = removals.find(Exit.isFailure)
            if (failed) return yield* Effect.failCause(failed.cause)
          }),
        ),
    )

    /**
     * Snapshot trees have no refs, so Git's own repack and prune would treat every
     * snapshot as garbage. Packing instead hands pack-objects an explicit list of
     * every loose object (and, when combining, every object in the old packs), checks
     * the new index lists all of them, and only then deletes the loose copies and
     * the combined packs. Nothing is pruned, and objects are never delegated to the
     * source repository through alternates.
     */
    const packObjects = Effect.fn("Git.objects.pack")(function* (repository: Repository) {
      const objects = path.join(repository.gitDirectory, "objects")
      const packDirectory = path.join(objects, "pack")
      const loose = yield* looseObjects(objects)
      const packs = yield* localPacks(packDirectory)
      const combinePacks = packs.length >= packCountLimit
      if (loose.length < looseObjectLimit && !combinePacks) return
      yield* withPackLock(
        repository,
        Effect.gen(function* () {
          yield* sweepTemporaryPacks(packDirectory)
          const combined = combinePacks
            ? yield* Effect.forEach(packs, (pack) =>
                packIndex(repository, path.join(packDirectory, `${pack}.idx`)).pipe(
                  Effect.map((oids) => ({ pack, oids })),
                ),
              )
            : []
          const objectIds = [...new Set([...loose.map((item) => item.oid), ...combined.flatMap((item) => item.oids)])]
          if (!objectIds.length) return
          const newPacks = (yield* repositoryOperation(
            "pack",
            repository,
            [
              "-c",
              "pack.threads=2",
              "-c",
              "pack.windowMemory=64m",
              "pack-objects",
              "-q",
              "--non-empty",
              path.join(packDirectory, "pack"),
            ],
            { stdin: objectIds.join("\n") + "\n" },
          )).text
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean)
          const packedIds = new Set(
            (yield* Effect.forEach(newPacks, (name) =>
              packIndex(repository, path.join(packDirectory, `pack-${name}.idx`)),
            )).flat(),
          )
          const missing = objectIds.filter((oid) => !packedIds.has(oid))
          if (missing.length)
            return yield* new OperationError({
              operation: "pack",
              directory: repository.gitDirectory,
              message: `Packed ${packedIds.size} objects but ${missing.length} are missing; nothing was removed`,
            })
          // Deletion is quick and must not stop halfway, which could strand a pack without its index.
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              yield* Effect.forEach(loose, (item) => fs.remove(item.file, { force: true }).pipe(Effect.ignore), {
                concurrency: 16,
                discard: true,
              })
              const newPackNames = new Set(newPacks.map((name) => `pack-${name}`))
              yield* Effect.forEach(
                combined.filter((item) => !newPackNames.has(item.pack)),
                (item) =>
                  // The index goes first so readers never see an index without its pack.
                  Effect.forEach(
                    [".idx", ".pack", ".rev", ".bitmap", ".mtimes"],
                    (extension) =>
                      fs
                        .remove(path.join(packDirectory, `${item.pack}${extension}`), { force: true })
                        .pipe(Effect.ignore),
                    { discard: true },
                  ),
                { discard: true },
              )
            }),
          )
        }),
      )
    })

    const looseObjects = Effect.fnUntraced(function* (objects: string) {
      const fanout = (yield* fs.readDirectory(objects).pipe(Effect.orElseSucceed(() => []))).filter((entry) =>
        /^[0-9a-f]{2}$/.test(entry),
      )
      const listed = yield* Effect.forEach(
        fanout,
        (prefix) =>
          fs.readDirectory(path.join(objects, prefix)).pipe(
            Effect.orElseSucceed(() => []),
            Effect.map((entries) =>
              entries
                .filter((entry) => /^[0-9a-f]{38}$|^[0-9a-f]{62}$/.test(entry))
                .map((entry) => ({ oid: prefix + entry, file: path.join(objects, prefix, entry) })),
            ),
          ),
        { concurrency: 16 },
      )
      return listed.flat()
    })

    // Packs with a .keep marker or a promisor file belong to someone else's policy and are left alone.
    const localPacks = Effect.fnUntraced(function* (directory: string) {
      const entries = new Set(yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => [])))
      return [...entries]
        .filter((entry) => entry.startsWith("pack-") && entry.endsWith(".pack"))
        .map((entry) => entry.slice(0, -".pack".length))
        .filter(
          (pack) => entries.has(`${pack}.idx`) && !entries.has(`${pack}.keep`) && !entries.has(`${pack}.promisor`),
        )
    })

    const packIndex = Effect.fnUntraced(function* (repository: Repository, file: string) {
      const bytes = yield* fs.readFile(file).pipe(
        Effect.mapError(
          (cause) =>
            new OperationError({
              operation: "pack",
              directory: repository.gitDirectory,
              message: `Failed to read ${file}`,
              cause,
            }),
        ),
      )
      const parsed = packIndexObjectIDs(bytes)
      if (parsed) return parsed
      const result = yield* repositoryOperation("pack", repository, ["show-index"], { stdin: bytes })
      return result.text.split("\n").flatMap((line) => {
        const oid = line.split(" ")[1]
        return oid ? [oid] : []
      })
    })

    /**
     * pack-objects writes tmp_* files and renames them; leftovers mean a killed
     * process. A pack without its index is unreadable to Git, so removing one is
     * lossless; the age cutoff skips a pack whose index is still being renamed.
     */
    const sweepTemporaryPacks = Effect.fnUntraced(function* (directory: string) {
      const cutoff = Date.now() - 60 * 60 * 1000
      const entries = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))
      const indexed = new Set(entries.filter((entry) => entry.endsWith(".idx")).map((entry) => entry.slice(0, -4)))
      yield* Effect.forEach(
        entries.filter(
          (entry) =>
            entry.startsWith("tmp_") ||
            (entry.startsWith("pack-") && entry.endsWith(".pack") && !indexed.has(entry.slice(0, -5))),
        ),
        (entry) =>
          fs.stat(path.join(directory, entry)).pipe(
            Effect.flatMap((info) =>
              (Option.getOrUndefined(info.mtime)?.getTime() ?? 0) < cutoff
                ? fs.remove(path.join(directory, entry), { force: true })
                : Effect.void,
            ),
            Effect.ignore,
          ),
        { discard: true },
      )
    })

    // Cross-process exclusion: concurrent packing would stay lossless but duplicate work and objects.
    const withPackLock = <A, E, R>(repository: Repository, effect: Effect.Effect<A, E, R>) => {
      const file = path.join(repository.gitDirectory, "opencode-pack.lock")
      return Effect.gen(function* () {
        const stale = yield* fs.stat(file).pipe(
          Effect.map((info) => (Option.getOrUndefined(info.mtime)?.getTime() ?? 0) < Date.now() - 60 * 60 * 1000),
          Effect.orElseSucceed(() => false),
        )
        if (stale) yield* fs.remove(file, { force: true }).pipe(Effect.ignore)
        const acquired = yield* fs.writeFileString(file, String(process.pid), { flag: "wx" }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        )
        if (!acquired) return
        yield* effect.pipe(Effect.ensuring(fs.remove(file, { force: true }).pipe(Effect.ignore)))
      })
    }

    const worktreeRun = Effect.fnUntraced(function* (
      operation: "create" | "remove" | "list",
      repository: Repository,
      args: string[],
      worktreeDirectory?: AbsolutePath,
      cwd = repository.worktree,
    ) {
      const result = yield* proc
        .run(
          ChildProcess.make(gitExecutable(), args, {
            cwd,
            env: GitEnvironment.gitEnvironment(process.env),
            extendEnv: false,
            stdin: "ignore",
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) => new WorktreeError({ operation, directory: worktreeDirectory, message: cause.message, cause }),
          ),
        )
      if (result.exitCode === 0) return result.stdout
      const message = result.stderr.toString("utf8").trim() || result.stdout.toString("utf8").trim() || "Git failed"
      return yield* new WorktreeError({
        operation,
        directory: worktreeDirectory,
        message,
        forceRequired: operation === "remove" && /contains modified or untracked files|is dirty/i.test(message),
      })
    })

    const worktreeCreate = Effect.fn("Git.worktree.create")(function* (input: {
      repository: Repository
      directory: AbsolutePath
      ref?: string
    }) {
      yield* worktreeRun(
        "create",
        input.repository,
        ["worktree", "add", "--detach", "--", input.directory, input.ref ?? "HEAD"],
        input.directory,
      )
      const repository = yield* discover(input.directory)
      if (repository) return repository
      return yield* new WorktreeError({
        operation: "create",
        directory: input.directory,
        message: "Created worktree could not be opened",
      })
    })

    const worktreeRemove = Effect.fn("Git.worktree.remove")(function* (input: {
      repository: Repository
      directory: AbsolutePath
      force: boolean
    }) {
      yield* worktreeRun(
        "remove",
        input.repository,
        ["worktree", "remove", ...(input.force ? ["--force"] : []), input.directory],
        input.directory,
        input.repository.commonDirectory,
      )
    })

    const worktreeList = Effect.fn("Git.worktree.list")(function* (
      repository: Repository,
      options?: { readonly exact?: boolean },
    ) {
      // ACF: -z, so each path is read exactly as Git registered it (see worktreeEntries). Git before 2.36 has no -z:
      // other callers then get the newline listing as before, and an exact listing fails.
      const listed = worktreeRun("list", repository, ["worktree", "list", "--porcelain", "-z"]).pipe(
        Effect.map((output) => worktreeEntries(output, repository.worktree)),
      )
      if (options?.exact) return yield* listed
      return yield* listed.pipe(
        Effect.catch(() =>
          worktreeRun("list", repository, ["worktree", "list", "--porcelain"]).pipe(
            Effect.map((output) =>
              output
                .toString("utf8")
                .split("\n")
                .filter((line) => line.startsWith("worktree "))
                .map(
                  (line, index) =>
                    new Worktree({
                      directory: AbsolutePath.make(
                        resolvePath(repository.worktree, line.slice("worktree ".length).trim()),
                      ),
                      kind: index === 0 ? "main" : "linked",
                    }),
                ),
            ),
          ),
        ),
      )
    })

    return Service.of({
      repo: { discover, fingerprint, clone, create },
      remote: { get: remote },
      history: { head, branch, defaultRemoteBranch: remoteHead, rootCommits: roots },
      sync: { fetchRemotes: fetch, fetchBranch, checkoutRemoteBranch: checkout, resetHard: reset },
      worktree: { create: worktreeCreate, remove: worktreeRemove, list: worktreeList },
      index: { refresh, ignored },
      tree: {
        capture: captureTree,
        write: (repository) => writeTree(repository),
        files: treeFiles,
        diff: treeDiff,
        restore,
      },
      objects: { pack: packObjects },
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer: layer, deps: [FSUtil.node, AppProcess.node] })

interface Result {
  readonly exitCode: number
  readonly text: string
  readonly stderr: string
}

function run(cwd: string, proc: AppProcess.Interface, args: string[]) {
  return execute(cwd, proc, args).pipe(Effect.orElseSucceed(() => ({ exitCode: 1, text: "", stderr: "" })))
}

function execute(cwd: string, proc: AppProcess.Interface, args: string[]) {
  return proc
    .run(
      ChildProcess.make(gitExecutable(), args, {
        cwd,
        env: GitEnvironment.gitEnvironment(process.env),
        extendEnv: false,
        stdin: "ignore",
      }),
    )
    .pipe(
      Effect.map(
        (result) =>
          ({
            exitCode: result.exitCode,
            text: result.stdout.toString("utf8"),
            stderr: result.stderr.toString("utf8"),
          }) satisfies Result,
      ),
    )
}

/** Split NUL-terminated git output into its records. */
function nuls(text: string) {
  return text.split("\0").filter(Boolean)
}

/** Pathspec magic that matches exactly one path, so names with `*`, `?`, `[`, or a leading `:` are not patterns. */
function literalPathspec(file: string) {
  return `:(literal)${file}`
}

/** One admitted restore path: its strict worktree-relative key and the source tree it is restored from. */
interface RestoreTarget {
  readonly file: RelativePath
  readonly tree: TreeID
}

/** A target matched in its source tree. `checkout` is the tree's own spelling; undefined means absent, so unlink. */
interface RestoreStep extends RestoreTarget {
  readonly checkout: string | undefined
}

interface TreeEntry {
  readonly mode: string
  readonly path: string
}

/** Longest project-relative restore path, in Unicode code points. */
const maximumRestorePathLength = 512
// Joiners are ordinary filename characters in joined emoji and scripts such as Persian; other formats stay refused.
const unsafeRestoreCharacter = /(?![\u200c\u200d])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u
const treeEntryKinds = new Set(["100644 blob", "100755 blob", "120000 blob", "040000 tree", "160000 commit"])

/** Restore paths match the way the host's filesystems do: case-insensitively on Windows, exactly elsewhere. */
function restoreIdentity(file: string) {
  return process.platform === "win32" ? file.toLowerCase() : file
}

/**
 * A deliberately wide name fold: Unicode forms, then lower and upper case, so pairs that only full case folding joins
 * (macOS joins final and capital sigma, for example) fold together too, and without ignorable and format characters,
 * which HFS+ skips when it compares names. It is meant to join more names than any one filesystem does, so it is only
 * ever used to refuse.
 */
function looseRestoreIdentity(file: string) {
  return file
    .normalize("NFC")
    .replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu, "")
    .toLowerCase()
    .toUpperCase()
    .normalize("NFC")
}

/** Windows device names, with or without an extension; they never name a file in the worktree. */
const windowsDeviceName = /^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(?:\.|$)/i

/**
 * The strict worktree-relative key for a selected path, or undefined when it is not a safe descendant: absolute
 * or drive-rooted, the worktree itself, outside it, a control or format character other than ZWJ/ZWNJ, a `.git`
 * component, or longer than 512 code points. Windows also rejects components ending in a dot or space, which it aliases,
 * a `:` (alternate data streams) and device names.
 */
function restoreKey(worktree: string, file: string) {
  if (!file || unsafeRestoreCharacter.test(file) || path.isAbsolute(file)) return undefined
  if (process.platform === "win32" && /^(?:[A-Za-z]:|[\\/])/.test(file)) return undefined
  const relative = path.relative(worktree, path.resolve(worktree, file))
  if (!relative || path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`))
    return undefined
  const key = relative.split(path.sep).join("/")
  if (Array.from(key).length > maximumRestorePathLength) return undefined
  const parts = key.split("/")
  if (parts.some((part) => restoreIdentity(part) === ".git")) return undefined
  if (process.platform === "win32" && parts.some((part) => /[. ]$/.test(part))) return undefined
  if (process.platform === "win32" && parts.some((part) => part.includes(":") || windowsDeviceName.test(part)))
    return undefined
  return key
}

/**
 * Paths whose restore operations commute: none inside another, and every segment
 * printable ASCII that no platform rewrites. Git precomposes Unicode, filesystems
 * may fold case, and Windows drops trailing dots and spaces and treats `\` and
 * `:` specially, so anything else takes the ordered path.
 */
function canBatchRestore(files: readonly string[]) {
  const canonical = files.every((file) =>
    file.split("/").every((part) => /^[\x20-\x7e]+$/.test(part) && !/[\\:]/.test(part) && !/[. ]$/.test(part)),
  )
  if (!canonical) return false
  const folded = new Set(files.map((file) => file.toLowerCase()))
  if (folded.size !== files.length) return false
  return files.every((file) => {
    const parts = file.toLowerCase().split("/")
    return parts.slice(1).every((_, index) => !folded.has(parts.slice(0, index + 1).join("/")))
  })
}

/**
 * Object IDs from a version 2 pack index: magic, version, a 256-entry fan-out
 * table whose last entry is the object count, then the sorted IDs. Returns
 * undefined for version 1 indexes and for packs with 64-bit offsets (over 2 GiB),
 * whose hash length this size check cannot derive.
 */
function packIndexObjectIDs(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.length < 1032 || view.getUint32(0) !== 0xff744f63 || view.getUint32(4) !== 2) return undefined
  const count = view.getUint32(8 + 255 * 4)
  const hash = (bytes.length - 1032 - 8 * count) / (count + 2)
  if (hash !== 20 && hash !== 32) return undefined
  return Array.from({ length: count }, (_, index) =>
    Buffer.from(bytes.subarray(1032 + index * hash, 1032 + (index + 1) * hash)).toString("hex"),
  )
}

/**
 * Groups are sorted like Git's output, so groups of file paths concatenate in the
 * order one call prints them. Each path is counted with room for the quotes Windows
 * adds around spaces.
 */
function pathGroups(paths: readonly RelativePath[], budget = argumentBudget) {
  return paths
    .toSorted((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
    .reduce<{ groups: RelativePath[][]; length: number }>(
      (state, file) => {
        const cost = file.length + 3
        const current = state.groups.at(-1)
        if (current && state.length + cost <= budget) {
          current.push(file)
          return { groups: state.groups, length: state.length + cost }
        }
        return { groups: [...state.groups, [file]], length: cost }
      },
      { groups: [], length: 0 },
    ).groups
}

/** Only the source index's initial stat may mean empty; copy, timestamp and split-index failures must surface. */
function missingIndex(error: PlatformError | OperationError) {
  if (error._tag === "Git.OperationError") return false
  const cause = error.reason.cause
  return (
    error.reason._tag === "NotFound" &&
    error.reason.method === "stat" &&
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === "ENOENT"
  )
}

function uniqueSuffix() {
  return `${process.pid}-${Math.random().toString(36).slice(2)}`
}

function resolvePath(cwd: string, value: string) {
  const trimmed = value.replace(/[\r\n]+$/, "")
  if (!trimmed) return cwd
  const normalized = FSUtil.windowsPath(trimmed)
  if (path.isAbsolute(normalized)) return path.normalize(normalized)
  return path.resolve(cwd, normalized)
}

/** ACF: resolvePath for a value that ends where Git's NUL did: no whitespace or line ending is removed. */
function exactPath(cwd: string, value: string) {
  const normalized = FSUtil.windowsPath(value)
  if (path.isAbsolute(normalized)) return path.normalize(normalized)
  return path.resolve(cwd, normalized)
}

/**
 * ACF: the entries of `git worktree list --porcelain -z`. Every field ends in NUL, so each path is taken exactly as
 * Git wrote it, whitespace included, and a newline inside a field (a path, a lock reason) starts no entry. The first
 * entry is the main worktree. An entry whose path is empty or not valid UTF-8 cannot be represented exactly and is
 * left out, so nothing can rely on it.
 */
export function worktreeEntries(output: Uint8Array, cwd: string) {
  return Buffer.from(output)
    .toString("latin1")
    .split("\0")
    .filter((field) => field.startsWith("worktree "))
    .flatMap((field, index) => {
      const bytes = Buffer.from(field.slice("worktree ".length), "latin1")
      const value = bytes.toString("utf8")
      if (!value || !Buffer.from(value, "utf8").equals(bytes)) return []
      return [
        new Worktree({ directory: AbsolutePath.make(exactPath(cwd, value)), kind: index === 0 ? "main" : "linked" }),
      ]
    })
}
