// CP-ocp-069 A1/A2/A3. Real Git/I/O; instruments delegate except at the named failure boundary.
import { $ } from "bun"
import { expect } from "bun:test"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { Deferred, Effect, Fiber, Layer, Logger, PlatformError, Schema } from "effect"
import { ChildProcess } from "effect/process"
import { AppNodeBuilder } from "../src/effect/app-node-builder.js"
import { Git } from "../src/git.js"
import { Location } from "../src/location.js"
import { AbsolutePath } from "../src/schema.js"
import { Snapshot } from "../src/snapshot.js"
import { CauseCode } from "@opencode/schema/snapshot"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Hash } from "@opencode/util/hash"
import { AppProcess } from "@opencode/util/process"
import { initGit } from "./fixture/git.js"
import { tmpdirScoped } from "./fixture/tmpdir.js"
import { testEffect } from "./lib/effect.js"

const it = testEffect(Layer.empty)
type Gate = { entered: Deferred.Deferred<void>; release: Deferred.Deferred<void> }
const denied = (method: string, target: string, code = "EACCES") =>
  PlatformError.systemError({
    _tag: code === "ENOTDIR" || code === "ENOENT" ? "NotFound" : "PermissionDenied",
    module: "FileSystem",
    method,
    pathOrDescriptor: target,
    cause: Object.assign(new Error(code), { code }),
  })
const stamp = (file: string) =>
  Effect.promise(async () => {
    const info = await fs.stat(file)
    return {
      sha256: createHash("sha256")
        .update(await fs.readFile(file))
        .digest("hex"),
      size: info.size,
      mtime: info.mtimeMs,
    }
  })

