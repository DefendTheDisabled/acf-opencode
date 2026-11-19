// Restore safety (CP-ocp-056 B1): every selected path is admitted before any file changes, a nested repository,
// gitlink, link or directory refuses the whole request, and deletion removes exactly one non-directory entry.
import { describe, expect } from "bun:test"
import { $ } from "bun"
import { spawnSync } from "child_process"
import { mkdirSync, mkdtempSync, rmSync } from "fs"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { Effect, Layer } from "effect"
import { ChildProcess } from "effect/process"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Git } from "@opencode/core/git"
import { AbsolutePath, RelativePath } from "@opencode/core/schema"
import { FSUtil } from "@opencode/util/fs-util"
import { AppProcess } from "@opencode/util/process"
import { initGit, initRepo } from "./fixture/git"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty)
const windows = process.platform === "win32"
// Unprivileged Windows cannot create symbolic links; directory junctions stand in for a linked directory there.
const fileLinks = !windows
// Whether this volume gives long names a Windows 8.3 short name; it can be disabled per volume.
const shortNames = windows && probeShortNames()

interface Instruments {
  readonly process?: (real: AppProcess.Interface) => AppProcess.Interface
  readonly files?: (real: FSUtil.Interface) => FSUtil.Interface
}

/** A committed project repository, a snapshot store beside it, and a Git service with optional instruments. */
const fixture = (files: Record<string, string>, instruments: Instruments = {}) =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir("r-")),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    )
    const project = path.join(root.path, "p")
    yield* Effect.promise(async () => {
      await fs.mkdir(project)
      await initRepo(project)
      for (const [file, content] of Object.entries(files)) await write(path.join(project, file), content)
    })
    const processes = yield* AppProcess.Service.pipe(Effect.provide(AppNodeBuilder.build(AppProcess.node)))
    const filesystem = yield* FSUtil.Service.pipe(Effect.provide(AppNodeBuilder.build(FSUtil.node)))
    const git = yield* Git.Service.pipe(
      Effect.provide(
        AppNodeBuilder.build(Git.node, [
          ...(instruments.process
            ? [AppProcess.node.replace(Layer.succeed(AppProcess.Service, instruments.process(processes)))]
            : []),
          ...(instruments.files
            ? [FSUtil.node.replace(Layer.succeed(FSUtil.Service, instruments.files(filesystem)))]
            : []),
        ]),
      ),
    )
    const source = yield* git.repo.discover(AbsolutePath.make(project))
    if (!source) throw new Error("Repository not found")
    const repository = yield* git.repo.create({
      worktree: source.worktree,
      gitDirectory: AbsolutePath.make(path.join(root.path, "s")),
      seed: source,
    })
    return {
      root: root.path,
      project,
      repository,
      at: (file: string) => path.join(project, file),
      capture: () => git.tree.capture({ repository, scopes: [RelativePath.make(".")], ignores: source }),
      restore: (entries: ReadonlyArray<readonly [string, Git.TreeID]>) =>
        git.tree.restore({
          repository,
          files: new Map(entries.map((entry) => [RelativePath.make(entry[0]), entry[1]] as const)),
        }),
    }
  })

/** The refusal a restore failed with; fails the test when the restore succeeded. */
const refusal = (effect: Effect.Effect<void, Git.OperationError>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.refusal),
  )

