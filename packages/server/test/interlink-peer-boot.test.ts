// ACF: CP-ocp-114 §2.2 steps 5-7, C-1 (N-T-BOOT-FACT-ORDER, lead decision A14). A real managed `ServerProcess.start`
// with N's handle in its lifecycle: N's fact is fixed after registration and before any construction. Test-only
// call-through probes record each entry into K's `configured` and the routes' construction, and what K was given; they
// replace no behavior. While the bootstrap is paused past a shortened guard wait, the service answers starting and
// nothing is constructed; released, construction begins on the proved fact (active, which then attempts to open, or a
// caught pre-proof fault's unavailable), never on a placeholder. Synthetic IDs only.
import { describe, expect, mock, test } from "bun:test"
import * as serviceModule from "@opencode/core/acf/interlink/service"
import * as routesModule from "../src/routes"

type Seen = { readonly entry: "configured" | "routes"; readonly input?: serviceModule.AcfInterlink.Input }
const seen: Seen[] = []
const realInterlink = { ...serviceModule.AcfInterlink }
const realRoutes = { ...routesModule }
mock.module("@opencode/core/acf/interlink/service", () => ({
  ...serviceModule,
  AcfInterlink: {
    ...realInterlink,
    configured: (input?: serviceModule.AcfInterlink.Input) => {
      seen.push({ entry: "configured", input })
      return realInterlink.configured(input)
    },
  },
}))
mock.module("../src/routes", () => ({
  ...realRoutes,
  createRoutes: (...args: Parameters<typeof routesModule.createRoutes>) => {
    seen.push({ entry: "routes" })
    return realRoutes.createRoutes(...args)
  },
}))

const { mkdir, mkdtemp, rm } = await import("node:fs/promises")
const os = await import("node:os")
const path = await import("node:path")
const { Deferred, Effect, Exit, Fiber, Scope } = await import("effect")
const { HttpServer } = await import("effect/http")
const { InterlinkNetworkBootstrap: Bootstrap } = await import("@opencode/core/acf/interlink/network/bootstrap")
const { actualValidity } = await import("../../core/test/acf/interlink/network/identity.fixtures")
const { holder, storeFixture } = await import("../../core/test/acf/interlink/network/store.fixtures")
const { ServerProcess } = await import("../src/process")
type NTestControls = import("@opencode/core/acf/interlink/network/test").NTestControls
type Lifecycle = import("../src/process").Lifecycle

const run = <A, E>(effect: import("effect").Effect.Effect<A, E>) => Effect.runPromise(effect)
const authorization = { authorization: `Basic ${btoa("opencode:secret")}` }

async function until(condition: () => boolean, ms = 30_000) {
  const deadline = performance.now() + ms
  while (!condition()) {
    if (performance.now() > deadline) throw new Error("Condition not reached")
    await Bun.sleep(25)
  }
}

/** A managed start of the real server process, paused by the caller's controls; its address once it listens. */
async function managed(lifecycle: Omit<Lifecycle, "onListen">) {
  const root = await mkdtemp(path.join(os.tmpdir(), "n07-boot-"))
  await mkdir(path.join(root, "global"), { recursive: true })
  const listened = await run(Deferred.make<string>())
  const scope = await run(Scope.make())
  const fiber = Effect.runFork(
    ServerProcess.start<never, never>(
      {
        hostname: "127.0.0.1",
        port: 0,
        password: "secret",
        app: { version: "test-version" },
        database: { path: path.join(root, "opencode.db") },
        config: { directory: path.join(root, "global"), project: true, claude: false },
        models: { fetch: false },
        fs: { filewatcher: false },
      },
      {
        ...lifecycle,
        onListen: (address) =>
          Deferred.succeed(listened, HttpServer.formatAddress(address)).pipe(Effect.as(Effect.void)),
      },
    ).pipe(Scope.provide(scope)),
  )
  const url = await run(Deferred.await(listened))
  return {
    root,
    url,
    fiber,
    location: () =>
      fetch(new URL(`/api/location?directory=${encodeURIComponent(root)}`, url), { headers: authorization }),
    close: async () => {
      await run(Scope.close(scope, Exit.void))
      await run(Fiber.interrupt(fiber))
      await rm(root, { recursive: true, force: true })
    },
  }
}

