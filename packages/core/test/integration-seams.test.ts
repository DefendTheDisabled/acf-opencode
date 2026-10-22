import { describe, expect } from "bun:test"
import { Context, Effect, Exit, Fiber, Layer, Scope, Stream } from "effect"
import type { Plugin as PluginApi } from "@opencode/plugin/effect"
import { fromPromise } from "@opencode/plugin/promise/adapter"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Integration } from "@opencode/core/integration"
import { Location } from "@opencode/core/location"
import { Plugin } from "@opencode/core/plugin"
import { AbsolutePath } from "@opencode/core/schema"
import { WorkspaceID } from "@opencode/schema/workspace-id"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

// CP-ocp-058 S1-S3: integration actions, plugin edits of their own sign-in rows, and directory-stamped updates.

const directory = AbsolutePath.make("/cp058-seams")
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Integration.node, Credential.node, Bus.node]), [
    Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(location({ directory })))),
  ]),
)
const pluginIt = testEffect(PluginTestLayer)
const workspace = WorkspaceID.make("wrk_cp058")
const owning = Location.Ref.make({ directory, workspaceID: workspace })
const workspaceIt = testEffect(
  AppNodeBuilder.build(LayerNode.group([Integration.node, Credential.node, Bus.node]), [
    Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(location(owning)))),
  ]),
)
const Done = Bus.ephemeral({ type: "test.cp058.done", schema: {} })
// The locations of the integration notices a subscriber scoped to `ref` receives, until Done.
const watch = (bus: Bus.Interface, ref: Location.Ref) =>
  bus.subscribe([Integration.Event.Updated, Done]).pipe(
    Stream.takeUntil((event) => event.type === Done.type),
    Stream.filter((event) => event.type === Integration.Event.Updated.type),
    Stream.map((event) => event.location),
    Stream.runCollect,
    Effect.provideService(Location.Service, location(ref)),
    Effect.forkScoped({ startImmediately: true }),
  )

const acme = Integration.ID.make("acme")
const other = Integration.ID.make("other")
const signIn = Integration.MethodID.make("sign-in")
const actionID = (id: string) => Integration.ActionID.make(id)

const oauth = (integrationID = acme, id = signIn): Integration.Implementation => ({
  integrationID,
  method: { id, type: "oauth", label: "Sign in" },
  authorize: () => Effect.die("unused authorize"),
})
const external = (integrationID = acme, id = signIn): Integration.Implementation => ({
  integrationID,
  method: { id, type: "external", label: "External" },
})
const oauthValue = (methodID = signIn) =>
  Credential.OAuth.make({ type: "oauth", methodID, refresh: "refresh", access: "access", expires: 0 })
const action = (
  id: string,
  label: string,
  run: Integration.ActionImplementation["run"] = () => Effect.succeed({ message: label }),
  form?: Integration.Action["form"],
): Integration.ActionImplementation => ({
  integrationID: acme,
  action: { id: actionID(id), label, ...(form ? { form } : {}) },
  run,
})

// Registers a transform in its own scope, which the test closes to dispose the registration.
const register = (transform: (editor: Integration.Editor) => void) =>
  Effect.gen(function* () {
    const integrations = yield* Integration.Service
    const scope = yield* Scope.fork(yield* Scope.Scope)
    yield* integrations.transform(transform).pipe(Scope.provide(scope))
    return scope
  })

const labels = Effect.gen(function* () {
  const integrations = yield* Integration.Service
  return (yield* integrations.get(acme))?.actions?.map((item) => item.label)
})

