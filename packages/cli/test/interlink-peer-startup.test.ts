// ACF: CP-ocp-114 §2.2-2.2a (N-07). The real managed start, `serve --service` in a child process, on a home the
// stopped-home helper enrolled. A held helper lease with no usable registration ends the start's one window with
// exit 75 and the stable tag, never a native start across it; free, the start takes and holds the lease while it
// runs. On Windows, where no folder these tests may use has a safe parent chain, the start's own vault walk refuses:
// native start, links off, no lease taken. Synthetic IDs only.
import { NodeFileSystem } from "@effect/platform-node"
import { Service } from "@opencode/client/effect/service"
import { expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
// The helper's own test wrapper of its store (the labelled Windows walk stub, used only for the enrollment here)
// and its lease holder; the CLI imports no Core module itself.
import { holdHomeLease, peerStore } from "../../server/test/fixture/interlink-peer-store"
import { transpilerCache } from "./fixture/environment"

const windows = process.platform === "win32"
const { run } = await import("../script/interlink-peer")
const command = [process.execPath, path.join(import.meta.dir, "../src/index.ts"), "serve", "--service"]

async function enrolledHome() {
  const base = await mkdtemp(path.join(await realpath(os.tmpdir()), "Fixture-peer-start-"))
  const home = path.join(base, "home")
  const data = path.join(home, "data", "opencode")
  const state = path.join(home, "state", "opencode")
  const config = path.join(home, "config", "opencode")
  for (const folder of [data, state, config]) await mkdir(folder, { recursive: true })
  const port = await availablePort()
  await writeFile(path.join(config, "service-local.json"), JSON.stringify({ port }))
  const vault = path.join(base, "Fixture-vault")
  // TEST-ONLY STUB on Windows, for this in-process enrollment alone; the child's start walks for real.
  peerStore.stubWalk = true
  try {
    await run([
      "enroll",
      ...["--home-root", home, "--data-root", data, "--state-root", state, "--config-root", config],
      ...["--database", path.join(home, "opencode.db"), "--vault", vault, "--channel", "local"],
    ])
  } finally {
    peerStore.stubWalk = false
  }
  const env = {
    ...process.env,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: transpilerCache,
    HOME: home,
    OPENCODE_CONFIG_DIR: undefined,
    OPENCODE_DB: path.join(home, "opencode.db"),
    OPENCODE_TEST_HOME: home,
    XDG_CACHE_HOME: path.join(home, "cache"),
    XDG_CONFIG_HOME: path.join(home, "config"),
    XDG_DATA_HOME: path.join(home, "data"),
    XDG_STATE_HOME: path.join(home, "state"),
  }
  return { base, home, vault, env, registration: path.join(state, "service-local.json") }
}

test.if(!windows)(
  "Linux: a held helper lease with no registration ends the window with 75 and the tag; free, the start holds it",
  async () => {
    const h = await enrolledHome()
    try {
      const release = await holdHomeLease(h.vault, h.home)
      if (release === "busy") throw new Error("Fixture lease unexpectedly busy")
      const started = performance.now()
      const refused = Bun.spawn(command, { env: h.env, stdout: "ignore", stderr: "pipe" })
      const exited = await Promise.race([refused.exited.then(() => true), Bun.sleep(45_000).then(() => false)])
      const stderr = await new Response(refused.stderr).text()
      release()
      expect(exited).toBe(true)
      expect([refused.exitCode, stderr]).toEqual([75, expect.stringContaining("INTERLINK_ENROLLED_START_BUSY: ")])
      expect(stderr).toContain(`an enrollment helper, PID ${process.pid}, started fixture-process`)
      expect(performance.now() - started).toBeGreaterThanOrEqual(15_000)
      // Never registered natively across the held lease.
      expect(await Bun.file(h.registration).exists()).toBe(false)

      const owner = Bun.spawn(command, { env: h.env, stdout: "ignore", stderr: "pipe" })
      try {
        await waitForRegistration(h.registration)
        // The running start holds the exact home lease.
        expect(await holdHomeLease(h.vault, h.home)).toBe("busy")
        await stop(h.registration)
        await owner.exited
        const after = await holdHomeLease(h.vault, h.home)
        expect(after).not.toBe("busy")
        if (after !== "busy") after()
      } finally {
        owner.kill("SIGTERM")
        await owner.exited
      }
    } finally {
      await rm(h.base, { recursive: true, force: true })
    }
  },
  90_000,
)

test.if(windows)(
  "Windows: the start's real vault walk refuses before the lease: native start, links off, the lease untouched",
  async () => {
    const h = await enrolledHome()
    const owner = Bun.spawn(command, { env: h.env, stdout: "ignore", stderr: "pipe" })
    try {
      await waitForRegistration(h.registration)
      // The start refused before its lease: a helper can take it while the native service runs.
      const lease = await holdHomeLease(h.vault, h.home)
      expect(lease).not.toBe("busy")
      if (lease !== "busy") lease()
      await stop(h.registration)
      await owner.exited
      expect(await Bun.file(h.registration).exists()).toBe(false)
    } finally {
      owner.kill("SIGTERM")
      await owner.exited
      await rm(h.base, { recursive: true, force: true })
    }
  },
  90_000,
)

async function waitForRegistration(file: string) {
  for (let attempt = 0; attempt < 600; attempt++) {
    const value = await Bun.file(file)
      .json()
      .catch(() => undefined)
    if (value !== undefined) return await Schema.decodeUnknownPromise(Service.Info)(value)
    await Bun.sleep(50)
  }
  throw new Error("Timed out waiting for service registration")
}

const stop = (file: string) => Effect.runPromise(Service.stop({ file }).pipe(Effect.provide(NodeFileSystem.layer)))

async function availablePort() {
  const server = Bun.serve({ port: 0, fetch: () => new Response() })
  const port = server.port
  await server.stop(true)
  if (port === undefined) throw new Error("Server did not bind a port")
  return port
}
