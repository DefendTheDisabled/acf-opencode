// ACF: CP-ocp-114 §2.2 steps 5-7, C-1 (N-T-BOOT-FACT-ORDER, lead decision A14). A real managed `ServerProcess.start`
// with N's handle in its lifecycle: N's fact is fixed after registration and before any construction. Test-only
// call-through probes record each entry into K's `configured` and the routes' construction, what K was given, and the
// graph's own Location map, whose first Location's tool registry gives the catalog; they replace no behavior. While the bootstrap is paused past a shortened guard wait, the service answers starting and
// nothing is constructed; released, construction begins on the proved fact (active, which then attempts to open, or a
// caught pre-proof fault's unavailable), never on a placeholder. Synthetic IDs only.
import { describe, expect, mock, test } from "bun:test"
import { type Context, Effect as E, Layer } from "effect"
import * as serviceModule from "@opencode/core/acf/interlink/service"
import { LocationServiceMap } from "@opencode/core/location-service-map"
// Imported before the routes, so the routes' handler set is built from the call-through below.
import * as handlerModule from "../src/handlers/interlink"

type Seen =
  | { readonly entry: "configured"; readonly input?: serviceModule.AcfInterlink.Input }
  | { readonly entry: "routes" }
  /** K's service actually built by the Layer, with the schema decision every Location's tools then read. */
  | { readonly entry: "constructed"; readonly remoteSchema: boolean }
