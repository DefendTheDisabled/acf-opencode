import { expect, spyOn } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin/service"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionStore } from "@opencode/core/session/store"
import { ProfileIdentity } from "@opencode/core/acf/profiles/identity"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"
import { tmpdirScoped } from "./fixture/tmpdir"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, Session.node, SessionStore.node, LocationServiceMap.node]),
    [Global.node.replace(tempGlobalLayer), offlineModels],
  ),
)
const id = Agent.ID.make("actor")
const ref = Model.Ref.parse
const rule = (effect: "ask" | "deny" | "allow") => ({ action: "restricted", resource: "*", effect })
const location = Effect.fn("ProfilePermissionTest.location")(function* () {
  const directory = yield* tmpdirScoped()
  yield* Effect.promise(() =>
    fs.writeFile(
      path.join(directory.path, "opencode.json"),
      JSON.stringify({
        agents: { actor: { mode: "all", permissions: [{ action: "restricted", resource: "*", effect: "ask" }] } },
      }),
    ),
  )
  return Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
})
const issuer = Effect.fn("ProfilePermissionTest.issuer")(function* (sessionID: Session.ID, model: Model.Ref) {
  const messageID = SessionMessage.ID.create()
  const bus = yield* Bus.Service
  yield* bus.publish(SessionEvent.Step.Started, {
    sessionID,
    assistantMessageID: messageID,
    agent: id,
    model,
    started: 0,
  })
  yield* bus.publish(SessionEvent.Step.Streamed, { sessionID, assistantMessageID: messageID })
  return { type: "tool" as const, messageID, id: "call_permission" }
})
const setup = Effect.fn("ProfilePermissionTest.setup")(function* (target: Location.Ref, enabled = true) {
  yield* Plugin.awaitActivation
  const agents = yield* Agent.Service
  yield* agents.transform((editor) => {
    Agent.profiles(editor, { enabled })
    editor.update(id, (agent) => {
      agent.modelPermissions = enabled ? { "test/m": [rule("ask")], "test/n": [rule("ask")] } : undefined
    })
  })
  const sessions = yield* Session.Service
  const root = yield* sessions.create({ location: target, agent: id, model: ref("test/m") })
  const child = yield* sessions.create({ parentID: root.id, agent: id, model: ref("test/n") })
  const permissions = yield* Permission.Service
  const spy = spyOn(ProfileIdentity, "issuing")
  yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()))
  return { agents, sessions, root, child, permissions, spy }
})

for (const decision of ["always", "session"] as const)
  it.live(
    `${decision} reuses validated same-model facts to auto-settle native sibling asks without a wait-time read`,
    () =>
      Effect.gen(function* () {
        const target = yield* location()
        const locations = yield* LocationServiceMap.Service
        yield* Effect.gen(function* () {
          const value = yield* setup(target)
          const first = yield* value.permissions.ask({
            sessionID: value.root.id,
            agent: id,
            action: "restricted",
            resources: ["covered"],
            save: ["covered"],
            source: yield* issuer(value.root.id, ref("test/m")),
          })
          const sibling = yield* value.permissions.ask({
            sessionID: value.child.id,
            agent: id,
            action: "restricted",
            resources: ["covered"],
            save: ["covered"],
            source: yield* issuer(value.child.id, ref("test/m#high")),
          })
          expect(first.effect).toBe("ask")
          expect(sibling.effect).toBe("ask")
          const reads = value.spy.mock.calls.length
          expect(reads).toBe(2)
          yield* value.permissions.reply({ requestID: first.id, reply: decision })
          expect(yield* value.permissions.list()).toEqual([])
          expect(value.spy.mock.calls.length).toBe(reads)
        }).pipe(Effect.provide(locations.get(target)))
      }),
  )

it.live("a different served model's current deny survives a covering grant and later session-model selection", () =>
  Effect.gen(function* () {
    const target = yield* location()
    const locations = yield* LocationServiceMap.Service
    yield* Effect.gen(function* () {
      const value = yield* setup(target)
      const first = yield* value.permissions.ask({
        sessionID: value.root.id,
        agent: id,
        action: "restricted",
        resources: ["covered"],
        save: ["covered"],
        source: yield* issuer(value.root.id, ref("test/m")),
      })
      const sibling = yield* value.permissions.ask({
        sessionID: value.child.id,
        agent: id,
        action: "restricted",
        resources: ["covered"],
        source: yield* issuer(value.child.id, ref("test/n")),
      })
      yield* value.agents.transform((editor) =>
        editor.update(id, (agent) => {
          agent.modelPermissions = { "test/m": [rule("ask")], "test/n": [rule("deny")] }
        }),
      )
      yield* value.sessions.switchModel({ sessionID: value.child.id, model: ref("test/m") })
      const reads = value.spy.mock.calls.length
      yield* value.permissions.reply({ requestID: first.id, reply: "always" })
      expect((yield* value.permissions.list()).map((item) => item.id)).toEqual([sibling.id])
      expect(value.spy.mock.calls.length).toBe(reads)
      yield* value.permissions.reply({ requestID: sibling.id, reply: "once" })
      expect(yield* value.permissions.list()).toEqual([])
    }).pipe(Effect.provide(locations.get(target)))
  }),
)

