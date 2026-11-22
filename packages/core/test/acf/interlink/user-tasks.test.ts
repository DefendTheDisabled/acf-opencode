// CP-ocp-121 U1: User Tasks, tasks to the user, through the real graph: the switch (test 21), the record, send, replay
// at the cap (4), cancel, the peer path unchanged (5), the subagent refusal before permission (14), permission (15),
// readiness (18), refusals (19) and restart (1). Every case has a confusable control.
import path from "path"
import { beforeEach, describe, expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Effect, Fiber, Stream } from "effect"
import { Info } from "@opencode/schema/config"
import { AcfUserTasks } from "@opencode/schema/acf-user-tasks"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigIntegration } from "@opencode/core/config/integration"
import { Database } from "@opencode/core/database/database"
import { Integration } from "@opencode/core/integration"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { it } from "../../lib/effect"
import {
  asked,
  call,
  configuration,
  enabled,
  execution,
  graphAt,
  location,
  party,
  pendingAsks,
  ref,
  reply,
  scope,
  step,
  text,
  withDir,
  withSettings,
  type Party,
} from "./harness"

beforeEach(() => {
  execution.running.clear()
  execution.stopping.clear()
  execution.wakes.length = 0
  execution.interrupts.length = 0
})

const on = { enabled: true, user_tasks: true }
/** The stock agents, with User Tasks on unless `interlink` is given. */
const config = (input: { interlink?: Record<string, unknown>; agents?: Record<string, unknown> } = {}) => ({
  ...configuration,
  agents: { ...configuration.agents, ...input.agents },
  interlink: input.interlink ?? on,
})

const userTask = (from: Party, prompt: string, extra: Record<string, unknown> = {}, options = {}) =>
  call(from, "interlink", { kind: "task", user: true, prompt, ...extra }, options)

const rows = (sessionID?: string) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const exists = yield* db
      .all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_acf_user_task'`)
      .pipe(Effect.orDie)
    if (exists.length === 0) return []
    return yield* db
      .all<{
        id: string
        sender_session: string
        sender_message: string
        sender_call: string
        subject: string
        state: string
      }>(
        sessionID === undefined
          ? sql`SELECT id, sender_session, sender_message, sender_call, subject, state FROM _acf_user_task ORDER BY time_created`
          : sql`SELECT id, sender_session, sender_message, sender_call, subject, state FROM _acf_user_task WHERE sender_session = ${sessionID} ORDER BY time_created`,
      )
      .pipe(Effect.orDie)
  })

const nativeTable = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  const found = yield* db
    .all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_acf_interlink'`)
    .pipe(Effect.orDie)
  return found.length > 0
})

/** Forces the Location to reload its configuration files, as a file watch would. */
const reload = (scoped: Party["scoped"]) =>
  Config.Service.use((config) => {
    if (!config.integration) return Effect.die("native integration reload is absent")
    const id = Integration.ID.make("user-tasks-test-reload")
    return config.integration(
      id,
      new ConfigIntegration.Document({
        type: "document",
        integrationID: id,
        connection: { type: "env", name: "USER_TASKS_TEST_NO_CREDENTIALS" },
        info: new Info({}),
      }),
    )
  }).pipe(Effect.provide(scoped))

/** The tool definitions a request of this party is offered, as the native snapshot emits them. */
const definitions = (from: Party) =>
  Effect.gen(function* () {
    const agent = yield* Agent.Service.use((agents) => agents.get(Agent.ID.make(from.agent))).pipe(
      Effect.provide(from.scoped),
    )
    const snapshot = yield* from.registry.snapshot(agent!.permissions)
    return snapshot.definitions
  })

const interlinkSchema = (from: Party) =>
  definitions(from).pipe(
    Effect.map((all) => JSON.stringify(all.find((definition) => definition.name === InterlinkText.name)?.inputSchema)),
  )

/** Waits until the registered `interlink` definition does, or does not, offer `user`. */
const offers = (from: Party, expected: boolean) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 400; attempt++) {
      if ((yield* interlinkSchema(from)).includes('"user":') === expected) return
      yield* Effect.sleep("5 millis")
    }
    return yield* Effect.die(new Error(`the interlink definition never ${expected ? "offered" : "dropped"} user`))
  })

const USER_PROPERTY = `"user":{"type":"boolean","description":${JSON.stringify(InterlinkText.field.user)}}`