/** Home A of a fresh store, leased as a running start leases it, with its N half's controls. */
async function enrolled(controls: NTestControls) {
  const root = await mkdtemp(path.join(os.tmpdir(), "n07-boot-vault-"))
  const f = await storeFixture(root, {}, { validity: actualValidity(), clock: () => Date.now() })
  f.leaseA.release()
  const lease = f.vault.lease(f.pathsA.home, holder("service"))
  if ("type" in lease) throw new Error("Fixture lease unexpectedly busy")
  const prepared = { vault: f.vault, reference: f.referenceA, paths: f.pathsA, controls }
  return {
    f,
    peer: Bootstrap.handle(prepared, lease),
    close: async () => {
      await Bootstrap.release(prepared, lease).catch(() => {})
      await rm(root, { recursive: true, force: true })
    },
  }
}

const configured = () => seen.filter((item) => item.entry === "configured")

describe("C-1: N's fact is fixed after registration and before any construction", () => {
  test("paused past the guard wait: starting, nothing constructed; released: active is constructed and opens", async () => {
    seen.length = 0
    const gate = await run(Deferred.make<void>())
    const binds: number[] = []
    const kernel = { cut: () => Effect.void }
    const home = await enrolled({
      settings: { registrySetupWaitMs: 100 },
      cut: (name) => (name === "n.bootstrap.before-registry" ? Deferred.await(gate) : Effect.void),
      transport: {
        beforeBind: () =>
          Effect.suspend(() => {
            binds.push(performance.now())
            return Effect.fail(new Error("fixture: no listener"))
          }),
      },
    })
    const server = await managed({ peer: home.peer, test: { kernel } })
    try {
      await Bun.sleep(400)
      // Registered (listening) but not ready, with no construction yet: not merely a 503.
      const early = await server.location()
      expect(early.status).toBe(503)
      expect(((await early.json()) as { code?: string }).code).toBe("service_starting")
      expect(seen).toEqual([])
      await run(Deferred.succeed(gate, undefined))
      await run(Fiber.join(server.fiber))
      // Exactly one construction, on the proved fact, K's carrier part passed once.
      expect(seen.map((item) => item.entry)).toEqual(["configured", "routes"])
      const input = configured()[0]!.input!
      expect(input.network?.fact).toMatchObject({ type: "active", own: { serviceID: home.f.a.serviceID } })
      expect(input.test).toBe(kernel)
      expect(typeof input.network?.openDispatch).toBe("function")
      // The active fact actually attempts to open (and its listener fault is links off, native on).
      await until(() => binds.length > 0)
      expect((await server.location()).status).toBe(200)
    } finally {
      await server.close()
      await home.close()
    }
  }, 60_000)

  test("a caught fault before proof is constructed as unavailable, never a placeholder; no open is offered", async () => {
    seen.length = 0
    const gate = await run(Deferred.make<void>())
    const home = await enrolled({
      cut: (name) =>
        name === "n.bootstrap.before-registry"
          ? Deferred.await(gate).pipe(Effect.andThen(Effect.die(new Error("fixture: before proof"))))
          : Effect.void,
    })
    const server = await managed({ peer: home.peer })
    try {
      await Bun.sleep(200)
      expect(seen).toEqual([])
      expect((await server.location()).status).toBe(503)
      await run(Deferred.succeed(gate, undefined))
      await run(Fiber.join(server.fiber))
      const input = configured()[0]!.input!
      expect(input.network?.fact).toMatchObject({ type: "unavailable", failure: { cause: "vault" } })
      expect(Object.keys(input.network!)).toEqual(["fact"])
      expect(input.test).toBeUndefined()
      expect((await server.location()).status).toBe(200)
    } finally {
      await server.close()
      await home.close()
    }
  }, 60_000)

  test("a managed start with no N handle passes K no N input or carrier: the never-enrolled path unchanged", async () => {
    seen.length = 0
    const server = await managed({})
    try {
      await run(Fiber.join(server.fiber))
      expect(seen.map((item) => item.entry)).toEqual(["configured", "routes"])
      expect(configured()[0]!.input).toEqual({ enabled: true, network: undefined, test: undefined })
    } finally {
      await server.close()
    }
  }, 60_000)
})
