// Author: Assistant-Sonnet 2026-11-03T01:07-06:00
// CP-ocp-098: the opt-in no-load marker only borrows Locations that already exist. `boots` counts real bootstraps.
import { expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { LocationWatcher } from "@opencode/core/filesystem/location-watcher"
import { Instance } from "@opencode/core/instance/service"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import type { LayerNode } from "@opencode/util/effect/layer-node"
import { Context, Deferred, Effect, Fiber, Layer } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { createRoutes } from "../src/routes"

const credentials = { authorization: `Basic ${btoa("opencode:secret")}` }
const marked = { ...credentials, "x-opencode-no-load": "1" }
// A marked response handled by a seam acknowledges the marker whatever its status; `echo` is that response header.
const unloaded = { status: 503, body: { state: "unloaded" }, echo: "1" }
const unsupported = { status: 400, body: { state: "unsupported" }, echo: "1" }
const query = (directory: string) => new URLSearchParams({ "location[directory]": directory }).toString()

const start = Effect.fnUntraced(function* (
  options: { gate?: Effect.Effect<void>; replacements?: LayerNode.Replacements } = {},
) {
  const home = yield* tmpdirScoped("opencode-no-load-home-")
  const boots = { count: 0 }
  const context = yield* Layer.build(
    createRoutes(
      {
        password: "secret",
        database: { path: ":memory:" },
        models: { fetch: false },
        fs: { filewatcher: false },
        config: { directory: home.path, project: false },
      },
      () => [],
      [
        // Every Location bootstrap builds LocationWatcher once, so this counts boots rather than response shapes.
        LocationWatcher.node.replace(
          LocationWatcher.node.mapLayer((layer) =>
            layer.pipe(
              Layer.tap(() =>
                Effect.suspend(() => {
                  boots.count += 1
                  return boots.count === 1 && options.gate ? options.gate : Effect.void
                }),
              ),
            ),
          ),
        ),
        ...(options.replacements ?? []),
      ],
    ).pipe(Layer.provide(HttpServer.layerServices)),
  )
  const handler = Context.get(context, HttpRouter.HttpRouter).asHttpEffect().pipe(HttpEffect.toWebHandlerWith(context))
  const request = (route: string, headers: Record<string, string> = {}, method = "GET", body?: unknown) =>
    Effect.promise(async (signal) => {
      const response = await handler(
        new Request(new URL(route, "http://opencode.local").href, {
          method,
          headers: body === undefined ? headers : { ...headers, "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal,
        }),
      )
      const text = await response.text()
      return {
        status: response.status,
        body: text ? (JSON.parse(text) as unknown) : undefined,
        echo: response.headers.get("x-opencode-no-load"),
      }
    })
  const agents = (directory: string, headers: Record<string, string> = credentials) =>
    request(`/api/agent?${query(directory)}`, headers)
  return {
    boots,
    request,
    agents,
    sessions: Context.get(context, Session.Service),
    interlink: Context.get(context, AcfInterlink.Service),
  }
})

it.live(
  "borrows a loaded Location for agents and never boots a cold, sibling, evicted or missing one",
  () =>
    Effect.gen(function* () {
      const t = yield* start()
      const loaded = yield* tmpdirScoped("opencode-no-load-loaded-")
      const cold = yield* tmpdirScoped("opencode-no-load-cold-")
      const sibling = `${loaded.path}-sibling`
      yield* Effect.promise(() => fs.mkdir(sibling))

      // Positive control: an ordinary read boots the Location and the counter sees it.
      expect(t.boots.count).toBe(0)
      const ordinary = yield* t.agents(loaded.path)
      expect(ordinary).toMatchObject({ status: 200, echo: null })
      expect(t.boots.count).toBe(1)

      // The same payload, now acknowledged, for the exact, trailing-separator and dot-segment spellings and the header form.
      for (const directory of [loaded.path, loaded.path + path.sep, `${loaded.path}${path.sep}.`]) {
        expect(yield* t.agents(directory, marked)).toEqual({ ...ordinary, echo: "1" })
      }
      const header = { ...marked, "x-opencode-directory": encodeURIComponent(loaded.path) }
      expect(yield* t.request("/api/agent", header)).toEqual({ ...ordinary, echo: "1" })
      expect(t.boots.count).toBe(1)

      // A cold directory and a confusable sibling that exists on disk answer unloaded without a boot.
      for (const directory of [cold.path, sibling]) expect(yield* t.agents(directory, marked)).toEqual(unloaded)
      expect(t.boots.count).toBe(1)

      // A completed disposal is not reloaded by the next read.
      expect((yield* t.request(`/api/debug/location?${query(loaded.path)}`, credentials, "DELETE")).status).toBe(204)
      expect(yield* t.agents(loaded.path, marked)).toEqual(unloaded)
      expect(t.boots.count).toBe(1)

      // Ordinary reads keep their native error mapping; the marker never looks the directory up.
      const missing = path.join(cold.path, "missing")
      expect(yield* t.agents(missing)).toMatchObject({
        status: 404,
        body: { _tag: "LocationNotFoundError" },
        echo: null,
      })
      const settled = t.boots.count
      expect(yield* t.agents(missing, marked)).toEqual(unloaded)
      expect(t.boots.count).toBe(settled)
    }),
  20_000,
)

it.live(
  "refuses unsupported markers, missing directories and other Location routes before any lookup",
  () =>
    Effect.gen(function* () {
      const t = yield* start()
      const loaded = yield* tmpdirScoped("opencode-no-load-loaded-")
      const cold = yield* tmpdirScoped("opencode-no-load-cold-")
      expect((yield* t.agents(loaded.path)).status).toBe(200)
      const settled = t.boots.count

      // Header presence selects the mode, so another version or an empty value is refused, never served as ordinary.
      for (const value of ["2", ""]) {
        const headers = { ...credentials, "x-opencode-no-load": value }
        expect(yield* t.agents(cold.path, headers)).toEqual(unsupported)
        expect(yield* t.agents(loaded.path, headers)).toEqual(unsupported)
      }
      expect(yield* t.request("/api/agent", marked)).toEqual(unsupported)
      for (const route of ["/api/provider", "/api/agent/build"]) {
        for (const directory of [loaded.path, cold.path]) {
          expect(yield* t.request(`${route}?${query(directory)}`, marked)).toEqual(unsupported)
        }
      }
      expect(t.boots.count).toBe(settled)
    }),
  20_000,
)

it.live("keeps authentication outside the seams; acknowledges only version 1 and only where interpreted", () =>
  Effect.gen(function* () {
    const t = yield* start()
    const cold = yield* tmpdirScoped("opencode-no-load-cold-")
    // The safe info probe is unchanged: version 1 is acknowledged, any other value or none stays silent.
    const ordinary = yield* t.request("/api/info", credentials)
    expect(ordinary).toMatchObject({ status: 200, echo: null })
    expect(yield* t.request("/api/info", marked)).toEqual({ ...ordinary, echo: "1" })
    for (const value of ["2", ""]) {
      expect(yield* t.request("/api/info", { ...credentials, "x-opencode-no-load": value })).toEqual(ordinary)
    }
    // Authorization runs outside every seam, so a 401 never interprets the marker and carries no acknowledgment.
    const refused: Array<Record<string, string>> = [
      { "x-opencode-no-load": "1" },
      { authorization: `Basic ${btoa("opencode:wrong")}`, "x-opencode-no-load": "1" },
    ]
    for (const headers of refused) {
      expect(yield* t.request("/api/info", headers)).toMatchObject({ status: 401, echo: null })
      expect(yield* t.agents(cold.path, headers)).toMatchObject({ status: 401, echo: null })
    }
    // Route families that never interpret the marker stay unacknowledged, writes included.
    expect(yield* t.request("/api/session/active", marked)).toMatchObject({ status: 200, echo: null })
    const write = yield* t.request("/api/session", marked, "POST", { location: { directory: cold.path } })
    expect(write).toMatchObject({ status: 200, echo: null })
    expect(t.boots.count).toBe(0)
  }),
)

it.live(
  "waits for a boot another request already started and never starts one",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const t = yield* start({
        gate: Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
      })
      const directory = yield* tmpdirScoped("opencode-no-load-booting-")
      const first = yield* t.agents(directory.path).pipe(Effect.forkScoped)
      yield* Deferred.await(entered)
      const borrowed = yield* t.agents(directory.path, marked).pipe(Effect.forkScoped)
      yield* Effect.sleep("250 millis")
      expect(borrowed.pollUnsafe()).toBeUndefined()
      yield* Deferred.succeed(release, undefined)
      const ordinary = yield* Fiber.join(first)
      expect(ordinary).toMatchObject({ status: 200, echo: null })
      expect(yield* Fiber.join(borrowed)).toEqual({ ...ordinary, echo: "1" })
      expect(t.boots.count).toBe(1)
    }),
  20_000,
)