const seen: Seen[] = []
/** The managed graph's own Location map, read by a handler as it is constructed; nothing else is changed. */
const constructedLocations: Context.Service.Shape<typeof LocationServiceMap.Service>[] = []
mock.module("../src/handlers/interlink", () => ({
  ...handlerModule,
  InterlinkHandler: Layer.merge(
    handlerModule.InterlinkHandler,
    Layer.effectDiscard(E.map(LocationServiceMap.Service, (locations) => void constructedLocations.push(locations))),
  ),
}))
const routesModule = await import("../src/routes")
const realInterlink = { ...serviceModule.AcfInterlink }
const realRoutes = { ...routesModule }
mock.module("@opencode/core/acf/interlink/service", () => ({
  ...serviceModule,
  AcfInterlink: {
    ...realInterlink,
    configured: (input?: serviceModule.AcfInterlink.Input) => {
      seen.push({ entry: "configured", input })
      return realInterlink.configured(input).mapLayer((layer) =>
        Layer.effect(
          realInterlink.Service,
          E.gen(function* () {
            const service = yield* realInterlink.Service
            seen.push({ entry: "constructed", remoteSchema: service.remoteSchema })
            return service
          }),
        ).pipe(Layer.provide(layer)),
      )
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

const { mkdir, mkdtemp, rm, writeFile } = await import("node:fs/promises")
const os = await import("node:os")
const path = await import("node:path")
const { Deferred, Effect, Exit, Fiber, Scope } = await import("effect")
const { HttpServer } = await import("effect/http")
const { InterlinkNetworkBootstrap: Bootstrap } = await import("@opencode/core/acf/interlink/network/bootstrap")
const { actualValidity } = await import("../../core/test/acf/interlink/network/identity.fixtures")
const { holder, storeFixture } = await import("../../core/test/acf/interlink/network/store.fixtures")
const { ServerProcess } = await import("../src/process")
const { AcfInterlinkPlugin } = await import("@opencode/core/acf/interlink/plugin")
const { Location } = await import("@opencode/core/location")
const { Plugin } = await import("@opencode/core/plugin")
const { AbsolutePath } = await import("@opencode/core/schema")
const { Tool } = await import("@opencode/core/tool")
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
  // The Location's own switch (CP-ocp-103 2.1): its sessions get the Interlink tools the managed service offers.
  await writeFile(path.join(root, "opencode.json"), JSON.stringify({ interlink: { enabled: true } }))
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

/**
 * The selected Location's first tool catalog, from the managed graph's own Location map and tool registry: the input
 * schema the Interlink tool was registered with. Undefined when no Location map has been constructed.
 */
async function firstInput(directory: string) {
  const locations = constructedLocations.at(-1)
  if (locations === undefined) return undefined
  const ref = LocationServiceMap.canonical(Location.Ref.make({ directory: AbsolutePath.make(directory) }))
  return await run(
    Effect.gen(function* () {
      yield* Plugin.Service.use((plugins) => plugins.awaitActivation)
      const registry = yield* Tool.Service
      return (yield* registry.list()).find((entry) => entry.id === "interlink")?.input
    }).pipe(Effect.provide(locations.get(ref)), Effect.scoped),
  )
}

/**
 * After construction, the handler's call-through has seen the graph's Location map. It has not only when another file
 * in this process imported the routes before this file installed it: run this file in its own process (alone, or with
 * `bun test --isolate`), so its catalog checks are never read from a map they cannot see.
 */
function located() {
  if (constructedLocations.length === 0)
    throw new Error("the routes were imported before this file's call-through: run it in its own process (--isolate)")
}

const configured = () => seen.flatMap((item) => (item.entry === "configured" ? [item.input] : []))
const constructed = () => seen.flatMap((item) => (item.entry === "constructed" ? [item.remoteSchema] : []))

/** A pause at the async pre-registry cut that says when it is entered; `fail` turns its release into a fault. */
async function pause(fail = false) {
  const entered = await run(Deferred.make<void>())
  const gate = await run(Deferred.make<void>())
  const cut: NonNullable<NTestControls["cut"]> = (name) =>
    name !== "n.bootstrap.before-registry"
      ? Effect.void
      : Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(gate)),
          Effect.andThen(fail ? Effect.die(new Error("fixture: before proof")) : Effect.void),
        )
  return {
    cut,
    // Entered, then held past the shortened guard wait: a whole-bootstrap deadline would have ended it by now.
    held: async () => {
      await run(Deferred.await(entered))
      await Bun.sleep(400)
    },
    release: () => run(Deferred.succeed(gate, undefined)),
  }
}

describe("C-1: N's fact is fixed after registration and before any construction", () => {
  test("paused past the guard wait: starting, nothing constructed; released: active is constructed and opens", async () => {
    seen.length = 0
    constructedLocations.length = 0
    const paused = await pause()
    const binds: number[] = []
    const kernelCuts: string[] = []
    const kernel = { cut: (name: string) => Effect.sync(() => void kernelCuts.push(name)) }
    const home = await enrolled({
      settings: { registrySetupWaitMs: 100 },
      cut: paused.cut,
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
      await paused.held()
      // Registered (listening) but not ready, and nothing constructed: no factory entered, no K service built.
      const early = await server.location()
      expect(early.status).toBe(503)
      expect(((await early.json()) as { code?: string }).code).toBe("service_starting")
      expect(seen).toEqual([])
      // No Location map, so no Location and no tool catalog, exists yet.
      expect(await firstInput(server.root)).toBeUndefined()
      await paused.release()
      await run(Fiber.join(server.fiber))
      // Exactly one construction, on the proved fact; the schema every Location's tools read is the present one.
      expect(seen.map((item) => item.entry)).toEqual(["configured", "routes", "constructed"])
      expect(constructed()).toEqual([true])
      located()
      // The selected Location's first tool catalog has the remote input.
      expect(await firstInput(server.root)).toBe(AcfInterlinkPlugin.RemoteInput)
      const input = configured()[0]!
      expect(input.network?.fact).toMatchObject({ type: "active", own: { serviceID: home.f.a.serviceID } })
      // ACF: CP-ocp-113 E2 S3. The proved active fact arrives with N's whole surface, every member present at run time.
      const members = [
        "attemptDeadline",
        "deliver",
        "dispatchState",
        "fact",
        "labels",
        "openDispatch",
        "ownServiceID",
        "query",
        "registerHandlers",
        "resolve",
        "subscribe",
        "validity",
      ]
      expect(Object.keys(input.network!).sort()).toEqual(members)
      expect(members.filter((member) => (input.network as Record<string, unknown>)[member] === undefined)).toEqual([])
      // K's carrier part, passed once, reaches K's own cuts.
      expect(input.test).toBe(kernel)
      await until(() => kernelCuts.length > 0)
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
    constructedLocations.length = 0
    const paused = await pause(true)
    const home = await enrolled({ cut: paused.cut })
    const server = await managed({ peer: home.peer })
    try {
      await paused.held()
      expect(seen).toEqual([])
      expect(await firstInput(server.root)).toBeUndefined()
      expect((await server.location()).status).toBe(503)
      await paused.release()
      await run(Fiber.join(server.fiber))
      expect(seen.map((item) => item.entry)).toEqual(["configured", "routes", "constructed"])
      expect(constructed()).toEqual([true])
      located()
      expect(await firstInput(server.root)).toBe(AcfInterlinkPlugin.RemoteInput)
      const input = configured()[0]!
      expect(input.network?.fact).toMatchObject({ type: "unavailable", failure: { cause: "vault" } })
      expect(Object.keys(input.network!)).toEqual(["fact"])
      expect(input.test).toBeUndefined()
      expect((await server.location()).status).toBe(200)
    } finally {
      await server.close()
      await home.close()
    }
  }, 60_000)

  test("a managed start with no N handle passes K no N input or carrier: the never-enrolled schema unchanged", async () => {
    seen.length = 0
    constructedLocations.length = 0
    const server = await managed({})
    try {
      await run(Fiber.join(server.fiber))
      expect(seen.map((item) => item.entry)).toEqual(["configured", "routes", "constructed"])
      expect(configured()[0]).toEqual({ enabled: true, network: undefined, test: undefined })
      expect(constructed()).toEqual([false])
      located()
      expect(await firstInput(server.root)).toBe(AcfInterlinkPlugin.Input)
    } finally {
      await server.close()
    }
  }, 60_000)
})
