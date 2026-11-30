import { expect } from "bun:test"
import path from "node:path"
import fs from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { Effect, Layer, PlatformError } from "effect"
import { ContextInventory } from "@opencode/core/acf/context/inventory"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Config } from "@opencode/core/config"
import { ConfigPluginSource } from "@opencode/core/config/plugin/source"
import { Credential } from "@opencode/core/credential"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { WellKnown } from "@opencode/core/wellknown"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { emptyCredentialNode, emptyWellknownNode } from "../fixture/config-nodes"
import { location } from "../fixture/location"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)

function configured(root: string, overrides: readonly ReturnType<typeof FSUtil.node.replace>[] = []) {
  return AppNodeBuilder.build(ConfigPluginSource.node, [
    Config.node.replace(Config.configured({ global: false, system: false })),
    Location.node.replace(Layer.succeed(Location.Service, location({ directory: AbsolutePath.make(root) }))),
    Global.node.replace(Global.layerWith({ config: path.join(root, "global"), home: root })),
    Credential.node.replace(emptyCredentialNode),
    WellKnown.node.replace(emptyWellknownNode),
    Watcher.node.replace(Watcher.testLayer),
    ...overrides,
  ])
}

for (const scenario of [
  { name: "removed entry", text: "{}", complete: true },
  { name: "unrelated experimental edit", text: '{"experimental":{"filesystem_watch":true}}', complete: true },
  { name: "half-saved document", text: '{"plugins":[', complete: false },
  { name: "invalid document root", text: "null", complete: false },
  { name: "malformed native item", text: '{"plugins":[{"package":12}]}', complete: false },
  { name: "malformed legacy item", text: '{"plugin":[["icm",12]]}', complete: false },
  { name: "malformed plugin list", text: '{"plugins":{"package":"icm"}}', complete: false },
]) {
  it.live(`request-list health distinguishes ${scenario.name}`, () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      yield* Effect.promise(() => Bun.write(path.join(directory.path, ".opencode/opencode.json"), scenario.text))
      yield* Effect.gen(function* () {
        const source = yield* ConfigPluginSource.Service
        const operations = yield* source.operations()
        const inventory = source.contextInventory!(operations)
        expect(inventory.complete).toBe(scenario.complete)
        expect([...inventory.requested]).toEqual([])
        if (!scenario.complete) expect(inventory.reason).toBeString()
      }).pipe(Effect.provide(configured(directory.path)))
    }),
  )
}

it.live("requests retain packages, normalized file URLs and relative paths before exclusions", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const root = path.join(directory.path, ".opencode")
    const empty = path.join(root, "empty-output")
    const tui = path.join(root, "tui-only")
    const missing = path.join(root, "missing")
    const file = path.join(root, "legacy.ts")
    yield* Effect.promise(async () => {
      await fs.mkdir(empty, { recursive: true })
      await Bun.write(path.join(tui, "tui.ts"), "export default {}")
      await Bun.write(file, "export default {}")
      await Bun.write(
        path.join(root, "opencode.json"),
        JSON.stringify({
          plugins: [
            "icm@^3.1",
            "@acf/other@next",
            "./empty-output/../empty-output",
            pathToFileURL(tui).href,
            missing,
            file,
          ],
        }),
      )
    })
    yield* Effect.gen(function* () {
      const source = yield* ConfigPluginSource.Service
      const operations = yield* source.operations()
      const inventory = source.contextInventory!(operations)
      expect(inventory.complete).toBe(true)
      expect([...inventory.requested]).toEqual([
        "icm",
        "@acf/other",
        ...[empty, tui, missing, file].map((target) => ContextInventory.source(target)!),
      ])
      expect(operations.some((operation) => operation.target === empty)).toBe(false)
      expect(operations.some((operation) => operation.target === tui)).toBe(false)
      expect(operations.some((operation) => operation.target === file)).toBe(false)
      expect(operations.some((operation) => operation.target === missing)).toBe(true)
      expect(source.contextInventory!([]).complete).toBe(false)
    }).pipe(Effect.provide(configured(directory.path)))
  }),
)

it.live("an empty plugin target is incomplete without changing the stock scan result", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    yield* Effect.promise(() => Bun.write(path.join(directory.path, ".opencode/opencode.json"), '{"plugins":[""]}'))
    yield* Effect.gen(function* () {
      const source = yield* ConfigPluginSource.Service
      const operations = yield* source.operations()
      expect(operations).toEqual([{ type: "add", target: "", options: {} }])
      expect(source.contextInventory!(operations).complete).toBe(false)
    }).pipe(Effect.provide(configured(directory.path)))
  }),
)