describe("S1: integration actions", () => {
  it.effect("lists actions beside the methods and runs each without storing a credential", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const runs: string[] = []
      yield* register((editor) => {
        editor.method.update(oauth())
        editor.action.update(
          action("manage", "Manage", () =>
            Effect.sync(() => {
              runs.push("manage")
              return { message: "managed", title: "Accounts", variant: "info" as const }
            }),
          ),
        )
        editor.action.update(
          action("refresh", "Refresh", () => Effect.succeed({ message: "refreshed", report: "a\nb" })),
        )
      })

      const info = yield* integrations.get(acme)
      expect(info?.methods.map((method) => method.type)).toEqual(["oauth"])
      expect(info?.actions).toEqual([
        { id: actionID("manage"), label: "Manage" },
        { id: actionID("refresh"), label: "Refresh" },
      ])
      expect((yield* integrations.list()).find((item) => item.id === acme)?.actions).toHaveLength(2)
      expect(yield* integrations.action.run({ integrationID: acme, actionID: actionID("manage") })).toEqual({
        message: "managed",
        title: "Accounts",
        variant: "info",
      })
      expect(yield* integrations.action.run({ integrationID: acme, actionID: actionID("refresh") })).toEqual({
        message: "refreshed",
        report: "a\nb",
      })
      expect(runs).toEqual(["manage"])
      expect(yield* credentials.list(acme)).toEqual([])
    }),
  )

  it.effect("replaces an action in place, restores it when the override closes, and removes by ID", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const first = yield* register((editor) => {
        editor.action.update(action("a", "A"))
        editor.action.update(action("b", "B"))
      })
      const second = yield* register((editor) => editor.action.update(action("a", "A2")))
      expect(yield* labels).toEqual(["A2", "B"])
      expect((yield* integrations.action.run({ integrationID: acme, actionID: actionID("a") })).message).toBe("A2")

      yield* Scope.close(second, Exit.void)
      expect(yield* labels).toEqual(["A", "B"])
      expect((yield* integrations.action.run({ integrationID: acme, actionID: actionID("a") })).message).toBe("A")

      const third = yield* register((editor) => editor.action.remove(acme, actionID("b")))
      expect(yield* labels).toEqual(["A"])
      yield* Scope.close(third, Exit.void)
      expect(yield* labels).toEqual(["A", "B"])
      yield* Scope.close(first, Exit.void)
      expect(yield* integrations.get(acme)).toBeUndefined()
    }),
  )

  it.effect("refuses a missing integration or action as not found", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      yield* register((editor) => editor.action.update(action("a", "A")))
      const missingAction = yield* integrations.action
        .run({ integrationID: acme, actionID: actionID("gone") })
        .pipe(Effect.flip)
      const missingIntegration = yield* integrations.action
        .run({ integrationID: other, actionID: actionID("a") })
        .pipe(Effect.flip)
      expect(missingAction._tag).toBe("Integration.ActionNotFound")
      expect(missingAction.message).toBe("Integration action not found: acme/gone")
      expect(missingIntegration._tag).toBe("Integration.ActionNotFound")
    }),
  )

  it.effect("validates answers as sign-in methods do and refuses answers for a formless action", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const runs: unknown[] = []
      const run: Integration.ActionImplementation["run"] = (answer) =>
        Effect.sync(() => {
          runs.push(answer)
          return { message: "ran" }
        })
      yield* register((editor) => {
        editor.action.update(action("form", "Form", run, [{ type: "string", key: "choice", required: true }]))
        editor.action.update(action("plain", "Plain", run))
      })

      const missing = yield* integrations.action
        .run({ integrationID: acme, actionID: actionID("form") })
        .pipe(Effect.flip)
      expect(missing._tag).toBe("Integration.Action")
      expect(missing.message).toBe("Missing required form field: choice")
      // A stale form: the answer names a field the current form no longer has.
      const stale = yield* integrations.action
        .run({ integrationID: acme, actionID: actionID("form"), answer: { choice: "x", old: "y" } })
        .pipe(Effect.flip)
      expect(stale.message).toBe("Unknown form field: old")
      const formless = yield* integrations.action
        .run({ integrationID: acme, actionID: actionID("plain"), answer: { choice: "x" } })
        .pipe(Effect.flip)
      expect(formless.message).toBe("Action does not accept a form answer")
      expect(runs).toEqual([])

      expect(
        yield* integrations.action.run({ integrationID: acme, actionID: actionID("form"), answer: { choice: "x" } }),
      ).toEqual({ message: "ran" })
      expect(runs).toEqual([{ choice: "x" }])
    }),
  )

  it.effect("turns a failing run into an action error with its message and closes the run's scope", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const closed: string[] = []
      yield* register((editor) => {
        editor.action.update(action("fail", "Fail", () => Effect.fail(new Error("account store unreadable"))))
        editor.action.update(
          action("scoped", "Scoped", () =>
            Effect.addFinalizer(() => Effect.sync(() => closed.push("scoped"))).pipe(Effect.as({ message: "ok" })),
          ),
        )
      })
      const failure = yield* integrations.action
        .run({ integrationID: acme, actionID: actionID("fail") })
        .pipe(Effect.flip)
      expect(failure._tag).toBe("Integration.Action")
      expect(failure.message).toBe("account store unreadable")
      expect(yield* integrations.action.run({ integrationID: acme, actionID: actionID("scoped") })).toEqual({
        message: "ok",
      })
      expect(closed).toEqual(["scoped"])
    }),
  )

  it.effect("leaves the payload of an integration without actions unchanged", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      yield* register((editor) => editor.method.update(oauth()))
      const info = yield* integrations.get(acme)
      expect(Object.keys(info ?? {})).toEqual(["id", "name", "methods", "connections"])
    }),
  )
})

