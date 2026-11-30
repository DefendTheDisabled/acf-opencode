// ACF (v2.4.3 merge review B1): `opencode run` resolves its server with `autostart: false` (upstream #61564), which ACF
// does not honor: a private server neither binds the service's address nor registers, so a second command, or a
// service starting meanwhile, cannot see it. A run starts or reuses the managed background service, as before the
// merge, and concurrent starts for the same configured address converge on one listener. Here the service a run starts
// is a stand-in that keeps the managed start's check (its one port, then its registration) and records each start; the
// private server's start is recorded instead of run. Only `--standalone` starts a private server. These cases pin one
// listener at one address; they do not test a database lock, which the managed start does not provide.
import { NodeFileSystem } from "@effect/platform-node"
import { Global } from "@opencode/util/global"
import { afterAll, expect, mock, test } from "bun:test"
import { Effect, Exit, FileSystem, Scope } from "effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const starts: string[] = []
mock.module("../src/services/standalone", () => ({
  start: () =>
    Effect.sync(() => {
      starts.push("private")
      return {
        url: "http://127.0.0.1:1/",
        auth: { type: "basic" as const, username: "opencode", password: "private" },
        pid: 0,
        exited: Effect.never,
      }
    }),
}))
// The command a client runs to start the service (`opencode serve --service`) runs the current home's stand-in.
const current = { script: "" }
mock.module("../src/util/process", () => ({ selfCommand: () => [process.execPath, current.script] }))
const { ServerConnection } = await import("../src/services/server-connection")
const { ServiceConfig } = await import("../src/services/service-config")
const { OPENCODE_VERSION } = await import("../src/version")

// A live process that registered and then stopped listening: starting, stopping or wedged. Nothing may signal it.
const owner = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1 << 30)"], { stdout: "ignore" })
const spawned: number[] = []
afterAll(() => {
  owner.kill()
  for (const pid of spawned) signal(pid)
})

function signal(pid: number) {
  try {
    process.kill(pid)
  } catch {}
}

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function freePort() {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) })
  const port = probe.port
  await probe.stop(true)
  if (port === undefined) throw new Error("expected a TCP port")
  return port
}

// The stand-in for `opencode serve --service`: it records its start, binds the service's one port, and registers by
// temp file and rename. One that cannot bind waits for the winner's registration and exits cleanly, as
// server-process.ts does for an incumbent, so the client backs off instead of reporting a failure.
const standIn = (port: number, registration: string, record: string) => `
const fs = require("node:fs")
fs.appendFileSync(${JSON.stringify(record)}, process.pid + "\\n")
const info = () => Response.json({ version: ${JSON.stringify(OPENCODE_VERSION)}, pid: process.pid, urls: [] })
let server
try {
  server = Bun.serve({ hostname: "127.0.0.1", port: ${port}, fetch: info })
} catch {}
if (server) {
  const temp = ${JSON.stringify(registration)} + "." + process.pid + ".tmp"
  fs.writeFileSync(temp, JSON.stringify({ id: String(process.pid), version: ${JSON.stringify(OPENCODE_VERSION)}, url: server.url.toString(), pid: process.pid }))
  fs.renameSync(temp, ${JSON.stringify(registration)})
  setInterval(() => {}, 1 << 30)
} else {
  const deadline = Date.now() + 10_000
  setInterval(() => {
    try {
      if (JSON.parse(fs.readFileSync(${JSON.stringify(registration)}, "utf8")).pid !== process.pid) process.exit(0)
    } catch {}
    if (Date.now() > deadline) process.exit(1)
  }, 25)
}
`

type Answer = (request: Request) => Response | Promise<Response>
const info = (pid: number, status = 200) => Response.json({ version: OPENCODE_VERSION, pid, urls: [] }, { status })