it.live(
  "skips the optional context enrichment on session reads only when marked",
  () =>
    Effect.gen(function* () {
      const calls = { live: 0, provide: 0 }
      // The stock selector with counters: `live` and `provide` are the two Location touches of the enrichment.
      const counting = Instance.node.replace(
        makeGlobalNode({
          service: Instance.Service,
          deps: [LocationServiceMap.node],
          layer: Layer.effect(
            Instance.Service,
            Effect.gen(function* () {
              const locations = yield* LocationServiceMap.Service
              return Instance.Service.of({
                provide: (session) => {
                  calls.provide += 1
                  return Effect.provide(locations.get(session.location))
                },
                live: (session) =>
                  Effect.sync(() => (calls.live += 1)).pipe(
                    Effect.andThen(locations.has(session.location)),
                  ),
              })
            }),
          ),
        }),
      )
      const t = yield* start({ replacements: [counting] })
      const directory = yield* tmpdirScoped("opencode-no-load-session-")
      // Boot the Location so `live` is true: the unmarked read must then reach `provide` as before.
      expect((yield* t.agents(directory.path)).status).toBe(200)
      const created = yield* t.request("/api/session", credentials, "POST", { location: { directory: directory.path } })
      const id = (created.body as { data: { id: string } }).data.id
      const before = { ...calls }

      const read = yield* t.request(`/api/session/${id}`, marked)
      expect(read).toMatchObject({ status: 200, echo: "1" })
      expect(calls).toEqual(before)

      expect(yield* t.request(`/api/session/${id}`, credentials)).toEqual({ ...read, echo: null })
      expect(calls).toEqual({ live: before.live + 1, provide: before.provide + 1 })

      const after = { ...calls }
      expect(yield* t.request(`/api/session/${id}`, { ...credentials, "x-opencode-no-load": "2" })).toEqual(unsupported)
      // The native 404 is acknowledged only when the read was marked.
      const missing = `/api/session/${Session.ID.create()}`
      const notFound = { status: 404, body: { _tag: "SessionNotFoundError" } }
      expect(yield* t.request(missing, marked)).toMatchObject({ ...notFound, echo: "1" })
      expect(yield* t.request(missing, credentials)).toMatchObject({ ...notFound, echo: null })
      expect(calls).toEqual(after)
    }),
  20_000,
)

it.live(
  "probes Interlink Location liveness without loading a cold Location",
  () =>
    Effect.gen(function* () {
      // Exercise the enabled production reader independently of the route's counting Instance binding.
      const t = yield* start({
        replacements: [AcfInterlink.node.replace(AcfInterlink.configured({ enabled: true }))],
      })
      const directory = yield* tmpdirScoped("opencode-no-load-interlink-loaded-")
      const cold = yield* tmpdirScoped("opencode-no-load-interlink-cold-")
      expect((yield* t.agents(directory.path)).status).toBe(200)
      const session = yield* t.sessions.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(directory.path) }),
      })
      const booted = t.boots.count
      const live = (directory: string) =>
        t.interlink.live({
          ...session,
          location: Location.Ref.make({ ...session.location, directory: AbsolutePath.make(directory) }),
        })
      for (const spelling of [directory.path, directory.path + path.sep, `${directory.path}${path.sep}.`]) {
        expect(yield* live(spelling)).toBe(true)
      }
      expect(yield* live(cold.path)).toBe(false)
      expect(t.boots.count).toBe(booted)
    }),
  20_000,
)
