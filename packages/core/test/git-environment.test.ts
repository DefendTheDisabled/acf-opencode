import { $ } from "bun"
import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer } from "effect"
import { ChildProcess } from "effect/process"
import type { VcsDefinition } from "@opencode/plugin/effect/vcs"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Git } from "@opencode/core/git"
import { GitEnvironment } from "@opencode/core/git-environment"
import { Location } from "@opencode/core/location"
import { VcsGitPlugin } from "@opencode/core/plugin/vcs/git"
import { AbsolutePath, RelativePath } from "@opencode/core/schema"
import { State } from "@opencode/core/state"
import { gitExecutable } from "@opencode/core/util/git-executable"
import { AppProcess } from "@opencode/util/process"
import { hostEnvironmentLayer } from "./fixture/environment"
import { directoryState, redirects, runProbe } from "./fixture/git-environment"
import { initRepo } from "./fixture/git"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { host } from "./plugin/host"

describe("GitEnvironment", () => {
  test.each([...redirects])("removes inherited %s without dropping transport or ordinary environment", (name) => {
    const preserved = {
      PATH: "inert-path",
      HOME: "inert-home",
      TEMP: "inert-temp",
      GIT_SSH_COMMAND: "inert-ssh",
      GIT_ASKPASS: "inert-askpass",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "0",
      TOKEN_CONTROL: "inert-token",
    }
    expect(GitEnvironment.gitEnvironment({ ...preserved, [name]: "foreign", UNDEFINED: undefined })).toEqual(preserved)
  })

  test.each([...redirects])("handles mixed-case Windows %s", (name) => {
    const mixed = name.toLowerCase().replace("git", "GiT")
    expect(GitEnvironment.gitEnvironment({ PATH: "inert-path", [mixed]: "foreign" })).toEqual(
      process.platform === "win32" ? { PATH: "inert-path" } : { PATH: "inert-path", [mixed]: "foreign" },
    )
  })

  test("command-owned overrides win after inherited redirects are removed", () => {
    expect(
      GitEnvironment.gitEnvironment(
        { GIT_INDEX_FILE: "foreign", CONTROL: "inherited" },
        { GIT_INDEX_FILE: "owned-private-index", CONTROL: "owned" },
      ),
    ).toEqual({ GIT_INDEX_FILE: "owned-private-index", CONTROL: "owned" })
  })
})

