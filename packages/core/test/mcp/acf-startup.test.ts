import { describe, expect } from "bun:test"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { Location } from "@opencode/core/location"
import { Mcp } from "@opencode/core/mcp/index"
import { AbsolutePath } from "@opencode/core/schema"
import { Tool } from "@opencode/core/tool"
import { McpTool } from "@opencode/core/tool/mcp"
import { McpEvent } from "@opencode/schema/mcp-event"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { testEffect } from "../lib/effect"
import { toolDefinitions, toolNodeReplacements } from "../lib/tool"
import { serve, type Fixture } from "./fixture/http"
import { remote, world } from "./harness"

const it = testEffect(Layer.empty)

const hold = (server: Fixture) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    const released = yield* Deferred.make<void>()
    yield* Effect.addFinalizer(() => Deferred.succeed(released, undefined))
    server.intercept(async (_request, body) => {
      // The modern protocol negotiates with server/discover; older versions use initialize.
      if (body?.method !== "server/discover" && body?.method !== "initialize") return undefined
      await Effect.runPromise(Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(released))))
      return undefined
    })
    return {
      started: Deferred.await(started).pipe(Effect.timeout("5 seconds"), TestClock.withLive),
      release: Deferred.succeed(released, undefined),
    }
  })

describe("ACF MCP boot grace and reload contracts", () => {
  it.effect("2 s for an ordinary flush, 15 s from the same initial attempt for an eligible flush", () =>
    Effect.gen(function* () {
      const server = yield* serve({ era: "modern" })
      const gate = yield* hold(server)
      const place = yield* (yield* world).open({ servers: { fixture: remote(server.url, { codemode: false }) } })
      yield* Effect.gen(function* () {
        yield* gate.started
        const normal = yield* place.mcpTool.flush.pipe(Effect.forkChild({ startImmediately: true }))
        const extended = yield* place.mcpTool.flushWithBootGrace.pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust("1999 millis")
        expect(normal.pollUnsafe()).toBeUndefined()
        yield* TestClock.adjust("1 millis")
        yield* Fiber.join(normal)
        expect(extended.pollUnsafe()).toBeUndefined()
        expect(yield* place.status("fixture")).toEqual({ status: "pending" })
        expect((yield* place.tools.list()).map((tool) => tool.id)).not.toContain("fixture_echo")

        // Calling again does not reset the original boot deadline.
        const late = yield* place.mcpTool.flushWithBootGrace.pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust("12999 millis")
        expect(extended.pollUnsafe()).toBeUndefined()
        expect(late.pollUnsafe()).toBeUndefined()
        yield* TestClock.adjust("1 millis")
        yield* Fiber.join(extended)
        yield* Fiber.join(late)
        expect(yield* place.status("fixture")).toEqual({ status: "pending" })
      }).pipe(Effect.ensuring(gate.release))
    }),
  )

  it.effect("uses the extra initial window to include a server that comes up after the ordinary window", () =>
    Effect.gen(function* () {
      const server = yield* serve({ era: "modern" })
      const gate = yield* hold(server)
      const place = yield* (yield* world).open({ servers: { fixture: remote(server.url, { codemode: false }) } })
      yield* Effect.gen(function* () {
        yield* gate.started
        const extended = yield* place.mcpTool.flushWithBootGrace.pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust("3 seconds")
        expect(extended.pollUnsafe()).toBeUndefined()
        expect((yield* place.tools.list()).map((tool) => tool.id)).not.toContain("fixture_echo")
        // No virtual time advances after releasing the handshake: the event-driven debounce cannot update this list.
        yield* gate.release
        yield* Fiber.join(extended)
        expect((yield* place.tools.list()).map((tool) => tool.id)).toContain("fixture_echo")
      }).pipe(Effect.ensuring(gate.release))
    }),
  )

  it.effect("does not extend even an eligible flush for an MCP server added after the Location boot", () =>
    Effect.gen(function* () {
      const boot = yield* serve({ era: "modern" })
      const place = yield* (yield* world).open({ servers: { initial: remote(boot.url) } })
      yield* place.settled("initial")
      const server = yield* serve({ era: "modern" })
      const gate = yield* hold(server)
      yield* Effect.gen(function* () {
        const add = yield* place.mcp.add("later", remote(server.url)).pipe(Effect.forkChild({ startImmediately: true }))
        yield* gate.started
        const extended = yield* place.mcpTool.flushWithBootGrace.pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust("1999 millis")
        expect(extended.pollUnsafe()).toBeUndefined()
        yield* TestClock.adjust("1 millis")
        yield* Fiber.join(extended)
        expect(yield* place.status("later")).toEqual({ status: "pending" })
        yield* gate.release
        yield* Fiber.join(add)
      }).pipe(Effect.ensuring(gate.release))
    }),
  )

  // ACF: preserve the counted catalog-read witness, not just the final tool name after twenty notifications.
  it.effect("coalesces queued MCP tool changes after the first flush", () => {
    const tool = (name: string) =>
      ({
        server: Mcp.ServerName.make("demo"),
        name,
        codemode: false,
        inputSchema: { type: "object" },
      }) satisfies Mcp.Tool
    let reads = 0
    let catalog = [tool("read_1")]
    const change = Effect.fnUntraced(function* (count: number) {
      const bus = yield* Bus.Service
      for (let index = 0; index < count; index++) yield* bus.publish(McpEvent.ToolsChanged, { server: "demo" })
      // Use the same virtual scheduler as the registry's debounce; no wall-clock race sets the expectation.
      yield* TestClock.adjust("1 second")
      yield* Effect.yieldNow
    })
    return Effect.gen(function* () {
      const registration = yield* McpTool.Service
      const registry = yield* Tool.Service
      yield* registration.flush
      expect(reads).toBe(2)
      expect((yield* toolDefinitions(registry)).map((entry) => entry.name)).toEqual(["demo_read_1", "execute"])
      catalog = [tool("read_2")]
      yield* change(1)
      expect(reads).toBe(3)
      catalog = [tool("read_3")]
      yield* change(20)
      expect(reads).toBe(4)
      expect((yield* toolDefinitions(registry)).map((entry) => entry.name)).toEqual(["demo_read_3", "execute"])
    }).pipe(
      Effect.provide(
        AppNodeBuilder.build(LayerNode.group([McpTool.node, Tool.node, Bus.node]), [
          ...toolNodeReplacements(),
          Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
          Mcp.node.replace(
            Layer.mock(Mcp.Service, {
              awaitStartup: () => Effect.void,
              tools: () =>
                Effect.sync(() => {
                  reads++
                  return catalog
                }),
            }),
          ),
        ]),
      ),
    )
  })
})