describe("S2: plugin custody of sign-in rows", () => {
  it.effect("edits only rows of a method, of the same kind, whose winning registration is the caller's", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const owner = {}
      const elsewhere = Integration.MethodID.make("elsewhere")
      yield* register((editor) => {
        editor.method.update(oauth(), owner)
        editor.method.update(external(acme, Integration.MethodID.make("ext")), owner)
        editor.method.update({ integrationID: acme, method: { type: "key" } })
        editor.method.update(oauth(other))
      })
      const key = yield* credentials.create({
        integrationID: acme,
        label: "Key",
        value: Credential.Key.make({ type: "key", key: "k" }),
      })
      const unregistered = yield* credentials.create({
        integrationID: acme,
        label: "Elsewhere",
        value: oauthValue(elsewhere),
      })
      const otherIntegration = yield* credentials.create({ integrationID: other, label: "Other", value: oauthValue() })
      const otherKind = yield* credentials.create({
        integrationID: acme,
        label: "Kind",
        value: Credential.External.make({ type: "external", methodID: signIn }),
      })
      const older = yield* credentials.create({ integrationID: acme, label: "Older", value: oauthValue() })
      const newer = yield* credentials.create({ integrationID: acme, label: "Newer", value: oauthValue() })

      for (const row of [key, unregistered, otherIntegration, otherKind]) {
        expect(yield* integrations.connection.remove(row.id, { owner })).toBe("foreign")
        expect(yield* integrations.connection.update(row.id, { label: "Taken" }, { owner })).toBe("foreign")
        expect((yield* credentials.get(row.id))?.label).toBe(row.label)
      }

      expect(yield* integrations.connection.update(older.id, { label: "Renamed" }, { owner })).toBe("updated")
      expect((yield* credentials.get(older.id))?.label).toBe("Renamed")

      // `newer` is active: the restricted removal leaves it and the selection unchanged.
      expect(yield* integrations.connection.remove(newer.id, { owner, ifInactive: true })).toBe("active")
      expect((yield* integrations.connection.active(acme))?.type === "credential").toBe(true)
      expect(yield* integrations.connection.active(acme)).toMatchObject({ id: newer.id })
      expect(yield* integrations.connection.remove(older.id, { owner, ifInactive: true })).toBe("removed")
      expect(yield* credentials.get(older.id)).toBeUndefined()

      // Without the restriction, removing the active row keeps today's rule: the newest remaining row is selected.
      expect(yield* integrations.connection.remove(newer.id, { owner })).toBe("removed")
      expect(yield* integrations.connection.active(acme)).toMatchObject({ id: otherKind.id })
      expect(yield* integrations.connection.remove(newer.id, { owner })).toBe("absent")
      expect(yield* integrations.connection.update(newer.id, { label: "Gone" }, { owner })).toBe("absent")
    }),
  )

  it.effect("custody follows the winning registration across override, disposal and restoration", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const a = {}
      const b = {}
      const row = yield* credentials.create({ integrationID: acme, label: "Row", value: oauthValue() })
      const rename = (owner: object, label: string) => integrations.connection.update(row.id, { label }, { owner })

      const first = yield* register((editor) => editor.method.update(oauth(), a))
      expect(yield* rename(a, "A1")).toBe("updated")
      expect(yield* rename(b, "B1")).toBe("foreign")

      const second = yield* register((editor) => editor.method.update(oauth(), b))
      expect(yield* rename(a, "A2")).toBe("foreign")
      expect(yield* rename(b, "B2")).toBe("updated")

      yield* Scope.close(second, Exit.void)
      expect(yield* rename(a, "A3")).toBe("updated")
      expect(yield* rename(b, "B3")).toBe("foreign")

      // A registration made outside a plugin (config, a built-in) carries no owner and ends the plugin's custody.
      const configured = yield* register((editor) => editor.method.update(oauth()))
      expect(yield* rename(a, "A4")).toBe("foreign")
      yield* Scope.close(configured, Exit.void)
      expect(yield* rename(a, "A5")).toBe("updated")

      // Removing the method ends custody too.
      const removed = yield* register((editor) => editor.method.remove(acme, oauth().method))
      expect(yield* rename(a, "A6")).toBe("foreign")
      yield* Scope.close(removed, Exit.void)

      yield* Scope.close(first, Exit.void)
      expect(yield* rename(a, "A7")).toBe("foreign")
      expect(yield* integrations.connection.remove(row.id, { owner: a })).toBe("foreign")
      expect((yield* credentials.get(row.id))?.label).toBe("A5")
    }),
  )

  it.effect("checks activity inside the removal, after a selection made since the plugin's decision", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const owner = {}
      yield* register((editor) => editor.method.update(oauth(), owner))
      const target = yield* credentials.create({ integrationID: acme, label: "Target", value: oauthValue() })
      const later = yield* credentials.create({ integrationID: acme, label: "Later", value: oauthValue() })
      // The plugin sees `target` inactive and decides to remove it; meanwhile another client selects it.
      expect(yield* integrations.connection.active(acme)).toMatchObject({ id: later.id })
      yield* integrations.connection.activate(target.id)
      expect(yield* integrations.connection.remove(target.id, { owner, ifInactive: true })).toBe("active")
      expect(yield* integrations.connection.active(acme)).toMatchObject({ id: target.id })
    }),
  )

  it.effect("keeps removal and update without options as before, with their results", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const keyRow = yield* credentials.create({
        integrationID: acme,
        label: "Key",
        value: Credential.Key.make({ type: "key", key: "k" }),
      })
      expect(yield* integrations.connection.update(keyRow.id, { label: "Renamed" })).toBe("updated")
      expect((yield* credentials.get(keyRow.id))?.label).toBe("Renamed")
      expect(yield* integrations.connection.remove(keyRow.id)).toBe("removed")
      expect(yield* integrations.connection.remove(keyRow.id)).toBe("absent")
      expect(yield* credentials.update(keyRow.id, { label: "x" })).toBe("absent")
    }),
  )
})

