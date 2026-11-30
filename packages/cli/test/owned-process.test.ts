// CP-ocp-115: native Linux pidfd discrimination, not a server or H-case invocation.
import { expect, test } from "bun:test"
import { readBirth, sameBirth, signalLinuxFixture } from "./fixture/owned-process"

test.skipIf(process.platform !== "linux")(
  "Linux pidfd rejects a reused PID or a foreign run before signalling",
  async () => {
    const token = "FixtureOwnedProcess"
    const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", "--eval", "await Bun.sleep(4000)"], {
      env: { PATH: "/usr/bin:/bin", OPENCODE_FIXTURE_RUN: token },
      stdout: "ignore",
      stderr: "ignore",
    })
    try {
      const actual = await readBirth(child.pid)
      if (!actual || actual.parent !== process.pid) throw new Error("Missing birth of the created fixture child")
      // Hold the live PID/parent/command fixed, but present the birth of an earlier incarnation.
      const stale = { ...actual, born: String(BigInt(actual.born) - 1n) }
      expect(await signalLinuxFixture(stale, token, "SIGKILL")).toBe(false)
      expect(await signalLinuxFixture(actual, "FixtureOtherRun", "SIGKILL")).toBe(false)
      expect(sameBirth(actual, await readBirth(child.pid))).toBe(true)
      expect(await signalLinuxFixture(actual, token, "SIGTERM")).toBe(true)
      await child.exited
      expect(child.signalCode).toBe("SIGTERM")
      expect(await readBirth(child.pid)).toBeUndefined()
    } finally {
      // The toy exits on its own if the test fails; no test-runner timeout or PID kill is needed to end it.
      await child.exited
    }
  },
  10_000,
)