it.live("a different-model ask outside the grant scope stays pending under native approval precedence", () =>
  Effect.gen(function* () {
    const target = yield* location()
    const locations = yield* LocationServiceMap.Service
    yield* Effect.gen(function* () {
      const value = yield* setup(target)
      const first = yield* value.permissions.ask({
        sessionID: value.root.id,
        agent: id,
        action: "restricted",
        resources: ["covered"],
        save: ["covered"],
        source: yield* issuer(value.root.id, ref("test/m")),
      })
      const sibling = yield* value.permissions.ask({
        sessionID: value.child.id,
        agent: id,
        action: "restricted",
        resources: ["outside"],
        source: yield* issuer(value.child.id, ref("test/n")),
      })
      const reads = value.spy.mock.calls.length
      yield* value.permissions.reply({ requestID: first.id, reply: "session" })
      expect((yield* value.permissions.list()).map((item) => item.id)).toEqual([sibling.id])
      expect(value.spy.mock.calls.length).toBe(reads)
    }).pipe(Effect.provide(locations.get(target)))
  }),
)

it.live("a covering saved grant satisfies a different-model ASK by unchanged native precedence", () =>
  Effect.gen(function* () {
    const target = yield* location()
    const locations = yield* LocationServiceMap.Service
    yield* Effect.gen(function* () {
      const value = yield* setup(target)
      const first = yield* value.permissions.ask({
        sessionID: value.root.id,
        agent: id,
        action: "restricted",
        resources: ["covered"],
        save: ["covered"],
        source: yield* issuer(value.root.id, ref("test/m")),
      })
      const sibling = yield* value.permissions.ask({
        sessionID: value.child.id,
        agent: id,
        action: "restricted",
        resources: ["covered"],
        source: yield* issuer(value.child.id, ref("test/n")),
      })
      expect(sibling.effect).toBe("ask")
      const reads = value.spy.mock.calls.length
      yield* value.permissions.reply({ requestID: first.id, reply: "always" })
      expect(yield* value.permissions.list()).toEqual([])
      expect(value.spy.mock.calls.length).toBe(reads)
    }).pipe(Effect.provide(locations.get(target)))
  }),
)

it.live(
  "action-level relevance skips an unrelated source read and refuses matching source-less checks before Asked",
  () =>
    Effect.gen(function* () {
      const target = yield* location()
      const locations = yield* LocationServiceMap.Service
      yield* Effect.gen(function* () {
        const value = yield* setup(target)
        const unrelated = yield* value.permissions.ask({
          sessionID: value.root.id,
          agent: id,
          action: "unrelated",
          resources: ["resource"],
          source: { type: "tool", messageID: "not_an_assistant", id: "native_check" },
        })
        expect(unrelated.effect).toBe("allow")
        expect(value.spy.mock.calls.length).toBe(0)
        expect(yield* value.permissions.list()).toEqual([])
        const matching = yield* value.permissions.ask({
          sessionID: value.root.id,
          agent: id,
          action: "restricted",
          resources: ["resource"],
        })
        expect(matching.effect).toBe("deny")
        expect(yield* value.permissions.list()).toEqual([])
        expect(value.spy.mock.calls.length).toBe(0)
      }).pipe(Effect.provide(locations.get(target)))
    }),
)

it.live("a pre-fact ask remains visible and answerable when model rules appear", () =>
  Effect.gen(function* () {
    const target = yield* location()
    const locations = yield* LocationServiceMap.Service
    yield* Effect.gen(function* () {
      const value = yield* setup(target, false)
      const older = yield* value.permissions.ask({
        sessionID: value.child.id,
        agent: id,
        action: "restricted",
        resources: ["covered"],
        source: yield* issuer(value.child.id, ref("test/n")),
      })
      expect(value.spy.mock.calls.length).toBe(0)
      yield* value.agents.transform((editor) => {
        Agent.profiles(editor, { enabled: true })
        editor.update(id, (agent) => {
          agent.modelPermissions = { "test/m": [rule("ask")], "test/n": [rule("ask")] }
        })
      })
      const first = yield* value.permissions.ask({
        sessionID: value.root.id,
        agent: id,
        action: "restricted",
        resources: ["covered"],
        save: ["covered"],
        source: yield* issuer(value.root.id, ref("test/m")),
      })
      const reads = value.spy.mock.calls.length
      yield* value.permissions.reply({ requestID: first.id, reply: "always" })
      expect((yield* value.permissions.list()).map((item) => item.id)).toEqual([older.id])
      expect(value.spy.mock.calls.length).toBe(reads)
      yield* value.permissions.reply({ requestID: older.id, reply: "once" })
      expect(yield* value.permissions.list()).toEqual([])
    }).pipe(Effect.provide(locations.get(target)))
  }),
)

it.live("the no-profiles path keeps native sibling settlement with zero issuing reads", () =>
  Effect.gen(function* () {
    const target = yield* location()
    const locations = yield* LocationServiceMap.Service
    yield* Effect.gen(function* () {
      const value = yield* setup(target, false)
      const input = {
        agent: id,
        action: "restricted",
        resources: ["covered"],
        save: ["covered"],
        source: { type: "tool" as const, messageID: "native_check", id: "call_native" },
      }
      const first = yield* value.permissions.ask({ ...input, sessionID: value.root.id })
      const sibling = yield* value.permissions.ask({ ...input, sessionID: value.child.id })
      const before = yield* value.permissions.get(sibling.id)
      expect(JSON.stringify(before)).toBe(
        JSON.stringify({
          id: sibling.id,
          sessionID: value.child.id,
          action: input.action,
          resources: input.resources,
          save: input.save,
          source: input.source,
        }),
      )
      yield* value.permissions.reply({ requestID: first.id, reply: "session" })
      expect(yield* value.permissions.list()).toEqual([])
      expect(value.spy.mock.calls.length).toBe(0)
    }).pipe(Effect.provide(locations.get(target)))
  }),
)