describe("Git restore admission", () => {
  it.live("restores selected files from several trees, unlinks absent ones and leaves the rest untouched", () =>
    Effect.gen(function* () {
      const fx = yield* fixture({ "a.txt": "a1\n", "[x].txt": "x1\n", "dir/sub/c.txt": "c1\n", "keep.txt": "k\n" })
      const first = yield* fx.capture()
      yield* Effect.promise(async () => {
        await write(fx.at("a.txt"), "a2\n")
        await write(fx.at("dir/sub/c.txt"), "c2\n")
        await write(fx.at("new.txt"), "n2\n")
      })
      const second = yield* fx.capture()
      const kept = new Date("2026-01-02T03:04:05Z")
      yield* Effect.promise(async () => {
        await write(fx.at("a.txt"), "a3\n")
        await write(fx.at("[x].txt"), "x3\n")
        await write(fx.at("dir/sub/c.txt"), "c3\n")
        await write(fx.at("new.txt"), "n3\n")
        await fs.utimes(fx.at("keep.txt"), kept, kept)
      })
      yield* fx.restore([
        ["a.txt", second],
        ["[x].txt", first],
        ["dir/sub/c.txt", first],
        ["new.txt", first],
      ])
      expect(yield* contents(fx.project, ["a.txt", "[x].txt", "dir/sub/c.txt", "new.txt", "keep.txt"])).toEqual({
        "a.txt": "a2\n",
        "[x].txt": "x1\n",
        "dir/sub/c.txt": "c1\n",
        "new.txt": undefined,
        "keep.txt": "k\n",
      })
      expect((yield* Effect.promise(() => fs.stat(fx.at("keep.txt")))).mtime.getTime()).toBe(kept.getTime())
    }),
  )

  it.live("does nothing at all for an empty selection", () =>
    Effect.gen(function* () {
      const commands: ChildProcess.Command[] = []
      const fx = yield* fixture({ "a.txt": "a\n" }, { process: (real) => tracing(real, commands) })
      commands.length = 0
      yield* fx.restore([])
      expect(commands).toEqual([])
    }),
  )

  for (const route of ["batched", "ordered"] as const) {
    // A non-ASCII peer name sends the whole selection down the ordered, one-path-at-a-time route.
    const peer = route === "batched" ? "peer.txt" : "p\u00e9er.txt"

    it.live(`refuses a selected file whose current path is a directory, on the ${route} route`, () =>
      Effect.gen(function* () {
        const fx = yield* fixture({ [peer]: "p1\n", a: "file\n" })
        const tree = yield* fx.capture()
        yield* Effect.promise(async () => {
          await write(fx.at(peer), "p2\n")
          await fs.rm(fx.at("a"))
          await write(fx.at("a/sentinel.txt"), "unselected\n")
        })
        // `a` is a file in the tree, so the checkout branch would replace the directory holding the sentinel.
        expect(
          yield* refusal(
            fx.restore([
              [peer, tree],
              ["a", tree],
            ]),
          ),
        ).toEqual({
          reason: "invalid_restore_target",
          path: "a",
        })
        expect(yield* contents(fx.project, [peer, "a/sentinel.txt"])).toEqual({
          [peer]: "p2\n",
          "a/sentinel.txt": "unselected\n",
        })
      }),
    )

    it.live(`refuses a selected file whose current path is an embedded repository, on the ${route} route`, () =>
      Effect.gen(function* () {
        const fx = yield* fixture({ [peer]: "p1\n", a: "file\n" })
        const tree = yield* fx.capture()
        yield* Effect.promise(async () => {
          await write(fx.at(peer), "p2\n")
          await fs.rm(fx.at("a"))
          await nestedRepository(fx.at("a"))
        })
        const head = yield* revision(fx.at("a"))
        expect(
          yield* refusal(
            fx.restore([
              [peer, tree],
              ["a", tree],
            ]),
          ),
        ).toEqual({
          reason: "nested_repository_boundary",
          path: "a/",
        })
        expect(yield* contents(fx.project, [peer, "a/inner.txt"])).toEqual({ [peer]: "p2\n", "a/inner.txt": "inner\n" })
        expect(yield* revision(fx.at("a"))).toBe(head)
      }),
    )

    it.live(`refuses a directory where a file absent from the tree was selected, on the ${route} route`, () =>
      Effect.gen(function* () {
        const fx = yield* fixture({ [peer]: "p1\n" })
        const tree = yield* fx.capture()
        yield* Effect.promise(async () => {
          await write(fx.at(peer), "p2\n")
          await write(fx.at("d/sentinel.txt"), "unselected\n")
          await nestedRepository(fx.at("d/deeper"))
        })
        expect(
          yield* refusal(
            fx.restore([
              [peer, tree],
              ["d", tree],
            ]),
          ),
        ).toEqual({
          reason: "invalid_restore_target",
          path: "d",
        })
        expect(yield* contents(fx.project, [peer, "d/sentinel.txt", "d/deeper/inner.txt"])).toEqual({
          [peer]: "p2\n",
          "d/sentinel.txt": "unselected\n",
          "d/deeper/inner.txt": "inner\n",
        })
      }),
    )
  }

  it.live("restores a file beneath ordinary directories and refuses files inside nested repositories", () =>
    Effect.gen(function* () {
      const fx = yield* fixture({ "peer.txt": "p1\n", "x/y/z.txt": "z1\n", "sub/inner.txt": "t\n", "un/f.txt": "u1\n" })
      const tree = yield* fx.capture()
      yield* Effect.promise(async () => {
        await write(fx.at("peer.txt"), "p2\n")
        await write(fx.at("x/y/z.txt"), "z2\n")
        await fs.rm(fx.at("sub"), { recursive: true })
        await nestedRepository(fx.at("sub"))
        await write(fx.at("un/f.txt"), "u2\n")
        // An unborn repository has no commit yet; it is still a repository boundary.
        await initGit(fx.at("un"))
      })
      const head = yield* revision(fx.at("sub"))
      yield* fx.restore([["x/y/z.txt", tree]])
      expect(yield* contents(fx.project, ["x/y/z.txt"])).toEqual({ "x/y/z.txt": "z1\n" })
      for (const [file, boundary] of [
        ["sub/inner.txt", "sub/"],
        ["sub", "sub/"],
        ["un/f.txt", "un/"],
      ] as const)
        expect(
          yield* refusal(
            fx.restore([
              ["peer.txt", tree],
              [file, tree],
            ]),
          ),
        ).toEqual({
          reason: "nested_repository_boundary",
          path: boundary,
        })
      expect(yield* contents(fx.project, ["peer.txt", "sub/inner.txt", "un/f.txt"])).toEqual({
        "peer.txt": "p2\n",
        "sub/inner.txt": "inner\n",
        "un/f.txt": "u2\n",
      })
      expect(yield* revision(fx.at("sub"))).toBe(head)
      expect(yield* Effect.promise(() => exists(fx.at("un/.git/HEAD")))).toBe(true)
    }),
  )

  it.live("refuses a file inside a real submodule, whose .git is a file", () =>
    Effect.gen(function* () {
      const fx = yield* fixture({ "peer.txt": "p1\n", "m/lib.txt": "plain\n" })
      const tree = yield* fx.capture()
      const library = path.join(fx.root, "lib")
      yield* Effect.promise(async () => {
        await nestedRepository(library)
        await fs.rm(fx.at("m"), { recursive: true })
        await $`git -c protocol.file.allow=always submodule add -q ${library} m`.cwd(fx.project).quiet()
        await write(fx.at("peer.txt"), "p2\n")
      })
      const gitfile = yield* Effect.promise(() => fs.readFile(fx.at("m/.git"), "utf8"))
      const head = yield* revision(fx.at("m"))
      expect(
        yield* refusal(
          fx.restore([
            ["peer.txt", tree],
            ["m/lib.txt", tree],
          ]),
        ),
      ).toEqual({
        reason: "nested_repository_boundary",
        path: "m/",
      })
      expect(yield* Effect.promise(() => fs.readFile(fx.at("m/.git"), "utf8"))).toBe(gitfile)
      expect(yield* revision(fx.at("m"))).toBe(head)
      expect(yield* contents(fx.project, ["peer.txt", "m/inner.txt"])).toEqual({
        "peer.txt": "p2\n",
        "m/inner.txt": "inner\n",
      })
    }),
  )

  it.live("refuses a gitlink recorded in the snapshot even after its repository is gone", () =>
    Effect.gen(function* () {
      const fx = yield* fixture({ "peer.txt": "p1\n" })
      yield* Effect.promise(() => nestedRepository(fx.at("sub")))
      const linked = yield* fx.capture()
      expect(yield* treeEntry(fx.repository.gitDirectory, linked, "sub")).toStartWith("160000 commit ")
      yield* Effect.promise(async () => {
        await fs.rm(fx.at("sub"), { recursive: true, force: true })
        await write(fx.at("peer.txt"), "p2\n")
      })
      for (const file of ["sub", "sub/inner.txt"])
        expect(
          yield* refusal(
            fx.restore([
              ["peer.txt", linked],
              [file, linked],
            ]),
          ),
        ).toEqual({
          reason: "gitlink_pointer",
          path: "sub/",
        })
      expect(yield* contents(fx.project, ["peer.txt", "sub"])).toEqual({ "peer.txt": "p2\n", sub: undefined })

      // An ordinary file at the same name restores.
      yield* Effect.promise(() => write(fx.at("sub"), "plain\n"))
      const plain = yield* fx.capture()
      yield* Effect.promise(() => write(fx.at("sub"), "changed\n"))
      yield* fx.restore([["sub", plain]])
      expect(yield* contents(fx.project, ["sub"])).toEqual({ sub: "plain\n" })
    }),
  )

  // macOS volumes are usually case-insensitive while restoreIdentity is exact there; that host is untested.
  const caseRename = process.platform === "darwin" ? it.live.skip : it.live
  caseRename("restores a case-only rename from either key order and never deletes the only copy", () =>
    Effect.gen(function* () {
      const fx = yield* fixture({ "Readme.md": "original\n" })
      const before = yield* fx.capture()
      yield* Effect.promise(() => fs.rename(fx.at("Readme.md"), fx.at("README.md")))
      yield* Effect.promise(() => write(fx.at("README.md"), "renamed\n"))
      const after = yield* fx.capture()
      // A case-insensitive snapshot store on Windows keeps the tree's first spelling; POSIX records the rename.
      const renamed = windows ? "Readme.md" : "README.md"
      expect(yield* treeEntry(fx.repository.gitDirectory, after, renamed)).toStartWith("100644 blob ")
      for (const order of [
        ["README.md", "Readme.md"],
        ["Readme.md", "README.md"],
      ]) {
        if (!windows) {
          // POSIX: the old tree lacks README.md but records Readme.md, and README.md exists. On a case-insensitive
          // volume removing it would delete the tree's own file, so undo refuses rather than guess the host's
          // rules, even on case-sensitive Linux (git.ts planTrees, 9e55074279). Nothing changes.
          expect(yield* refusal(fx.restore(order.map((file) => [file, before] as const)))).toEqual({
            reason: "invalid_restore_target",
            path: "README.md",
          })
          expect(yield* names(fx.project)).toEqual(["README.md"])
          expect(yield* contents(fx.project, ["README.md"])).toEqual({ "README.md": "renamed\n" })
          // Redo has nothing to change: Readme.md is absent, so its removal is a no-op.
          yield* fx.restore(order.map((file) => [file, after] as const))
          expect(yield* names(fx.project)).toEqual(["README.md"])
          continue
        }
        yield* fx.restore(order.map((file) => [file, before] as const))
        expect(yield* names(fx.project)).toEqual(["Readme.md"])
        expect(yield* contents(fx.project, ["Readme.md"])).toEqual({ "Readme.md": "original\n" })
        // Redo: the same two keys against the renamed tree.
        yield* fx.restore(order.map((file) => [file, after] as const))
        expect(yield* names(fx.project)).toEqual([renamed])
        expect(yield* contents(fx.project, [renamed])).toEqual({ [renamed]: "renamed\n" })
      }
      // One key spelled unlike the tree: Windows restores the tree's file instead of deleting the only copy;
      // POSIX keeps case-distinct names, so `readme.md` is absent there and nothing changes.
      yield* fx.restore([["readme.md", before]])
      expect(yield* names(fx.project)).toEqual(windows ? ["Readme.md"] : ["README.md"])
      expect(yield* contents(fx.project, [windows ? "Readme.md" : "README.md"])).toEqual(
        windows ? { "Readme.md": "original\n" } : { "README.md": "renamed\n" },
      )
    }),
  )

  it.live("refuses a selection whose spelling matches two tree entries on Windows", () =>
    Effect.gen(function* () {
      const fx = yield* fixture({ "peer.txt": "p1\n" })
      const base = yield* fx.capture()
      // Intentionally constructed negative: a tree a Windows checkout could never have produced.
      const crafted = yield* Effect.promise(async () => {
        const store = fx.repository.gitDirectory
        const blob = (await $`git --git-dir ${store} hash-object -w --stdin < ${Buffer.from("x\n")}`.text()).trim()
        const listing = `100644 blob ${blob}\tA.txt\n100644 blob ${blob}\ta.txt\n`
        return Git.TreeID.make((await $`git --git-dir ${store} mktree < ${Buffer.from(listing)}`.text()).trim())
      })
      yield* Effect.promise(() => write(fx.at("peer.txt"), "p2\n"))
      const restored = fx.restore([
        ["peer.txt", base],
        ["a.txt", crafted],
      ])
      if (windows) {
        expect(yield* refusal(restored)).toEqual({ reason: "invalid_restore_target", path: "a.txt" })
        expect(yield* contents(fx.project, ["peer.txt"])).toEqual({ "peer.txt": "p2\n" })
        return
      }
      yield* restored
      expect(yield* contents(fx.project, ["peer.txt", "a.txt"])).toEqual({ "peer.txt": "p1\n", "a.txt": "x\n" })
    }),
  )

  it.live("refuses unsafe selected paths without publishing them", () =>
    Effect.gen(function* () {
      const fx = yield* fixture({ "peer.txt": "p1\n", "sub/a.txt": "a\n" })
      const tree = yield* fx.capture()
      yield* Effect.promise(() => write(fx.at("peer.txt"), "p2\n"))
      const unsafe = [
        "",
        ".",
        "..",
        "../outside.txt",
        "sub/../../outside.txt",
        path.join(fx.project, "peer.txt"),
        ".git/config",
        "sub/.git/config",
        windows ? ".GIT/HEAD" : "\u0000.txt",
        "bell\u0007.txt",
        "space\u200b.txt",
        "direction\u200e.txt",
        "joiner\u2060.txt",
        "bom\ufeff.txt",
        "rtl\u202e.txt",
        "line\u2028.txt",
        "a".repeat(513),
        ...(windows
          ? [
              "C:peer.txt",
              "\\peer.txt",
              "sub/a.txt.",
              "sub /a.txt",
              "sub/a.txt::$DATA",
              "peer.txt:stream",
              "CON",
              "nul.txt",
              "sub/aux.md",
              "com1",
            ]
          : []),
      ]
      for (const file of unsafe)
        expect(
          yield* refusal(
            fx.restore([
              ["peer.txt", tree],
              [file, tree],
            ]),
          ),
          JSON.stringify(file),
        ).toEqual({
          reason: "invalid_restore_target",
        })
      expect(yield* contents(fx.project, ["peer.txt", "sub/a.txt"])).toEqual({ "peer.txt": "p2\n", "sub/a.txt": "a\n" })
      // 512 code points, the longest admitted key, is accepted and simply absent from the tree. Each component
      // stays within every filesystem's name limit, so only the total length is under test.
      const longest = ["a".repeat(200), "b".repeat(200), "c".repeat(110)].join("/")
      expect(Array.from(longest)).toHaveLength(512)
      yield* fx.restore([[longest, tree]])
    }),
  )

  it.live("refuses a linked directory at the selected path or one of its ancestors", () =>
    Effect.gen(function* () {
      const fx = yield* fixture({ "peer.txt": "p1\n", "lnk/x.txt": "x\n", leaf: "file\n" })
      const tree = yield* fx.capture()
      yield* Effect.promise(async () => {
        await write(fx.at("peer.txt"), "p2\n")
        await write(fx.at("real/sentinel.txt"), "kept\n")
        await fs.rm(fx.at("lnk"), { recursive: true })
        await fs.rm(fx.at("leaf"))
        await directoryLink(fx.at("real"), fx.at("lnk"))
        await directoryLink(fx.at("real"), fx.at("leaf"))
      })
      for (const file of ["lnk/x.txt", "leaf"])
        expect(
          yield* refusal(
            fx.restore([
              ["peer.txt", tree],
              [file, tree],
            ]),
          ),
        ).toEqual({
          reason: "invalid_restore_target",
          path: file,
        })
      expect(yield* contents(fx.project, ["peer.txt", "real/sentinel.txt", "lnk/sentinel.txt"])).toEqual({
        "peer.txt": "p2\n",
        "real/sentinel.txt": "kept\n",
        "lnk/sentinel.txt": "kept\n",
      })
    }),
  )

  it.live("refuses restoring a file together with a selected path beneath it, before restoring anything", () =>
    Effect.gen(function* () {
      const fx = yield* fixture({ "peer.txt": "p1\n", alias: "file\n" })
      const withFile = yield* fx.capture()
      yield* Effect.promise(async () => {
        await fs.rm(fx.at("alias"))
        await nestedRepository(fx.at("nested"))
      })
      const without = yield* fx.capture()
      yield* Effect.promise(() => write(fx.at("peer.txt"), "p2\n"))
      for (const selection of [
        [
          ["peer.txt", withFile],
          ["alias", withFile],
          ["alias/inner.txt", without],
        ],
        [
          ["peer.txt", withFile],
          ["alias/inner.txt", without],
          ["alias", withFile],
        ],
      ] as const)
        expect(yield* refusal(fx.restore(selection))).toEqual({ reason: "invalid_restore_target", path: "alias" })
      expect(yield* contents(fx.project, ["peer.txt", "nested/inner.txt"])).toEqual({
        "peer.txt": "p2\n",
        "nested/inner.txt": "inner\n",
      })
      expect(yield* Effect.promise(() => exists(fx.at("alias")))).toBe(false)
    }),
  )

  for (const file of ["\u{1f469}\u200d\u{1f4bb}.txt", "نامه\u200cها.txt", "heart\ufe0f.txt"])
    it.live(`restores the literal Unicode filename ${JSON.stringify(file)}`, () =>
      Effect.gen(function* () {
        const fx = yield* fixture({ [file]: "before\n", "peer.txt": "kept\n" })
        const tree = yield* fx.capture()
        yield* Effect.promise(() => write(fx.at(file), "after\n"))
        yield* fx.restore([[file, tree]])
        expect(yield* contents(fx.project, [file, "peer.txt"])).toEqual({ [file]: "before\n", "peer.txt": "kept\n" })
        expect(yield* Effect.promise(() => fs.readdir(fx.project))).toContain(file)
      }),
    )

  for (const file of ["\u{1f469}\u200d\u{1f4bb}.txt", "نامه\u200cها.txt"])
    it.live(`undo removes a new joiner filename ${JSON.stringify(file)}`, () =>
      Effect.gen(function* () {
        const fx = yield* fixture({ "peer.txt": "kept\n" })
        const tree = yield* fx.capture()
        yield* Effect.promise(() => write(fx.at(file), "new\n"))
        yield* fx.restore([[file, tree]])
        expect(yield* contents(fx.project, [file, "peer.txt"])).toEqual({ [file]: undefined, "peer.txt": "kept\n" })
      }),
    )

  // Real session history can select a path and a path beneath it that are both absent now, e.g. a file `a` created
  // then deleted, then `a/b` created then deleted with its directory. Nothing there needs to become a directory.
  it.live("restores overlapping selections whose outer path is absent from its tree", () =>
    Effect.gen(function* () {
      const fx = yield* fixture({ "peer.txt": "p1\n" })
      const empty = yield* fx.capture()
      yield* Effect.promise(() => write(fx.at("a/b"), "b1\n"))
      const nested = yield* fx.capture()
      yield* Effect.promise(async () => {
        await fs.rm(fx.at("a"), { recursive: true })
        await write(fx.at("peer.txt"), "p2\n")
      })
      yield* fx.restore([
        ["peer.txt", empty],
        ["a", empty],
        ["a/b", empty],
      ])
      expect(yield* contents(fx.project, ["peer.txt"])).toEqual({ "peer.txt": "p1\n" })
      expect(yield* Effect.promise(() => exists(fx.at("a")))).toBe(false)
      // Redo of the same shape: `a` stays absent as a file while `a/b` comes back beneath it.
      yield* fx.restore([
        ["a", empty],
        ["a/b", nested],
      ])
      expect(yield* contents(fx.project, ["a/b"])).toEqual({ "a/b": "b1\n" })
    }),
  )

  // On a case-insensitive or Unicode-normalizing filesystem a key the tree spells differently can name the file the
  // tree records; removing it would lose that file. macOS can join each pair below (Unicode forms; capital and final
  // sigma under full case folding; HFS+ ignores the zero-width joiner). NTFS and Linux keep them distinct (probed:
  // NTFS does not join the sigmas), so the refusal is conservative here, but it exercises the same decision. On
  // macOS the setup itself cannot run.
  for (const [recorded, spelled] of [
    ["caf\u00e9.txt", "cafe\u0301.txt"],
    ["\u03a3.txt", "\u03c2.txt"],
    ["a\u200db.txt", "ab.txt"],
    ["ab.txt", "a\u200db.txt"],
    ["ab.txt", "a\u200cb.txt"],
    ["a\ufe0fb.txt", "ab.txt"],
    ["a\u0600b.txt", "ab.txt"],
    ["a\u200d\u0301.txt", "\u00e1.txt"],
  ] as const) {
    const live = process.platform === "darwin" ? it.live.skip : it.live
    live(
      `refuses to remove an existing file the tree records under another spelling (${JSON.stringify(recorded)} vs ${JSON.stringify(spelled)})`,
      () =>
        Effect.gen(function* () {
          const fx = yield* fixture({ "peer.txt": "p1\n", [recorded]: "tree\n" })
          const tree = yield* fx.capture()
          yield* Effect.promise(() => write(fx.at("peer.txt"), "p2\n"))
          // Missing now: removing it does nothing, so it is admitted.
          yield* fx.restore([[spelled, tree]])
          yield* Effect.promise(() => write(fx.at(spelled), "now\n"))
          expect(
            yield* refusal(
              fx.restore([
                ["peer.txt", tree],
                [spelled, tree],
              ]),
            ),
          ).toEqual({ reason: "invalid_restore_target", path: spelled })
          expect(yield* contents(fx.project, ["peer.txt", recorded, spelled])).toEqual({
            "peer.txt": "p2\n",
            [recorded]: "tree\n",
            [spelled]: "now\n",
          })
        }),
    )
  }

  // The plan-created form of the file-over-path conflict: restoring a recorded link would otherwise let a later
  // removal of a path beneath it reach into the repository the link points at.
  ;(fileLinks ? it.live : it.live.skip)(
    "refuses restoring a snapshot link together with a path beneath it (needs symlink privilege)",
    () =>
      Effect.gen(function* () {
        const fx = yield* fixture({ "peer.txt": "p1\n" })
        yield* Effect.promise(() => nestedRepository(fx.at("nested")))
        const before = yield* fx.capture()
        yield* Effect.promise(() => fs.symlink("nested", fx.at("alias")))
        const linked = yield* fx.capture()
        expect(yield* treeEntry(fx.repository.gitDirectory, linked, "alias")).toStartWith("120000 blob ")
        yield* Effect.promise(async () => {
          await fs.rm(fx.at("alias"))
          await write(fx.at("peer.txt"), "p2\n")
        })
        expect(
          yield* refusal(
            fx.restore([
              ["peer.txt", before],
              ["alias", linked],
              ["alias/inner.txt", before],
            ]),
          ),
        ).toEqual({ reason: "invalid_restore_target", path: "alias" })
        expect(yield* contents(fx.project, ["peer.txt", "nested/inner.txt"])).toEqual({
          "peer.txt": "p2\n",
          "nested/inner.txt": "inner\n",
        })
        expect(yield* Effect.promise(() => exists(fx.at("alias")))).toBe(false)
      }),
  )

  // A Windows short name is a second spelling the directory listing never shows; it must not read as missing.
  ;(shortNames ? it.live : it.live.skip)(
    "refuses a short name that reaches an existing entry the listing spells differently (needs 8.3 names)",
    () =>
      Effect.gen(function* () {
        const fx = yield* fixture({ "peer.txt": "p1\n" })
        yield* Effect.promise(() => nestedRepository(fx.at("nested-repository-long")))
        const tree = yield* fx.capture()
        yield* Effect.promise(() => write(fx.at("peer.txt"), "p2\n"))
        const alias = shortName(fx.at("nested-repository-long"))
        expect(alias).toBeDefined()
        const file = `${alias}/inner.txt`
        expect(
          yield* refusal(
            fx.restore([
              ["peer.txt", tree],
              [file, tree],
            ]),
          ),
        ).toEqual({
          reason: "invalid_restore_target",
          path: file,
        })
        expect(yield* contents(fx.project, ["peer.txt", "nested-repository-long/inner.txt"])).toEqual({
          "peer.txt": "p2\n",
          "nested-repository-long/inner.txt": "inner\n",
        })
      }),
  )

  it.live("keeps the first selection of a path, with its tree, when Windows spells it twice", () =>
    Effect.gen(function* () {
      const fx = yield* fixture({ "note.txt": "zero\n" })
      const zero = yield* fx.capture()
      yield* Effect.promise(() => write(fx.at("note.txt"), "one\n"))
      const one = yield* fx.capture()
      yield* Effect.promise(() => write(fx.at("note.txt"), "now\n"))
      yield* fx.restore([
        ["NOTE.TXT", one],
        ["note.txt", zero],
      ])
      // POSIX keeps the two spellings apart: `NOTE.TXT` is absent from its tree and `note.txt` comes from `zero`.
      expect(yield* contents(fx.project, ["note.txt"])).toEqual({ "note.txt": windows ? "one\n" : "zero\n" })
    }),
  )
  ;(fileLinks ? it.live : it.live.skip)(
    "refuses a current file link but checks out a link recorded in the snapshot (needs symlink privilege)",
    () =>
      Effect.gen(function* () {
        const fx = yield* fixture({ "target.txt": "t\n", "plain.txt": "p\n" })
        yield* Effect.promise(() => fs.symlink("target.txt", fx.at("link")))
        const linked = yield* fx.capture()
        yield* Effect.promise(async () => {
          await fs.rm(fx.at("link"))
          await fs.rm(fx.at("plain.txt"))
          await fs.symlink("target.txt", fx.at("plain.txt"))
        })
        expect(yield* refusal(fx.restore([["plain.txt", linked]]))).toEqual({
          reason: "invalid_restore_target",
          path: "plain.txt",
        })
        yield* fx.restore([["link", linked]])
        expect(yield* Effect.promise(() => fs.readlink(fx.at("link")))).toBe("target.txt")
      }),
  )
})