describe("Git child constructors", () => {
  testEffect(Layer.empty).effect("constructs all four Core Git commands with ambient extension disabled", () =>
    Effect.gen(function* () {
      const processes = yield* AppProcess.Service.pipe(Effect.provide(AppNodeBuilder.build(AppProcess.node)))
      const observed: ChildProcess.Command[] = []
      const fake = AppProcess.Service.of({
        ...processes,
        run: (command) => {
          if (!ChildProcess.isStandardCommand(command)) return Effect.die("Expected a standard Git command")
          observed.push(command)
          const stdout = command.args.includes("write-tree")
            ? `${"0".repeat(40)}\n`
            : command.args.includes("get-url")
              ? "file:///inert-remote\n"
              : ""
          return Effect.succeed({
            command: "git",
            exitCode: 0,
            stdout: Buffer.from(stdout),
            stderr: Buffer.alloc(0),
            stdoutTruncated: false,
            stderrTruncated: false,
          })
        },
      })
      const worktree = AbsolutePath.make(path.join(import.meta.dir, "fixture", "intended-worktree"))
      const repository = new Git.Repository({
        worktree,
        gitDirectory: AbsolutePath.make(path.join(worktree, ".git", "snapshot")),
        commonDirectory: AbsolutePath.make(path.join(worktree, ".git")),
      })
      yield* Effect.gen(function* () {
        const git = yield* Git.Service
        yield* git.tree.write(repository)
        yield* git.index.ignored({ repository, paths: [RelativePath.make("ignored.txt")] })
        yield* git.worktree.list(repository)
        yield* git.remote.get(repository)
      }).pipe(
        Effect.provide(
          AppNodeBuilder.build(Git.node, [AppProcess.node.replace(Layer.succeed(AppProcess.Service, fake))]),
        ),
      )
      expect(observed).toHaveLength(4)
      observed.forEach((command) => expectEnvironment(command, worktree))
      expect(observed.map((command) => (ChildProcess.isStandardCommand(command) ? command.args : []))).toEqual([
        ["--git-dir", repository.gitDirectory, "--work-tree", worktree, "write-tree"],
        ["--git-dir", repository.gitDirectory, "--work-tree", worktree, "check-ignore", "--no-index", "--stdin", "-z"],
        // ACF: the worktree list is read NUL-separated (Git.worktreeEntries).
        ["worktree", "list", "--porcelain", "-z"],
        ["remote", "get-url", "origin"],
      ])
    }),
  )

  testEffect(Layer.empty).live("capture commands retain the command-owned private index", () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir("x-")),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      yield* Effect.promise(() => initRepo(root.path))
      yield* Effect.promise(() => Bun.write(path.join(root.path, "tracked.txt"), "private-index\n"))
      const processes = yield* AppProcess.Service.pipe(Effect.provide(AppNodeBuilder.build(AppProcess.node)))
      const observed: ChildProcess.Command[] = []
      const tracing = AppProcess.Service.of({
        ...processes,
        run: (command, options) => {
          observed.push(command)
          return processes.run(command, options)
        },
      })
      yield* Effect.gen(function* () {
        const git = yield* Git.Service
        const repository = yield* git.repo.discover(AbsolutePath.make(root.path))
        if (!repository) throw new Error("Fixture repository was not discovered")
        observed.length = 0
        yield* git.tree.capture({ repository, scopes: [RelativePath.make(".")] })
        const indexed = observed.filter(
          (command) =>
            ChildProcess.isStandardCommand(command) &&
            // A redacted argument (`Redacted<string>`) is never one of these subcommands.
            command.args.some(
              (arg) => typeof arg === "string" && ["diff-files", "ls-files", "update-index", "write-tree"].includes(arg),
            ),
        )
        expect(indexed).toHaveLength(4)
        const indexes = new Set<string>()
        for (const command of indexed) {
          if (!ChildProcess.isStandardCommand(command)) throw new Error("Expected a standard Git command")
          const index = command.options.env?.GIT_INDEX_FILE
          expect(index).toStartWith(path.join(repository.gitDirectory, "index.opencode-"))
          if (!index || typeof index !== "string") throw new Error("Command-owned index was discarded")
          indexes.add(index)
          expect(command.options.env).toEqual({ ...GitEnvironment.gitEnvironment(process.env), GIT_INDEX_FILE: index })
          expect(command.options.extendEnv).toBe(false)
        }
        expect(indexes.size).toBe(1)
      }).pipe(
        Effect.provide(
          AppNodeBuilder.build(Git.node, [AppProcess.node.replace(Layer.succeed(AppProcess.Service, tracing))]),
        ),
      )
    }),
  )

  testEffect(Layer.empty).live("constructs VCS helper and new direct initializer commands", () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir("v-")),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      const processes = yield* AppProcess.Service.pipe(Effect.provide(AppNodeBuilder.build(AppProcess.node)))
      const observed: ChildProcess.Command[] = []
      const fake = AppProcess.Service.of({
        ...processes,
        run: (command) => {
          observed.push(command)
          return Effect.succeed({
            command: "git",
            exitCode: 0,
            stdout: Buffer.alloc(0),
            stderr: Buffer.alloc(0),
            stdoutTruncated: false,
            stderrTruncated: false,
          })
        },
      })
      const directory = AbsolutePath.make(root.path)
      const value = location(Location.Ref.make({ directory }), { projectDirectory: directory })
      const state = State.create({
        initial: () => new Map<string, VcsDefinition>(),
        editor: (providers) => ({
          add: (definition: VcsDefinition) => providers.set(definition.id, definition),
          default: { get: () => undefined, set: (_selection: string) => {} },
        }),
      })
      const context = host()
      yield* VcsGitPlugin.Plugin.effect(
        host({ vcs: { ...context.vcs, transform: state.transform, reload: state.reload } }),
      ).pipe(
        Effect.provideService(Location.Service, value),
        Effect.provideService(AppProcess.Service, fake),
        // The plugin registers only in the host's own environment, which it now reads as `Environment.Service`.
        Effect.provide(hostEnvironmentLayer),
      )
      const definition = state.get().get("git")
      if (!definition?.init) throw new Error("Git initializer was not registered")
      const scope = { directory, worktree: directory, canonical: directory }
      yield* definition.init(scope)
      yield* definition.status(scope)
      expect(observed.length).toBeGreaterThan(1)
      observed.forEach((command) => expectEnvironment(command, directory))
      const first = observed[0]
      expect(first && ChildProcess.isStandardCommand(first) ? first.args : []).toEqual(["init"])
      expect(
        observed.some((command) => ChildProcess.isStandardCommand(command) && command.args.includes("--porcelain=v1")),
      ).toBe(true)
    }),
  )
})

