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
// Permission services, as production does; Bus, sessions and saved approvals are the one shared global instance,
// so a grant can only survive an unload if Permission ownership is wrong.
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
        ).pipe(Layer.fresh) as unknown as Layer.Layer<LocationServices, FileSystem.DirectoryNotFoundError>,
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
const agent = Effect.gen(function* () {
  const agents = yield* Agent.Service
  yield* agents.transform((editor) =>
    editor.update(Agent.ID.make("test"), (value) => {
      value.permissions = []
    }),
  )
})

function within<A, E>(ref: Location.Ref, use: (service: Permission.Interface) => Effect.Effect<A, E>) {
  return Effect.gen(function* () {
    const map = yield* LocationServiceMap.Service
    return yield* Effect.gen(function* () {
      yield* agent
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
      `idle unload ${idle === "default" ? "discards" : "is disabled and keeps"} the conversation grant (location_idle_timeout ${idle === "default" ? "unset: 60 minutes" : "false"})`,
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
          expect(rows.map((row) => row.rootID)).toEqual(idle === "disabled" ? [root] : [])
          expect(yield* within(ref, (service) => service.allows(input(child)))).toBe(idle === "disabled")
          if (idle === "disabled") return

          // The replacement service is fully usable: only the unloaded grant is gone, not the ability to approve.
          yield* grant(ref)
          expect(yield* within(ref, (service) => service.allows(input(child)))).toBe(true)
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
            yield* agent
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