describe("Git restore tree inspection", () => {
  const rewrites = {
    "a truncated listing": (result: AppProcess.RunResult) => ({
      ...result,
      stdout: result.stdout.subarray(0, result.stdout.indexOf(0) + 1),
      stdoutTruncated: true,
    }),
    "a listing without its final NUL": (result: AppProcess.RunResult) => ({
      ...result,
      stdout: result.stdout.subarray(0, result.stdout.length - 1),
    }),
    "a malformed record with exit code zero": (result: AppProcess.RunResult) => ({
      ...result,
      stdout: Buffer.from("not a tree record\0"),
    }),
    "a failed lookup": (result: AppProcess.RunResult) => ({
      ...result,
      exitCode: 128,
      stdout: Buffer.alloc(0),
      stderr: Buffer.from("fatal: not a tree object\n"),
    }),
  }
  for (const route of ["batched", "ordered"] as const) {
    const peer = route === "batched" ? "peer.txt" : "p\u00e9er.txt"
    for (const [name, rewrite] of Object.entries(rewrites))
      it.live(`refuses ${name} before changing any file, on the ${route} route`, () =>
        Effect.gen(function* () {
          const listing = { rewrite: false }
          const fx = yield* fixture(
            { [peer]: "p1\n", "other.txt": "o1\n" },
            {
              process: (real) =>
                AppProcess.Service.of({
                  ...real,
                  run: (command, options) =>
                    real
                      .run(command, options)
                      .pipe(
                        Effect.map((result) =>
                          listing.rewrite && ChildProcess.isStandardCommand(command) && command.args.includes("ls-tree")
                            ? rewrite(result)
                            : result,
                        ),
                      ),
                }),
            },
          )
          const tree = yield* fx.capture()
          yield* Effect.promise(async () => {
            await write(fx.at(peer), "p2\n")
            await write(fx.at("other.txt"), "o2\n")
          })
          listing.rewrite = true
          expect(
            yield* refusal(
              fx.restore([
                [peer, tree],
                ["other.txt", tree],
              ]),
            ),
          ).toEqual({
            reason: "invalid_restore_target",
            path: peer,
          })
          expect(yield* contents(fx.project, [peer, "other.txt"])).toEqual({ [peer]: "p2\n", "other.txt": "o2\n" })
        }),
      )

    it.live(`refuses an unreadable later tree before restoring files from a valid one, on the ${route} route`, () =>
      Effect.gen(function* () {
        const fx = yield* fixture({ [peer]: "p1\n" })
        const tree = yield* fx.capture()
        yield* Effect.promise(() => write(fx.at(peer), "p2\n"))
        expect(
          yield* refusal(
            fx.restore([
              [peer, tree],
              ["x.txt", Git.TreeID.make("0".repeat(40))],
            ]),
          ),
        ).toEqual({
          reason: "invalid_restore_target",
          path: "x.txt",
        })
        expect(yield* contents(fx.project, [peer])).toEqual({ [peer]: "p2\n" })
      }),
    )
  }
})

