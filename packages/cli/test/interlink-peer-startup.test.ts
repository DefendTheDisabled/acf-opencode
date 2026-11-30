// ACF: CP-ocp-114 §2.2-2.2a (N-07). The real managed start, `serve --service` in a child process, on a home the
// stopped-home helper enrolled. A held helper lease with no usable registration ends the start's one window with
// exit 75 and the stable tag, never registering natively across it; free, the start takes and holds the lease while it
// runs. Lease contention and a later bind conflict share that one window. On Windows, where no folder these tests may
// use has a safe parent chain, the start's own vault walk refuses: native start, links off, no lease taken.
// Synthetic IDs only.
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
const command = [process.execPath, "--no-env-file", path.join(import.meta.dir, "../src/index.ts"), "serve", "--service"]

async function home(enroll = true) {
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
    if (enroll)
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
  return { base, home, vault, port, env, registration: path.join(state, "service-local.json") }
}

/** TEST-ONLY: the same managed start, called programmatically with a composition whose N half reports its cuts. */
const carrier = [process.execPath, "--no-env-file", path.join(import.meta.dir, "fixture/interlink-carrier.ts")]

/** An owned child: its exit within a real bound, its stderr read concurrently, and always ended in `finally`. */
function child(env: Record<string, string | undefined>, argv = command) {
  const started = performance.now()
  const process = Bun.spawn(argv, { env, stdout: "ignore", stderr: "pipe" })
  // The exit time, observed from spawn: a late subscriber would read its own time for an early exit.
  const exitedAt = process.exited.then(() => performance.now())
  let seen = ""
  const stderr = (async () => {
    const decoder = new TextDecoder()
    for await (const chunk of process.stderr) seen += decoder.decode(chunk, { stream: true })
    return seen + decoder.decode()
  })()
  return {
    process,
    started,
    /** The stderr read so far, while the child runs. */
    seen: () => seen,
    /** When `marker` first appears on stderr, within `ms`. */
    reached: async (marker: string, ms: number) => {
      const deadline = performance.now() + ms
      while (!seen.includes(marker)) {
        if (performance.now() > deadline) throw new Error(`Timed out waiting for ${JSON.stringify(marker)}`)
        await Bun.sleep(25)
      }
      return performance.now()
    },
    exited: (ms: number) => Promise.race([exitedAt.then((at) => at - started), Bun.sleep(ms).then(() => undefined)]),
    stderr,
    end: async () => {
      process.kill("SIGTERM")
      await process.exited
    },
  }
}

test.if(!windows)(
  "Linux: a held helper lease with no registration ends the window with 75 and the tag, never registering; free, the start holds it",
  async () => {
    const h = await home()
    const release = await holdHomeLease(h.vault, h.home)
    if (release === "busy") throw new Error("Fixture lease unexpectedly busy")
    const refused = child(h.env)
    let released = false
    try {
      // Observed while the helper still holds the lease, not after the child's own cleanup.
      for (const at of [3_000, 9_000]) {
        await Bun.sleep(at === 3_000 ? 3_000 : 6_000)
        expect([at, await Bun.file(h.registration).exists()]).toEqual([at, false])
      }
      const elapsed = await refused.exited(45_000)
      expect(elapsed).toBeGreaterThanOrEqual(15_000)
      const stderr = await refused.stderr
      expect([refused.process.exitCode, stderr]).toEqual([
        75,
        expect.stringContaining("INTERLINK_ENROLLED_START_BUSY: "),
      ])
      expect(stderr).toContain(`an enrollment helper, PID ${process.pid}, started fixture-process`)
      release()
      released = true

      const owner = child(h.env)
      try {
        await waitForRegistration(h.registration)
        // The running start holds the exact home lease.
        expect(await holdHomeLease(h.vault, h.home)).toBe("busy")
        await stop(h.registration)
        expect(await owner.exited(30_000)).toBeDefined()
        // The command line passes no test composition: no N cut reports.
        expect(await owner.stderr).not.toContain("FIXTURE-N-CUT")
      } finally {
        await owner.end()
      }
      const after = await holdHomeLease(h.vault, h.home)
      expect(after).not.toBe("busy")
      if (after !== "busy") after()
    } finally {
      if (!released) release()
      await refused.end()
      await rm(h.base, { recursive: true, force: true })
    }
  },
  120_000,
)

