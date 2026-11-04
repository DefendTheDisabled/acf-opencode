import { expect, spyOn, test } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { ContextInventory } from "@opencode/core/acf/context/inventory"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { PluginTestLayer } from "./fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(PluginTestLayer)
const proof = (requested: readonly string[] = []): ContextInventory.Requests => ({
  complete: true,
  requested: new Set(requested),
})

test.each([
  ["icm", "icm"],
  ["icm@3.0.0", "icm"],
  ["icm@^3", "icm"],
  ["icm@next", "icm"],
  ["@acf/icm", "@acf/icm"],
  ["@acf/icm@~3.1", "@acf/icm"],
  ["@acf/icm@latest", "@acf/icm"],
])("stable source identity for %s", (target, expected) => {
  expect(ContextInventory.source(target)).toBe(expected)
  expect(ContextInventory.source({ type: "package", target })).toBe(expected)
})

test("unrecognized Git source revisions stay unknown rather than proving a failed upgrade was an uninstall", () => {
  for (const target of [
    "git+https://example.invalid/acf/icm.git#v3",
    "git+https://example.invalid/acf/icm.git#v4",
    "github:acf/icm#main",
  ]) {
    expect(ContextInventory.source(target)).toBeUndefined()
    expect(ContextInventory.source({ type: "package", target })).toBeUndefined()
  }
})

test("local source identity normalizes file URLs, dot segments and trailing separators", () => {
  const target = path.resolve("fixture owner")
  expect(ContextInventory.source(path.join(target, "nested", "..") + path.sep)).toBe(ContextInventory.source(target))
  expect(ContextInventory.source(pathToFileURL(target).href)).toBe(ContextInventory.source(target))
  expect(ContextInventory.source({ type: "local", path: target })).toBe(ContextInventory.source(target))
  expect(ContextInventory.source({ type: "builtin" })).toBeUndefined()
  expect(ContextInventory.source(undefined)).toBeUndefined()
})

test("snapshot copies every set and exposes no mutable Set, including the forEach argument", () => {
  const requested = new Set(["icm"])
  const loaded = new Set(["owner"])
  const disabled = new Set(["disabled"])
  const snapshot = ContextInventory.snapshot({ complete: true, requested, loaded, disabled })
  requested.clear()
  loaded.clear()
  disabled.clear()
  expect([...snapshot.requested]).toEqual(["icm"])
  expect([...snapshot.loaded]).toEqual(["owner"])
  expect([...snapshot.disabled!]).toEqual(["disabled"])
  expect("add" in snapshot.requested).toBe(false)
  expect("add" in snapshot.disabled!).toBe(false)
  expect("delete" in snapshot.disabled!).toBe(false)
  expect(Object.isFrozen(snapshot)).toBe(true)
  snapshot.requested.forEach((value, key, set) => {
    expect(value).toBe("icm")
    expect(key).toBe(value)
    expect(set).toBe(snapshot.requested)
  })
  snapshot.disabled!.forEach((value, key, set) => {
    expect(value).toBe("disabled")
    expect(key).toBe(value)
    expect(set).toBe(snapshot.disabled!)
  })
  expect([...snapshot.requested.union(new Set(["other"]))]).toEqual(["icm", "other"])
})

it.effect("initial, held, uncertified and failed activation observations never certify removal", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const initial = plugins.contextInventory!()
    expect(initial.complete).toBe(false)
    yield* plugins.activate([], [], proof())
    const settled = plugins.contextInventory!()
    expect(settled.complete).toBe(true)
    expect(settled).not.toBe(initial)
    yield* plugins.activate([], [], { ...proof(), complete: false, reason: "Invalid configuration" })
    expect(plugins.contextInventory!().complete).toBe(false)
    expect(plugins.contextInventory!().reason).toBe("Invalid configuration")
    yield* plugins.activate([], [], proof())
    const release = yield* plugins.hold()
    const held = plugins.contextInventory!()
    expect(held.complete).toBe(false)
    expect(held).not.toBe(settled)
    yield* plugins.activate([], [], proof())
    expect(plugins.contextInventory!().complete).toBe(false)
    yield* release
    const final = plugins.contextInventory!()
    expect(final.complete).toBe(true)
    expect(final).not.toBe(held)
    yield* plugins.activate([])
    expect(plugins.contextInventory!().complete).toBe(false)
    yield* plugins.activate([], [], proof())
    const duplicate = { id: "duplicate", revision: "1", effect: () => Effect.void }
    expect(Exit.isFailure(yield* plugins.activate([duplicate, duplicate], [], proof()).pipe(Effect.exit))).toBe(true)
    expect(plugins.contextInventory!().complete).toBe(false)
    expect(final.complete).toBe(true) // Later invalidation cannot mutate an already-captured snapshot.
  }),
)

it.effect("loaded IDs include inactive and failed setups, while unrelated failures do not poison final evidence", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    yield* plugins.activate(
      [
        { id: "inactive", revision: "1", effect: () => Effect.void },
        { id: "failed", revision: "1", effect: () => Effect.die("setup failed") },
      ],
      [],
      proof(["unrelated"]),
    )
    const observed = plugins.contextInventory!()
    expect(observed.complete).toBe(true)
    expect(observed.loaded.has("inactive")).toBe(true)
    expect(observed.loaded.has("failed")).toBe(true)
    expect(observed.loaded.has("removed-owner")).toBe(false)
    expect(observed.requested.has("removed-owner-source")).toBe(false)
    expect(observed.reason).toBeUndefined()
  }),
)

it.effect("an in-flight activation stays incomplete until its last setup finishes", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const entered = yield* Deferred.make<void>()
    const finish = yield* Deferred.make<void>()
    const activation = yield* plugins
      .activate(
        [
          {
            id: "late",
            revision: "1",
            effect: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(finish))),
          },
        ],
        [],
        proof(["icm"]),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }))
    yield* Deferred.await(entered)
    expect(plugins.contextInventory!().complete).toBe(false)
    yield* Deferred.succeed(finish, undefined)
    yield* Fiber.join(activation)
    expect(plugins.contextInventory!().complete).toBe(true)
    expect(plugins.contextInventory!().requested.has("icm")).toBe(true)
  }),
)

it.effect("provenance comes from the activated generation, including fallback, before the slot is inserted", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const observed: (string | undefined)[] = []
    const listed: boolean[] = []
    const activation = PluginHost.activation
    const spy = spyOn(PluginHost, "activation").mockImplementation((host, input, scope) => {
      observed.push(input.contextSource)
      return activation(host, input, scope)
    })
    yield* Effect.gen(function* () {
      const original: Plugin.Generation = {
        id: "owner",
        revision: "1",
        source: { type: "package", target: "old-owner@3.0" },
        effect: () =>
          plugins.list().pipe(Effect.map((items) => void listed.push(items.some((item) => item.id === "owner")))),
      }
      yield* plugins.activate([original], [], proof(["old-owner"]))
      yield* plugins.activate(
        [
          {
            ...original,
            revision: "2",
            source: { type: "package", target: "new-owner@3.1" },
            effect: () => Effect.die("failed replacement"),
          },
        ],
        [],
        proof(["new-owner"]),
      )
      expect(observed).toEqual(["old-owner", "new-owner", "old-owner"])
      expect(listed[0]).toBe(false)
      expect((yield* plugins.list())[0]?.source).toEqual({ type: "package", target: "new-owner@3.1" })
      expect(plugins.contextInventory!().loaded.has("owner")).toBe(true)
    }).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())))
  }),
)
