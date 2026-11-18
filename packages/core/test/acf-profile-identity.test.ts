import fs from "node:fs/promises"
import path from "node:path"
import { describe, expect, spyOn } from "bun:test"
import { Effect, Equal, Exit, Option, RcMap } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin/service"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionStore } from "@opencode/core/session/store"
import { ProfileIdentity } from "@opencode/core/acf/profiles/identity"
import { ProfileSystem } from "@opencode/core/acf/profiles/system"
import { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import { Tool } from "@opencode/schema/tool"
import { tmpdirScoped } from "./fixture/tmpdir"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, Session.node, SessionStore.node, LocationServiceMap.node]),
    [Global.node.replace(tempGlobalLayer), offlineModels],
  ),
)
const ref = Model.Ref.parse
const id = Agent.ID.make("profiled")
const config = {
  agents: {
    profiled: {
      mode: "primary",
      model_profiles: [
        { alias: "one", model: "test/one#high" },
        { alias: "two", model: "test/two#max" },
      ],
    },
    hidden: { mode: "primary", hidden: true, model: "test/one#high" },
    plain: { mode: "subagent", model: "test/one#high" },
  },
}

const project = Effect.fn("ProfileIdentityTest.project")(function* (configuration: unknown = config) {
  const directory = yield* tmpdirScoped()
  yield* Effect.promise(() => fs.writeFile(path.join(directory.path, "opencode.json"), JSON.stringify(configuration)))
  const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
  const sessions = yield* Session.Service
  const session = yield* sessions.create({ location, agent: id, model: ref("test/two#low") })
  return { session, location }
})

const populate = Effect.fn("ProfileIdentityTest.populate")(function* () {
  const plugins = yield* Plugin.Service
  yield* plugins.awaitActivation
  const providers = yield* Provider.Service
  yield* providers.transform((editor) => {
    for (const model of ["one", "two"]) {
      editor.models.update(Provider.ID.make("test"), Model.ID.make(model), (info) => {
        info.variants = [{ id: Model.VariantID.make("high") }, { id: Model.VariantID.make("max") }]
      })
    }
  })
})

const issuer = Effect.fn("ProfileIdentityTest.issuer")(function* (
  sessionID: Session.ID,
  model: Model.Ref = ref("test/one#high"),
  streamed = true,
) {
  const bus = yield* Bus.Service
  const messageID = SessionMessage.ID.create()
  yield* bus.publish(SessionEvent.Step.Started, {
    sessionID,
    assistantMessageID: messageID,
    agent: id,
    model,
    started: 0,
  })
  if (streamed) yield* bus.publish(SessionEvent.Step.Streamed, { sessionID, assistantMessageID: messageID })
  return {
    sessionID,
    agent: id,
    messageID,
    id: Tool.CallID.make("call_identity"),
    progress: () => Effect.void,
  } satisfies Tool.Context
})

