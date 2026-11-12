import type { FileSystem } from "@opencode/core/filesystem"
import { describe, expect } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { LocationActivity } from "@opencode/core/location-activity"
import { LocationServiceMap, type LocationServices } from "@opencode/core/location-services"
import { Permission } from "@opencode/core/permission"
import { PermissionSaved } from "@opencode/core/permission/saved"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Workspace } from "@opencode/core/workspace"
import { Document, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { makeGlobalNode, Node } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Deferred, Duration, Effect, Fiber, Layer, LayerMap, RcMap, Schema } from "effect"
import { TestClock } from "effect/testing"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"

const root = Session.ID.make("ses_lifecycle_root")
const child = Session.ID.make("ses_lifecycle_child")
const action = "external_directory"
const resource = "C:/admin/job/*"
const replied = Schema.Struct({
  sessionID: Schema.String,
  requestID: Schema.String,
  reply: Schema.Literals(["once", "always", "reject"]),
})

// Workspaces configured with experimental.location_idle_timeout = false.
const neverIdle = new Set<string>()

// One armed SessionStore read at a time: the read signals `entered`, then waits for `release`.
const gate: {
  armed?: {
    readonly sessionID: Session.ID
    readonly entered: Deferred.Deferred<void>
    readonly release: Deferred.Deferred<void>
  }
} = {}

function gated(store: SessionStore.Interface): SessionStore.Interface {
  return {
    ...store,
    get: (sessionID) =>
      Effect.suspend(() => {
        const armed = gate.armed
        if (armed?.sessionID !== sessionID) return store.get(sessionID)
        gate.armed = undefined
        return Deferred.succeed(armed.entered, undefined).pipe(
          Effect.andThen(Deferred.await(armed.release)),
          Effect.andThen(store.get(sessionID)),
        )
      }),
  }
}

// Real Location caching and LocationActivity eviction. Each Location graph builds its own Agent, PluginHooks and
// Permission services, as production does. The compiler shares global nodes through the bootstrap memo map;
// only Bus/session/saved fixtures are replaced. Temporary storage must really be owned by the bootstrap.
const locations = Layer.effect(
  LocationServiceMap.Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const store = yield* SessionStore.Service
    const saved = yield* PermissionSaved.Service
    const map = yield* LayerMap.make(
      (ref: Location.Ref) =>
        // The fixture provides only the Location services Permission and LocationActivity use.
        // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
        Layer.mergeAll(
          Config.testLayer(
            neverIdle.has(ref.workspaceID ?? "")
              ? [
                  new Document({
                    type: "document",
                    info: new Info({
                      experimental: new ConfigExperimental.Info({ location_idle_timeout: false }),
                    }),
                  }),
                ]
              : [],
          ),
          LayerNode.compile(LayerNode.group([Agent.node, PluginHooks.node, Permission.node]), {
            shared: Node.tags.values.global,
            replacements: [
              Bus.node.replace(Layer.succeed(Bus.Service, bus)),
              SessionStore.node.replace(Layer.succeed(SessionStore.Service, gated(store))),
              PermissionSaved.node.replace(Layer.succeed(PermissionSaved.Service, saved)),
              Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(location(ref)))),
            ],
          }),
        ) as unknown as Layer.Layer<LocationServices, FileSystem.DirectoryNotFoundError>,
      { idleTimeToLive: Duration.infinity },
    )
    return {
      ...map,
      get: (ref: Location.Ref) => map.get(LocationServiceMap.canonical(ref)),
      contextEffect: (ref: Location.Ref) => map.contextEffect(LocationServiceMap.canonical(ref)),
      contextEffectOption: (ref: Location.Ref) => map.contextEffectOption(LocationServiceMap.canonical(ref)),
      invalidate: (ref: Location.Ref) => map.invalidate(LocationServiceMap.canonical(ref)),
    }
  }),
)

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      Job.node,
      SessionStore.node,
      PermissionSaved.node,
      LocationServiceMap.node,
      SessionExecution.node,
      LocationActivity.node,
    ]),
    [
      LocationServiceMap.node.replace(
        makeGlobalNode({
          service: LocationServiceMap.Service,
          layer: locations,
          deps: [Bus.node, SessionStore.node, PermissionSaved.node],
        }),
      ),
    ],
  ),
)

