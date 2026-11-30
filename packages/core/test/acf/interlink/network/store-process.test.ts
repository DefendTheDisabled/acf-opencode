// ACF: CP-ocp-114 (real CrossSpawnSpawner/PTY/detached-daemon children cannot retain private lease ownership).
import { expect, test } from "bun:test"
import { join } from "node:path"
import { tmpdir } from "../../../fixture/tmpdir.js"

test.each(["cross", "pty", "daemon"])("the actual %s child cannot inherit the private home lease", async (mode) => {
  await using root = await tmpdir("peer-process-fixture-")
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", join(import.meta.dir, "store-process.worker.ts"), mode, root.path],
    {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, OPENCODE_PTY_BIN: process.env.OPENCODE_TEST_PEER_PTY_BIN },
    },
  )
  const stdout = new Response(child.stdout).text(),
    stderr = new Response(child.stderr).text()
  try {
    const code = await child.exited
    const error = await stderr
    expect({ code, error }).toEqual({ code: 0, error: "" })
    const messages = (await stdout).split(/\r?\n/).filter((line) => line.startsWith("N02_RESULT "))
    expect(messages).toHaveLength(1)
    const result = JSON.parse(messages[0].slice("N02_RESULT ".length))
    expect(result).toMatchObject({ mode, inherited: false, childAliveDuringReacquire: true })
  } finally {
    if (child.exitCode === null) {
      child.kill()
      await child.exited
    }
  }
})

test.skipIf(process.platform !== "linux")(
  "the generic inherited-descriptor mutant is detected while its owned child lives",
  async () => {
    await using root = await tmpdir("peer-inherit-control-")
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", join(import.meta.dir, "store-process.worker.ts"), "inherited", root.path],
      { stdout: "pipe", stderr: "pipe" },
    )
    const stdout = new Response(child.stdout).text(),
      stderr = new Response(child.stderr).text()
    try {
      const code = await child.exited
      expect({ code, error: await stderr }).toEqual({ code: 0, error: "" })
      const messages = (await stdout).split(/\r?\n/).filter((line) => line.startsWith("N02_RESULT "))
      expect(messages).toHaveLength(1)
      expect(JSON.parse(messages[0].slice("N02_RESULT ".length))).toMatchObject({
        inherited: true,
        detected: true,
        releasedAfterChildExit: true,
      })
    } finally {
      if (child.exitCode === null) {
        child.kill()
        await child.exited
      }
    }
  },
)
