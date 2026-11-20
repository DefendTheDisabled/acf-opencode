// ACF: CP-ocp-114 (owned child fixtures; no live service roots, credentials or process discovery).
import { Effect, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { mkdir, readdir } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { InterlinkNetworkStore } from "../../../../src/acf/interlink/network/store.js"
import { makeDaemonTransport } from "../../../../src/persistent-pty/daemon.js"
import { resolveBinary } from "../../../../src/persistent-pty/binary.bun.js"
import { spawn } from "../../../../src/pty/pty.bun.js"

const mode = process.argv[2],
  root = process.argv[3]
if (!root || !isAbsolute(root)) throw new Error("The worker requires its explicit owned fixture root")
const home = join(root, "home")
await mkdir(home)
const vault = await InterlinkNetworkStore.open(join(root, "vault"), { create: true })
const holder = { kind: "service" as const, pid: process.pid, birth: "Fixture", executable: process.execPath }
const lease = vault.lease(home, holder)
if ("type" in lease) throw new Error("Unexpected initial lease contention")
const idle = 'process.stdout.write("FIXTURE_READY\\n");setInterval(()=>{},60000)'

const proveReleased = (childPID: number) => {
  process.kill(childPID, 0) // The owned child must still exist when its parent's lease is released.
  lease.release()
  const next = vault.lease(home, holder)
  if ("type" in next) throw new Error("A live child retained its parent's private home lease")
  next.release()
  process.kill(childPID, 0)
  return { mode, childPID, childAliveDuringReacquire: true, inherited: false }
}

try {
  if (mode === "cross") {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const child = yield* ChildProcess.make(process.execPath, ["--no-env-file", "-e", idle], {
          cwd: home,
          extendEnv: true,
        })
        const first = yield* Stream.runHead(child.stdout)
        if (first._tag !== "Some" || !new TextDecoder().decode(first.value).includes("FIXTURE_READY"))
          return yield* Effect.die(new Error("The actual CrossSpawnSpawner child did not become ready"))
        if (!(yield* child.isRunning)) return yield* Effect.die(new Error("The child exited before the lease probe"))
        return proveReleased(child.pid)
      }).pipe(Effect.provide(LayerNode.compile(CrossSpawnSpawner.node)), Effect.scoped),
    )
    console.log(`N02_RESULT ${JSON.stringify(result)}`)
  } else if (mode === "pty") {
    const child = spawn(process.execPath, ["--no-env-file", "-e", idle], {
      cwd: home,
      name: "xterm-256color",
      cols: 80,
      rows: 24,
      env: Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
      ),
    })
    const ready = Promise.withResolvers<void>(),
      exit = Promise.withResolvers<void>()
    const data = child.onData((text) => {
      if (text.includes("FIXTURE_READY")) ready.resolve()
    })
    const ended = child.onExit(() => {
      ready.reject(new Error("The actual PTY child exited before readiness"))
      exit.resolve()
    })
    try {
      await ready.promise
      console.log(`N02_RESULT ${JSON.stringify(proveReleased(child.pid))}`)
    } finally {
      child.kill()
      await exit.promise
      data.dispose()
      ended.dispose()
    }
  } else if (mode === "daemon") {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const daemon = yield* makeDaemonTransport(join(root, "pty-runtime"), "fixture", () =>
          resolveBinary(join(root, "bin")),
        )
        try {
          const response = yield* daemon.request({ op: "ping" }, true)
          if (response.type !== "pong")
            return yield* Effect.die(new Error("The actual persistent PTY daemon did not answer"))
          return proveReleased(response.pid)
        } finally {
          yield* daemon.shutdown
        }
      }).pipe(Effect.scoped),
    )
    console.log(`N02_RESULT ${JSON.stringify(result)}`)
  } else if (mode === "inherited") {
    if (process.platform !== "linux") throw new Error("The Linux generic descriptor control requires Linux")
    const { dlopen } = await import("bun:ffi")
    const native = dlopen("libc.so.6", {
      open: { args: ["ptr", "i32", "u32"], returns: "i32" },
      flock: { args: ["i32", "i32"], returns: "i32" },
      close: { args: ["i32"], returns: "i32" },
    })
    const locks = (await readdir(join(vault.path, "leases"))).filter((name) => name.endsWith(".lock"))
    if (locks.length !== 1) throw new Error("The generic control did not identify its sole fixture lease")
    lease.release()
    const fd = native.symbols.open(Buffer.from(`${join(vault.path, "leases", locks[0])}\0`), 2, 0)
    if (fd < 0 || native.symbols.flock(fd, 2 | 4) !== 0)
      throw new Error("The generic inherited-descriptor control could not acquire its lock")
    let parentOpen = true
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", "-e", 'process.stderr.write("FIXTURE_READY\\n");setInterval(()=>{},60000)'],
      { stdin: "ignore", stdout: fd, stderr: "pipe", cwd: home },
    )
    try {
      const reader = child.stderr.getReader()
      const first = await reader.read()
      reader.releaseLock()
      if (first.done || !new TextDecoder().decode(first.value).includes("FIXTURE_READY"))
        throw new Error("The generic inherited child was not ready")
      native.symbols.close(fd)
      parentOpen = false
      const held = vault.lease(home, holder)
      if (!("type" in held)) {
        held.release()
        throw new Error("The inherited-descriptor mutant was not detected")
      }
      child.kill()
      await child.exited
      const after = vault.lease(home, holder)
      if ("type" in after) throw new Error("The generic mutant's owned child did not release its inherited descriptor")
      after.release()
      console.log(
        `N02_RESULT ${JSON.stringify({ mode, inherited: true, detected: true, releasedAfterChildExit: true })}`,
      )
    } finally {
      if (parentOpen) native.symbols.close(fd)
      if (child.exitCode === null) {
        child.kill()
        await child.exited
      }
      native.close()
    }
  } else throw new Error("Unknown private-store worker mode")
} finally {
  vault.close()
}
