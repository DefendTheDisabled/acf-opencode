import { describe, expect, spyOn } from "bun:test"
import { DateTime, Effect, Layer, Stream } from "effect"
import { Agent } from "@opencode/core/agent"
import { Automation } from "@opencode/core/automation"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Config } from "@opencode/core/config"
import { PermissionPolicy } from "@opencode/core/permission/policy"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { AutomationTools } from "@opencode/core/tool/plugin/automation"
import { Document, Info } from "@opencode/schema/config"
import type { CommandDefinition } from "@opencode/plugin/effect/command"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { codeModeListings, executeTool, registerToolPlugin, toolIdentity, toolNodeReplacements } from "./lib/tool"

const sessionID = Session.ID.make("ses_automation_tool_test")
const otherSessionID = Session.ID.make("ses_automation_tool_other")
const peerSessionID = Session.ID.make("ses_automation_tool_peer")
const childSessionID = Session.ID.make("ses_automation_tool_child")
const projects: Record<string, Project.ID> = {
  [sessionID]: Project.ID.make("prj_one"),
  [peerSessionID]: Project.ID.make("prj_one"),
  [childSessionID]: Project.ID.make("prj_one"),
  [otherSessionID]: Project.ID.make("prj_two"),
}
const now = DateTime.makeUnsafe("2026-10-27T13:00:00Z")
const names = [
  "automation_create",
  "automation_list",
  "automation_pause",
  "automation_resume",
  "automation_delete",
].map((name) => name.replace("automation_", "automation."))

const it = testEffect(AppNodeBuilder.build(Tool.node, toolNodeReplacements()))

/** An in-memory Automation service. The real one is covered in automation.test.ts; this exercises the tool layer. */
const memory = () => {
  const rows = new Map<Automation.ID, Automation.Info>()
  const config = { enabled: true }
  const find = (id: Automation.ID): Effect.Effect<Automation.Info, Automation.NotFoundError> => {
    const info = rows.get(id)
    return info ? Effect.succeed(info) : Effect.fail(new Automation.NotFoundError({ automationID: id }))
  }
  const update = (id: Automation.ID, status: Automation.Info["status"]) =>
    find(id).pipe(
      Effect.map((info) => {
        const next = { ...info, status }
        rows.set(id, next)
        return next
      }),
    )
  const service = Automation.Service.of({
    create: (input) =>
      Effect.sync(() => {
        const info: Automation.Info = {
          id: Automation.ID.make(`aut_${rows.size + 1}`),
          name: input.name,
          projectID: projects[input.sessionID!]!,
          sessionID: input.sessionID,
          directory: "/project",
          trigger: input.trigger,
          tz: "America/New_York",
          action:
            input.action.type === "prompt"
              ? { ...input.action, to: input.action.to ?? { session: input.sessionID! } }
              : input.action,
          status: "active",
          ...(input.trigger.type === "event" ? {} : { nextDueAt: DateTime.add(now, { minutes: 20 }) }),
          runCount: 0,
          time: { created: now, updated: now },
        }
        rows.set(info.id, info)
        return info
      }),
    list: (input) => Effect.sync(() => [...rows.values()].filter((info) => info.projectID === input?.projectID)),
    get: (id, options) =>
      find(id).pipe(
        Effect.filterOrFail(
          (info) => options?.projectID === undefined || info.projectID === options.projectID,
          () => new Automation.NotFoundError({ automationID: id }),
        ),
      ),
    pause: (id) => update(id, "paused"),
    resume: (id) => update(id, "active"),
    remove: (id) => find(id).pipe(Effect.map(() => void rows.delete(id))),
    enabled: () => Effect.sync(() => config.enabled),
    tick: Effect.void,
    run: Effect.never,
  })
  return { rows, config, service }
}

const sessions = Layer.succeed(Session.Service, {
  get: (id: Session.ID) =>
    Effect.succeed({
      id,
      projectID: projects[id]!,
      parentID: id === childSessionID ? sessionID : undefined,
      location: { directory: AbsolutePath.make("/project") },
    }),
} as unknown as Session.Interface)

