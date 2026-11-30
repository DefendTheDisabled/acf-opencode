import path from "path"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { Environment } from "@opencode/core/environment/index"
import { Git } from "@opencode/core/git"
import { Location } from "@opencode/core/location"
import { VcsGitPlugin } from "@opencode/core/plugin/vcs/git"
import { AbsolutePath, RelativePath } from "@opencode/core/schema"
import { Snapshot } from "@opencode/core/snapshot"
import { Vcs } from "@opencode/core/vcs"
import { AppProcess } from "@opencode/util/process"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { host } from "../plugin/host"
import { location } from "./location"

const input = JSON.parse(process.argv[2] ?? "") as Record<string, string>

const git = Effect.gen(function* () {
  const service = yield* Git.Service
  const repository = yield* service.repo.discover(AbsolutePath.make(input.project!))
  if (!repository) throw new Error("Intended repository was not discovered")
  const clone = yield* service.repo.clone({ remote: input.project!, directory: AbsolutePath.make(input.clone!) })
  const linked = AbsolutePath.make(`${input.clone}-linked`)
  const created = yield* service.worktree.create({ repository, directory: linked })
  const linkedHead = yield* service.history.head(created)
  const worktrees = (yield* service.worktree.list(repository)).map((item) => item.directory)
  yield* service.worktree.remove({ repository, directory: linked, force: false })
  return {
    repository: repository.worktree,
    gitDirectory: repository.gitDirectory,
    commonDirectory: repository.commonDirectory,
    head: yield* service.history.head(repository),
    worktrees,
    linkedHead,
    remaining: (yield* service.worktree.list(repository)).map((item) => item.directory),
    clone: clone.worktree,
    cloneHead: yield* service.history.head(clone),
  }
}).pipe(Effect.provide(AppNodeBuilder.build(Git.node)), Effect.scoped)

const ignored = Effect.gen(function* () {
  const service = yield* Git.Service
  const repository = yield* service.repo.discover(AbsolutePath.make(input.project!))
  if (!repository) throw new Error("Intended repository was not discovered")
  return [
    ...(yield* service.index.ignored({
      repository,
      paths: ["intended.ignored", "foreign.ignored"].map((file) => RelativePath.make(file)),
    })),
  ]
}).pipe(Effect.provide(AppNodeBuilder.build(Git.node)), Effect.scoped)

const snapshot = () =>
  Effect.gen(function* () {
    const service = yield* Snapshot.Service
    const before = yield* service.capture()
    if (!before) throw new Error("Initial snapshot capture was unavailable")
    yield* Effect.promise(() => Bun.write(path.join(input.project!, "README.md"), "two\n"))
    const after = yield* service.capture()
    if (!after) throw new Error("Changed snapshot capture was unavailable")
    const files = yield* service.files({ from: before, to: after })
    const diff = yield* service.diff({ from: before, to: after })
    yield* service.restore({ files: new Map([[RelativePath.make("README.md"), before]]) })
    return {
      files,
      diff,
      restored: yield* Effect.promise(() => Bun.file(path.join(input.project!, "README.md")).text()),
    }
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(Snapshot.node, [
        Location.node.replace(Location.boundNode(Location.Ref.make({ directory: AbsolutePath.make(input.project!) }))),
        Global.node.replace(Global.layerWith({ data: input.data!, config: path.join(input.data!, "c") })),
      ]),
    ),
    Effect.scoped,
  )

const vcs = () => {
  const ref = Location.Ref.make({ directory: AbsolutePath.make(input.project!) })
  const value = location(ref, {
    projectDirectory: ref.directory,
    ...(input.mode === "init"
      ? {}
      : { vcs: { type: "git", store: AbsolutePath.make(path.join(input.project!, ".git")) } }),
  })
  // The Git plugin registers only in the host's own environment, which it now reads as `Environment.Service`.
  const layer = LayerNode.compile(
    LayerNode.group([Vcs.node, Bus.node, Environment.node, Location.node, AppProcess.node, FSUtil.node]),
    { replacements: [Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(value)))] },
  )
  return Effect.gen(function* () {
    const service = yield* Vcs.Service
    const context = host()
    yield* VcsGitPlugin.Plugin.effect(
      host({ vcs: { ...context.vcs, transform: service.transform, reload: service.reload } }),
    )
    if (input.mode === "init") {
      yield* service.initialize("git")
      return { initialized: true }
    }
    return { status: yield* service.status(), diff: yield* service.diff("working") }
  }).pipe(Effect.provide(layer), Effect.scoped)
}

const run = (): Promise<unknown> => {
  if (input.mode === "git") return Effect.runPromise(git)
  if (input.mode === "ignored") return Effect.runPromise(ignored)
  if (input.mode === "snapshot") return Effect.runPromise(snapshot())
  return Effect.runPromise(vcs())
}
await run()
  .then((result) => Bun.write(input.output!, JSON.stringify(result)))
  .catch((error) => {
    process.stderr.write(error instanceof Error ? (error.stack ?? error.message) : String(error))
    process.exit(1)
  })