describe("Git restore execution", () => {
  for (const route of ["batched", "ordered"] as const) {
    const peer = route === "batched" ? "peer.txt" : "p\u00e9er.txt"

    it.live(
      `removes only the admitted leaf when it turns into a directory after admission, on the ${route} route`,
      () =>
        Effect.gen(function* () {
          const swap = { armed: false, done: false }
          const fx = yield* fixture(
            { [peer]: "p1\n" },
            {
              process: (real) =>
                AppProcess.Service.of({
                  ...real,
                  // After the real tree listing, the last step of admission, a concurrent writer replaces the
                  // absent-in-tree file with a directory, then the listing's own result is returned unchanged.
                  run: (command, options) =>
                    real.run(command, options).pipe(
                      Effect.tap(() =>
                        swap.armed &&
                        !swap.done &&
                        ChildProcess.isStandardCommand(command) &&
                        command.args.includes("ls-tree")
                          ? Effect.promise(async () => {
                              swap.done = true
                              await fs.rm(fx.at("late.txt"))
                              await write(fx.at("late.txt/sentinel.txt"), "kept\n")
                            })
                          : Effect.void,
                      ),
                    ),
                }),
            },
          )
          const tree = yield* fx.capture()
          yield* Effect.promise(async () => {
            await write(fx.at(peer), "p2\n")
            await write(fx.at("late.txt"), "absent from the tree\n")
          })
          swap.armed = true
          const error = yield* fx
            .restore([
              [peer, tree],
              ["late.txt", tree],
            ])
            .pipe(Effect.flip)
          expect(swap.done).toBe(true)
          // An execution failure after admission is not a no-change refusal, and the other file is still restored.
          expect(error.refusal).toBeUndefined()
          expect(yield* contents(fx.project, [peer, "late.txt/sentinel.txt"])).toEqual({
            [peer]: "p1\n",
            "late.txt/sentinel.txt": "kept\n",
          })
          expect(yield* temporaryIndexes(fx.repository.gitDirectory)).toEqual([])
        }),
    )

    it.live(`removes a link that replaces the leaf after admission, never its target, on the ${route} route`, () =>
      Effect.gen(function* () {
        const swap = { armed: false, done: false }
        const fx = yield* fixture(
          { [peer]: "p1\n", "real/sentinel.txt": "kept\n" },
          {
            process: (real) =>
              AppProcess.Service.of({
                ...real,
                run: (command, options) =>
                  real.run(command, options).pipe(
                    Effect.tap(() =>
                      swap.armed &&
                      !swap.done &&
                      ChildProcess.isStandardCommand(command) &&
                      command.args.includes("ls-tree")
                        ? Effect.promise(async () => {
                            swap.done = true
                            await fs.rm(fx.at("late"))
                            await directoryLink(fx.at("real"), fx.at("late"))
                          })
                        : Effect.void,
                    ),
                  ),
              }),
          },
        )
        const tree = yield* fx.capture()
        yield* Effect.promise(async () => {
          await write(fx.at(peer), "p2\n")
          await write(fx.at("late"), "absent from the tree\n")
        })
        swap.armed = true
        yield* fx.restore([
          [peer, tree],
          ["late", tree],
        ])
        expect(swap.done).toBe(true)
        expect(yield* Effect.promise(() => exists(fx.at("late")))).toBe(false)
        expect(yield* contents(fx.project, [peer, "real/sentinel.txt"])).toEqual({
          [peer]: "p1\n",
          "real/sentinel.txt": "kept\n",
        })
      }),
    )

    // Stands in for a checkout that itself creates a link (a snapshot symlink, or its Windows short name) above a
    // path the same restore removes: whatever a checkout leaves behind, no removal runs after it.
    it.live(
      `runs every removal before any checkout, so a link left by a checkout cannot redirect one, on the ${route} route`,
      () =>
        Effect.gen(function* () {
          const swap = { armed: false, done: false }
          const fx = yield* fixture(
            { [peer]: "p1\n", "real/x.txt": "kept\n" },
            {
              process: (real) =>
                AppProcess.Service.of({
                  ...real,
                  run: (command, options) =>
                    real.run(command, options).pipe(
                      Effect.tap(() =>
                        swap.armed &&
                        !swap.done &&
                        ChildProcess.isStandardCommand(command) &&
                        command.args.includes("checkout")
                          ? Effect.promise(async () => {
                              swap.done = true
                              await fs.rm(fx.at("d"), { recursive: true, force: true })
                              await directoryLink(fx.at("real"), fx.at("d"))
                            })
                          : Effect.void,
                      ),
                    ),
                }),
            },
          )
          const tree = yield* fx.capture()
          yield* Effect.promise(async () => {
            await write(fx.at(peer), "p2\n")
            await write(fx.at("d/x.txt"), "absent from the tree\n")
          })
          swap.armed = true
          yield* fx.restore([
            [peer, tree],
            ["d/x.txt", tree],
          ])
          expect(swap.done).toBe(true)
          expect(yield* contents(fx.project, [peer, "real/x.txt"])).toEqual({ [peer]: "p1\n", "real/x.txt": "kept\n" })
        }),
    )
  }

  it.live("reports a removal that fails after admission and still restores the other files", () =>
    Effect.gen(function* () {
      const fx = yield* fixture(
        { "c.txt": "old\n" },
        {
          files: (real) =>
            FSUtil.Service.of({
              ...real,
              unlink: () => Effect.fail(new FSUtil.FileSystemError({ method: "unlink", cause: new Error("EBUSY") })),
            }),
        },
      )
      const tree = yield* fx.capture()
      yield* Effect.promise(async () => {
        await write(fx.at("c.txt"), "changed\n")
        await write(fx.at("added.txt"), "added\n")
      })
      const error = yield* fx
        .restore([
          ["added.txt", tree],
          ["c.txt", tree],
        ])
        .pipe(Effect.flip)
      expect(error.refusal).toBeUndefined()
      expect(error.message).toBe("Failed to remove added.txt")
      expect(yield* contents(fx.project, ["c.txt", "added.txt"])).toEqual({ "c.txt": "old\n", "added.txt": "added\n" })
    }),
  )

  it.live("leaves the source repository's index and staged content untouched by restore and refusal", () =>
    Effect.gen(function* () {
      const fx = yield* fixture({ "a.txt": "a1\n", "b.txt": "b1\n" })
      yield* Effect.promise(async () => {
        await $`git add . && git commit -q -m files`.cwd(fx.project).quiet()
        await write(fx.at("b.txt"), "b staged\n")
        await $`git add b.txt`.cwd(fx.project).quiet()
      })
      const index = () => Effect.promise(() => fs.readFile(path.join(fx.project, ".git", "index")))
      const staged = () => Effect.promise(() => $`git diff --cached`.cwd(fx.project).text())
      const before = { index: yield* index(), staged: yield* staged() }
      const tree = yield* fx.capture()
      yield* Effect.promise(async () => {
        await write(fx.at("a.txt"), "a2\n")
        await write(fx.at("dir/sentinel.txt"), "kept\n")
      })
      yield* fx.restore([["a.txt", tree]])
      expect(yield* refusal(fx.restore([["dir", tree]]))).toEqual({ reason: "invalid_restore_target", path: "dir" })
      expect(yield* contents(fx.project, ["a.txt", "b.txt", "dir/sentinel.txt"])).toEqual({
        "a.txt": "a1\n",
        "b.txt": "b staged\n",
        "dir/sentinel.txt": "kept\n",
      })
      expect((yield* index()).equals(before.index)).toBe(true)
      expect(yield* staged()).toBe(before.staged)
      expect(yield* temporaryIndexes(fx.repository.gitDirectory)).toEqual([])
    }),
  )
})