describe("CP-ocp-121 U1: User Tasks", () => {
  // Test 21, the switch (C26): off by default, the tool definitions are the peer ones; on, only `interlink`'s input
  // schema differs, by the `user` property and `prompt`'s sentence; off again, they are back, byte for byte.
  enabled.live(
    "the switch: off, the definitions are today's; on adds exactly the user field; off again restores them",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, config({ interlink: { enabled: true } }))
          const principal = yield* party(where, "principal")
          const absent = JSON.stringify(yield* definitions(principal))
          expect(absent).not.toContain('"user":')
          expect(absent).toContain(JSON.stringify(InterlinkText.field.prompt))

          yield* Effect.promise(() => Bun.write(path.join(dir, "opencode.json"), JSON.stringify(config())))
          yield* reload(principal.scoped)
          yield* offers(principal, true)
          const withUser = yield* definitions(principal)
          const schema = JSON.stringify(
            withUser.find((definition) => definition.name === InterlinkText.name)?.inputSchema,
          )
          expect(schema).toContain(USER_PROPERTY)
          expect(schema).toContain(JSON.stringify(InterlinkText.field.userPrompt))
          expect(schema).toContain('"additionalProperties":false')
          // Only the interlink tool's input schema changed: every other definition, and its own name and description.
          const before = JSON.parse(absent) as { name: string; description: string; inputSchema: unknown }[]
          expect(withUser.map((definition) => definition.name)).toEqual(before.map((definition) => definition.name))
          for (const [index, definition] of withUser.entries()) {
            const previous = before[index]!
            expect(definition.description).toBe(previous.description)
            if (definition.name !== InterlinkText.name)
              expect(JSON.stringify(definition)).toBe(JSON.stringify(previous))
          }
          // The exact difference: `user` added last, `prompt`'s description replaced.
          const restored = schema
            .replace(`,${USER_PROPERTY}`, "")
            .replace(JSON.stringify(InterlinkText.field.userPrompt), JSON.stringify(InterlinkText.field.prompt))
          expect(restored).toBe(
            JSON.stringify(before.find((definition) => definition.name === InterlinkText.name)?.inputSchema),
          )

          yield* Effect.promise(() =>
            Bun.write(
              path.join(dir, "opencode.json"),
              JSON.stringify(config({ interlink: { enabled: true, user_tasks: false } })),
            ),
          )
          yield* reload(principal.scoped)
          yield* offers(principal, false)
          expect(JSON.stringify(yield* definitions(principal))).toBe(absent)
        }),
      ),
  )

  enabled.live("the switch off: a user key is not a User Task, and nothing is written", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config({ interlink: { enabled: true } }))
        const principal = yield* party(where, "principal")
        const result = yield* userTask(principal, "decide the name")
        expect(text(result)).not.toContain("User Task")
        expect(yield* rows()).toEqual([])
      }),
    ),
  )

  enabled.live("a User Task points at the message that makes the call, and says it was recorded", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const principal = yield* party(where, "principal")
        const changed: string[] = []
        yield* (yield* Bus.Service).subscribe(AcfUserTasks.Changed).pipe(
          Stream.runForEach((event) => Effect.sync(() => changed.push(event.data.sessionID))),
          Effect.forkScoped({ startImmediately: true }),
        )
        const messageID = yield* step(principal.session.id, "principal")
        const result = yield* userTask(principal, "Approve the merge order", {}, { messageID, id: "call_first" })
        const [row] = yield* rows(principal.session.id)
        expect(row).toMatchObject({
          sender_message: messageID,
          sender_call: "call_first",
          subject: "Approve the merge order",
          state: "open",
        })
        expect(text(result)).toBe(InterlinkText.receipt.userTask(row!.id))
        expect(result.metadata).toEqual({ title: "User Task", user_task: { id: row!.id, action: "sent" } })
        // No session-send metadata, so B5's sent row and view hint do not take it for one.
        expect(result.metadata).not.toHaveProperty("acf_interlink")
        expect(result.metadata).not.toHaveProperty("recipient")
        yield* Effect.sleep("20 millis")
        expect(changed).toEqual([principal.session.id])
        // No inbox, wake or project: nothing reached any session.
        expect(execution.wakes).toEqual([])
      }),
    ),
  )

  // Test 4: replay before the cap.
  withSettings({}).live("a re-executed call at the cap returns its first receipt; a distinct call is refused", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config({ interlink: { ...on, per_turn: 1 } }))
        const principal = yield* party(where, "principal")
        const messageID = yield* step(principal.session.id, "principal")
        const first = yield* userTask(principal, "first", {}, { messageID, id: "call_cap" })
        const again = yield* userTask(principal, "first", {}, { messageID, id: "call_cap" })
        expect(text(again)).toBe(text(first))
        expect(yield* rows()).toHaveLength(1)
        const other = yield* userTask(principal, "second", {}, { messageID, id: "call_other" })
        expect(text(other)).toBe(InterlinkText.refusal.perTurn(1))
        expect(yield* rows()).toHaveLength(1)
      }),
    ),
  )

  // Test 5: the peer path, with `user` absent and false, beside a User Task row.
  for (const user of [undefined, false])
    enabled.live(`the peer task, return and cancel are unchanged with user ${String(user)}`, () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, config())
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          yield* userTask(a, "a User Task beside them")
          const flag = user === undefined ? {} : { user }
          const task = yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "work", ...flag })
          expect(text(task)).toStartWith("Accepted task ")
          const taskID = (task.metadata as { id: string }).id
          const returned = yield* call(b, "interlink", { kind: "return", task: taskID, prompt: "done" })
          expect(text(returned)).toContain(InterlinkText.receipt.closed(taskID))
          const second = yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "more", ...flag })
          const secondID = (second.metadata as { id: string }).id
          const cancelled = yield* call(a, "interlink", { cancel: secondID })
          expect(text(cancelled)).toBe(InterlinkText.receipt.cancelled(secondID))
          expect(yield* rows()).toHaveLength(1)
        }),
      ),
    )

  enabled.live("the agent closes its own User Task once; another session cannot", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        yield* userTask(a, "close me")
        const [row] = yield* rows()
        const foreign = yield* call(b, "interlink", { cancel: row!.id })
        expect(text(foreign)).toBe(InterlinkText.refusal.notCaller(row!.id))
        const closed = yield* call(a, "interlink", { cancel: row!.id })
        expect(text(closed)).toBe(InterlinkText.receipt.userClosed(row!.id))
        expect(closed.metadata).toEqual({ title: "User Task", user_task: { id: row!.id, action: "closed" } })
        const again = yield* call(a, "interlink", { cancel: row!.id })
        expect(text(again)).toBe(InterlinkText.receipt.alreadyClosed(row!.id, "closed"))
        expect((yield* rows())[0]?.state).toBe("closed")
        const alone = yield* call(a, "interlink", { cancel: row!.id, user: true })
        expect(text(alone)).toBe(InterlinkText.refusal.cancelAlone)
      }),
    ),
  )

  // Test 14: a subagent is refused before any permission is evaluated: an ask rule raises nothing.
  for (const effect of ["deny", "ask"] as const)
    enabled.live(`a subagent with an @user ${effect} rule gets the subagent refusal, and no ask`, () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(
            dir,
            config({
              agents: {
                worker: {
                  mode: "subagent",
                  model: "test/parent",
                  permissions: [
                    { action: "interlink", resource: "*", effect: "allow" },
                    { action: "interlink", resource: "@user", effect },
                  ],
                },
              },
            }),
          )
          const principal = yield* party(where, "principal")
          const sessions = yield* Session.Service
          const child = yield* sessions.create({
            parentID: principal.session.id,
            agent: Agent.ID.make("worker"),
            model: ref("test/parent"),
          })
          const scoped = yield* scope(child)
          const registry = yield* Tool.Service.pipe(Effect.provide(scoped))
          const worker = { session: child, scoped, registry, agent: "worker" }
          const result = yield* userTask(worker, "from a subagent")
          expect(text(result)).toBe(InterlinkText.refusal.subagentSender)
          expect(yield* pendingAsks(scoped)).toEqual([])
          expect(yield* rows()).toEqual([])
        }),
      ),
    )

  // Test 15: native permission semantics over `@user`, and never a reset ask.
  enabled.live("permission: an agent with no rule is denied by the default; an allow sends without asking", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const plain = yield* party(where, "plain")
        const denied = yield* userTask(plain, "denied")
        expect(text(denied)).toBe(InterlinkText.refusal.userDenied)
        const principal = yield* party(where, "principal")
        yield* userTask(principal, "allowed")
        expect(yield* pendingAsks(principal.scoped)).toEqual([])
        expect((yield* rows()).map((row) => row.subject)).toEqual(["allowed"])
      }),
    ),
  )

  for (const answer of ["once", "reject"] as const)
    enabled.live(
      `permission: a configured ask asks, and ${answer === "once" ? "an allow sends" : "a reject sends nothing"}`,
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const where = yield* location(
              dir,
              config({
                agents: {
                  asker: {
                    mode: "primary",
                    model: "test/parent",
                    permissions: [{ action: "interlink", resource: "@user", effect: "ask" }],
                  },
                },
              }),
            )
            const asker = yield* party(where, "asker")
            const fiber = yield* userTask(asker, "asked").pipe(Effect.forkChild)
            const request = yield* asked(asker.scoped, "interlink")
            expect(request.resources).toEqual(["@user"])
            yield* reply(asker.scoped, request.id, answer)
            yield* Fiber.await(fiber)
            expect((yield* rows()).length).toBe(answer === "once" ? 1 : 0)
            // Never the pair-limit reset ask.
            expect(
              (yield* pendingAsks(asker.scoped)).filter((item) => item.action === InterlinkText.resetAction),
            ).toEqual([])
          }),
        ),
    )

  // Test 19: refusals write nothing.
  enabled.live("refusals: kind, fields, subject, prompt and cancel-alone write nothing", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const principal = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        for (const kind of [undefined, "message", "return"]) {
          const result = yield* call(principal, "interlink", { user: true, prompt: "x", ...(kind ? { kind } : {}) })
          expect(text(result)).toBe(InterlinkText.refusal.userKind)
        }
        for (const [field, value] of [
          ["sessionID", b.session.id],
          ["target_project", dir],
          ["agent", "principal"],
          ["model_profile", "x"],
          ["model", "test/parent"],
          ["task", "msg_x"],
          ["delivery", "queue"],
          ["description", "a title"],
        ] as const) {
          const result = yield* userTask(principal, "x", { [field]: value })
          expect(text(result)).toBe(InterlinkText.refusal.userFields([field]))
        }
        expect(text(yield* userTask(principal, ""))).toBe(InterlinkText.refusal.prompt)
        expect(text(yield* userTask(principal, "y".repeat(201)))).toBe(InterlinkText.refusal.userSubject(200))
        expect(yield* rows()).toEqual([])
        // The limit counts characters, not code units: 200 emoji pass.
        yield* userTask(principal, "\u{1F600}".repeat(200))
        expect(yield* rows()).toHaveLength(1)
      }),
    ),
  )

  // Test 18 (U1 part): a User Task as the first Interlink act on a home; the native table is never created.
  enabled.live("a User Task as the first Interlink act: no native table, and cancel works", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const service = yield* AcfInterlink.Service
        const where = yield* location(dir, config())
        const principal = yield* party(where, "principal")
        expect(service.userTasks.ready()).toBe(false)
        yield* userTask(principal, "first act")
        expect(service.userTasks.ready()).toBe(true)
        expect(yield* nativeTable).toBe(false)
        const [row] = yield* rows()
        expect(text(yield* call(principal, "interlink", { cancel: row!.id }))).toBe(
          InterlinkText.receipt.userClosed(row!.id),
        )
        expect(yield* nativeTable).toBe(false)
      }),
    ),
  )

  // Test 1: a restart keeps them. The control shows the stage this guards against: a task stored as an Interlink row
  // for a recipient that is not a session is closed at boot.
  it.live("a restart keeps User Tasks open: boot and recovery leave them, and the rebuilt service reads them", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const file = path.join(dir, "db.sqlite")
        const project = path.join(dir, "project")
        yield* Effect.promise(() => Bun.write(path.join(project, ".keep"), ""))
        const sent = yield* Effect.gen(function* () {
          const where = yield* location(project, config())
          const principal = yield* party(where, "principal")
          const messageID = yield* step(principal.session.id, "principal")
          yield* userTask(principal, "one", {}, { messageID })
          yield* userTask(principal, "two", {}, { messageID })
          // The control: the shape a shared table would have stored, a native task row for a recipient that is no
          // session. A peer message first creates the native table.
          const peer = yield* party(where, "principal")
          yield* call(principal, "interlink", { sessionID: peer.session.id, prompt: "hello" })
          const db = (yield* Database.Service).db
          yield* db
            .run(
              sql`INSERT INTO _acf_interlink (id, schema_version, kind, sender_session, sender_message, sender_call, recipient_session, created, admitted, state, followups, time_created) VALUES ('msg_sentinel_control', 1, 'task', ${principal.session.id}, ${messageID}, 'call_sentinel', '@user', 0, 'read', 'open', 0, 0)`,
            )
            .pipe(Effect.orDie)
          return { session: principal.session.id, ids: (yield* rows()).map((row) => row.id) }
        }).pipe(Effect.scoped, Effect.provide(graphAt(file)))
        expect(sent.ids).toHaveLength(2)

        yield* Effect.gen(function* () {
          const service = yield* AcfInterlink.Service
          // Construction reads the table's existence: the rebuilt service reads its rows before any send.
          expect(service.userTasks.ready()).toBe(true)
          const boot = yield* service.boot
          yield* service.afterRecovery(boot)
          for (const id of sent.ids) {
            const found = yield* service.userTasks.get(id)
            expect(found?.row.state).toBe("open")
            expect(found?.source).toBe("live")
          }
          const db = (yield* Database.Service).db
          const sentinel = yield* db
            .all<{ state: string }>(sql`SELECT state FROM _acf_interlink WHERE id = 'msg_sentinel_control'`)
            .pipe(Effect.orDie)
          expect(sentinel).toHaveLength(1)
          expect(sentinel[0]!.state).not.toBe("open")
        }).pipe(Effect.scoped, Effect.provide(graphAt(file)))
      }),
    ),
  )
})