function seed(directory: AbsolutePath) {
  return Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values(
        [{ id: root }, { id: child, parent_id: root }].map((row) => ({
          project_id: Project.ID.global,
          directory,
          slug: row.id,
          title: row.id,
          version: "test",
          agent: Agent.ID.make("test"),
          ...row,
        })),
      )
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
  })
}

function input(sessionID: Session.ID): Permission.AssertInput {
  return { id: Permission.ID.create(), sessionID, action, resources: [resource], save: [resource] }
}

// The session agent has no rules of its own, so these requests ask unless an approval allows them. Every new
// Location graph starts with an empty Agent service, so each borrow sets the agent before using Permission.
function agent(rules: Permission.Ruleset = []) {
  return Effect.gen(function* () {
    const agents = yield* Agent.Service
    yield* agents.transform((editor) =>
      editor.update(Agent.ID.make("test"), (value) => {
        value.permissions = [...rules]
      }),
    )
  })
}

function within<A, E>(
  ref: Location.Ref,
  use: (service: Permission.Interface) => Effect.Effect<A, E>,
  rules: Permission.Ruleset = [],
) {
  return Effect.gen(function* () {
    const map = yield* LocationServiceMap.Service
    return yield* Effect.gen(function* () {
      yield* agent(rules)
      return yield* use(yield* Permission.Service)
    }).pipe(Effect.provide(map.get(ref)), Effect.scoped)
  })
}

function grant(ref: Location.Ref) {
  return within(ref, (service) =>
    Effect.gen(function* () {
      const value = input(root)
      expect((yield* service.ask(value)).effect).toBe("ask")
      yield* service.reply({ requestID: value.id!, reply: "session" })
    }),
  )
}