describe("S3: directory-stamped integration updates", () => {
  it.effect("stamps registry and status notices with the registry's location from a context without one", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const bus = yield* Bus.Service
      const stamps: unknown[] = []
      yield* bus.listen((event) =>
        Effect.sync(() => {
          if (event.type === Integration.Event.Updated.type) stamps.push(event.location)
        }),
      )
      const scope = yield* Scope.fork(yield* Scope.Scope)
      // A plugin runs with a context holding only its Scope (core/src/plugin.ts load).
      yield* integrations
        .transform((editor) => editor.update(acme, (item) => (item.name = "Acme")))
        .pipe(Effect.provideContext(Context.make(Scope.Scope, scope)))
      yield* integrations.connection
        .status({
          integrationID: acme,
          connection: { type: "env", name: "ACME_KEY" },
          status: { status: "needs_auth", message: "Sign in again" },
        })
        .pipe(Effect.provideContext(Context.empty()))

      expect(stamps).toHaveLength(2)
      for (const stamp of stamps) {
        expect(stamp).toMatchObject({ directory })
        expect((stamp as { workspaceID?: unknown }).workspaceID).toBeUndefined()
      }
      yield* Scope.close(scope, Exit.void)
      expect(stamps).toHaveLength(3)
    }),
  )

  // The stamp names the owning directory AND workspace; a location-scoped subscriber elsewhere receives nothing.
  // (The server's event feed spans all locations, so this is resource-key isolation, not per-window traffic.)
  workspaceIt.effect("delivers stamped notices only to the owning directory and workspace", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const bus = yield* Bus.Service
      const owner = yield* watch(bus, owning)
      const otherDirectory = yield* watch(
        bus,
        Location.Ref.make({ directory: AbsolutePath.make("/cp058-other"), workspaceID: workspace }),
      )
      const otherWorkspace = yield* watch(
        bus,
        Location.Ref.make({ directory, workspaceID: WorkspaceID.make("wrk_other") }),
      )
      const scope = yield* Scope.fork(yield* Scope.Scope)
      yield* integrations
        .transform((editor) => editor.update(acme, (item) => (item.name = "Acme")))
        .pipe(Effect.provideContext(Context.make(Scope.Scope, scope)))
      yield* integrations.connection
        .status({
          integrationID: acme,
          connection: { type: "env", name: "ACME_KEY" },
          status: { status: "needs_auth", message: "Sign in again" },
        })
        .pipe(Effect.provideContext(Context.empty()))
      yield* bus.publish(Done, {}, { global: true })

      const received = yield* Fiber.join(owner)
      expect(received).toEqual([owning, owning])
      expect(yield* Fiber.join(otherDirectory)).toEqual([])
      expect(yield* Fiber.join(otherWorkspace)).toEqual([])
      yield* Scope.close(scope, Exit.void)
    }),
  )
})

