import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { GlobalTemp } from "@opencode/util/global-temp"
import { tmpdir } from "./fixture/tmpdir"
import { sweepStale, testTmpRoot } from "./tmp-root"

describe("CP062 test temp containment", () => {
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

  test("direct-test preload contains temp while a runner-supplied home keeps its private temp", async () => {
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
          OPENCODE_TEST_HOME: runner ? directory.path : undefined,
          [GlobalTemp.SYSTEM_TMP_ENV]: undefined,
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      expect(child.exitCode, child.stderr.toString()).toBe(0)
      expect(child.stdout.toString().trim()).toBe(runner ? temporary : path.join(temporary, "opencode-test"))
    }
  })
})
