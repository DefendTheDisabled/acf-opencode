import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { GlobalTemp } from "@opencode/util/global-temp"
import { tmpdir } from "./fixture/tmpdir"
import { TMP_ENV, sweepStale, testTmpRoot } from "./tmp-root"

describe("CP062 test temp containment", () => {
  test("the native Core runner retains its exact private temp", () => {
    const child = Bun.spawnSync({
      cmd: [process.execPath, "--no-env-file", "run", "script/test.ts", "../util/test/test-temp-entry.test.ts"],
      cwd: path.resolve(import.meta.dir, ".."),
      env: { ...process.env, CP062_EXPECT_TEMP: undefined, CP062_PRIVATE_TEMP: "1" },
      stdout: "pipe",
      stderr: "pipe",
    })
    const output = child.stdout.toString() + child.stderr.toString()
    expect(child.exitCode, output).toBe(0)
    expect(output).toContain("1 pass")
  })

  test("the container is a sibling of runtime scratch, not its child", () => {
    const roots = GlobalTemp.paths("opencode")
    expect(testTmpRoot()).toBe(path.join(roots.systemTmp, "opencode-test"))
    expect(path.dirname(testTmpRoot())).toBe(path.dirname(roots.tmp))
    expect(testTmpRoot().startsWith(roots.tmp + path.sep)).toBe(false)
  })

  test("startup sweep removes stale test entries but not young entries or runtime siblings", async () => {
    await using directory = await tmpdir()
    const root = path.join(directory.path, "opencode-test")
    const runtime = path.join(directory.path, "opencode")
    await Promise.all([fs.mkdir(root), fs.mkdir(runtime)])
    await Promise.all([
      Bun.write(path.join(root, "old"), "old"),
      Bun.write(path.join(root, "young"), "young"),
      Bun.write(path.join(runtime, "keep"), "keep"),
    ])
    const old = new Date(Date.now() - 3 * 60 * 60 * 1000)
    await fs.utimes(path.join(root, "old"), old, old)
    await fs.utimes(runtime, old, old)
    await sweepStale(root)
    expect(await Bun.file(path.join(root, "old")).exists()).toBe(false)
    expect(await Bun.file(path.join(root, "young")).text()).toBe("young")
    expect(await Bun.file(path.join(runtime, "keep")).text()).toBe("keep")
    await sweepStale(path.join(directory.path, "missing"))
  })

  test("home alone does not bypass containment; a matching runner marker keeps private temp", async () => {
    await using directory = await tmpdir()
    const temporary = path.join(directory.path, "system")
    await fs.mkdir(temporary)
    for (const runner of [false, true]) {
      const child = Bun.spawnSync({
        cmd: [process.execPath, "--preload", "./test/preload.ts", "--eval", 'console.log(require("node:os").tmpdir())'],
        cwd: path.join(import.meta.dir, ".."),
        env: {
          ...process.env,
          TEMP: temporary,
          TMP: temporary,
          TMPDIR: temporary,
          OPENCODE_TEST_HOME: directory.path,
          [TMP_ENV]: runner ? temporary : undefined,
          [GlobalTemp.SYSTEM_TMP_ENV]: undefined,
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      expect(child.exitCode, child.stderr.toString()).toBe(0)
      expect(child.stdout.toString().trim()).toBe(runner ? temporary : path.join(temporary, "opencode-test"))
    }
  })

  test("matching contained temp does not nest; mismatched and relative handoffs are ignored", async () => {
    await using directory = await tmpdir()
    const temporary = path.join(directory.path, "system")
    await fs.mkdir(temporary)
    for (const marker of [temporary, path.join(directory.path, "other"), "relative", ""]) {
      const child = Bun.spawnSync({
        cmd: [process.execPath, "--preload", "./test/preload.ts", "--eval", 'console.log(require("node:os").tmpdir())'],
        cwd: path.join(import.meta.dir, ".."),
        env: {
          ...process.env,
          TEMP: temporary,
          TMP: temporary,
          TMPDIR: temporary,
          [TMP_ENV]: marker,
          [GlobalTemp.SYSTEM_TMP_ENV]: undefined,
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      expect(child.exitCode, child.stderr.toString()).toBe(0)
      expect(child.stdout.toString().trim()).toBe(
        marker === temporary ? temporary : path.join(temporary, "opencode-test"),
      )
    }
  })

  // CP-ocp-112: a suite started from an agent shell never sees the real agent work folder.
  test("containment drops an inherited OPENCODE_WORK_DIR, on both the fresh and the inherited-container paths", async () => {
    await using directory = await tmpdir()
    const temporary = path.join(directory.path, "system")
    await fs.mkdir(temporary)
    for (const marker of [undefined, temporary]) {
      const child = Bun.spawnSync({
        cmd: [
          process.execPath,
          "--preload",
          "./test/preload.ts",
          "--eval",
          "console.log(JSON.stringify(process.env.OPENCODE_WORK_DIR ?? null))",
        ],
        cwd: path.join(import.meta.dir, ".."),
        env: {
          ...process.env,
          TEMP: temporary,
          TMP: temporary,
          TMPDIR: temporary,
          OPENCODE_WORK_DIR: path.join(directory.path, "work"),
          [TMP_ENV]: marker,
          [GlobalTemp.SYSTEM_TMP_ENV]: undefined,
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      expect(child.exitCode, child.stderr.toString()).toBe(0)
      expect(child.stdout.toString().trim()).toBe("null")
    }
  })

  test("every split native package runs containment through its actual Bun test entry", async () => {
    await using directory = await tmpdir()
    const packages = path.resolve(import.meta.dir, "../..")
    const fixture = path.join(packages, "util/test/test-temp-entry.test.ts")
    for (const name of ["core", "util", "ai", "server", "cli", "tui", "client"]) {
      const temporary = path.join(directory.path, name)
      await fs.mkdir(temporary)
      const child = Bun.spawnSync({
        cmd: [process.execPath, "--no-env-file", "test", fixture, "--timeout", "30000"],
        cwd: path.join(packages, name),
        env: {
          ...process.env,
          TEMP: temporary,
          TMP: temporary,
          TMPDIR: temporary,
          OPENCODE_TEST_HOME: directory.path,
          CP062_EXPECT_TEMP: path.join(temporary, "opencode-test"),
          CP062_PRIVATE_TEMP: undefined,
          [TMP_ENV]: undefined,
          [GlobalTemp.SYSTEM_TMP_ENV]: undefined,
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      const output = child.stdout.toString() + child.stderr.toString()
      expect(child.exitCode, `${name}\n${output}`).toBe(0)
      expect(output, name).toContain("1 pass")
    }
  }, 30000)
})