const setup = (automationsEnabled?: boolean) =>
  Effect.gen(function* () {
    const automations = memory()
    const commands: CommandDefinition[] = []
    const prompts: unknown[] = []
    yield* registerToolPlugin(AutomationTools.Plugin, {
      event: { subscribe: () => Stream.never },
      command: {
        list: () => Effect.die("unused command.list"),
        reload: () => Effect.void,
        transform: (callback) =>
          Effect.sync(() => {
            callback({ add: (definition) => commands.push(definition) })
            return { dispose: Effect.void }
          }),
      },
      session: { prompt: (input) => Effect.sync(() => prompts.push(input)).pipe(Effect.as(undefined as never)) },
    }).pipe(
      Effect.provide(
        Config.testLayer([new Document({ type: "document", info: new Info({ automations: automationsEnabled }) })]),
      ),
      Effect.provide(Layer.succeed(Automation.Service, automations.service)),
      Effect.provide(sessions),
      Effect.provide(permissionLayer({ assert: () => Effect.void })),
    )
    return { registry: yield* Tool.Service, ...automations, commands, prompts }
  })

/** Runs one Code Mode call, the way the model reaches these tools. */
const call = (registry: Tool.Interface, name: string, input: unknown, session = sessionID) =>
  executeTool(registry, {
    sessionID: session,
    ...toolIdentity,
    call: {
      type: "tool-call",
      id: `call-${name}`,
      name: "execute",
      input: { code: `return await tools.${name.replace("automation_", "automation.")}(${JSON.stringify(input)})` },
    },
  })
const run = (registry: Tool.Interface, name: string, input: unknown, session = sessionID) =>
  call(registry, name, input, session).pipe(
    Effect.map((result) => JSON.parse(result.content?.[0]?.type === "text" ? result.content[0].text : "")),
  )

/** Calls a tool directly, as a model does when Code Mode is denied. */
const directCall = (registry: Tool.Interface, name: string, input: unknown) =>
  registry.snapshot(PermissionPolicy.fromRules([{ action: "execute", resource: "*", effect: "deny" }])).pipe(
    Effect.flatMap((tools) =>
      tools.execute({
        sessionID,
        ...toolIdentity,
        call: { type: "tool-call", id: `call-direct-${name}`, name, input },
      }),
    ),
  )
const direct = (registry: Tool.Interface, name: string, input: unknown) =>
  directCall(registry, name, input).pipe(
    Effect.map((result) => result.content?.map((part) => (part.type === "text" ? part.text : "")).join("")),
    Effect.orDie,
  )

const paths = (registry: Tool.Interface) =>
  registry
    .snapshot()
    .pipe(
      Effect.map((snapshot) =>
        snapshot.codeModeCatalog ? codeModeListings(snapshot.codeModeCatalog).map((tool) => tool.path) : [],
      ),
    )

