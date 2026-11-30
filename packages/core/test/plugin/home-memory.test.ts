import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { DateTime, Deferred, Duration, Effect, Layer, Stream } from "effect"
import { App } from "@opencode/core/app"
import { ConfigPluginSource } from "@opencode/core/config/plugin/source"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Flag } from "@opencode/core/flag"
import { HomeMemoryPlugin } from "@opencode/core/plugin/home-memory"
import { Instance } from "@opencode/core/instance"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Plugin } from "@opencode/core/plugin"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Reference } from "@opencode/core/reference"
import { AbsolutePath } from "@opencode/core/schema"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Npm } from "@opencode/util/npm"
import { Bus } from "../../src/bus"
import { Database } from "../../src/database/database"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const unexpected = (pkg: string) =>
  Effect.fail(new Npm.InstallFailedError({ add: [pkg], dir: "", cause: new Error(`Unexpected Npm call: ${pkg}`) }))

const instances = Layer.effect(
  LocationServiceMap.Service,
  Effect.gen(function* () {
    const map = yield* LocationServiceMap.make(
      (ref: Location.Ref) => Instance.layer(ref, { discovery: false, replacements: bindings }),
      { idleTimeToLive: Duration.infinity },
    )
    const bindings: LayerNode.Replacements = [
      App.node.replace(App.configured({ channel: "dev" })),
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      ConfigPluginSource.node.replace(
        Layer.succeed(
          ConfigPluginSource.Service,
          ConfigPluginSource.Service.of({ operations: () => Effect.succeed([]), changes: () => Stream.never }),
        ),
      ),
      Npm.node.replace(
        Layer.succeed(
          Npm.Service,
          Npm.Service.of({
            add: unexpected,
            resolve: (name) => Effect.succeed({ directory: "", name }),
            check: () => Effect.succeed(false),
            update: unexpected,
            follows: () => Effect.succeed(false),
            reject: () => Effect.succeed(false),
            which: () => Effect.undefined,
          }),
        ),
      ),
      LocationServiceMap.node.replace(Layer.succeed(LocationServiceMap.Service, map)),
      Instance.node.replace(
        Layer.succeed(Instance.Service, { provide: (session) => Effect.provide(map.get(session.location)) }),
      ),
    ]
    return map
  }),
)

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SdkPlugins.node, LocationServiceMap.node]), [
    Global.node.replace(tempGlobalLayer),
    offlineModels,
    LocationServiceMap.node.replace(instances),
  ]),
)

const references = (directory: string) =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    return yield* Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      yield* plugins.awaitActivation
      const service = yield* Reference.Service
      const location = yield* Location.Service
      return { list: yield* service.list(), project: location.project.id }
    }).pipe(
      Effect.scoped,
      Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory) }))),
    )
  })

describe("HomeMemoryPlugin", () => {
  it.live("gives sessions in the home folder a memory workspace stored by project", () =>
    Effect.gen(function* () {
      const result = yield* references(Global.Path.home)
      const memory = result.list.find((reference) => reference.name === "memory")
      const directory = memory?.path ?? ""
      expect(directory.endsWith(path.join("data", "memory", result.project))).toBe(true)
      expect(memory?.description).toContain(path.join(directory, "scripts"))
      expect(memory?.description).toContain(
        path.join("config", "project", result.project, "skills", "<name>", "SKILL.md"),
      )
      const folders = yield* Effect.promise(() => fs.readdir(directory))
      expect(folders.toSorted()).toEqual(["docs", "memory", "scripts"])
    }).pipe(Effect.provideService(Flag.Overrides, undefined)),
  )

  it.live("leaves skills out of the description without project_overlay", () =>
    Effect.gen(function* () {
      const result = yield* references(Global.Path.home)
      const memory = result.list.find((reference) => reference.name === "memory")
      expect(memory?.description).toContain(path.join(memory?.path ?? "", "scripts"))
      expect(memory?.description).not.toContain("SKILL.md")
    }).pipe(Effect.provideService(Flag.Overrides, "-project_overlay")),
  )

  it.live("leaves other folders alone", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const result = yield* references(directory.path)
      expect(result.list.map((reference) => reference.name)).not.toContain("memory")
    }).pipe(Effect.provideService(Flag.Overrides, undefined)),
  )

  it.live("stays off when the flag is off", () =>
    Effect.gen(function* () {
      const result = yield* references(Global.Path.home)
      expect(result.list.map((reference) => reference.name)).not.toContain("memory")
    }).pipe(Effect.provideService(Flag.Overrides, "-home_memory")),
  )
})

