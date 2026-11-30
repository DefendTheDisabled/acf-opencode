import { describe, expect } from "bun:test"
import path from "node:path"
import { Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { Flag } from "@opencode/core/flag"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Shell } from "@opencode/core/shell"
import { ShellSelect } from "@opencode/core/shell/select"
import { Tool } from "@opencode/core/tool"
import { ShellTool } from "@opencode/core/tool/plugin/shell"
import { ID } from "@opencode/schema/shell"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "./fixture/global"
import { location } from "./fixture/location"
import { offlineModels } from "./fixture/models"
import { disabledPersistentPtyLayer } from "./fixture/persistent-pty"
import { withTempDir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"

// ACF: run the real shell tool and process timeout with a real Job census. Readiness is observed before
// advancing virtual time, so Windows process startup is not part of the timeout contrast.
const registration = makeLocationNode({
  name: "test/delegated-shell",
  layer: Layer.effectDiscard(registerToolPlugin(ShellTool.Plugin)),
  deps: [
    Agent.node,
    Bus.node,
    Config.node,
    Environment.node,
    FileAccess.node,
    Flag.node,
    Global.node,
    Job.node,
    Location.node,
    Permission.node,
    Session.node,
    Shell.node,
    ShellSelect.node,
    Tool.node,
  ],
})
const it = testEffect(Layer.succeed(Flag.Overrides, undefined))
const command =
  process.platform === "win32"
    ? "[Console]::Out.Write('started'); while (!(Test-Path -LiteralPath 'release')) { Start-Sleep -Milliseconds 50 }; [Console]::Out.Write('finished')"
    : "printf started; while [ ! -e release ]; do sleep 0.05; done; printf finished"

const exercise = (mode: "helper" | "idle-child" | "finished-child" | "root", timeout: number) =>
  withTempDir((tmp) =>
    Effect.gen(function* () {
      const jobs = yield* Job.Service
      const sessions = yield* Session.Service
      const registry = yield* Tool.Service
      const shell = yield* Shell.Service
      const ref = Location.Ref.make({ directory: AbsolutePath.make(tmp.path) })
      const model = Model.Ref.make({ id: Model.ID.make("test"), providerID: Provider.ID.make("test") })
      const root = yield* sessions.create({ title: "shell timeout root", location: ref, model })
      const session =
        mode === "root" ? root : yield* sessions.create({ title: "shell timeout helper", parentID: root.id, model })
      if (mode === "helper")
        yield* Effect.acquireRelease(jobs.start({ id: session.id, type: "subagent", run: Effect.never }), () =>
          jobs.cancel(session.id).pipe(Effect.asVoid),
        )
      // ACF: an idle helper can still have a retained subagent job. Only a live run changes the timeout.
      if (mode === "finished-child") {
        yield* jobs.start({
          id: session.id,
          type: "subagent",
          recovery: {
            kind: "subagent",
            childSessionID: session.id,
            parentSessionID: root.id,
            agent: "build",
            description: "fixture delegate",
          },
          run: Effect.succeed("done"),
        })
        yield* jobs.wait({ id: session.id })
        expect(yield* jobs.get(session.id)).toMatchObject({ type: "subagent", status: "completed" })
      } else expect((yield* jobs.get(session.id))?.status).toBe(mode === "helper" ? "running" : undefined)
      if (mode !== "root") expect((yield* sessions.get(session.id)).parentID).toBe(root.id)

      const started = yield* Deferred.make<ID>()
      const call = yield* executeTool(registry, {
        sessionID: session.id,
        ...toolIdentity,
        call: { type: "tool-call", id: "call-timeout", name: "shell", input: { command, timeout } },
        progress: (update) => (Schema.is(ID)(update.shellID) ? Deferred.succeed(started, update.shellID) : Effect.void),
      }).pipe(Effect.forkChild({ startImmediately: true }))
      const id = yield* Deferred.await(started).pipe(Effect.timeout("10 seconds"), TestClock.withLive)
      yield* Effect.addFinalizer(() => shell.stop(id, "killed").pipe(Effect.ignore))
      const info = yield* shell.get(id)
      yield* Effect.gen(function* () {
        while (
          !(yield* Effect.promise(() =>
            Bun.file(info.file)
              .text()
              .catch(() => ""),
          )).includes("started")
        )
          yield* Effect.sleep("10 millis")
      }).pipe(Effect.timeout("10 seconds"), TestClock.withLive)
      if (mode === "helper" && timeout === 0) {
        yield* TestClock.adjust(ShellTool.DEFAULT_TIMEOUT_MS + 1)
        expect(call.pollUnsafe()).toBeUndefined()
        expect((yield* shell.get(id)).status).toBe("running")
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "release"), ""))
        expect(yield* Fiber.join(call)).toMatchObject({
          status: "completed",
          output: { exitCode: 0, output: "startedfinished" },
        })
        expect((yield* shell.get(id)).status).toBe("exited")
        return
      }
      yield* TestClock.adjust(timeout)
      const outcome = yield* Fiber.join(call).pipe(Effect.timeout("10 seconds"), TestClock.withLive)
      if (mode === "helper") {
        expect(outcome).toMatchObject({
          status: "completed",
          output: { output: expect.stringContaining("started") },
          metadata: { status: "completed", timeout: true },
        })
        expect(outcome.output).not.toHaveProperty("shellID")
        expect(outcome.content).toContainEqual({
          type: "text",
          text: expect.stringContaining("it did not move to the background"),
        })
        expect(outcome.content).toContainEqual({ type: "text", text: expect.stringContaining("longer timeout") })
        expect(outcome.content).toContainEqual({
          type: "text",
          text: expect.stringContaining("background: true, attach: true"),
        })
        expect((yield* shell.get(id)).status).toBe("timeout")
        expect(yield* shell.list()).toEqual([])
      } else {
        expect(outcome).toMatchObject({ status: "completed", output: { shellID: id }, metadata: { status: "running" } })
        expect((yield* shell.get(id)).status).toBe("running")
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "release"), ""))
        expect(yield* shell.wait(id)).toMatchObject({ status: "exited", exit: 0, id })
      }
    }).pipe(
      Effect.provide(
        AppNodeBuilder.build(LayerNode.group([registration, Shell.node, Job.node, Session.node, Tool.node]), [
          Config.node.replace(Config.testLayer()),
          Global.node.replace(tempGlobalLayer),
          Location.node.replace(
            Layer.succeed(
              Location.Service,
              Location.Service.of(location(Location.Ref.make({ directory: AbsolutePath.make(tmp.path) }))),
            ),
          ),
          Permission.node.replace(permissionLayer({ assert: () => Effect.void, assertNotDenied: () => Effect.void })),
          PersistentPty.node.replace(disabledPersistentPtyLayer),
          offlineModels,
        ]),
      ),
    ),
  )

describe("foreground shell timeout and delegated runs", () => {
  it.effect(
    "stops in a live delegated run with its partial output and next options",
    () => exercise("helper", 1_000),
    30_000,
  )
  it.effect("keeps an explicit zero timeout in a live delegated run", () => exercise("helper", 0), 30_000)
  it.effect("returns a still-running command outside a delegated run", () => exercise("root", 1_000), 30_000)
  it.effect("an idle parented session is not a live delegated run", () => exercise("idle-child", 1_000), 30_000)
  it.effect(
    "a finished delegated run does not keep its helper's timeout behavior",
    () => exercise("finished-child", 1_000),
    30_000,
  )
})
