// ACF CP-ocp-104 B2 (2.2): `Config.update` patches only the keys a patch carries. Omitted is unchanged, `null`
// removes, an empty patch writes nothing and requests no reload; the writer keeps its file choice and JSONC edits.
import path from "path"
import fs from "fs/promises"
import { describe, expect, test } from "bun:test"
import { Duration, Effect, Fiber, Layer, Option, Schema, Stream } from "effect"
import { Config } from "@opencode/core/config"
import { Event, Patch } from "@opencode/schema/config"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Credential } from "@opencode/core/credential"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Bus } from "@opencode/core/bus"
import { Global } from "@opencode/util/global"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { WellKnown } from "@opencode/core/wellknown"
import { emptyCredentialNode, emptyWellknownNode } from "../fixture/config-nodes"
import { location } from "../fixture/location"
import { tmpdir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)

function testLayer(directory: string, global: string) {
  const locationLayer = Layer.succeed(
    Location.Service,
    Location.Service.of(
      location({ directory: AbsolutePath.make(directory) }, { projectDirectory: AbsolutePath.make(directory) }),
    ),
  )
  return AppNodeBuilder.build(LayerNode.group([Config.node, Bus.node]), [
    Config.node.replace(Config.configured({ system: false })),
    Location.node.replace(locationLayer),
    Global.node.replace(Global.layerWith({ config: global, home: path.join(global, "home") })),
    Credential.node.replace(emptyCredentialNode),
    WellKnown.node.replace(emptyWellknownNode),
    Watcher.node.replace(Watcher.testLayer),
  ])
}

// A comment before a key leaves with that key when it is removed (jsonc-parser's edit, as upstream's `shell: null`);
// this one belongs to a key no patch touches.
const ORIGINAL = `{
  "shell": "/bin/zsh",
  "username": "Old",
  // the user's own comment
  "theme": "dark"
}
`

/** Run `body` with a global document holding `initial`, then return the document's text afterwards. */
const withDocument = <A>(
  initial: string | undefined,
  body: (config: Config.Interface, file: string) => Effect.Effect<A, unknown, Bus.Service>,
) =>
  Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
    Effect.flatMap((tmp) =>
      Effect.gen(function* () {
        const global = path.join(tmp.path, "global")
        const project = path.join(tmp.path, "project")
        const file = path.join(global, "opencode.jsonc")
        yield* Effect.promise(async () => {
          await fs.mkdir(global, { recursive: true })
          await fs.mkdir(project, { recursive: true })
          if (initial !== undefined) await fs.writeFile(file, initial)
        })
        const result = yield* Effect.gen(function* () {
          const config = yield* Config.Service
          return yield* body(config, file)
        }).pipe(Effect.provide(testLayer(project, global)))
        const text = yield* Effect.promise(() => fs.readFile(file, "utf8").catch(() => undefined))
        return { result, text }
      }),
    ),
  )

/** Whether a `config.updated` follows within the reload debounce and its margin. */
const reloaded = (config: Config.Interface, patch: Patch) =>
  Effect.scoped(
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const changed = yield* bus.subscribe(Event.Updated).pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      yield* Effect.sleep("10 millis")
      yield* config.update!(patch)
      const outcome = yield* Fiber.join(changed).pipe(Effect.timeoutOption(Duration.millis(600)))
      return Option.isSome(outcome)
    }),
  )

describe("Config.update partial patch (CP-ocp-104 2.2)", () => {
  it.live("a username-only patch keeps shell, comments and unrelated keys byte for byte", () =>
    withDocument(ORIGINAL, (config) => reloaded(config, { username: "Sean" })).pipe(
      Effect.map(({ result, text }) => {
        expect(result).toBe(true)
        expect(text).toBe(ORIGINAL.replace('"username": "Old"', '"username": "Sean"'))
      }),
    ),
  )

  it.live("a shell-only patch keeps username; shell: null removes shell", () =>
    withDocument(ORIGINAL, (config, file) =>
      Effect.gen(function* () {
        yield* config.update!({ shell: "/bin/bash" })
        const first = yield* Effect.promise(() => fs.readFile(file, "utf8"))
        yield* config.update!({ shell: null })
        return first
      }),
    ).pipe(
      Effect.map(({ result, text }) => {
        expect(result).toBe(ORIGINAL.replace('"shell": "/bin/zsh"', '"shell": "/bin/bash"'))
        expect(text).toContain('"username": "Old"')
        expect(text).toContain("// the user's own comment")
        expect(text).toContain('"theme": "dark"')
        expect(text).not.toContain('"shell"')
      }),
    ),
  )

  it.live("both keys at once; username: null removes it; a missing document is created", () =>
    withDocument(undefined, (config) =>
      Effect.gen(function* () {
        yield* config.update!({ shell: "/bin/fish", username: "Sean" })
        yield* config.update!({ username: null })
      }),
    ).pipe(
      Effect.map(({ text }) => {
        expect(JSON.parse(text!)).toEqual({ shell: "/bin/fish" })
      }),
    ),
  )

  it.live("an empty patch writes nothing and requests no reload", () =>
    withDocument(ORIGINAL, (config, file) =>
      Effect.gen(function* () {
        const before = (yield* Effect.promise(() => fs.stat(file))).mtimeMs
        const reload = yield* reloaded(config, {})
        const after = (yield* Effect.promise(() => fs.stat(file))).mtimeMs
        return { reload, same: before === after }
      }),
    ).pipe(
      Effect.map(({ result, text }) => {
        expect(result).toEqual({ reload: false, same: true })
        expect(text).toBe(ORIGINAL)
      }),
    ),
  )
})

describe("Config.Patch decoding (the route's payload)", () => {
  const decode = Schema.decodeUnknownSync(Patch)
  test("the web caller's { shell } and omitted keys decode as before", () => {
    expect(decode({ shell: "/bin/zsh" })).toEqual({ shell: "/bin/zsh" })
    expect(decode({ shell: null })).toEqual({ shell: null })
    expect(decode({})).toEqual({})
  })
  test("a username is trimmed; an empty or whitespace-only one is rejected", () => {
    expect(decode({ username: "  Sean " })).toEqual({ username: "Sean" })
    expect(decode({ username: null })).toEqual({ username: null })
    expect(() => decode({ username: "" })).toThrow()
    expect(() => decode({ username: "   " })).toThrow()
  })
})