describe("S1 and S2 through the real plugin host", () => {
  pluginIt.effect("an override takes a plugin's custody and its disposal returns it", () =>
    Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      const credentials = yield* Credential.Service
      const integrationID = Integration.ID.make("host-custody")
      const row = yield* credentials.create({ integrationID, label: "Row", value: oauthValue() })
      const contexts = new Map<string, PluginApi.Context>()
      const registering = (id: string): Plugin.Generation => ({
        id,
        revision: "1",
        effect: (ctx) =>
          Effect.gen(function* () {
            contexts.set(id, ctx)
            yield* ctx.integration.transform((editor) =>
              editor.method.update({
                integrationID,
                method: { id: signIn, type: "oauth", label: id },
                authorize: () => Effect.die("unused authorize"),
              }),
            )
          }),
      })
      const rename = (id: string, label: string) =>
        Effect.suspend(() => {
          const ctx = contexts.get(id)
          if (!ctx) return Effect.die(`no context for ${id}`)
          return ctx.integration.connection.update(row.id, { label })
        })

      yield* plugins.activate([registering("a"), registering("b")])
      expect(yield* rename("a", "A1")).toBe("foreign")
      expect(yield* rename("b", "B1")).toBe("updated")

      yield* plugins.activate([registering("a")])
      expect(yield* rename("b", "B2")).toBe("foreign")
      expect(yield* rename("a", "A2")).toBe("updated")

      yield* plugins.activate([])
      expect(yield* rename("a", "A3")).toBe("foreign")
      expect((yield* credentials.get(row.id))?.label).toBe("A2")
    }),
  )

  pluginIt.effect("forwards only the label, and an action's run removes the plugin's row from a request fiber", () =>
    Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      const credentials = yield* Credential.Service
      const integrations = yield* Integration.Service
      const integrationID = Integration.ID.make("host-action")
      const row = yield* credentials.create({ integrationID, label: "Row", value: oauthValue() })
      const keep = yield* credentials.create({ integrationID, label: "Keep", value: oauthValue() })
      let context: PluginApi.Context | undefined
      yield* plugins.activate([
        {
          id: "manager",
          revision: "1",
          effect: (ctx) =>
            Effect.gen(function* () {
              context = ctx
              yield* ctx.integration.transform((editor) => {
                editor.method.update({
                  integrationID,
                  method: { id: signIn, type: "oauth", label: "Sign in" },
                  authorize: () => Effect.die("unused authorize"),
                })
                editor.action.update({
                  integrationID,
                  action: { id: "manage", label: "Manage" },
                  run: () =>
                    ctx.integration.connection
                      .remove(row.id, { ifInactive: true })
                      .pipe(Effect.map((result) => ({ message: `row ${result}` }))),
                })
                editor.action.update({
                  integrationID,
                  action: { id: "malformed", label: "Malformed" },
                  run: () => Effect.succeed({ message: 42 } as never),
                })
              })
            }),
        },
      ])
      if (!context) throw new Error("plugin did not activate")

      const value = Credential.Key.make({ type: "key", key: "injected" })
      expect(yield* context.integration.connection.update(keep.id, { label: "Kept", value } as never)).toBe("updated")
      expect(yield* credentials.get(keep.id)).toMatchObject({ label: "Kept", value: oauthValue() })

      expect(yield* integrations.action.run({ integrationID, actionID: Integration.ActionID.make("manage") })).toEqual({
        message: "row removed",
      })
      expect(yield* credentials.get(row.id)).toBeUndefined()

      const malformed = yield* integrations.action
        .run({ integrationID, actionID: Integration.ActionID.make("malformed") })
        .pipe(Effect.flip)
      expect(malformed._tag).toBe("Integration.Action")
      expect(malformed.message).toContain("message")
    }),
  )

  pluginIt.effect("a Promise plugin's rejected action is a refusal with its message; its edits keep custody", () =>
    Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      const credentials = yield* Credential.Service
      const integrations = yield* Integration.Service
      const integrationID = Integration.ID.make("promise-action")
      const row = yield* credentials.create({ integrationID, label: "Row", value: oauthValue() })
      const definition = fromPromise({
        id: "promise-manager",
        async setup(ctx) {
          await ctx.integration.transform((editor) => {
            editor.method.update({
              integrationID,
              method: { id: signIn, type: "oauth", label: "Sign in" },
              authorize: async () => {
                throw new Error("unused authorize")
              },
            })
            editor.action.update({
              integrationID,
              action: { id: "fail", label: "Fail" },
              run: async () => {
                throw new Error("account store unreadable")
              },
            })
            editor.action.update({
              integrationID,
              action: { id: "rename", label: "Rename" },
              run: async () => ({
                message: `rename ${await ctx.integration.connection.update(row.id, { label: "Promise" })}`,
                report: "done",
              }),
            })
          })
        },
      })
      yield* plugins.activate([{ ...definition, revision: "1" }])

      const failure = yield* integrations.action
        .run({ integrationID, actionID: Integration.ActionID.make("fail") })
        .pipe(Effect.flip)
      expect(failure._tag).toBe("Integration.Action")
      expect(failure.message).toBe("account store unreadable")
      expect(yield* integrations.action.run({ integrationID, actionID: Integration.ActionID.make("rename") })).toEqual({
        message: "rename updated",
        report: "done",
      })
      expect((yield* credentials.get(row.id))?.label).toBe("Promise")
    }),
  )
})

