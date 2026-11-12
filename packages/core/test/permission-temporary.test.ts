import { describe, expect, test } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { PermissionSaved } from "@opencode/core/permission/saved"
import { PermissionTemporary } from "@opencode/core/permission/temporary"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { eq } from "drizzle-orm"
import { Clock, Effect, Layer, Schema } from "effect"
import os from "node:os"
import path from "node:path"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"

const directory = AbsolutePath.make(path.join(os.tmpdir(), "cp107-project"))
const root = Session.ID.make("ses_temp_root")
const child = Session.ID.make("ses_temp_child")
const grandchild = Session.ID.make("ses_temp_grandchild")
const other = Session.ID.make("ses_temp_other_root")
const action = "external_directory"
const resource = "C:/admin/job/*"
const legacy = Schema.Struct({
  sessionID: Schema.String,
  requestID: Schema.String,
  reply: Schema.Literals(["once", "always", "reject"]),
})

function graph(current = directory) {
  return AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, SessionStore.node, PermissionSaved.node, Agent.node, Permission.node]),
    [Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(location({ directory: current }))))],
  )
}
const layer = graph()
const it = testEffect(layer)

function rules(value: Permission.Ruleset, id = "test") {
  return Effect.gen(function* () {
    const agents = yield* Agent.Service
    yield* agents.transform((editor) =>
      editor.update(Agent.ID.make(id), (agent) => {
        agent.permissions = [...value]
      }),
    )
  })
}

function seed() {
  return Effect.gen(function* () {
    const database = yield* Database.Service
    yield* database.db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* database.db
      .insert(SessionTable)
      .values(
        [{ id: root }, { id: child, parent_id: root }, { id: grandchild, parent_id: child }, { id: other }].map(
          (row) => ({
            project_id: Project.ID.global,
            directory,
            slug: row.id,
            title: row.id,
            version: "test",
            agent: Agent.ID.make("test"),
            ...row,
          }),
        ),
      )
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* rules([])
    yield* rules([], "restricted")
  })
}

function input(sessionID = root, extra: Partial<Permission.AssertInput> = {}): Permission.AssertInput {
  return { id: Permission.ID.create(), sessionID, action, resources: [resource], save: [resource], ...extra }
}

function grant(extra: Partial<Permission.AssertInput> = {}) {
  return Effect.gen(function* () {
    const service = yield* Permission.Service
    const value = input(root, extra)
    expect((yield* service.ask(value)).effect).toBe("ask")
    yield* service.reply({ requestID: value.id!, reply: "session" })
    return service
  })
}

