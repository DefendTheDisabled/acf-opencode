import { describe, expect } from "bun:test"
import { Document, Info } from "@opencode/schema/config"
import { Effect, Schema } from "effect"
import { Config } from "@opencode/core/config"
import { ConfigProviderPlugin } from "@opencode/core/config/plugin/provider"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Provider } from "@opencode/core/provider"
import { SessionNotice } from "@opencode/core/session/notice"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

// CP-ocp-075 T-1: notice policy through the real configuration plugin, a plugin's model transform and ModelResolver.
const it = testEffect(PluginTestLayer)
const decode = Schema.decodeUnknownSync(Info)

type Choice = "allow" | "refuse"
const PACKAGE = "@opencode/ai/providers/anthropic"
const credentials = { apiKey: "fixture", baseURL: "https://api.anthropic.test/v1/" }
const user = (requestOnly?: Choice) => (requestOnly ? { notices: { requestOnly } } : {})
const from = (source: "user" | "plugin" | "default", requestOnly: Choice) => ({ requestOnly, source })
const config = (providers: Record<string, unknown>) =>
  Config.testLayer([new Document({ type: "document", info: decode({ providers }) })])

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Expected value")
  return value
}

const rows: ReadonlyArray<{
  readonly id: string
  readonly provider?: Choice
  readonly model?: Choice
  readonly plugin?: Choice
  readonly policy: ReturnType<typeof from>
}> = [
  { id: "nothing", policy: from("default", "refuse") },
  { id: "user model allow", model: "allow", policy: from("user", "allow") },
  { id: "user model refuse", model: "refuse", policy: from("user", "refuse") },
  { id: "user provider refuse", provider: "refuse", policy: from("user", "refuse") },
  { id: "plugin refuse", plugin: "refuse", policy: from("plugin", "refuse") },
  { id: "plugin allow", plugin: "allow", policy: from("default", "refuse") },
  // Reversed explicit values: the user's value wins whichever way it points.
  { id: "allow beats plugin refuse", provider: "allow", plugin: "refuse", policy: from("user", "allow") },
  { id: "refuse beats plugin allow", provider: "refuse", plugin: "allow", policy: from("user", "refuse") },
  // A model's own value overrides the provider-wide one, both ways.
  { id: "model allow over provider refuse", provider: "refuse", model: "allow", policy: from("user", "allow") },
  { id: "model refuse over provider allow", provider: "allow", model: "refuse", policy: from("user", "refuse") },
]

// An external plugin's transform registers before configuration's, which is last in the real order (plugin/internal.ts
// `post`), and transforms apply in registration order (state.ts): registering first reproduces that order.
const install = Effect.fn(function* (
  providers: Record<string, unknown>,
  defaults: ReadonlyArray<{ readonly provider: string; readonly model: string; readonly value: Choice }> = [],
) {
  const plugin = yield* Plugin.Service
  const host = yield* PluginHost.make(plugin, "test")
  yield* host.model.transform((editor) =>
    defaults.forEach((item) =>
      editor.update(item.provider, item.model, (model) => {
        model.notices = { ...model.notices, default: item.value }
      }),
    ),
  )
  yield* ConfigProviderPlugin.Plugin.effect(host).pipe(Effect.provide(config(providers)))
})

const served = Effect.fn(function* (provider: string, model: string, variant?: string) {
  const info = required(
    yield* Model.Service.use((models) => models.get(Provider.ID.make(provider), Model.ID.make(model))),
  )
  const resolved = yield* ModelResolver.Service.use((resolver) =>
    resolver.resolveModel(info, variant === undefined ? undefined : Model.VariantID.make(variant)),
  ).pipe(Effect.provide(ModelResolver.layer))
  return { info, notices: resolved.notices, policy: SessionNotice.policy(resolved) }
})