function tracing(real: AppProcess.Interface, commands: ChildProcess.Command[]) {
  return AppProcess.Service.of({
    ...real,
    run: (command, options) => {
      commands.push(command)
      return real.run(command, options)
    },
  })
}

async function write(file: string, content: string) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, content)
}

function exists(file: string) {
  return fs.lstat(file).then(
    () => true,
    () => false,
  )
}

/** File contents by project-relative path, line endings normalized; undefined for a missing path. */
function contents(project: string, files: readonly string[]) {
  return Effect.promise(async () =>
    Object.fromEntries(
      await Promise.all(
        files.map(async (file) => [
          file,
          await fs.readFile(path.join(project, file), "utf8").then(
            (text) => text.replaceAll("\r\n", "\n"),
            () => undefined,
          ),
        ]),
      ),
    ),
  )
}

/** Top-level entry names, excluding the project's own repository. */
function names(project: string) {
  return Effect.promise(async () => (await fs.readdir(project)).filter((name) => name !== ".git").toSorted())
}

function revision(directory: string) {
  return Effect.promise(() => $`git rev-parse HEAD`.cwd(directory).text())
}

function treeEntry(store: string, tree: string, file: string) {
  return Effect.promise(() => $`git --git-dir ${store} ls-tree ${tree} -- ${file}`.text())
}

