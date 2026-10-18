import { expect, mock, test } from "bun:test"
import { Cause, Effect, Exit, Layer } from "effect"
import { HttpClient } from "effect/http"

// Kept in its own unit-test child so the mocked bundle never leaks into another test file.
mock.module("../../src/models-dev/snapshot.txt", () => ({ default: "{" }))

const [{ AppNodeBuilder }, { Bus }, { KV }, { ModelsDev }, { LayerNodePlatform }, { LayerNode }] = await Promise.all([
  import("@opencode/core/effect/app-node-builder"),
  import("@opencode/core/bus"),
  import("@opencode/core/kv"),
  import("@opencode/core/models-dev"),
  import("@opencode/util/effect/app-node-platform"),
  import("@opencode/util/effect/layer-node"),
])

for (const broken of [false, true]) {
  test(`corrupt bundled models.dev bytes remain fatal with ${broken ? "failed" : "empty"} KV`, async () => {
    const http = HttpClient.make(() => Effect.die(new Error("Unexpected HTTP request")))
    const kv = Layer.mock(KV.Service, {
      get: () => (broken ? Effect.die(new Error("KV read failed")) : Effect.undefined),
      set: () => Effect.void,
      remove: () => Effect.void,
    })
    const layer = Layer.fresh(
      AppNodeBuilder.build(LayerNode.group([ModelsDev.node, Bus.node]), [
        ModelsDev.node.replace(ModelsDev.configured({ fetch: false })),
        LayerNodePlatform.httpClient.replace(Layer.succeed(HttpClient.HttpClient, http)),
        KV.node.replace(kv),
      ]),
    )
    const exit = await Effect.runPromiseExit(
      ModelsDev.Service.use((service) => service.get()).pipe(Effect.scoped, Effect.provide(layer)),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isSuccess(exit)) return
    expect(Cause.pretty(exit.cause)).toContain("Expected a valid JSON string")
  })
}