describe("temporary approvals across the real Location service lifetime", () => {
  for (const idle of ["default", "disabled"] as const)
    it.effect(
      `idle unload ${idle} retains the conversation grant (location_idle_timeout ${idle === "default" ? "unset: 60 minutes" : "false"})`,
      () =>
        Effect.gen(function* () {
          const map = yield* LocationServiceMap.Service
          const workspaceID = Workspace.ID.make(`wrk_idle_${idle}`)
          if (idle === "disabled") neverIdle.add(workspaceID)
          yield* Effect.addFinalizer(() => Effect.sync(() => neverIdle.delete(workspaceID)))
          const ref = LocationServiceMap.canonical(
            Location.Ref.make({ directory: AbsolutePath.make("/project"), workspaceID }),
          )
          yield* seed(ref.directory)
          yield* grant(ref)
          const before = yield* within(ref, (service) => Effect.succeed(service))
          const original = yield* before.temporary.list(child)
          // A later borrow of the still-cached Location reaches the same Permission service and its grant.
          expect(yield* within(ref, (service) => service.allows(input(child)))).toBe(true)

          // The first sweep (1 minute) records the Location; the default boundary is 60 idle minutes after that.
          yield* TestClock.adjust("1 minute")
          yield* TestClock.adjust("58 minutes")
          expect(yield* RcMap.has(map.rcMap, ref)).toBe(true)
          expect(yield* within(ref, (service) => service.temporary.list(child))).toHaveLength(1)

          yield* TestClock.adjust("4 minutes")
          expect(yield* RcMap.has(map.rcMap, ref)).toBe(idle === "disabled")
          const rows = yield* within(ref, (service) => service.temporary.list(child))
          expect(rows).toEqual(original)
          expect(yield* within(ref, (service) => Effect.succeed(service === before))).toBe(idle === "disabled")
          expect(yield* within(ref, (service) => service.allows(input(child)))).toBe(true)
        }),
    )

  it.effect("reload and VCS-style invalidation retain grants, close pending asks, and keep deny authoritative", () =>
    Effect.gen(function* () {
      const map = yield* LocationServiceMap.Service
      const ref = Location.Ref.make({ directory: AbsolutePath.make("/project") })
      yield* seed(ref.directory)
      yield* grant(ref)
      const before = yield* within(ref, (service) => Effect.succeed(service))
      const original = yield* before.temporary.list(child)
      const pending = { ...input(child), action: "uncovered" }
      expect((yield* within(ref, (service) => service.ask(pending))).effect).toBe("ask")

      yield* LocationServiceMap.reload()
      expect(yield* before.list()).toEqual([])
      expect(yield* before.allows(input(child))).toBe(false)
      expect(yield* within(ref, (service) => service.temporary.list(child))).toEqual(original)
      expect(
        yield* within(ref, (service) => service.allows(input(child)), [{ action, resource, effect: "deny" }]),
      ).toBe(false)
      expect(yield* within(ref, (service) => service.temporary.list(child))).toEqual(original)
      // Removing the deny does not require a fresh approval: it only masked the retained row.
      expect(yield* within(ref, (service) => service.allows(input(child)))).toBe(true)

      yield* map.invalidate(ref)
      expect(yield* within(ref, (service) => service.temporary.list(child))).toEqual(original)
      expect(yield* within(ref, (service) => service.temporary.remove({ sessionID: child, id: original[0]!.id }))).toBe(
        true,
      )
      expect(yield* before.temporary.list(child)).toEqual([])
      expect(yield* within(ref, (service) => service.allows(input(child)))).toBe(false)
    }),
  )

  it.effect("canonical placement survives rebuild but another directory or workspace does not inherit it", () =>
    Effect.gen(function* () {
      const ref = Location.Ref.make({
        directory: AbsolutePath.make("/project"),
        workspaceID: Workspace.ID.make("wrk_a"),
      })
      yield* seed(ref.directory)
      yield* grant(ref)
      const original = yield* within(ref, (service) => service.temporary.list(root))
      const map = yield* LocationServiceMap.Service
      const equivalent = { ...ref, directory: AbsolutePath.make("/project/./") }
      yield* map.invalidate(ref)
      expect(yield* within(equivalent, (service) => service.temporary.list(child))).toEqual(original)
      for (const moved of [
        { ...ref, directory: AbsolutePath.make("/another") },
        { ...ref, workspaceID: Workspace.ID.make("wrk_b") },
      ]) {
        expect(yield* within(moved, (service) => service.temporary.list(child))).toEqual([])
        expect(yield* within(moved, (service) => service.allows(input(child)))).toBe(false)
        expect(
          yield* within(moved, (service) => service.temporary.remove({ sessionID: child, id: original[0]!.id })),
        ).toBe(false)
        yield* grant(moved)
        expect(yield* within(moved, (service) => service.allows(input(child)))).toBe(true)
        expect((yield* within(moved, (service) => service.temporary.list(child)))[0]!.id).not.toBe(original[0]!.id)
      }
      // Returning to the original placement reuses its still-present grant, not either moved bucket.
      expect(yield* within(ref, (service) => service.temporary.list(child))).toEqual(original)
    }),
  )

  it.effect("actual service-owner shutdown clears grants while the same session data survives restart", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const sessions = yield* SessionStore.Service
      const saved = yield* PermissionSaved.Service
      const ref = Location.Ref.make({ directory: AbsolutePath.make("/project") })
      yield* seed(ref.directory)
      const service = AppNodeBuilder.build(LayerNode.group([Agent.node, PluginHooks.node, Permission.node]), [
        Bus.node.replace(Layer.succeed(Bus.Service, bus)),
        SessionStore.node.replace(Layer.succeed(SessionStore.Service, sessions)),
        PermissionSaved.node.replace(Layer.succeed(PermissionSaved.Service, saved)),
        Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(location(ref)))),
      ])
      const previous = yield* Effect.gen(function* () {
        yield* agent()
        const permissions = yield* Permission.Service
        const value = input(root)
        yield* permissions.ask(value)
        yield* permissions.reply({ requestID: value.id!, reply: "session" })
        expect(yield* permissions.allows(input(child))).toBe(true)
        return permissions
      }).pipe(Effect.provide(Layer.fresh(service)), Effect.scoped)
      // This list has no closed-service shortcut: it reads the finalized store, not merely allows()'s latch.
      expect(yield* previous.temporary.list(root)).toEqual([])
      expect(yield* sessions.get(root)).toBeDefined()
      yield* Effect.gen(function* () {
        yield* agent()
        const permissions = yield* Permission.Service
        expect(yield* permissions.temporary.list(root)).toEqual([])
        expect((yield* permissions.ask(input(child))).effect).toBe("ask")
      }).pipe(Effect.provide(Layer.fresh(service)), Effect.scoped)
    }),
  )
})