// ACF: CP-ocp-053 3.7. A refused response is never sent to a model again. The daily maintenance prompt is built
// from each session's display history (`ctx.session.context`), not from request lowering, so it must leave refused
// assistant text out itself. The fake session domain is the model sink: it captures the prompt the plugin submits.
const maintenance = testEffect(
  Layer.mergeAll(
    AppNodeBuilder.build(LayerNode.group([FSUtil.node, Global.node]), [Global.node.replace(tempGlobalLayer)]),
    Flag.testLayer([], { overrides: "home_memory,-project_overlay" }),
  ),
)

describe("HomeMemoryPlugin maintenance transcript", () => {
  maintenance.effect("leaves both refused forms out and keeps ordinary and stream-error text", () =>
    Effect.gen(function* () {
      const global = yield* Global.Service
      const text = (value: string) => [{ type: "text", text: value }]
      const rows = [
        { type: "user", id: "msg_user", text: "please remember my tea order" },
        { type: "assistant", id: "msg_ok", finish: "stop", content: text("ordinary answer") },
        {
          type: "assistant",
          id: "msg_stream_error",
          finish: "error",
          error: { type: "provider.unknown", message: "stream ended" },
          content: text("partial before a stream error"),
        },
        { type: "assistant", id: "msg_filter_finish", finish: "content-filter", content: text("REFUSED finish text") },
        {
          type: "assistant",
          id: "msg_filter_error",
          finish: "error",
          error: { type: "provider.content-filter", message: "blocked" },
          content: text("REFUSED error text"),
        },
        {
          type: "synthetic",
          id: "msg_note",
          text: "USER-ONLY note",
          metadata: { acf: { userOnly: true } },
        },
        { type: "user", id: "msg_user_later", text: "and the biscuits" },
        { type: "assistant", id: "msg_later", finish: "stop", content: text("later answer") },
      ]
      const stored = [...rows]
      const prompted = yield* Deferred.make<string>()
      const writes: unknown[] = []
      const context = {
        location: { directory: global.home, project: { id: "proj_home_memory" } },
        reference: { transform: () => Effect.succeed({ dispose: Effect.void }) },
        storage: {
          get: () => Effect.succeed({ last: -2 * 24 * 60 * 60 * 1000 }),
          set: (_key: string, value: unknown) => Effect.sync(() => void writes.push(value)),
        },
        session: {
          list: () =>
            Effect.succeed({
              data: [{ id: "ses_home", title: "Home chat", time: { updated: DateTime.makeUnsafe(0) } }],
            }),
          context: () => Effect.succeed(rows),
          get: () => Effect.fail(new Error("no maintenance session yet")),
          create: () => Effect.succeed({ id: "ses_maintenance" }),
          update: () => Effect.void,
          prompt: (input: { readonly text: string }) => Deferred.succeed(prompted, input.text),
        },
      } as unknown as Context
      yield* HomeMemoryPlugin.Plugin.effect(context)
      const prompt = yield* Deferred.await(prompted)
      for (const kept of [
        "user: please remember my tea order",
        "assistant: ordinary answer",
        "assistant: partial before a stream error",
        "user: and the biscuits",
        "assistant: later answer",
      ])
        expect(prompt).toContain(kept)
      expect(prompt).not.toContain("REFUSED")
      expect(prompt).not.toContain("USER-ONLY")
      // The stored rows themselves are untouched: refusals stay in history for display and diagnosis.
      expect(rows).toEqual(stored)
      expect(rows.map((row) => row.id)).toContain("msg_filter_finish")
      expect(rows.map((row) => row.id)).toContain("msg_filter_error")
    }).pipe(Effect.scoped),
  )
})