const fixture = Effect.fnUntraced(function* (kind: "tracked" | "indexless" | "nonGit" = "tracked") {
  const root = yield* tmpdirScoped("snapshot-reliability-")
  const project = path.join(root.path, "p")
  yield* Effect.promise(async () => {
    await fs.mkdir(project)
    if (kind !== "nonGit") await initGit(project)
    if (kind === "tracked") {
      await fs.writeFile(path.join(project, "tracked.txt"), "before\n")
      await $`git add -- tracked.txt`.cwd(project).quiet()
    }
  })
  // Resolve Location before faulting its source index; the fault belongs to Snapshot preparation, not discovery.
  const location = yield* Location.Service.pipe(
    Effect.provide(
      AppNodeBuilder.build(Location.boundNode(Location.Ref.make({ directory: AbsolutePath.make(project) }))),
    ),
  )
  const store = path.join(root.path, "snapshot", location.project.id, Hash.fast(project))
  const index = path.join(project, ".git", "index")
  const control: {
    fault: string
    hits: number
    creates: number
    discoveries: number
    writes: number
    queries: ChildProcess.Command[]
    gate?: Gate
  } = {
    fault: "",
    hits: 0,
    creates: 0,
    discoveries: 0,
    writes: 0,
    queries: [],
  }
  const real = yield* FSUtil.Service.pipe(Effect.provide(AppNodeBuilder.build(FSUtil.node)))
  const processes = yield* AppProcess.Service.pipe(Effect.provide(AppNodeBuilder.build(AppProcess.node)))
  const temporary = (file: string) => path.dirname(file) === store && path.basename(file).startsWith("index.opencode-")
  const files = FSUtil.Service.of({
    ...real,
    copyFile: (from, to) =>
      Effect.suspend(() => {
        const seed = from === index && path.basename(to) === "index" && path.dirname(to).startsWith(`${store}.init-`)
        const rebuild = from === index && temporary(to)
        if (
          (seed && ["ENOTDIR", "EACCES", "ENOENT"].includes(control.fault)) ||
          (rebuild && ["rebuild", "rebuild-ENOENT"].includes(control.fault))
        ) {
          control.hits++
          const code = control.fault.includes("ENOENT") ? "ENOENT" : control.fault === "ENOTDIR" ? "ENOTDIR" : "EACCES"
          return Effect.fail(denied("copyFile", from, code))
        }
        return real.copyFile(from, to)
      }),
    rename: (from, to) =>
      Effect.suspend(() => {
        if (control.fault === "install" && temporary(from) && to === path.join(store, "index")) {
          control.hits++
          return Effect.fail(denied("rename", to))
        }
        return real.rename(from, to)
      }),
    remove: (file, options) =>
      Effect.suspend(() => {
        if (control.fault === "remove" && file === path.join(store, "index")) {
          control.hits++
          return Effect.fail(denied("remove", file))
        }
        return real.remove(file, options)
      }),
    link: (from, to) =>
      Effect.suspend(() =>
        control.fault === "utimes" && temporary(to) ? Effect.fail(denied("link", to)) : real.link(from, to),
      ),
    utimes: (file, atime, mtime) =>
      Effect.suspend(() => {
        const seed = path.basename(file) === "index" && path.dirname(file).startsWith(`${store}.init-`)
        if ((seed && control.fault === "seed-utimes") || (temporary(file) && control.fault === "rebuild-utimes")) {
          control.hits++
          return Effect.fail(denied("utimes", file, "ENOENT"))
        }
        if (control.fault === "utimes" && temporary(file)) {
          control.hits++
          return Effect.fail(denied("utimes", file))
        }
        return real.utimes(file, atime, mtime)
      }),
  })
  const process = AppProcess.Service.of({
    ...processes,
    run: (command, options) =>
      processes.run(command, options).pipe(
        Effect.map((result) => {
          if (ChildProcess.isStandardCommand(command) && command.args.includes("write-tree")) control.writes++
          if (
            ["flatten", "rebuild-flatten"].includes(control.fault) &&
            ChildProcess.isStandardCommand(command) &&
            command.args.includes("--no-split-index")
          ) {
            expect(result.exitCode).toBe(0)
            control.hits++
            return { ...result, exitCode: 128, stderr: Buffer.from("fixture split-index flatten failure") }
          }
          if (
            control.fault === "object-exit" &&
            ChildProcess.isStandardCommand(command) &&
            command.args.includes("write-tree")
          ) {
            expect(result.exitCode).toBe(0)
            control.hits++
            return control.hits < 3
              ? { ...result, exitCode: 1, stderr: Buffer.from("fixture concurrent object write") }
              : result
          }
          if (
            !ChildProcess.isStandardCommand(command) ||
            !command.args.includes("--full-name") ||
            !command.args.includes("ls-files") ||
            !command.args.includes("--others")
          )
            return result
          control.queries.push(command)
          expect(command.args.slice(0, 2)).toEqual(["--git-dir", path.dirname(index)])
          expect(command.args).toContain("--literal-pathspecs")
          expect(command.options.env?.GIT_INDEX_FILE).toBeUndefined()
          expect(result.exitCode).toBe(0)
          if (control.fault === "query-error")
            return { ...result, exitCode: 128, stderr: Buffer.from("fixture query failure ".padEnd(2200, "x")) }
          return control.fault === "query-truncated" ? { ...result, stdoutTruncated: true } : result
        }),
      ),
  })
  const git = yield* Git.Service.pipe(
    Effect.provide(
      AppNodeBuilder.build(Git.node, [
        FSUtil.node.replace(Layer.succeed(FSUtil.Service, files)),
        AppProcess.node.replace(Layer.succeed(AppProcess.Service, process)),
      ]),
    ),
  )
  const observed = Git.Service.of({
    ...git,
    repo: {
      ...git.repo,
      discover: (input) =>
        Effect.suspend(() => {
          control.discoveries++
          return git.repo.discover(input)
        }),
      create: (input) =>
        Effect.gen(function* () {
          control.creates++
          const gate = control.gate
          if (gate) {
            yield* Deferred.succeed(gate.entered, undefined)
            yield* Deferred.await(gate.release)
          }
          return yield* git.repo.create(input)
        }),
    },
  })
  const warnings: unknown[] = []
  const logger = Logger.make((entry) => {
    if (Array.isArray(entry.message) && entry.message[0] === "failed to capture snapshot")
      warnings.push(entry.message[1])
  })
  const layer = AppNodeBuilder.build(Snapshot.node, [
    Location.node.replace(Layer.succeed(Location.Service, location)),
    Global.node.replace(Global.layerWith({ data: root.path, config: path.join(root.path, "config") })),
    Git.node.replace(Layer.succeed(Git.Service, observed)),
    FSUtil.node.replace(Layer.succeed(FSUtil.Service, files)),
  ])
  const checked = (snapshot: Snapshot.Interface) =>
    Effect.gen(function* () {
      const before = yield* stamp(index)
      const result = yield* snapshot.capture().pipe(Effect.exit)
      expect(yield* stamp(index)).toEqual(before)
      return yield* result
    })
  const tree = (snapshot: Snapshot.ID | undefined) => {
    if (!snapshot) throw new Error("Expected a real captured tree")
    return Effect.promise(async () =>
      (await $`git --git-dir ${store} ls-tree -r --name-only -z ${snapshot}`.quiet()).stdout
        .toString()
        .split("\0")
        .filter(Boolean),
    )
  }
  const blob = (snapshot: Snapshot.ID | undefined, file: string) => {
    if (!snapshot) throw new Error("Expected a real captured tree")
    return Effect.promise(async () => (await $`git --git-dir ${store} show ${`${snapshot}:${file}`}`.quiet()).stdout)
  }
  return {
    root: root.path,
    project,
    index,
    store,
    control,
    real,
    warnings,
    checked,
    tree,
    blob,
    provide: <A, E, R>(body: Effect.Effect<A, E, R | Snapshot.Service>) =>
      body.pipe(Effect.provide(layer), Effect.provide(Logger.layer([logger]))),
  }
})