describe("AutomationTools", () => {
  it.effect("are available by default and absent when automations is false", () =>
    Effect.gen(function* () {
      const off = yield* setup(false)
      expect(yield* paths(off.registry)).not.toContain(names[0])
      expect(off.commands).toEqual([])
      const enabled = yield* setup()
      expect(yield* paths(enabled.registry)).toEqual(expect.arrayContaining(names))
      expect(enabled.commands.map((command) => command.name)).toEqual(["automation"])
    }),
  )

  it.effect("passes the originating tool call to the service when creating a scheduled prompt", () =>
    Effect.gen(function* () {
      const { registry, service } = yield* setup()
      const create = spyOn(service, "create")
      const request = {
        name: "check build",
        trigger: { type: "every", every: "1 hour" },
        action: { type: "prompt", prompt: "Check the build" },
      }
      yield* run(registry, "automation_create", request)
      expect(create).toHaveBeenCalledWith(
        { ...request, sessionID },
        {
          sessionID,
          agent: toolIdentity.agent,
          source: { type: "tool", messageID: toolIdentity.messageID, id: expect.any(String) },
        },
      )
    }),
  )

  // ACF: a scheduler is not an Interlink sender, even within a project or a parent/child pair (CR-08).
  const sameSessionOnly =
    "Agents can schedule prompts only for their own session. To schedule one for another session, ask the user; they can run /automation in that session."
  const manageOwnSession =
    "Agents can pause or delete scheduled prompts only for their own session. For a prompt in another session, ask the user; they can run /automation in that session."
  const targets = {
    "another session in the same project": { session: peerSessionID },
    "an existing child session": { session: childSessionID },
    "a new child on each run": { subagent: Agent.ID.make("general") },
  } satisfies Record<string, Automation.Target>
  const scheduled = { name: "build", trigger: { type: "every", every: "1 hour" } } as const
  const prompt = { type: "prompt", prompt: "check the build" } as const

  for (const [label, to] of Object.entries(targets)) {
    it.effect(`refuses a model create targeting ${label}`, () =>
      Effect.gen(function* () {
        const { registry, rows, service } = yield* setup()
        const create = spyOn(service, "create")
        const request = { ...scheduled, action: { ...prompt, to } }

        expect(yield* call(registry, "automation_create", request)).toMatchObject({
          metadata: { error: true },
          content: [{ type: "text", text: expect.stringContaining(sameSessionOnly) }],
        })
        expect(yield* Effect.flip(directCall(registry, "automation_create", request))).toMatchObject({
          _tag: "Tool.Error",
          message: sameSessionOnly,
        })
        expect(create).not.toHaveBeenCalled()
        expect(rows.size).toBe(0)
      }),
    )
  }

  it.effect("allows the model to explicitly target its calling session", () =>
    Effect.gen(function* () {
      const { registry, rows } = yield* setup()
      const action = { ...prompt, to: { session: sessionID } }
      expect(yield* run(registry, "automation_create", { ...scheduled, action })).toMatchObject({ action })
      expect(yield* directCall(registry, "automation_create", { ...scheduled, action })).toMatchObject({
        output: { action },
      })
      expect(rows.size).toBe(2)
    }),
  )

  it.effect("lets the model resume a scheduled prompt only when the stored recipient is itself", () =>
    Effect.gen(function* () {
      const { registry, rows, service } = yield* setup()
      const resume = spyOn(service, "resume")
      for (const to of Object.values(targets)) {
        // Seed via the operator path. The creator is the caller; only the stored target is different.
        const row = yield* service.create({ ...scheduled, action: { ...prompt, to }, sessionID })
        yield* service.pause(row.id)
        expect(yield* call(registry, "automation_resume", { id: row.id })).toMatchObject({
          metadata: { error: true },
          content: [{ type: "text", text: expect.stringContaining(sameSessionOnly) }],
        })
        expect(yield* Effect.flip(directCall(registry, "automation_resume", { id: row.id }))).toMatchObject({
          _tag: "Tool.Error",
          message: sameSessionOnly,
        })
        expect(rows.get(row.id)).toMatchObject({ status: "paused", action: { to } })
      }
      expect(resume).not.toHaveBeenCalled()

      // Conversely, a different creator does not make a prompt into this session cross-session.
      const action = { ...prompt, to: { session: sessionID } }
      const own = yield* service.create({ ...scheduled, action, sessionID: peerSessionID })
      yield* service.pause(own.id)
      expect(yield* run(registry, "automation_resume", { id: own.id })).toMatchObject({ status: "active", action })
    }),
  )

  it.effect("does not let a child schedule or resume a prompt for its parent", () =>
    Effect.gen(function* () {
      const { registry, rows, service } = yield* setup()
      const parentAction = { ...prompt, to: { session: sessionID } }
      expect(
        yield* call(registry, "automation_create", { ...scheduled, action: parentAction }, childSessionID),
      ).toMatchObject({
        content: [{ type: "text", text: expect.stringContaining(sameSessionOnly) }],
        metadata: { error: true },
      })
      expect(rows.size).toBe(0)

      const self = yield* run(registry, "automation_create", { ...scheduled, action: prompt }, childSessionID)
      const childAction = { ...prompt, to: { session: childSessionID } }
      expect(self).toMatchObject({ action: childAction })
      expect(rows.get(self.id)).toMatchObject({ sessionID: childSessionID, action: childAction })

      const parent = yield* service.create({ ...scheduled, sessionID, action: parentAction })
      yield* service.pause(parent.id)
      expect(yield* call(registry, "automation_resume", { id: parent.id }, childSessionID)).toMatchObject({
        content: [{ type: "text", text: expect.stringContaining(sameSessionOnly) }],
        metadata: { error: true },
      })
      expect(rows.get(parent.id)).toMatchObject({ status: "paused", action: parentAction })
    }),
  )

  for (const verb of ["pause", "delete"] as const) {
    it.effect(`refuses model ${verb} for another session's job even when the caller created it`, () =>
      Effect.gen(function* () {
        const { registry, rows, service } = yield* setup()
        const action = { ...prompt, to: { session: peerSessionID } }
        const other = yield* service.create({ ...scheduled, sessionID, action })
        const change = spyOn(service, verb === "pause" ? "pause" : "remove")
        const input = { id: other.id }
        const tool = `automation_${verb}`

        expect(yield* run(registry, "automation_list", {})).toMatchObject({
          automations: [{ id: other.id, action, status: "active" }],
        })
        expect(yield* call(registry, tool, input)).toMatchObject({
          content: [{ type: "text", text: expect.stringContaining(manageOwnSession) }],
          metadata: { error: true },
        })
        expect(yield* Effect.flip(directCall(registry, tool, input))).toMatchObject({
          _tag: "Tool.Error",
          message: manageOwnSession,
        })
        expect(change).not.toHaveBeenCalled()
        expect(rows.get(other.id)).toEqual(other)
      }),
    )
  }

  it.effect("lets the model pause and delete its own session's job even when another session created it", () =>
    Effect.gen(function* () {
      const { registry, rows, service } = yield* setup()
      const action = { ...prompt, to: { session: sessionID } }
      const own = yield* service.create({ ...scheduled, sessionID: peerSessionID, action })
      const input = { id: own.id }
      expect(yield* directCall(registry, "automation_pause", input)).toMatchObject({
        output: { id: own.id, status: "paused", action },
      })
      expect(rows.get(own.id)?.status).toBe("paused")
      expect(yield* run(registry, "automation_delete", input)).toEqual({ id: own.id, removed: true })
      expect(rows.has(own.id)).toBe(false)
    }),
  )

  // ACF: both projections reject unsupported inputs before they reach even a permissive service.
  it.effect("admits only scheduled prompts through direct tools and Code Mode", () =>
    Effect.gen(function* () {
      const { registry, rows, service } = yield* setup()
      const create = spyOn(service, "create")
      const scheduled = { type: "every", every: "1 hour" }
      const prompt = { type: "prompt", prompt: "check the build" }
      const rejected = [
        { trigger: scheduled, action: { type: "shell", command: "echo fixture" } },
        { trigger: scheduled, action: { type: "code", code: "return" } },
        { trigger: { type: "event", server: "ci", event: "build.changed" }, action: prompt },
      ]
      const directTools = yield* registry.snapshot(
        PermissionPolicy.fromRules([{ action: "execute", resource: "*", effect: "deny" }]),
      )
      const send = (input: unknown) =>
        directTools.execute({
          sessionID,
          ...toolIdentity,
          call: { type: "tool-call", id: "call-direct-create", name: "automation_create", input },
        })
      for (const input of rejected) {
        expect(yield* call(registry, "automation_create", { ...input, name: "unavailable" })).toMatchObject({
          metadata: { error: true },
        })
        expect(yield* Effect.flip(send({ ...input, name: "unavailable" }))).toMatchObject({
          _tag: "Tool.Error",
          message: expect.stringContaining('Invalid arguments for tool "automation_create"'),
        })
      }
      expect(create).not.toHaveBeenCalled()
      expect(rows.size).toBe(0)
      expect(yield* send({ name: "permitted", trigger: scheduled, action: prompt })).toMatchObject({
        output: { name: "permitted", trigger: scheduled, action: { ...prompt, to: { session: sessionID } } },
      })
      expect(rows.size).toBe(1)
    }),
  )

  it.effect("creates, lists, pauses, resumes and deletes this project's automations", () =>
    Effect.gen(function* () {
      const { registry, rows } = yield* setup()

      expect(
        yield* run(registry, "automation_create", {
          name: "build",
          trigger: { type: "at", at: "in 20 minutes" },
          action: { type: "prompt", prompt: "check the build" },
        }),
      ).toMatchObject({
        id: "aut_1",
        name: "build",
        trigger: { type: "at", at: "in 20 minutes" },
        action: { type: "prompt", prompt: "check the build", to: { session: sessionID } },
        status: "active",
        nextDueAt: "2026-10-27T09:20:00.000-04:00",
      })
      expect([...rows.values()][0]).toMatchObject({ sessionID })

      expect(yield* run(registry, "automation_list", {})).toMatchObject({
        automations: [{ id: "aut_1", status: "active" }],
      })
      expect(yield* run(registry, "automation_pause", { id: "aut_1" })).toMatchObject({ status: "paused" })
      expect(yield* run(registry, "automation_resume", { id: "aut_1" })).toMatchObject({ status: "active" })
      expect(yield* run(registry, "automation_delete", { id: "aut_1" })).toEqual({ id: "aut_1", removed: true })
      expect(rows.size).toBe(0)
    }),
  )

  it.effect("/automation hands the request to the model with the automation instructions", () =>
    Effect.gen(function* () {
      const { commands, prompts } = yield* setup()
      yield* commands[0]!
        .execute({ sessionID, prompt: { text: "  every morning at 9 check CI  " }, delivery: "steer" })
        .pipe(Effect.orDie)
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).toMatchObject({ sessionID, delivery: "steer" })
      const text = (prompts[0] as { text: string }).text
      expect(text).toContain("every morning at 9 check CI")
      expect(text).toContain(
        "Listing is project-wide. You can create, pause, resume or delete scheduled prompts only for this session.",
      )
      expect(text).not.toContain("$ARGUMENTS")
    }),
  )

  it.effect("rechecks config on each call, since a request keeps its tools after config reloads", () =>
    Effect.gen(function* () {
      const { registry, rows, config } = yield* setup()
      yield* run(registry, "automation_create", {
        name: "ping",
        trigger: { type: "every", every: "1 hour" },
        action: { type: "prompt", prompt: "ping" },
      })
      config.enabled = false

      // automation_create checks config inside the service, which this in-memory one skips.
      for (const [name, input] of [
        ["automation_list", {}],
        ["automation_pause", { id: "aut_1" }],
        ["automation_resume", { id: "aut_1" }],
        ["automation_delete", { id: "aut_1" }],
      ] as const) {
        expect(yield* call(registry, name, input)).toMatchObject({
          content: [{ type: "text", text: expect.stringContaining("Automations are disabled") }],
          metadata: { error: true },
        })
      }
      expect(rows.get(Automation.ID.make("aut_1"))).toMatchObject({ status: "active" })
    }),
  )

  it.effect("rejects a malformed trigger, target or empty name", () =>
    Effect.gen(function* () {
      const { registry, rows } = yield* setup()
      const bad = (input: unknown) => call(registry, "automation_create", input)
      expect(
        yield* bad({ name: "x", trigger: { every: "1 hour" }, action: { type: "prompt", prompt: "ping" } }),
      ).toMatchObject({ metadata: { error: true } })
      expect(
        yield* bad({
          name: "x",
          trigger: { type: "every", every: "1 hour" },
          action: {
            type: "prompt",
            prompt: "ping",
            to: { session: otherSessionID, subagent: Agent.ID.make("general") },
          },
        }),
      ).toMatchObject({ metadata: { error: true } })
      expect(
        yield* bad({
          name: "",
          trigger: { type: "every", every: "1 hour" },
          action: { type: "prompt", prompt: "ping" },
        }),
      ).toMatchObject({ metadata: { error: true } })
      expect(rows.size).toBe(0)
    }),
  )

  it.effect("puts each automation's id, trigger, status, next run and action in the text without Code Mode", () =>
    Effect.gen(function* () {
      const { registry, rows, service } = yield* setup()
      expect(
        yield* direct(registry, "automation_create", {
          name: "ci",
          trigger: { type: "every", every: "1 hour" },
          action: { type: "prompt", prompt: "check CI" },
        }),
      ).toBe(
        `Created: aut_1 "ci": every 1 hour (America/New_York), active, next 2026-10-27T09:20:00.000-04:00, prompt ${sessionID}: "check CI"`,
      )
      // ACF: seed the old shape directly; list still renders a legacy row that the model cannot create.
      const legacy = yield* service.create({
        sessionID,
        name: "watch",
        trigger: { type: "cron", cron: "0 9 * * 1-5" },
        action: { type: "code", code: `\n  const t = await tools.slack.read_thread({})\n  return { state: t }` },
      })
      yield* service.pause(legacy.id)
      const list = yield* direct(registry, "automation_list", {})
      expect(list?.split("\n").slice(1)).toEqual([
        `aut_1 "ci": every 1 hour (America/New_York), active, next 2026-10-27T09:20:00.000-04:00, prompt ${sessionID}: "check CI"`,
        `aut_2 "watch": cron "0 9 * * 1-5" (America/New_York), paused, next 2026-10-27T09:20:00.000-04:00, code: "const t = await tools.slack.read_thread({})"`,
      ])
      expect(list).toStartWith("Now: ")
      // No stored prompt recipient to authorize; the operator can still manage this row.
      for (const tool of ["automation_pause", "automation_delete"]) {
        expect(yield* Effect.flip(directCall(registry, tool, { id: legacy.id }))).toMatchObject({
          _tag: "Tool.Error",
          message: manageOwnSession,
        })
      }
      expect(rows.get(legacy.id)).toMatchObject({ status: "paused" })
    }),
  )

  it.effect("treats another project's automation as missing", () =>
    Effect.gen(function* () {
      const { registry, rows } = yield* setup()
      yield* run(
        registry,
        "automation_create",
        { name: "ping", trigger: { type: "every", every: "1 hour" }, action: { type: "prompt", prompt: "ping" } },
        otherSessionID,
      )

      expect(yield* run(registry, "automation_list", {})).toMatchObject({ automations: [] })
      for (const name of ["automation_pause", "automation_resume", "automation_delete"]) {
        expect(yield* call(registry, name, { id: "aut_1" })).toMatchObject({
          content: [{ type: "text", text: expect.stringContaining("Automation not found: aut_1") }],
          metadata: { error: true },
        })
      }
      expect(rows.get(Automation.ID.make("aut_1"))).toMatchObject({ status: "active", sessionID: otherSessionID })
    }),
  )
})
