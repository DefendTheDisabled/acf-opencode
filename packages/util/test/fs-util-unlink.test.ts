// FSUtil.unlink removes exactly one non-directory entry (CP-ocp-056 C2). It uses the platform syscall directly,
// so the injected FileSystem here is a no-op that would fail any call routed through it.
import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { Effect, Exit, FileSystem, Layer } from "effect"
import { FSUtil } from "../src/fs-util.js"

const layer = FSUtil.layer.pipe(Layer.provide(FileSystem.layerNoop({})))
const unlink = (target: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const files = yield* FSUtil.Service
      return yield* files.unlink(target).pipe(Effect.exit)
    }).pipe(Effect.provide(layer)),
  )

const roots: string[] = []
const root = async () => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "unlink-")))
  roots.push(directory)
  return directory
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })))
})

// Unprivileged Windows cannot create symbolic links; a directory junction is the link it can make.
const fileLinks = await (async () => {
  const directory = await root()
  return fs.symlink(path.join(directory, "missing"), path.join(directory, "probe")).then(
    () => true,
    () => false,
  )
})()

describe("FSUtil.unlink", () => {
  test("removes a file and treats an already-missing path as done", async () => {
    const directory = await root()
    const file = path.join(directory, "a.txt")
    await fs.writeFile(file, "a\n")
    expect(Exit.isSuccess(await unlink(file))).toBe(true)
    expect(await fs.lstat(file).catch(() => undefined)).toBeUndefined()
    expect(Exit.isSuccess(await unlink(file))).toBe(true)
  })

  test("refuses a directory, empty or not, and leaves it intact", async () => {
    const directory = await root()
    const full = path.join(directory, "full")
    const empty = path.join(directory, "empty")
    await fs.mkdir(full)
    await fs.mkdir(empty)
    await fs.writeFile(path.join(full, "sentinel.txt"), "kept\n")
    for (const target of [full, empty]) {
      const exit = await unlink(target)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(exit.cause.toString()).toContain("FileSystemError")
      expect((await fs.lstat(target)).isDirectory()).toBe(true)
    }
    expect(await fs.readFile(path.join(full, "sentinel.txt"), "utf8")).toBe("kept\n")
  })

  test("removes a directory link itself, never the directory it points to", async () => {
    const directory = await root()
    const target = path.join(directory, "target")
    const link = path.join(directory, "link")
    await fs.mkdir(target)
    await fs.writeFile(path.join(target, "sentinel.txt"), "kept\n")
    await fs.symlink(target, link, process.platform === "win32" ? "junction" : "dir")
    expect(Exit.isSuccess(await unlink(link))).toBe(true)
    expect(await fs.lstat(link).catch(() => undefined)).toBeUndefined()
    expect(await fs.readFile(path.join(target, "sentinel.txt"), "utf8")).toBe("kept\n")
  })

  test.skipIf(!fileLinks)("removes a file link itself, never its target (needs symlink privilege)", async () => {
    const directory = await root()
    const target = path.join(directory, "target.txt")
    const link = path.join(directory, "link.txt")
    await fs.writeFile(target, "kept\n")
    await fs.symlink(target, link)
    expect(Exit.isSuccess(await unlink(link))).toBe(true)
    expect(await fs.lstat(link).catch(() => undefined)).toBeUndefined()
    expect(await fs.readFile(target, "utf8")).toBe("kept\n")
  })
})