describe("a temporary decision claims before it grants", () => {
  for (const winner of ["none", "expire", "withdraw"] as const)
    it.effect(
      winner === "none"
        ? "control: a gated root read that nobody races still grants and replies once"
        : `${winner} winning during the root read leaves no grant and only its reject`,
      () =>
        Effect.gen(function* () {
          const map = yield* LocationServiceMap.Service
          const bus = yield* Bus.Service
          const ref = LocationServiceMap.canonical(Location.Ref.make({ directory: AbsolutePath.make("/project") }))
          yield* seed(ref.directory)
          const events: Schema.Schema.Type<typeof replied>[] = []
          const unsubscribe = yield* bus.listen((event) =>
            Effect.sync(() => {
              if (event.type === Permission.Event.Replied.type)
                events.push(Schema.decodeUnknownSync(replied)(event.data))
            }),
          )
          yield* Effect.addFinalizer(() => unsubscribe)
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              gate.armed = undefined
            }),
          )

          yield* Effect.gen(function* () {
            yield* agent()
            const hooks = yield* PluginHooks.Service
            const service = yield* Permission.Service
            const raised = yield* Deferred.make<Permission.Wait>()
            yield* hooks.register("permission", "wait", (event) => Deferred.succeed(raised, event).pipe(Effect.asVoid))
            const asserted = yield* service.assert(input(root)).pipe(Effect.exit, Effect.forkScoped)
            const wait = yield* Deferred.await(raised)

            const entered = yield* Deferred.make<void>()
            const release = yield* Deferred.make<void>()
            gate.armed = { sessionID: root, entered, release }
            const replying = yield* service.reply({ requestID: wait.request.id, reply: "session" }).pipe(
              Effect.as(undefined),
              Effect.catchTag("Permission.NotFoundError", (error) => Effect.succeed(error)),
              Effect.forkScoped,
            )
            // The reply passed its pre-checks and is now blocked inside the root lookup, before any claim.
            yield* Deferred.await(entered)
            if (winner === "expire") expect(yield* wait.expire(() => "No reply in time")).toBe(true)
            if (winner === "withdraw") expect(yield* wait.withdraw).toBe(true)
            yield* Deferred.succeed(release, undefined)

            const outcome = yield* Fiber.join(replying)
            if (winner === "none") expect(outcome).toBeUndefined()
            if (winner !== "none") expect(outcome).toBeInstanceOf(Permission.NotFoundError)
            expect((yield* Fiber.join(asserted))._tag).toBe(winner === "none" ? "Success" : "Failure")
            expect(yield* service.get(wait.request.id)).toBeUndefined()
            expect((yield* service.temporary.list(root)).map((row) => row.resource)).toEqual(
              winner === "none" ? [resource] : [],
            )
            expect(yield* service.allows(input(child))).toBe(winner === "none")
            expect(events).toEqual([
              { sessionID: root, requestID: wait.request.id, reply: winner === "none" ? "once" : "reject" },
            ])
          }).pipe(Effect.provide(map.get(ref)), Effect.scoped)
        }),
    )
})