/** An independent repository with one committed file. */
async function nestedRepository(directory: string) {
  await fs.mkdir(directory, { recursive: true })
  await initRepo(directory)
  await fs.writeFile(path.join(directory, "inner.txt"), "inner\n")
  await $`git add inner.txt && git commit -q -m inner`.cwd(directory).quiet()
}

/** A directory link: a junction on Windows, where symbolic links need a privilege; a symbolic link elsewhere. */
function directoryLink(target: string, link: string) {
  return fs.symlink(target, link, windows ? "junction" : "dir")
}

/** The Windows 8.3 short name the filesystem itself gave `file`, if it differs from the long name. */
function shortName(file: string) {
  const result = spawnSync("cmd.exe", ["/d", "/s", "/c", `"for %I in ("${file}") do @echo %~snxI"`], {
    windowsVerbatimArguments: true,
    encoding: "utf8",
  })
  const name = result.status === 0 ? result.stdout.trim() : ""
  return name && name.toLowerCase() !== path.basename(file).toLowerCase() ? name : undefined
}

function probeShortNames() {
  const directory = mkdtempSync(path.join(os.tmpdir(), "short-name-"))
  mkdirSync(path.join(directory, "long-directory-name"))
  const available = shortName(path.join(directory, "long-directory-name")) !== undefined
  rmSync(directory, { recursive: true, force: true })
  return available
}

/** Private temporary indexes still present in a snapshot store. */
function temporaryIndexes(store: string) {
  return Effect.promise(async () => (await fs.readdir(store)).filter((name) => name.startsWith("index.opencode-")))
}