describe("Git redirect contamination", () => {
  test("raw child selects foreign authority; Core discover, clone and worktrees select the intended repository", async () => {
    await using root = await tmpdir("g-")
    const fixture = await repositories(root.path)
    const environment = {
      GIT_DIR: path.join(fixture.foreign, ".git"),
      GIT_WORK_TREE: fixture.foreign,
      GIT_TERMINAL_PROMPT: "0",
    }
    const raw = await $`git rev-parse --show-toplevel`
      .cwd(fixture.project)
      .env({ ...GitEnvironment.gitEnvironment(process.env), ...environment })
      .text()
    expect(await fs.realpath(raw.trim())).toBe(fixture.foreign)
    const before = await directoryState(path.join(fixture.foreign, ".git"))
    const intended = (await $`git rev-parse HEAD`.cwd(fixture.project).text()).trim()
    const foreign = (await $`git rev-parse HEAD`.cwd(fixture.foreign).text()).trim()
    expect(intended).not.toBe(foreign)
    const clone = path.join(root.path, "c")
    const result = (await runProbe(
      { mode: "git", project: fixture.project, clone, output: path.join(root.path, "o") },
      environment,
    )) as {
      repository: string
      gitDirectory: string
      commonDirectory: string
      head: string
      clone: string
      cloneHead: string
      linkedHead: string
      worktrees: string[]
      remaining: string[]
    }
    expect(result.repository).toBe(fixture.project)
    expect(result.gitDirectory).toBe(path.join(fixture.project, ".git"))
    expect(result.commonDirectory).toBe(path.join(fixture.project, ".git"))
    expect(result.head).toBe(intended)
    expect(result.cloneHead).toBe(intended)
    expect(result.clone).toBe(await fs.realpath(clone))
    expect(result.worktrees[0]).toBe(fixture.project)
    expect(result.linkedHead).toBe(intended)
    expect(result.worktrees).toContain(`${clone}-linked`)
    expect(result.remaining).not.toContain(`${clone}-linked`)
    expect((await Bun.file(path.join(clone, "README.md")).text()).replace(/\r\n/g, "\n")).toBe("intended\n")
    expect(await directoryState(path.join(fixture.foreign, ".git"))).toEqual(before)
  })

  test("uses the intended ignore authority under a foreign common-directory redirect", async () => {
    await using root = await tmpdir("i-")
    const fixture = await repositories(root.path)
    await Bun.write(path.join(fixture.project, "intended.ignored"), "intended\n")
    await Bun.write(path.join(fixture.project, "foreign.ignored"), "kept\n")
    await Bun.write(path.join(fixture.project, ".git", "info", "exclude"), "intended.ignored\n")
    await Bun.write(path.join(fixture.foreign, ".git", "info", "exclude"), "foreign.ignored\n")
    const before = await directoryState(path.join(fixture.foreign, ".git"))
    expect(
      await runProbe(
        { mode: "ignored", project: fixture.project, output: path.join(root.path, "o") },
        { GIT_COMMON_DIR: path.join(fixture.foreign, ".git") },
      ),
    ).toEqual(["intended.ignored"])
    expect(await directoryState(path.join(fixture.foreign, ".git"))).toEqual(before)
  })

  test.each([
    ["GIT_INDEX_FILE", "preservation tripwire"],
    ["GIT_OBJECT_DIRECTORY", "redirect discrimination"],
  ] as const)("capture/restore with inherited %s (%s)", async (name, _proof) => {
    await using root = await tmpdir("s-")
    const fixture = await repositories(root.path)
    const before = await directoryState(path.join(fixture.foreign, ".git"))
    const index = await fs.readFile(path.join(fixture.project, ".git", "index"))
    const result = (await runProbe(
      {
        mode: "snapshot",
        project: fixture.project,
        data: path.join(root.path, "d"),
        output: path.join(root.path, "o"),
      },
      { [name]: path.join(fixture.foreign, ".git", name === "GIT_INDEX_FILE" ? "index" : "objects") },
    )) as { files: string[]; diff: Array<{ file: string; patch: string }>; restored: string }
    expect(result.files).toEqual(["README.md"])
    expect(result.diff).toHaveLength(1)
    expect(result.diff[0]?.patch).toContain("-intended")
    expect(result.diff[0]?.patch).toContain("+two")
    expect(result.restored.replace(/\r\n/g, "\n")).toBe("intended\n")
    expect(await fs.readFile(path.join(fixture.project, ".git", "index"))).toEqual(index)
    expect(await directoryState(path.join(fixture.foreign, ".git"))).toEqual(before)
  })

  test.each(["GIT_DIR", "GIT_WORK_TREE"] as const)(
    "VCS untracked diffs preserve both indexes under inherited %s",
    async (name) => {
      await using root = await tmpdir("v-")
      const fixture = await repositories(root.path)
      await Bun.write(path.join(fixture.project, "README.md"), "changed\n")
      await Bun.write(path.join(fixture.project, "untracked.txt"), "new\n")
      await Bun.write(path.join(fixture.project, "untracked2.txt"), "another\n")
      const before = await directoryState(path.join(fixture.foreign, ".git"))
      const index = await fs.readFile(path.join(fixture.project, ".git", "index"))
      const result = (await runProbe(
        { mode: "vcs", project: fixture.project, output: path.join(root.path, "o") },
        { [name]: name === "GIT_DIR" ? path.join(fixture.foreign, ".git") : fixture.foreign },
      )) as { status: Array<{ file: string; status: string }>; diff: Array<{ file: string; patch: string }> }
      expect(result.status.map((item) => [item.file, item.status])).toEqual([
        ["README.md", "modified"],
        ["untracked.txt", "added"],
        ["untracked2.txt", "added"],
      ])
      expect(result.diff.map((item) => item.file)).toEqual(["README.md", "untracked.txt", "untracked2.txt"])
      expect(result.diff[1]?.patch).toContain("+new")
      expect(result.diff[2]?.patch).toContain("+another")
      expect(await fs.readFile(path.join(fixture.project, ".git", "index"))).toEqual(index)
      expect(await directoryState(path.join(fixture.foreign, ".git"))).toEqual(before)
    },
  )

  test("new VCS initializer creates the intended repository without reinitializing the foreign repository", async () => {
    await using root = await tmpdir("n-")
    const fixture = await repositories(root.path)
    const project = path.join(root.path, "new")
    await fs.mkdir(project)
    const before = await directoryState(path.join(fixture.foreign, ".git"))
    expect(
      await runProbe(
        { mode: "init", project, output: path.join(root.path, "o") },
        { GIT_DIR: path.join(fixture.foreign, ".git"), GIT_WORK_TREE: fixture.foreign },
      ),
    ).toEqual({ initialized: true })
    expect(await Bun.file(path.join(project, ".git", "HEAD")).exists()).toBe(true)
    expect(await directoryState(path.join(fixture.foreign, ".git"))).toEqual(before)
  })
})