function captureError(error: Snapshot.Error, warning: unknown) {
  const diagnostic =
    typeof warning === "object" && warning !== null && "diagnostic" in warning ? warning.diagnostic : undefined
  expect(error).toBeInstanceOf(Snapshot.Error)
  expect(error.operation).toBe("capture")
  expect(Schema.is(CauseCode)(error.code)).toBe(true)
  expect(warning).toHaveProperty("operation", "capture")
  expect(warning).toHaveProperty("causeCode", error.code)
  expect(typeof diagnostic).toBe("string")
  expect(String(diagnostic).length).toBeLessThanOrEqual(1024)
  return String(diagnostic)
}

const failed = (capture: Effect.Effect<Snapshot.ID | undefined, Snapshot.Error>, warnings: unknown[]) =>
  Effect.gen(function* () {
    const count = warnings.length
    const error = yield* capture.pipe(Effect.flip)
    expect(warnings).toHaveLength(count + 1)
    captureError(error, warnings.at(-1))
    return error
  })

it.live("failed real seed initialization is shared, survives cancellation and is replaced only on a new call", () =>
  Effect.gen(function* () {
    const fx = yield* fixture()
    const original = yield* stamp(fx.index)
    const saved = path.join(fx.root, "saved-index")
    yield* Effect.promise(async () => {
      await fs.rename(fx.index, saved)
      await fs.mkdir(fx.index)
    })
    const pending = { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
    fx.control.gate = pending
    yield* Effect.gen(function* () {
      const snapshot = yield* Snapshot.Service
      const a = yield* snapshot.capture().pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
      yield* Effect.raceFirst(Deferred.await(pending.entered), Fiber.join(a))
      const b = yield* snapshot.capture().pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
      const cancelled = yield* snapshot.capture().pipe(Effect.forkChild({ startImmediately: true }))
      yield* Fiber.interrupt(cancelled)
      expect(fx.control.creates).toBe(1)
      expect(fx.control.discoveries).toBe(1)
      yield* Deferred.succeed(pending.release, undefined)
      for (const [position, child] of [a, b].entries()) {
        const exit = yield* Fiber.join(child)
        expect(exit._tag).toBe("Failure")
        const error = yield* Effect.flip(exit)
        captureError(error, fx.warnings[position])
      }
      expect(fx.control.creates).toBe(1)
      expect(fx.warnings).toHaveLength(2)
      expect(yield* stamp(saved)).toEqual(original)
      expect(yield* Effect.promise(() => Bun.file(path.join(fx.store, "HEAD")).exists())).toBe(false)
      expect(
        (yield* Effect.promise(() => fs.readdir(path.dirname(fx.store)))).filter((name) => name.includes(".init-")),
      ).toEqual([])
      yield* Effect.promise(async () => {
        await fs.rmdir(fx.index)
        await fs.rename(saved, fx.index)
      })
      const replacement = { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      fx.control.gate = replacement
      const c = yield* fx.checked(snapshot).pipe(Effect.forkChild({ startImmediately: true }))
      // A poisoned cached failure must fail promptly, not leave this fixture waiting for a gate it cannot enter.
      yield* Effect.raceFirst(Deferred.await(replacement.entered), Fiber.join(c))
      const d = yield* snapshot.capture().pipe(Effect.forkChild({ startImmediately: true }))
      expect(fx.control.creates).toBe(2)
      yield* Deferred.succeed(replacement.release, undefined)
      const recovered = yield* Fiber.join(c)
      expect(yield* Fiber.join(d)).toBe(recovered)
      expect(yield* stamp(fx.index)).toEqual(original)
      expect((yield* fx.blob(recovered, "tracked.txt")).toString()).toBe("before\n")
      expect(yield* fx.checked(snapshot)).toBe(recovered)
      expect(fx.control.creates).toBe(2)
      expect(fx.control.discoveries).toBe(2)
      expect(fx.warnings).toHaveLength(2)
    }).pipe(fx.provide)
  }),
)

for (const fault of [
  "rebuild", "remove", "utimes", "ENOTDIR", "EACCES", "ENOENT", "seed-utimes", "rebuild-ENOENT",
  "rebuild-utimes", "flatten", "rebuild-flatten",
]) {
  it.live(`${fault} preparation failure cannot return a captured tree; repair restores real capture`, () =>
    Effect.gen(function* () {
      const fx = yield* fixture()
      yield* Effect.gen(function* () {
        const snapshot = yield* Snapshot.Service
        if (fault.includes("flatten"))
          yield* Effect.promise(() => $`git update-index --split-index`.cwd(fx.project).quiet())
        const initial = ["ENOTDIR", "EACCES", "ENOENT", "seed-utimes", "flatten"].includes(fault)
          ? undefined
          : yield* fx.checked(snapshot)
        if (initial) expect((yield* fx.blob(initial, "tracked.txt")).toString()).toBe("before\n")
        const saved = path.join(fx.root, "saved-index")
        const source = yield* stamp(fx.index)
        if (fault.startsWith("rebuild") || fault === "remove")
          yield* Effect.promise(() => fs.writeFile(path.join(fx.store, "index"), new Uint8Array(512)))
        if (fault === "remove") yield* Effect.promise(() => fs.rename(fx.index, saved))
        yield* Effect.promise(() => fs.writeFile(path.join(fx.project, "tracked.txt"), "after\n"))
        fx.control.fault = fault
        const error = yield* failed(fault === "remove" ? snapshot.capture() : fx.checked(snapshot), fx.warnings)
        expect(fx.control.hits).toBe(1)
        if (fault === "remove")
          expect(error).toMatchObject({
            code: "refresh",
            cause: {
              _tag: "Git.OperationError",
              operation: "refresh",
              message: "Failed to rebuild the snapshot index",
              cause: { reason: { _tag: "PermissionDenied", method: "remove", cause: { code: "EACCES" } } },
            },
          })
        if (fault === "remove") expect(yield* stamp(saved)).toEqual(source)
        fx.control.fault = ""
        if (fault === "remove") yield* Effect.promise(() => fs.rename(saved, fx.index))
        const recovered = yield* fx.checked(snapshot)
        expect((yield* fx.blob(recovered, "tracked.txt")).toString()).toBe("after\n")
      }).pipe(fx.provide)
    }),
  )
}

it.live("optional index install failure returns the correct tree and invalidates capture reuse", () =>
  Effect.gen(function* () {
    const fx = yield* fixture()
    yield* Effect.gen(function* () {
      const snapshot = yield* Snapshot.Service
      yield* fx.checked(snapshot)
      const installed = yield* stamp(path.join(fx.store, "index"))
      yield* Effect.promise(() => fs.writeFile(path.join(fx.project, "tracked.txt"), "after\n"))
      fx.control.fault = "install"
      const captured = yield* fx.checked(snapshot)
      expect((yield* fx.blob(captured, "tracked.txt")).toString()).toBe("after\n")
      expect(fx.control.hits).toBe(4)
      expect(yield* stamp(path.join(fx.store, "index"))).toEqual(installed)
      expect(
        (yield* Effect.promise(() => fs.readdir(fx.store))).filter((name) => name.startsWith("index.opencode-")),
      ).toEqual([])
      expect(fx.warnings).toEqual([])
      const writes = fx.control.writes
      fx.control.fault = ""
      const recovered = yield* fx.checked(snapshot)
      expect(recovered).toBe(captured)
      expect((yield* fx.blob(recovered, "tracked.txt")).toString()).toBe("after\n")
      expect(fx.control.writes).toBe(writes + 1)
      // A clean cache-hit capture must also invalidate reuse when installing its private index fails.
      // Otherwise the next ordinary call can return lastCaptures without a fresh write-tree.
      fx.control.fault = "install"
      expect(yield* fx.checked(snapshot)).toBe(recovered)
      expect(fx.control.hits).toBe(8)
      const clean = fx.control.writes
      fx.control.fault = ""
      expect(yield* fx.checked(snapshot)).toBe(recovered)
      expect(fx.control.writes).toBe(clean + 1)
      expect(fx.warnings).toEqual([])
    }).pipe(fx.provide)
  }),
)

for (const kind of ["indexless", "nonGit"] as const)
  it.live(`${kind} is not a disguised preparation failure`, () =>
    Effect.gen(function* () {
      const fx = yield* fixture(kind)
      yield* Effect.gen(function* () {
        const snapshot = yield* Snapshot.Service
        if (kind === "indexless") {
          // Real adapter calibration: a later copy's ENOENT is not the initial source-index stat's empty case.
          const missing = yield* fx.real.copyFile(fx.index, path.join(fx.root, "missing-copy")).pipe(Effect.flip)
          expect(missing.reason).toMatchObject({ _tag: "NotFound", method: "copyFile", cause: { code: "ENOENT" } })
          expect(yield* fx.tree(yield* snapshot.capture())).toEqual([])
          expect(yield* Effect.promise(() => Bun.file(fx.index).exists())).toBe(false)
        }
        if (kind === "nonGit") expect(yield* snapshot.capture()).toBeUndefined()
        const disabled = yield* snapshot.transform((editor) => editor.configure(false))
        expect(yield* snapshot.capture()).toBeUndefined()
        expect(fx.warnings).toEqual([])
        yield* disabled.dispose
      }).pipe(fx.provide)
    }),
  )

it.live("real object-write Git exits retain platform-specific retries", () =>
  Effect.gen(function* () {
    const fx = yield* fixture()
    yield* Effect.gen(function* () {
      const snapshot = yield* Snapshot.Service
      fx.control.fault = "object-exit"
      if (process.platform !== "win32") {
        expect((yield* failed(fx.checked(snapshot), fx.warnings)).code).toBe("write_tree")
        expect(fx.control.hits).toBe(1)
        fx.control.fault = ""
      }
      const captured = yield* fx.checked(snapshot)
      expect((yield* fx.blob(captured, "tracked.txt")).toString()).toBe("before\n")
      expect(fx.control.hits).toBe(process.platform === "win32" ? 3 : 1)
      expect(fx.warnings).toHaveLength(process.platform === "win32" ? 0 : 1)
    }).pipe(fx.provide)
  }),
)

it.live(
  "late source tracking alone admits literal large files, without changing source index or losing native membership",
  () =>
    Effect.gen(function* () {
      const fx = yield* fixture()
      yield* Effect.gen(function* () {
        const snapshot = yield* Snapshot.Service
        yield* fx.checked(snapshot)
        expect(fx.control.queries).toEqual([])
        const original = "Large[ß].bin"
        const name = process.platform === "win32" ? "large[ß].bin" : original
        const bytes = Buffer.alloc(2 * 1024 * 1024 + 1, 76)
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(fx.project, original), bytes)
          await fs.writeFile(path.join(fx.project, "small.txt"), "small\n")
          await fs.writeFile(path.join(fx.project, ".gitignore"), "ignored.bin\n")
          await fs.writeFile(path.join(fx.project, "ignored.bin"), bytes)
          await $`git add -f -- ignored.bin`.cwd(fx.project).quiet()
        })
        const omitted = yield* fx.checked(snapshot)
        expect(yield* fx.tree(omitted)).toContain("small.txt")
        expect(yield* fx.tree(omitted)).not.toContain(original)
        expect(yield* fx.tree(omitted)).not.toContain("ignored.bin")
        expect(fx.control.queries).toHaveLength(1)
        yield* fx.checked(snapshot)
        expect(fx.control.queries).toHaveLength(2)
        for (const fault of ["query-error", "query-truncated"]) {
          fx.control.fault = fault
          const error = yield* failed(fx.checked(snapshot), fx.warnings)
          expect(error.code).toBe("list_files")
          if (fault === "query-error") {
            expect(error.message.length).toBeGreaterThan(2000)
            expect(captureError(error, fx.warnings.at(-1))).toHaveLength(1024)
          }
        }
        fx.control.fault = ""
        const before = yield* stamp(path.join(fx.project, original))
        yield* Effect.promise(async () => {
          await $`git --literal-pathspecs add -- ${original}`.cwd(fx.project).quiet()
          if (process.platform === "win32") {
            await fs.appendFile(path.join(fx.project, ".git", "config"), "\n[core]\n\tignorecase = true\n")
            await fs.rename(path.join(fx.project, original), path.join(fx.project, "case-tmp.bin"))
            await fs.rename(path.join(fx.project, "case-tmp.bin"), path.join(fx.project, name))
          }
        })
        expect(yield* stamp(path.join(fx.project, name))).toEqual(before)
        const included = yield* fx.checked(snapshot)
        expect(yield* fx.tree(included)).toContain(name)
        expect((yield* fx.blob(included, name)).equals(bytes)).toBe(true)
        expect(fx.control.queries).toHaveLength(5)
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(fx.project, "tracked.txt"), bytes)
          await $`git --literal-pathspecs rm --cached -- ${original}`.cwd(fx.project).quiet()
        })
        const retained = yield* fx.checked(snapshot)
        expect((yield* fx.blob(retained, name)).equals(bytes)).toBe(true)
        expect((yield* fx.blob(retained, "tracked.txt")).equals(bytes)).toBe(true)
        expect(fx.control.queries).toHaveLength(5)
        expect(yield* fx.checked(snapshot)).toBe(retained)
      }).pipe(fx.provide)
    }),
)