describe("CP-ocp-075 notice policy through configuration, model transforms and ModelResolver", () => {
  for (const row of rows) {
    it.effect(`notice policy: ${row.id}`, () =>
      Effect.gen(function* () {
        yield* install(
          {
            p: {
              package: PACKAGE,
              settings: { ...credentials, ...user(row.provider) },
              models: { m: { settings: user(row.model) } },
            },
          },
          row.plugin ? [{ provider: "p", model: "m", value: row.plugin }] : [],
        )
        const result = yield* served("p", "m")
        const explicit = row.policy.source === "user" ? row.policy.requestOnly : undefined
        expect(result.policy).toEqual(row.policy)
        // The user's value and the plugin's default arrive apart, and a default never lands in `settings`.
        expect(result.notices).toEqual({ requestOnly: explicit, default: row.plugin })
        expect(result.info.settings?.notices?.requestOnly).toBe(explicit)
      }),
    )
  }

  it.effect("a selected variant overrides the model's and the plugin's values only while it is selected", () =>
    Effect.gen(function* () {
      const variant = (id: string, requestOnly: Choice) => ({ id, settings: user(requestOnly) })
      yield* install(
        {
          p: {
            package: PACKAGE,
            settings: credentials,
            models: {
              soft: { variants: [variant("lax", "allow")] },
              hard: { settings: user("allow"), variants: [variant("strict", "refuse")] },
              bare: {},
            },
          },
        },
        [{ provider: "p", model: "soft", value: "refuse" }],
      )
      expect((yield* served("p", "soft")).policy).toEqual(from("plugin", "refuse"))
      expect((yield* served("p", "soft", "lax")).policy).toEqual(from("user", "allow"))
      expect((yield* served("p", "hard")).policy).toEqual(from("user", "allow"))
      expect((yield* served("p", "hard", "strict")).policy).toEqual(from("user", "refuse"))
      // Neither `soft`'s plugin default nor an unselected variant reaches a sibling model.
      expect((yield* served("p", "bare")).policy).toEqual(from("default", "refuse"))
    }),
  )

  it.effect("a config-inherited alias keeps its plugin default after configuration's late rebuild", () =>
    Effect.gen(function* () {
      const providers = yield* Provider.Service
      const plugin = yield* Plugin.Service
      const host = yield* PluginHost.make(plugin, "test")
      const gateway = Provider.ID.make("gateway")
      // The catalog's base model carries `settings`, as production's claude-opus-5-5 does behind its opus-5-5 alias.
      yield* providers.transform((editor) => {
        editor.update(gateway, (provider) => {
          provider.package = PACKAGE
        })
        editor.models.update(gateway, Model.ID.make("claude-opus-5-5"), (model) => {
          model.settings = { fromBase: true }
        })
      })
      const write = (alias: string) =>
        host.model.transform((editor) =>
          editor.update("gateway", alias, (model) => {
            model.notices = { ...model.notices, default: "refuse" }
            model.settings = { ...model.settings, fromPlugin: true }
          }),
        )
      yield* write("early")
      yield* ConfigProviderPlugin.Plugin.effect(host).pipe(
        Effect.provide(
          config({
            gateway: {
              settings: credentials,
              models: { early: { modelID: "claude-opus-5-5" }, late: { modelID: "claude-opus-5-5" } },
            },
          }),
        ),
      )
      yield* write("late")
      const early = yield* served("gateway", "early")
      const late = yield* served("gateway", "late")
      // Calibration: the rebuild replaces `settings` wholesale, so a write made to `settings` before it is gone and one
      // made after it stays. Only the top-level `notices` field outlives the rebuild.
      expect([early.info.settings?.fromBase, early.info.settings?.fromPlugin]).toEqual([true, undefined])
      expect([late.info.settings?.fromBase, late.info.settings?.fromPlugin]).toEqual([true, true])
      expect([early.info.notices, late.info.notices]).toEqual([{ default: "refuse" }, { default: "refuse" }])
      expect(early.info.settings?.notices).toBeUndefined()
      expect([early.policy, late.policy]).toEqual([from("plugin", "refuse"), from("plugin", "refuse")])
      // The plugin wrote to the aliases only, never the base.
      expect((yield* served("gateway", "claude-opus-5-5")).policy).toEqual(from("default", "refuse"))
    }),
  )
})