describe("temporary conversation approvals", () => {
  it.effect("covers the root and nested subagents, not another root or action, and never saves to DB", () =>
    Effect.gen(function* () {
      yield* seed()
      const created = yield* Clock.currentTimeMillis
      const service = yield* grant()
      const rows = yield* service.temporary.list(child)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ rootID: root, action, resource, time: { created } })
      expect(yield* service.temporary.list(other)).toEqual([])
      expect(yield* service.allows(input(root))).toBe(true)
      expect(yield* service.allows(input(grandchild, { resources: ["C:/admin/job/deep.txt"] }))).toBe(true)
      expect(yield* service.allows(input(other))).toBe(false)
      expect(yield* service.allows(input(child, { action: "edit" }))).toBe(false)
      const saved = yield* PermissionSaved.Service
      expect(yield* saved.list({ projectID: Project.ID.global })).toEqual([])
    }),
  )

  it.effect("agent deny wins even after the family has an approval", () =>
    Effect.gen(function* () {
      yield* seed()
      const service = yield* grant()
      yield* rules([{ action, resource: "C:/admin/*", effect: "deny" }], "restricted")
      expect(yield* service.allows(input(child, { agent: Agent.ID.make("restricted") }))).toBe(false)
      expect((yield* service.ask(input(child, { agent: Agent.ID.make("restricted") }))).effect).toBe("deny")
      expect(yield* service.allows(input(child))).toBe(true)
    }),
  )

  it.effect("stores exact named scopes and retains CP062 conservative pattern matching", () =>
    Effect.gen(function* () {
      yield* seed()
      const scopes = ["C:/admin/first?.txt", "C:/named[folder]/*"]
      const service = yield* grant({ resources: ["C:/admin/first1.txt"], save: scopes })
      expect((yield* service.temporary.list(root)).map((row) => row.resource)).toEqual(scopes)
      expect(yield* service.allows(input(child, { resources: ["C:/admin/first2.txt"] }))).toBe(true)
      expect(
        yield* service.allows(
          input(child, {
            resources: ["C:/admin/first*.txt"],
            metadata: {
              [Permission.PATTERNS]: ["C:/admin/first*.txt"],
              [Permission.PREFIXES]: { "C:/admin/first*.txt": 9 },
            },
          }),
        ),
      ).toBe(false)
      expect(yield* service.allows(input(child, { resources: ["C:/named[folder]/file.txt"] }))).toBe(true)
    }),
  )

  it.effect("removal matches both root and ID, is idempotent, and stops future temporary use", () =>
    Effect.gen(function* () {
      yield* seed()
      const service = yield* grant()
      const row = (yield* service.temporary.list(root))[0]!
      expect(yield* service.temporary.remove({ sessionID: other, id: row.id })).toBe(false)
      expect(yield* service.allows(input(child))).toBe(true)
      expect(yield* service.temporary.remove({ sessionID: child, id: row.id })).toBe(true)
      expect(yield* service.temporary.remove({ sessionID: child, id: row.id })).toBe(false)
      expect(yield* service.temporary.list(root)).toEqual([])
      expect(yield* service.allows(input(root))).toBe(false)
    }),
  )

  it.effect("removal does not revoke an independently saved rule", () =>
    Effect.gen(function* () {
      yield* seed()
      const service = yield* grant()
      const row = (yield* service.temporary.list(root))[0]!
      const saved = yield* PermissionSaved.Service
      yield* saved.add({ projectID: Project.ID.global, action, resources: [resource] })
      yield* service.temporary.remove({ sessionID: root, id: row.id })
      expect(yield* service.allows(input(root))).toBe(true)
    }),
  )

  it.effect("same-family pending sweep honors its recorded agent and emits only old-client replies", () =>
    Effect.gen(function* () {
      yield* seed()
      const service = yield* Permission.Service
      const bus = yield* Bus.Service
      const events: Schema.Schema.Type<typeof legacy>[] = []
      const unsubscribe = yield* bus.listen((event) =>
        Effect.sync(() => {
          if (event.type === Permission.Event.Replied.type) events.push(Schema.decodeUnknownSync(legacy)(event.data))
        }),
      )
      yield* Effect.addFinalizer(() => unsubscribe)
      const first = input()
      const covered = input(child)
      const denied = input(grandchild, { agent: Agent.ID.make("restricted") })
      const peer = input(other)
      const uncovered = input(child, { resources: ["C:/different/*"] })
      for (const value of [first, covered, denied, peer, uncovered])
        expect((yield* service.ask(value)).effect).toBe("ask")
      yield* rules([{ action, resource: "*", effect: "deny" }], "restricted")
      yield* service.reply({ requestID: first.id!, reply: "session" })
      expect((yield* service.list()).map((row) => row.id).toSorted()).toEqual(
        [denied.id!, peer.id!, uncovered.id!].toSorted(),
      )
      expect(events).toEqual([
        { sessionID: root, requestID: first.id!, reply: "once" },
        { sessionID: child, requestID: covered.id!, reply: "once" },
      ])
    }),
  )

  it.effect("Always still sweeps another root; Reject still batches only the exact session", () =>
    Effect.gen(function* () {
      yield* seed()
      const service = yield* Permission.Service
      const first = input()
      const peer = input(other)
      yield* service.ask(first)
      yield* service.ask(peer)
      yield* service.reply({ requestID: first.id!, reply: "always" })
      expect(yield* service.list()).toEqual([])
      const rejected = input(root, { action: "deploy" })
      const sibling = input(root, { action: "deploy" })
      const descendant = input(child, { action: "deploy" })
      for (const value of [rejected, sibling, descendant]) yield* service.ask(value)
      yield* service.reply({ requestID: rejected.id!, reply: "reject", message: "Use staging" })
      expect((yield* service.list()).map((row) => row.id)).toEqual([descendant.id!])
    }),
  )

  for (const save of [undefined, []])
    it.effect(
      `unsupported session choice (${save === undefined ? "absent" : "empty"} save) leaves the ask unclaimed`,
      () =>
        Effect.gen(function* () {
          yield* seed()
          const service = yield* Permission.Service
          const value = input(root, { save })
          yield* service.ask(value)
          const error = yield* service.reply({ requestID: value.id!, reply: "session" }).pipe(Effect.flip)
          expect(error).toBeInstanceOf(Permission.InvalidDecisionError)
          expect(yield* service.get(value.id!)).toBeDefined()
          expect(yield* service.temporary.list(root)).toEqual([])
          yield* service.reply({ requestID: value.id!, reply: "once" })
          expect(yield* service.get(value.id!)).toBeUndefined()
        }),
    )

  it.effect("missing ancestry fails before claim and does not suppress independent saved rules", () =>
    Effect.gen(function* () {
      yield* seed()
      const service = yield* Permission.Service
      const value = input(child)
      yield* service.ask(value)
      const database = yield* Database.Service
      yield* database.db
        .update(SessionTable)
        .set({ parent_id: Session.ID.make("ses_missing_parent") })
        .where(eq(SessionTable.id, child))
        .run()
        .pipe(Effect.orDie)
      expect(yield* service.reply({ requestID: value.id!, reply: "session" }).pipe(Effect.flip)).toBeInstanceOf(
        Permission.InvalidDecisionError,
      )
      expect(yield* service.get(value.id!)).toBeDefined()
      yield* grant()
      // The family now has a grant, but the broken child cannot reach its root, so it receives no temporary rule.
      expect(yield* service.allows(input(child))).toBe(false)
      const saved = yield* PermissionSaved.Service
      yield* saved.add({ projectID: Project.ID.global, action, resources: [resource] })
      expect(yield* service.allows(input(child))).toBe(true)
    }),
  )

  it.effect("a fresh service root has no grant; closing a Location alone does not erase its rows", () =>
    Effect.gen(function* () {
      yield* seed()
      const service = yield* grant()
      expect(yield* service.allows(input(root))).toBe(true)
      yield* Effect.gen(function* () {
        yield* seed()
        const fresh = yield* Permission.Service
        expect(yield* fresh.temporary.list(root)).toEqual([])
        expect(yield* fresh.allows(input(root))).toBe(false)
      }).pipe(Effect.provide(Layer.fresh(layer)))
      yield* service.close
      expect(yield* service.allows(input(root))).toBe(false)
      expect(yield* service.temporary.list(root)).toHaveLength(1)
    }),
  )

  it.effect("overlapping approvals deduplicate exact rows and final removal prunes the root bucket", () =>
    Effect.gen(function* () {
      yield* seed()
      const service = yield* grant()
      const temporary = yield* PermissionTemporary.Service
      const bucket = temporary.at({ directory })
      expect(bucket.has()).toBe(true)
      const original = (yield* service.temporary.list(root))[0]!
      const value = input(child, { resources: ["C:/second/*"], save: [resource, "C:/second/*", resource] })
      expect((yield* service.ask(value)).effect).toBe("ask")
      yield* service.reply({ requestID: value.id!, reply: "session" })
      const rows = yield* service.temporary.list(root)
      expect(rows).toHaveLength(2)
      expect(rows[0]).toEqual(original)
      for (const row of rows) expect(yield* service.temporary.remove({ sessionID: child, id: row.id })).toBe(true)
      expect(yield* service.temporary.list(root)).toEqual([])
      expect(bucket.has()).toBe(false)
      expect(yield* service.allows(input(child))).toBe(false)
    }),
  )

  test("the independently frozen old decoder accepts Once but rejects the new input literal", () => {
    expect(Schema.is(legacy)({ sessionID: root, requestID: "per_control", reply: "once" })).toBe(true)
    expect(Schema.is(legacy)({ sessionID: root, requestID: "per_control", reply: "session" })).toBe(false)
    expect(Schema.is(Permission.Reply)("session")).toBe(false)
  })
})