/** A home whose registration says what `register` writes, with an HTTP owner answering `answer`. */
async function home(answer?: Answer, register?: (url: string) => string | undefined) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-run-resolution-"))
  const server = answer === undefined ? undefined : Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer })
  const url = server?.url.toString() ?? `http://127.0.0.1:${await freePort()}/`
  const registration = path.join(root, "state", ServiceConfig.filename())
  const record = path.join(root, "starts.txt")
  current.script = path.join(root, "service.js")
  await fs.writeFile(current.script, standIn(await freePort(), registration, record))
  const text = register === undefined ? JSON.stringify({ version: OPENCODE_VERSION, url, pid: owner.pid }) : register(url)
  await fs.mkdir(path.dirname(registration), { recursive: true })
  if (text !== undefined) await fs.writeFile(registration, text)
  const layer = Global.layerWith({
    config: path.join(root, "config"),
    state: path.join(root, "state"),
    log: path.join(root, "log"),
  })
  const provide = <A, E>(effect: Effect.Effect<A, E, Global.Service | FileSystem.FileSystem | Scope.Scope>) =>
    effect.pipe(Effect.provide(layer), Effect.provide(NodeFileSystem.layer), Effect.scoped)
  const run = (args: Parameters<typeof ServerConnection.resolve>[0] = { autostart: false }) =>
    Effect.runPromise(provide(ServerConnection.resolve(args)))
  return {
    url,
    registration,
    run,
    /** The PIDs of the stand-in services started so far. */
    async started() {
      const text = await fs.readFile(record, "utf8").catch(() => "")
      const pids = text.split("\n").filter(Boolean).map(Number)
      spawned.push(...pids)
      return pids
    },
    async registered() {
      return JSON.parse(await fs.readFile(registration, "utf8")) as { readonly url: string; readonly pid: number }
    },
    /** Resolves for `ms`, then interrupts it; returns whether it was still waiting. */
    async pending(ms: number) {
      const controller = new AbortController()
      let state: "waiting" | "resolved" | "failed" = "waiting"
      const done = Effect.runPromiseExit(provide(ServerConnection.resolve({ autostart: false })), {
        signal: controller.signal,
      }).then((exit) => {
        if (state === "waiting") state = Exit.isSuccess(exit) ? "resolved" : "failed"
      })
      await Bun.sleep(ms)
      const seen = state
      state = "failed"
      controller.abort()
      await done
      return seen
    },
    async [Symbol.asyncDispose]() {
      for (const pid of await this.started()) signal(pid)
      await server?.stop(true)
      await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    },
  }
}

test("run reuses a healthy background service: nothing is started beside it", async () => {
  starts.length = 0
  await using h = await home(() => info(owner.pid))
  const resolved = await h.run()
  expect(resolved.endpoint.url).toBe(h.url)
  expect(resolved.service).toBeDefined()
  expect(resolved.standalone).toBeUndefined()
  expect(starts).toEqual([])
  expect(await h.started()).toEqual([])
})

test("two runs at once with nothing registered converge on one listener at the configured address", async () => {
  starts.length = 0
  await using h = await home(undefined, () => undefined)
  const [first, second] = await Promise.all([h.run(), h.run()])
  const registered = await h.registered()
  expect(first.endpoint.url).toBe(registered.url)
  expect(second.endpoint.url).toBe(registered.url)
  expect(first.standalone).toBeUndefined()
  expect(second.standalone).toBeUndefined()
  expect(starts).toEqual([])
  // Each run may start one; only the one holding the port serves and is registered, and the other has gone.
  const pids = await h.started()
  expect(pids).toContain(registered.pid)
  expect(alive(registered.pid)).toBe(true)
  for (let attempt = 0; attempt < 100 && pids.some((pid) => pid !== registered.pid && alive(pid)); attempt++)
    await Bun.sleep(50)
  expect(pids.filter((pid) => alive(pid))).toEqual([registered.pid])
})

for (const [name, pid] of [
  ["whose registered PID is still running", () => owner.pid],
  ["whose registered PID has exited", () => 2_147_483_646],
] as const)
  test(
    `run never starts a private server for a service ${name} but not listening`,
    async () => {
      starts.length = 0
      await using h = await home(undefined, (url) => JSON.stringify({ version: OPENCODE_VERSION, url, pid: pid() }))
      const began = Date.now()
      const resolved = await h.run()
      expect(starts).toEqual([])
      expect(resolved.standalone).toBeUndefined()
      // As before the merge: the registration gets one spawn delay (5 s) to answer, then the background service is
      // started, and that start is what registers.
      expect(Date.now() - began).toBeGreaterThanOrEqual(4_500)
      const registered = await h.registered()
      expect(resolved.endpoint.url).toBe(registered.url)
      expect(await h.started()).toContain(registered.pid)
      expect(owner.exitCode).toBe(null)
    },
    20_000,
  )

test("only --standalone starts a private server", async () => {
  starts.length = 0
  await using h = await home(undefined, () => undefined)
  const resolved = await h.run({ standalone: true })
  expect(resolved.standalone).toBe(true)
  expect(starts).toEqual(["private"])
  expect(await h.started()).toEqual([])
})

// Past the default 2 s probe timeout, so a fallback after one failed probe would have started by now.
const observed = 3_500

for (const [name, answer, register] of [
  ["silent", () => new Promise<Response>(() => {}), undefined],
  ["starting", () => info(owner.pid, 503), undefined],
  ["answering as another process", () => info(owner.pid + 1), undefined],
  ["registered unreadably", () => info(owner.pid), () => "{ not a registration"],
  [
    "registered with an address that is not a URL",
    () => info(owner.pid),
    () => JSON.stringify({ version: OPENCODE_VERSION, url: "not a URL", pid: owner.pid }),
  ],
] as const)
  test(`run waits for a background service that is ${name}, starting nothing and signalling nothing`, async () => {
    starts.length = 0
    await using h = await home(answer, register)
    const before = await fs.readFile(h.registration, "utf8")
    expect(await h.pending(observed)).toBe("waiting")
    expect(starts).toEqual([])
    expect(await h.started()).toEqual([])
    expect(owner.exitCode).toBe(null)
    expect(await fs.readFile(h.registration, "utf8")).toBe(before)
  })
