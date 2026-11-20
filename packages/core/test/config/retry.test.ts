import { describe, expect, test } from "bun:test"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigNormalize } from "@opencode/core/config/normalize"
import { ConfigRetryPlugin } from "@opencode/core/config/plugin/retry"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { SessionRetrySettings } from "@opencode/core/session/retry-settings"
import { Document, Event, Info } from "@opencode/schema/config"
import { ConfigRetry } from "@opencode/schema/config/retry"
import { AbsolutePath } from "@opencode/schema/schema"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Node } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Schema } from "effect"
import { testEffect } from "../lib/effect"
import { host } from "../plugin/host"

const config = Config.testLayer()
const it = testEffect(Layer.merge(config, AppNodeBuilder.build(LayerNode.group([SessionRetrySettings.node, Bus.node]))))
const document = (retry: ConfigRetry.Info) => new Document({ type: "document", info: new Info({ retry }) })

describe("retry configuration (T-12)", () => {
  test("decodes, omits undefined and survives normalization", () => {
    for (const give_up_after of [1, 10_800_000, false] as const) {
      const normalized = ConfigNormalize.normalize({ retry: { persistent: true, give_up_after } })
      expect(normalized.type).toBe("normalized")
      if (normalized.type !== "normalized") return
      expect(normalized.diagnostics).toEqual([])
      expect(Schema.decodeUnknownSync(Info)(normalized.encoded).retry).toEqual(
        new ConfigRetry.Info({ persistent: true, give_up_after }),
      )
    }
    expect(Schema.encodeSync(Info)(new Info({ retry: new ConfigRetry.Info({ persistent: undefined }) }))).toEqual({
      retry: {},
    })
  })

  for (const retry of [{ persistent: "yes" }, { give_up_after: 0 }, { give_up_after: -1 }, { give_up_after: 0.1 }])
    test(`invalid ${JSON.stringify(retry)} diagnoses without enabling retries`, () => {
      const normalized = ConfigNormalize.normalize({ retry })
      expect(normalized.type).toBe("normalized")
      if (normalized.type !== "normalized") return
      expect(normalized.diagnostics.length).toBeGreaterThan(0)
      expect(normalized.encoded.retry).toBeUndefined()
    })

  it.effect("config plugin merges documents, observes reloads and releases its transform", () =>
    Effect.gen(function* () {
      const config = yield* Config.Test
      const settings = yield* SessionRetrySettings.Service
      const bus = yield* Bus.Service
      yield* config.setEntries([
        document(new ConfigRetry.Info({ persistent: true, give_up_after: 100 })),
        document(new ConfigRetry.Info({ give_up_after: false })),
      ])
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* ConfigRetryPlugin.Plugin.effect(host({ event: { subscribe: () => bus.subscribe(Event.Updated) } }))
          expect(settings.get()).toEqual({ persistent: true, giveUpAfter: false })
          yield* config.setEntries([document(new ConfigRetry.Info({ persistent: false, give_up_after: 500 }))])
          yield* bus.publish(Event.Updated, {})
          for (let i = 0; i < 100 && settings.get().persistent; i++) yield* Effect.yieldNow
          expect(settings.get()).toEqual({ persistent: false, giveUpAfter: 500 })
        }),
      )
      // ACF: CP-ocp-117. Releasing the transform restores the default: persistent retry on.
      expect(settings.get()).toEqual({ persistent: true, giveUpAfter: 10_800_000 })
    }),
  )

  it.effect("two Location layer graphs in the same process have independent state", () =>
    Effect.gen(function* () {
      // Instance.layer uses this exact compile boundary (instance.ts:149–162): global nodes share
      // the enclosing cache, while each Location gets a fresh local graph. Plain AppNodeBuilder
      // builds intentionally share their memo map and would not model two production Locations.
      const context = (directory: string) =>
        Layer.build(
          LayerNode.compile(SessionRetrySettings.node, {
            shared: Node.tags.values.global,
            replacements: [Location.node.replace(Location.boundNode({ directory: AbsolutePath.make(directory) }))],
          }),
        )
      const one = Context.get(yield* context("/retry-one"), SessionRetrySettings.Service)
      const two = Context.get(yield* context("/retry-two"), SessionRetrySettings.Service)
      yield* one.transform((editor) => editor.configure({ persistent: false, giveUpAfter: false }))
      expect(one.get()).toEqual({ persistent: false, giveUpAfter: false })
      expect(two.get()).toEqual({ persistent: true, giveUpAfter: 10_800_000 })
    }),
  )
})