describe("S4: grouped sign-in rows", () => {
  it.effect("lists each OAuth or external row with the method that saved it; key rows carry none", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const subscription = Integration.MethodID.make("subscription")
      const source = Integration.MethodID.make("source")
      yield* register((editor) => {
        editor.method.update({
          integrationID: acme,
          method: { id: subscription, type: "oauth", label: "Sign in", group: { label: "Acme subscription" } },
          authorize: () => Effect.die("unused authorize"),
        })
        editor.method.update(external(acme, source))
      })
      const first = yield* credentials.create({ integrationID: acme, label: "One", value: oauthValue(subscription) })
      // Signing in again to the same account saves a second row for it.
      const again = yield* credentials.create({ integrationID: acme, label: "One", value: oauthValue(subscription) })
      const outside = yield* credentials.create({
        integrationID: acme,
        label: "Outside",
        value: Credential.External.make({ type: "external", methodID: source }),
      })
      const key = yield* credentials.create({
        integrationID: acme,
        label: "Key",
        value: Credential.Key.make({ type: "key", key: "k" }),
      })

      const info = yield* integrations.get(acme)
      expect(info?.methods.find((method) => method.type === "oauth")).toEqual({
        id: subscription,
        type: "oauth",
        label: "Sign in",
        group: { label: "Acme subscription" },
      })
      const rows = new Map(
        (info?.connections ?? []).flatMap((item) => (item.type === "credential" ? [[item.id, item] as const] : [])),
      )
      expect(rows.get(first.id)).toEqual({
        type: "credential",
        id: first.id,
        label: "One",
        method: "oauth",
        methodID: subscription,
      })
      expect(rows.get(again.id)?.methodID).toBe(subscription)
      expect(rows.get(outside.id)).toMatchObject({ method: "external", methodID: source })
      expect(rows.get(key.id)).toEqual({ type: "credential", id: key.id, label: "Key", method: "key" })
    }),
  )

  pluginIt.effect("an Effect plugin's method group reaches the integration info through the host", () =>
    Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      const integrations = yield* Integration.Service
      const integrationID = Integration.ID.make("host-group")
      yield* plugins.activate([
        {
          id: "grouping",
          revision: "1",
          effect: (ctx) =>
            ctx.integration.transform((editor) =>
              editor.method.update({
                integrationID,
                method: { id: "subscription", type: "oauth", label: "Sign in", group: { label: "Host subscription" } },
                authorize: () => Effect.die("unused authorize"),
              }),
            ),
        },
      ])
      expect((yield* integrations.get(integrationID))?.methods).toEqual([
        {
          id: Integration.MethodID.make("subscription"),
          type: "oauth",
          label: "Sign in",
          group: { label: "Host subscription" },
        },
      ])
    }),
  )
})