it.live("discovered folder deletion is absence, but unreadable plugin folders are incomplete", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const file = path.join(directory.path, ".opencode/plugins/owner.ts")
    yield* Effect.promise(() => Bun.write(file, "export default {}"))
    yield* Effect.gen(function* () {
      const source = yield* ConfigPluginSource.Service
      const before = yield* source.operations()
      const first = source.contextInventory!(before)
      expect(first.complete).toBe(true)
      expect(first.requested.has(ContextInventory.source(file)!)).toBe(true)
      yield* Effect.promise(() => fs.unlink(file))
      const after = source.contextInventory!(yield* source.operations())
      expect(after.complete).toBe(true)
      expect(after.requested.has(ContextInventory.source(file)!)).toBe(false)
      expect(first.requested.has(ContextInventory.source(file)!)).toBe(true)
    }).pipe(Effect.provide(configured(directory.path)))
    const denied = FSUtil.node.mapLayer((layer) =>
      Layer.effect(
        FSUtil.Service,
        Effect.gen(function* () {
          const filesystem = yield* FSUtil.Service
          return FSUtil.Service.of({
            ...filesystem,
            // ACF: v2.4.3 reads directories through the platform file system, whose failures are `PlatformError`s.
            readDirectoryEntries: (target) =>
              target === path.dirname(file)
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "readDirectoryEntries",
                      pathOrDescriptor: target,
                    }),
                  )
                : filesystem.readDirectoryEntries(target),
          })
        }),
      ).pipe(Layer.provide(layer)),
    )
    yield* Effect.gen(function* () {
      const source = yield* ConfigPluginSource.Service
      const inventory = source.contextInventory!(yield* source.operations())
      expect(inventory.complete).toBe(false)
      expect(inventory.reason).toContain("directory could not be read")
    }).pipe(Effect.provide(configured(directory.path, [FSUtil.node.replace(denied)])))
  }),
)

it.live("denied config reads cannot be silently certified by the safe reader", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const file = path.join(directory.path, ".opencode/opencode.json")
    yield* Effect.promise(() => Bun.write(file, "{}"))
    const denied = FSUtil.node.mapLayer((layer) =>
      Layer.effect(
        FSUtil.Service,
        Effect.gen(function* () {
          const filesystem = yield* FSUtil.Service
          return FSUtil.Service.of({
            ...filesystem,
            readFileString: (target, options) =>
              target === file
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "readFileString",
                      pathOrDescriptor: file,
                    }),
                  )
                : filesystem.readFileString(target, options),
          })
        }),
      ).pipe(Layer.provide(layer)),
    )
    yield* Effect.gen(function* () {
      const source = yield* ConfigPluginSource.Service
      const inventory = source.contextInventory!(yield* source.operations())
      expect(inventory.complete).toBe(false)
      expect(inventory.reason).toContain("document could not be read")
    }).pipe(Effect.provide(configured(directory.path, [FSUtil.node.replace(denied)])))
  }),
)

it.live("a configuration root hidden by safe directory discovery is not removal evidence", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const root = path.join(directory.path, ".opencode")
    yield* Effect.promise(() => Bun.write(path.join(root, "opencode.json"), '{"plugins":["icm"]}'))
    const denied = FSUtil.node.mapLayer((layer) =>
      Layer.effect(
        FSUtil.Service,
        Effect.gen(function* () {
          const filesystem = yield* FSUtil.Service
          return FSUtil.Service.of({
            ...filesystem,
            isDir: (target) => (target === root ? Effect.succeed(false) : filesystem.isDir(target)),
            stat: (target) =>
              target === root
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "stat",
                      pathOrDescriptor: root,
                    }),
                  )
                : filesystem.stat(target),
          })
        }),
      ).pipe(Layer.provide(layer)),
    )
    yield* Effect.gen(function* () {
      const source = yield* ConfigPluginSource.Service
      const inventory = source.contextInventory!(yield* source.operations())
      expect(inventory.complete).toBe(false)
      expect(inventory.reason).toContain("Configuration directory could not be read")
      expect(inventory.requested.has("icm")).toBe(false)
    }).pipe(Effect.provide(configured(directory.path, [FSUtil.node.replace(denied)])))
  }),
)

it.live("a discovered symlink whose target cannot be read is not a deleted plugin folder", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const root = path.join(directory.path, ".opencode")
    const target = path.join(root, "plugins", "owner")
    yield* Effect.promise(() => fs.mkdir(root))
    const denied = FSUtil.node.mapLayer((layer) =>
      Layer.effect(
        FSUtil.Service,
        Effect.gen(function* () {
          const filesystem = yield* FSUtil.Service
          return FSUtil.Service.of({
            ...filesystem,
            readDirectoryEntries: (file) =>
              file === path.dirname(target)
                ? Effect.succeed([{ name: "owner", type: "SymbolicLink" as const }])
                : filesystem.readDirectoryEntries(file),
            stat: (file) =>
              file === target
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "stat",
                      pathOrDescriptor: target,
                    }),
                  )
                : filesystem.stat(file),
          })
        }),
      ).pipe(Layer.provide(layer)),
    )
    yield* Effect.gen(function* () {
      const source = yield* ConfigPluginSource.Service
      const inventory = source.contextInventory!(yield* source.operations())
      expect(inventory.complete).toBe(false)
      expect(inventory.reason).toContain("Plugin source directory could not be read")
    }).pipe(Effect.provide(configured(directory.path, [FSUtil.node.replace(denied)])))
  }),
)
