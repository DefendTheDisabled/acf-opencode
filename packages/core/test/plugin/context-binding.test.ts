import { expect } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import type { View } from "@opencode/plugin/effect/acf-context"
import { Session } from "@opencode/schema/session"
import { Integration } from "@opencode/core/integration"
import { KV } from "@opencode/core/kv"
import { PluginHost } from "@opencode/core/plugin/host"
import type { ContextBinding } from "@opencode/core/acf/context/binding"
import { ContextFixture } from "../acf/context/fixture"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

it.effect(
  "activation installs the typed context binding only with complete supplied parts, scoped to each plugin",
  () =>
    Effect.gen(function* () {
      const kv = yield* KV.Service
      const integration = yield* Integration.Service
      const scope = yield* Effect.acquireRelease(Scope.make(), (scope) => Scope.close(scope, Exit.void))
      const foreign = yield* Effect.acquireRelease(Scope.make(), (scope) => Scope.close(scope, Exit.void))
      const stock = yield* PluginHost.make({ list: () => Effect.succeed([]) })
      const plain = PluginHost.activation(stock, { pluginID: "plain", kv, integration }, scope)
      expect(stock.context).toBeUndefined()
      expect(plain.context).toBeUndefined()

      // These are TEST implementations of complete parts. Real owner/commit authority is tested in binding.test.ts.
      const calls: string[] = []
      const view: View = { revision: 0, released: false, rows: [], records: [], commits: [], template: null }
      const parts: ContextBinding.Input = {
        owners: {
          register: (caller, input) =>
            Effect.gen(function* () {
              calls.push(`register:${caller}:${input.owner}`)
              yield* Effect.addFinalizer(() => Effect.sync(() => calls.push(`dispose:${caller}`)))
              return { dispose: () => Effect.void }
            }),
          reenroll: () => Effect.succeed({ ok: true }),
        },
        commits: {
          commit: (caller) =>
            Effect.sync(() => {
              calls.push(`commit:${caller}`)
              return { ok: true, revision: 1, normalized: [], closure: [] } as const
            }),
        },
        shared: {
          view: () => Effect.succeed(view),
          bodies: () => Effect.succeed([]),
          readings: () => Effect.succeed([]),
          release: () => Effect.void,
        },
      }
      const host = yield* PluginHost.make({ list: () => Effect.succeed([]) }, "host", parts)
      expect(host.context).toBeUndefined() // Only activation has the actual plugin identity and lifetime.
      const first = PluginHost.activation(host, { pluginID: "a", builtin: true, kv, integration }, scope)
      const second = PluginHost.activation(host, { pluginID: "b", kv, integration }, foreign)
      expect(first.context).toBeDefined()
      expect(second.context).toBeDefined()
      expect(first.context).not.toBe(second.context)
      expect(first.context!.view).toBe(parts.shared.view)
      yield* first.context!.register(ContextFixture.registration()).pipe(Effect.scoped)
      expect(calls).toEqual(["register:a:icm"])
      const input = { base: 0, author: { kind: "operator" }, records: [] } as const
      yield* first.context!.commit(Session.ID.make("ses_binding"), input)
      yield* second.context!.commit(Session.ID.make("ses_binding"), input)
      expect(calls).toEqual(["register:a:icm", "commit:a", "commit:b"])
      yield* Scope.close(scope, Exit.void)
      expect(calls).toEqual(["register:a:icm", "commit:a", "commit:b", "dispose:a"])
    }),
)