test.if(!windows)(
  "Linux: lease contention and a later bind conflict share one window; native-only, the bind conflict has its own",
  async () => {
    // Every fixture is owned by this cleanup from the moment it exists; it runs newest first.
    const cleanup: (() => unknown)[] = []
    const foreign = (port: number) => {
      const listener = Bun.serve({
        hostname: "127.0.0.1",
        port,
        fetch: () => new Response("not opencode", { status: 404 }),
      })
      cleanup.push(() => listener.stop(true))
    }
    try {
      const enrolled = await home()
      cleanup.push(() => rm(enrolled.base, { recursive: true, force: true }))
      const native = await home(false)
      cleanup.push(() => rm(native.base, { recursive: true, force: true }))
      foreign(native.port)
      const release = await holdHomeLease(enrolled.vault, enrolled.home)
      if (release === "busy") throw new Error("Fixture lease unexpectedly busy")
      let released = false
      cleanup.push(() => released || release())
      // The enrolled start through the test carrier, so its store's existing `vault-resolved` point reports when it
      // has opened the vault, immediately before its lease attempt; the same managed start as the command line's.
      const mixed = child(enrolled.env, carrier)
      cleanup.push(() => mixed.end())
      const plain = child(native.env)
      cleanup.push(() => plain.end())
      const contended = await mixed.reached("FIXTURE-STORE-CUT vault-resolved\n", 60_000)
      // The witness that it met the held lease: no lease report, and its own port stays free with nothing registered
      // for six seconds. A taken lease reports; a fault before contention, or a start that skipped N, binds at once.
      for (const at of [3_000, 6_000]) {
        await Bun.sleep(Math.max(0, at - (performance.now() - contended)))
        expect([at, await Bun.file(enrolled.registration).exists()]).toEqual([at, false])
        expect(mixed.seen()).not.toContain("FIXTURE-N-CUT n.lease.acquired")
      }
      // Still free: the foreign listener binds it (an earlier bind would make this throw), then the lease is released.
      foreign(enrolled.port)
      release()
      released = true
      const [shared, own] = await Promise.all([mixed.exited(60_000), plain.exited(60_000)])
      // One window from the first contention: about 15 s in all from it, not 6 s plus a fresh 15 s.
      const window = mixed.started + shared! - contended
      expect(window).toBeGreaterThanOrEqual(14_500)
      expect(window).toBeLessThan(19_500)
      expect(own).toBeGreaterThanOrEqual(14_500)
      for (const value of [mixed, plain]) {
        expect(value.process.exitCode).not.toBe(75)
        expect(value.process.exitCode).not.toBe(0)
        expect(await value.stderr).toContain("is already in use")
      }
    } finally {
      for (const step of cleanup.reverse())
        await Promise.resolve()
          .then(step)
          .catch(() => {})
    }
  },
  120_000,
)

test.if(!windows)(
  "Linux: a programmatic test composition's N half reaches the managed start at its ingress",
  async () => {
    const h = await home()
    const driven = child(h.env, carrier)
    try {
      await waitForRegistration(h.registration)
      // The bootstrap's cut follows registration: wait for its own report before stopping the child.
      await driven.reached("FIXTURE-N-CUT n.bootstrap.before-registry\n", 30_000)
      await stop(h.registration)
      expect(await driven.exited(30_000)).toBeDefined()
      const stderr = await driven.stderr
      // The start's own cuts, in its order: the lease taken, then the bootstrap's pre-registry point.
      expect(stderr).toContain("FIXTURE-N-CUT n.lease.acquired\n")
      expect(stderr).toContain("FIXTURE-N-CUT n.bootstrap.before-registry\n")
      expect(stderr.indexOf("n.lease.acquired")).toBeLessThan(stderr.indexOf("n.bootstrap.before-registry"))
    } finally {
      await driven.end()
      await rm(h.base, { recursive: true, force: true })
    }
  },
  90_000,
)

test.if(!windows)(
  "Linux N1: started as the ACF launcher starts it, OPENCODE_TEST_HOME cleared and HOME the account's own, the enrolled home holds its lease",
  async () => {
    const h = await home()
    const profile = path.join(h.base, "Fixture-profile")
    await mkdir(profile)
    // The launcher's layout: XDG folders inside the home, OPENCODE_TEST_HOME unset; the account's HOME is elsewhere.
    const owner = child({ ...h.env, OPENCODE_TEST_HOME: undefined, HOME: profile })
    try {
      await waitForRegistration(h.registration)
      expect(await holdHomeLease(h.vault, h.home)).toBe("busy")
      await stop(h.registration)
      expect(await owner.exited(30_000)).toBeDefined()
    } finally {
      await owner.end()
      await rm(h.base, { recursive: true, force: true })
    }
  },
  90_000,
)

test.if(windows)(
  "Windows: the start's real vault walk refuses before the lease: native start, links off, the lease untouched",
  async () => {
    const h = await home()
    const owner = child(h.env)
    try {
      await waitForRegistration(h.registration)
      // The start refused before its lease: a helper can take it while the native service runs.
      const lease = await holdHomeLease(h.vault, h.home)
      expect(lease).not.toBe("busy")
      if (lease !== "busy") lease()
      await stop(h.registration)
      expect(await owner.exited(30_000)).toBeDefined()
      expect(await Bun.file(h.registration).exists()).toBe(false)
    } finally {
      await owner.end()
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