describe("Core test wrapper Git environment", () => {
  test.each([...redirects])("removes inherited %s before the nested test starts", async (name) => {
    await using root = await tmpdir("w-")
    const output = path.join(root.path, "o")
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        "--no-env-file",
        path.join(import.meta.dir, "..", "script", "test.ts"),
        "--no-env-file",
        path.join(import.meta.dir, "fixture", "git-environment-wrapper.test.ts"),
      ],
      cwd: path.join(import.meta.dir, ".."),
      env: {
        ...GitEnvironment.gitEnvironment(process.env),
        [name]: "foreign-authority",
        SAFE02_WRAPPER_PROBE: "true",
        SAFE02_REDIRECT_NAME: name,
        SAFE02_WRAPPER_OUTPUT: output,
        SAFE02_NON_REDIRECT_SENTINEL: "retained",
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(exit, `${stdout}\n${stderr}`).toBe(0)
    expect(await Bun.file(output).json()).toEqual({ redirect: name, sentinel: "retained" })
  })
})

async function repositories(root: string) {
  const project = path.join(root, "p")
  const foreign = path.join(root, "f")
  await fs.mkdir(project)
  await fs.mkdir(foreign)
  await initRepo(project)
  await initRepo(foreign)
  await Bun.write(path.join(project, "README.md"), "intended\n")
  await Bun.write(path.join(foreign, "README.md"), "foreign\n")
  await $`git add -A && git commit -qm intended`.cwd(project).quiet()
  await $`git add -A && git commit -qm foreign`.cwd(foreign).quiet()
  return { project, foreign }
}

function expectEnvironment(command: ChildProcess.Command, cwd: string) {
  if (!ChildProcess.isStandardCommand(command)) throw new Error("Expected a standard Git command")
  expect(command.command).toBe(gitExecutable())
  expect(command.options.cwd).toBe(cwd)
  expect(command.options.env).toEqual(GitEnvironment.gitEnvironment(process.env))
  expect(command.options.extendEnv).toBe(false)
  expect(
    Object.keys(command.options.env ?? {}).filter((name) =>
      redirects.includes((process.platform === "win32" ? name.toUpperCase() : name) as (typeof redirects)[number]),
    ),
  ).toEqual([])
}