describe("ProfileIdentity read-only P foundation through the real AppNodeBuilder graph", () => {
  it.live("actual target catalogs and stored reads use the pointer default without caller borrowing", () =>
    Effect.gen(function* () {
      const target = yield* project({
        ...config,
        experimental: { acf_role_profiles: true },
        agents: {
          ...config.agents,
          profiled: {
            ...config.agents.profiled,
            system:
              'Common.\n<acf-model ids="test/one">\nOne prompt.\n</acf-model>\n<acf-model ids="test/two">\nTwo prompt.\n</acf-model>\n',
          },
          old: { superseded_by: "profiled#two" },
        },
      })
      const caller = yield* project({
        ...config,
        experimental: { acf_role_profiles: true },
        agents: { ...config.agents, old: { superseded_by: "profiled#one" } },
      })
      const locations = yield* LocationServiceMap.Service
      const sessions = yield* Session.Service
      const scoped = locations.get(target.location)
      yield* populate().pipe(Effect.provide(scoped))
      const empty = yield* sessions.create({ location: target.location, agent: Agent.ID.make("old") })
      const identity = yield* ProfileIdentity.read(empty.id).pipe(Effect.provide(scoped))
      expect(identity.agentID).toBe(id)
      expect(identity.selectedModel).toEqual(ref("test/two#max"))
      for (const activate of [false, true]) {
        const catalog = yield* ProfileIdentity.catalog(Agent.ID.make("old"), {
          location: target.location,
          activate,
        }).pipe(Effect.provide(locations.get(caller.location)))
        expect(catalog).toMatchObject({
          state: "ready",
          agent: { id },
          default: ref("test/two#max"),
          ...(activate ? { selection: ref("test/two#max") } : {}),
        })
        if (catalog.state === "ready") {
          expect(catalog.agent.model).toEqual(ref("test/one#high"))
          expect(catalog.agent.system).toContain("Two prompt.")
          expect(catalog.agent.system).not.toContain("One prompt.")
        }
      }
      expect((yield* sessions.get(empty.id)).agent).toBe(Agent.ID.make("old"))
      expect((yield* sessions.get(empty.id)).model).toBeUndefined()
    }),
  )
  it.live("flag-on config loading receives a non-empty model catalog through the actual plugin graph", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(directory.path, "opencode.json"),
          JSON.stringify({
            experimental: { acf_role_profiles: true },
            providers: { test: { models: { one: {} } } },
            agents: {
              profiled: {
                model: "test/one",
                system: 'Common role.\n<acf-model ids="test/one">\nKnown model.\n</acf-model>\n',
              },
            },
          }),
        ),
      )
      const spy = spyOn(ProfileSystem, "compile")
      yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()))
      const locations = yield* LocationServiceMap.Service
      yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        yield* plugins.awaitActivation
        const agents = yield* Agent.Service
        expect((yield* agents.get(id))?.roleProfiles).toBe(true)
        const load = spy.mock.calls.find(
          (call) => call[1] === undefined && call[2]?.source?.includes("agents.profiled.system"),
        )
        expect(load).toBeDefined()
        expect(load?.[2]?.models?.size).toBeGreaterThan(0)
        expect(load?.[2]?.models?.has("test/one")).toBe(true)
      }).pipe(Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))))
    }),
  )
  it.live("cold passive reads/catalogs never boot or confuse cold with unprofiled", () =>
    Effect.gen(function* () {
      const fixture = yield* project()
      const locations = yield* LocationServiceMap.Service
      expect(yield* RcMap.has(locations.rcMap, LocationServiceMap.canonical(fixture.location))).toBe(false)
      const before = yield* ProfileIdentity.read(fixture.session.id)
      expect(before.selectedModel).toEqual(fixture.session.model)
      expect(before.projectLabel).not.toBe("")
      expect(before.profile).toEqual({ state: "unknown", reason: "catalog-unavailable" })
      expect(yield* ProfileIdentity.catalog(id, { location: fixture.location })).toEqual({
        state: "unavailable",
        reason: "catalog-unavailable",
      })
      expect(yield* RcMap.has(locations.rcMap, LocationServiceMap.canonical(fixture.location))).toBe(false)
      expect(Object.hasOwn(before, "root")).toBe(false)
    }),
  )

  it.live("an acquired/settled target gives current membership for roots and children without changing storage", () =>
    Effect.gen(function* () {
      const fixture = yield* project()
      const locations = yield* LocationServiceMap.Service
      const sessions = yield* Session.Service
      const child = yield* sessions.create({ parentID: fixture.session.id, agent: id, model: ref("test/two#max") })
      const store = yield* SessionStore.Service
      const before = yield* store.get(child.id)
      yield* Effect.gen(function* () {
        yield* populate()
        const root = yield* ProfileIdentity.read(fixture.session.id)
        const value = yield* ProfileIdentity.read(child.id)
        expect(root.profile).toEqual({ state: "known", alias: "two" })
        expect(value.profile).toEqual(root.profile)
        expect(value.parentID).toBe(fixture.session.id)
        expect(value.selectedModel).toEqual(child.model)
        expect(value.served).toEqual({ state: "unknown" })
        expect(Object.hasOwn(value, "root")).toBe(false)
      }).pipe(Effect.provide(locations.get(fixture.location)))
      expect(Equal.equals(yield* store.get(child.id), before)).toBe(true)
    }),
  )

  it.live("a caller's same-named agent cannot stand in for a different target Location", () =>
    Effect.gen(function* () {
      const target = yield* project()
      const caller = yield* project()
      const locations = yield* LocationServiceMap.Service
      const context = yield* issuer(target.session.id)
      yield* Effect.gen(function* () {
        yield* populate()
        const value = yield* ProfileIdentity.read(target.session.id)
        expect(value.profile).toEqual({ state: "unknown", reason: "catalog-unavailable" })
        expect(value.agentLabel).toBeUndefined()
        const snapshot = yield* ProfileIdentity.forCall(context)
        expect(snapshot.agentLabel).toBeUndefined()
        expect(snapshot.served).toMatchObject({ state: "known", model: ref("test/one#high") })
      }).pipe(Effect.provide(locations.get(caller.location)))
      expect(yield* RcMap.has(locations.rcMap, LocationServiceMap.canonical(target.location))).toBe(false)
    }),
  )

  for (const activate of [false, true]) {
    it.live(`P-3 reads an explicit different target from the caller's Location (activate:${activate})`, () =>
      Effect.gen(function* () {
        const target = yield* project()
        const caller = yield* project()
        const locations = yield* LocationServiceMap.Service
        yield* populate().pipe(Effect.provide(locations.get(target.location)))
        yield* Effect.gen(function* () {
          yield* populate()
          const agents = yield* Agent.Service
          yield* agents.transform((editor) =>
            editor.update(id, (agent) => {
              agent.modelProfiles = [
                { alias: "caller-only", model: ref("test/two#high") },
                { alias: "two", model: ref("test/one#high") },
              ]
            }),
          )
          const catalog = yield* ProfileIdentity.catalog(id, {
            location: target.location,
            activate,
            profile: activate ? "two" : undefined,
          })
          expect(catalog.state).toBe("ready")
          if (catalog.state !== "ready") return
          expect(catalog.profiles.map((item) => item.alias)).toEqual(["one", "two"])
          expect(catalog.default).toEqual(ref("test/one#high"))
          expect(catalog.selection).toEqual(activate ? ref("test/two#max") : undefined)
          expect((yield* agents.get(id))?.modelProfiles?.map((item) => item.alias)).toEqual(["caller-only", "two"])
        }).pipe(Effect.provide(locations.get(caller.location)))
      }),
    )
  }

  it.live("pending activation is unavailable rather than an empty authoritative list", () =>
    Effect.gen(function* () {
      const fixture = yield* project()
      const locations = yield* LocationServiceMap.Service
      yield* Effect.gen(function* () {
        yield* populate()
        const plugins = yield* Plugin.Service
        const release = yield* plugins.hold()
        const value = yield* ProfileIdentity.read(fixture.session.id)
        expect(value.profile).toEqual({ state: "unknown", reason: "catalog-unavailable" })
        expect(yield* ProfileIdentity.catalog(id)).toEqual({ state: "unavailable", reason: "catalog-unavailable" })
        yield* release
      }).pipe(Effect.provide(locations.get(fixture.location)))
    }),
  )

  it.live("a loaded and activated project with incomplete source evidence refuses P-2/P-3, not native work", () =>
    Effect.gen(function* () {
      const fixture = yield* project({ ...config, plugins: [" "] })
      const locations = yield* LocationServiceMap.Service
      const sessions = yield* Session.Service
      yield* Effect.gen(function* () {
        yield* populate()
        const plugins = yield* Plugin.Service
        // Readiness has completed, but the real config-source scan cannot establish loss-free evidence.
        yield* plugins.awaitActivation
        expect(yield* RcMap.has(locations.rcMap, LocationServiceMap.canonical(fixture.location))).toBe(true)
        expect(plugins.contextInventory?.().complete).toBe(false)
        expect(plugins.contextInventory?.().reason).toBe("Configured plugin target is empty")
        const agents = yield* Agent.Service
        expect((yield* agents.get(id))?.modelProfiles?.map((item) => item.alias)).toEqual(["one", "two"])
        expect((yield* ProfileIdentity.read(fixture.session.id)).profile).toEqual({
          state: "unknown",
          reason: "catalog-unavailable",
        })
        for (const activate of [false, true])
          expect(yield* ProfileIdentity.catalog(id, { activate })).toEqual({
            state: "unavailable",
            reason: "catalog-unavailable",
          })
        yield* sessions.switchModel({ sessionID: fixture.session.id, model: ref("test/one#high") })
        expect((yield* sessions.get(fixture.session.id)).model).toEqual(ref("test/one#high"))
        expect(yield* agents.get(id)).toBeDefined()
      }).pipe(Effect.provide(locations.get(fixture.location)))
    }),
  )

  it.live("loaded unprofiled is none; missing/retired native IDs fail without default rebinding", () =>
    Effect.gen(function* () {
      const fixture = yield* project()
      const sessions = yield* Session.Service
      const plain = yield* sessions.create({
        location: fixture.location,
        agent: Agent.ID.make("plain"),
        model: ref("test/one"),
      })
      const retired = yield* sessions.create({
        location: fixture.location,
        agent: Agent.ID.make("retired"),
        model: ref("test/one"),
      })
      const locations = yield* LocationServiceMap.Service
      yield* Effect.gen(function* () {
        yield* populate()
        expect((yield* ProfileIdentity.read(plain.id)).profile).toEqual({ state: "none" })
        const result = yield* ProfileIdentity.read(retired.id).pipe(Effect.exit)
        expect(Exit.isFailure(result)).toBe(true)
        expect(Exit.isFailure(result) ? result.cause.toString() : "").toContain("retired")
      }).pipe(Effect.provide(locations.get(fixture.location)))
    }),
  )

  it.live("membership follows live catalog changes, preserving collisions and unrelated keys", () =>
    Effect.gen(function* () {
      const fixture = yield* project()
      const locations = yield* LocationServiceMap.Service
      yield* Effect.gen(function* () {
        yield* populate()
        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(id, (agent) => {
            agent.modelProfiles = [
              { alias: "renamed", model: ref("test/two#max") },
              { alias: "collision", model: ref("test/two#high") },
              { alias: "one", model: ref("test/one#high") },
            ]
          }),
        )
        expect((yield* ProfileIdentity.read(fixture.session.id)).profile).toEqual({
          state: "unknown",
          reason: "ambiguous",
        })
        const catalog = yield* ProfileIdentity.catalog(id)
        expect(catalog.state === "ready" ? catalog.default : "unavailable").toBeUndefined()
        expect(yield* agents.get(id)).toBeDefined()
        yield* agents.transform((editor) =>
          editor.update(id, (agent) => {
            agent.modelProfiles = [{ alias: "renamed", model: ref("test/two#max") }]
          }),
        )
        expect((yield* ProfileIdentity.read(fixture.session.id)).profile).toEqual({ state: "known", alias: "renamed" })
        yield* agents.transform((editor) =>
          editor.update(id, (agent) => {
            agent.modelProfiles = [{ alias: "one", model: ref("test/one#high") }]
          }),
        )
        expect((yield* ProfileIdentity.read(fixture.session.id)).profile).toEqual({
          state: "unknown",
          reason: "unlisted",
        })
      }).pipe(Effect.provide(locations.get(fixture.location)))
    }),
  )

  for (const profile of [undefined, "b"]) {
    it.live(
      `active P-3 refuses a colliding ${profile === undefined ? "default" : "named alias"} with CatalogError`,
      () =>
        Effect.gen(function* () {
          const fixture = yield* project()
          const locations = yield* LocationServiceMap.Service
          yield* Effect.gen(function* () {
            yield* populate()
            const agents = yield* Agent.Service
            yield* agents.transform((editor) =>
              editor.update(id, (agent) => {
                agent.modelProfiles = [
                  { alias: "a", model: ref("test/one#high") },
                  { alias: "b", model: ref("test/one#max") },
                  { alias: "safe", model: ref("test/two#max") },
                ]
              }),
            )
            const valid = yield* ProfileIdentity.catalog(id, { activate: true, profile: "safe" })
            expect(valid.state === "ready" ? valid.selection : undefined).toEqual(ref("test/two#max"))
            const result = yield* ProfileIdentity.catalog(id, { activate: true, profile }).pipe(Effect.exit)
            expect(Exit.isFailure(result)).toBe(true)
            expect(Option.getOrUndefined(Exit.findErrorOption(result))).toBeInstanceOf(ProfileIdentity.CatalogError)
            expect(Exit.isFailure(result) ? result.cause.toString() : "").toContain(
              "Ambiguous model profile for test/one",
            )
            expect((yield* agents.get(id))?.modelProfiles).toHaveLength(3)
          }).pipe(Effect.provide(locations.get(fixture.location)))
        }),
    )
  }

  it.live("active P-3 resolves the normalized list, exact alias and supported variant", () =>
    Effect.gen(function* () {
      const fixture = yield* project()
      const locations = yield* LocationServiceMap.Service
      // The target has no native parent/session fabricated for the Location.Ref operation.
      yield* populate().pipe(Effect.provide(locations.get(fixture.location)))
      const catalog = yield* ProfileIdentity.catalog(id, { location: fixture.location, activate: true, profile: "two" })
      expect(catalog.state).toBe("ready")
      if (catalog.state !== "ready") return
      expect(catalog.profiles.map((item) => item.alias)).toEqual(["one", "two"])
      expect(catalog.default).toEqual(ref("test/one#high"))
      expect(catalog.selection).toEqual(ref("test/two#max"))
      const invalid = yield* ProfileIdentity.catalog(id, {
        location: fixture.location,
        activate: true,
        profile: "TWO",
      }).pipe(Effect.exit)
      expect(Exit.isFailure(invalid)).toBe(true)
      yield* Agent.Service.use((agents) =>
        agents.transform((editor) =>
          editor.update(id, (agent) => {
            agent.modelProfiles = [{ alias: "bad", model: ref("test/one#unsupported") }]
          }),
        ),
      ).pipe(Effect.provide(locations.get(fixture.location)))
      const unsupported = yield* ProfileIdentity.catalog(id, { location: fixture.location, activate: true }).pipe(
        Effect.exit,
      )
      expect(Exit.isFailure(unsupported)).toBe(true)
      expect(Exit.isFailure(unsupported) ? unsupported.cause.toString() : "").toContain("unsupported")
    }),
  )

  it.live("P-3 alone explicitly boots a cold Location and preflights before creating any Session", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(directory.path, "opencode.json"),
          JSON.stringify({
            ...config,
            providers: {
              test: {
                models: {
                  one: { variants: [{ id: "high" }] },
                  two: { variants: [{ id: "max" }] },
                },
              },
            },
          }),
        ),
      )
      const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
      const locations = yield* LocationServiceMap.Service
      const sessions = yield* SessionStore.Service
      expect(yield* RcMap.has(locations.rcMap, LocationServiceMap.canonical(location))).toBe(false)
      expect(yield* sessions.list({ directory: location.directory })).toEqual([])
      const result = yield* ProfileIdentity.catalog(id, { location, activate: true, profile: "two" })
      expect(result.state).toBe("ready")
      expect(result.state === "ready" ? result.selection : undefined).toEqual(ref("test/two#max"))
      expect(yield* RcMap.has(locations.rcMap, LocationServiceMap.canonical(location))).toBe(true)
      const passive = yield* ProfileIdentity.catalog(id, { location })
      expect(passive.state).toBe("ready")
      expect(passive.state === "ready" ? passive.profiles.map((item) => item.alias) : []).toEqual(["one", "two"])
      expect(passive.state === "ready" ? passive.selection : "unavailable").toBeUndefined()
      expect(yield* sessions.list({ directory: location.directory })).toEqual([])
    }),
  )

  it.live("a missing explicit selection reads the native effective agent default without storing it", () =>
    Effect.gen(function* () {
      const fixture = yield* project()
      const sessions = yield* Session.Service
      const root = yield* sessions.create({ location: fixture.location, agent: id })
      const locations = yield* LocationServiceMap.Service
      yield* Effect.gen(function* () {
        yield* populate()
        const value = yield* ProfileIdentity.read(root.id)
        expect(value.selectedModel).toEqual(ref("test/one#high"))
        expect(value.profile).toEqual({ state: "known", alias: "one" })
      }).pipe(Effect.provide(locations.get(fixture.location)))
      expect((yield* sessions.get(root.id)).model).toBeUndefined()
    }),
  )

  it.live("P-1 reads streamed-but-not-completed issuer, never later selected model; snapshots stay frozen", () =>
    Effect.gen(function* () {
      const fixture = yield* project()
      const context = yield* issuer(fixture.session.id)
      const before = yield* ProfileIdentity.forCall(context)
      const locations = yield* LocationServiceMap.Service
      yield* Effect.gen(function* () {
        yield* populate()
        const scoped = yield* ProfileIdentity.forCall(context)
        expect(scoped.agentLabel).toBe(Agent.Name.make("profiled"))
        expect(scoped.served).toEqual(before.served)
      }).pipe(Effect.provide(locations.get(fixture.location)))
      expect(before.scope).toBe("attempt")
      expect(before.selectedModel).toBeUndefined()
      expect(before.profile).toEqual({ state: "unknown", reason: "selection-unavailable" })
      expect(before.served).toEqual({
        state: "known",
        model: ref("test/one#high"),
        assistantMessageID: context.messageID,
      })
      const sessions = yield* Session.Service
      yield* sessions.switchModel({ sessionID: fixture.session.id, model: ref("test/two#max") })
      const after = yield* ProfileIdentity.forCall(context)
      expect(after.served).toEqual(before.served)
      expect(AcfAgentIdentity.format(before, "attempt")).toContain("profiled:one@")
      const store = yield* SessionStore.Service
      const message = yield* store.message(context.messageID)
      expect(message?.message.type === "assistant" ? message.message.time.completed : "wrong type").toBeUndefined()
    }),
  )

  it.live("P-1 rejects fabricated, unstreamed, conflicting-session and conflicting-agent evidence", () =>
    Effect.gen(function* () {
      const fixture = yield* project()
      const other = yield* project()
      const context = yield* issuer(fixture.session.id)
      const pending = yield* issuer(fixture.session.id, ref("test/two#max"), false)
      for (const input of [
        { ...context, messageID: SessionMessage.ID.create() },
        pending,
        { ...context, sessionID: other.session.id },
        { ...context, agent: Agent.ID.make("other") },
      ]) {
        const result = yield* ProfileIdentity.forCall(input).pipe(Effect.exit)
        expect(Exit.isFailure(result)).toBe(true)
        expect(Option.getOrUndefined(Exit.findErrorOption(result))).toBeInstanceOf(ProfileIdentity.EvidenceError)
      }
    }),
  )

  it.live("P-1 reads the accepted attempt after a pre-acceptance retry replaces the same header", () =>
    Effect.gen(function* () {
      const fixture = yield* project()
      const context = yield* issuer(fixture.session.id, ref("test/one#high"), false)
      const bus = yield* Bus.Service
      yield* bus.publish(SessionEvent.Step.Started, {
        sessionID: context.sessionID,
        assistantMessageID: context.messageID,
        agent: context.agent,
        model: ref("test/two#max"),
        started: 1,
      })
      yield* bus.publish(SessionEvent.Step.Streamed, {
        sessionID: context.sessionID,
        assistantMessageID: context.messageID,
      })
      expect((yield* ProfileIdentity.forCall(context)).served).toEqual({
        state: "known",
        model: ref("test/two#max"),
        assistantMessageID: context.messageID,
      })
    }),
  )
})
