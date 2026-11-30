// CP-ocp-097 section 3.14: the optional `source` on the shell hook `create.before`. Real callers, real Shell service,
// in-memory database, no network or credentials.
import { describe, expect, setDefaultTimeout } from "bun:test"
import { Effect, Layer } from "effect"
import { fromPromise } from "@opencode/plugin/promise/adapter"
import type { ShellCreateBefore as EffectShellCreateBefore } from "@opencode/plugin/effect/shell"
import type { ShellCreateBefore as PromiseShellCreateBefore } from "@opencode/plugin/promise/shell"
import { CallID } from "@opencode/schema/tool"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { makeGlobalNode, makeLocationNode } from "@opencode/util/effect/app-node"
import { filesystem } from "@opencode/util/effect/app-node-platform"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { Flag } from "@opencode/core/flag"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEnvironment } from "@opencode/core/session/environment"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionMessage } from "@opencode/core/session/message"
import { Shell } from "@opencode/core/shell"
import { ShellSelect } from "@opencode/core/shell/select"
import { Tool } from "@opencode/core/tool"
import { ShellTool } from "@opencode/core/tool/plugin/shell"
import { nestedTempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"
import { PluginTestLayer } from "./plugin/fixture"

// Every test boots a real Location, so shell start waits for cold plugin activation before spawning.
setDefaultTimeout(30_000)

type Source = EffectShellCreateBefore["source"]
// What a hook saw: the value and whether the key was present at all.
interface Seen {
  readonly source: Source
  readonly present: boolean
}

// Sessions are never executed here; the shell tool and `!` shells do not resume them.
const execution = makeGlobalNode({
  service: SessionExecution.Service,
  layer: Layer.succeed(
    SessionExecution.Service,
    SessionExecution.Service.of({
      active: Effect.succeed(new Set()),
      isActive: () => Effect.succeed(false),
      isStopping: () => Effect.succeed(false),
      closing: () => Effect.succeed(Effect.void),
      resume: () => Effect.void,
      wake: () => Effect.void,
      interrupt: () => Effect.succeed(false),
      awaitIdle: () => Effect.void,
    }),
  ),
  deps: [],
})

// Registers the real native shell tool without booting the full plugin host.
const shellPlugin = makeLocationNode({
  name: "test/shell-source-plugins",
  layer: Layer.effectDiscard(registerToolPlugin(ShellTool.Plugin)),
  deps: [
    Agent.node,
    Bus.node,
    Config.node,
    FSUtil.node,
    Flag.node,
    Global.node,
    Location.node,
    Environment.node,
    FileAccess.node,
    Permission.node,
    Session.node,
    Job.node,
    Shell.node,
    ShellSelect.node,
    Tool.node,
  ],
})

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      Job.node,
      Session.node,
      SessionExecution.node,
      LocationServiceMap.node,
      filesystem,
      FSUtil.node,
      Global.node,
      SessionEnvironment.node,
    ]),
    [
      SessionExecution.node.replace(execution),
      Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
      Global.node.replace(nestedTempGlobalLayer),
      offlineModels,
      PluginSupervisor.node.replace(shellPlugin),
    ],
  ),
)

// A session in a fresh Location, with the Location's own services. Everything runs inside the Location layer so the
// callers under test and the hook registry are the same instances.
const withLocation = <A, E, R>(
  body: (fixture: {
    readonly created: Session.Info
    readonly sessions: Session.Interface
    readonly hooks: PluginHooks.Interface
    readonly shell: Shell.Interface
    readonly tools: Tool.Interface
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const sessions = yield* Session.Service
    const created = yield* sessions.create({ location: Location.Ref.make({ directory: AbsolutePath.make(tmp.path) }) })
    const locations = yield* LocationServiceMap.Service
    return yield* Effect.gen(function* () {
      yield* (yield* Plugin.Service).awaitActivation
      return yield* body({
        created,
        sessions,
        hooks: yield* PluginHooks.Service,
        shell: yield* Shell.Service,
        tools: yield* Tool.Service,
      })
    }).pipe(Effect.provide(locations.get(created.location)), Effect.ensuring(locations.invalidate(created.location)))
  })

const probe = (hooks: PluginHooks.Interface) =>
  Effect.gen(function* () {
    const seen: Seen[] = []
    yield* hooks.register("shell", "create.before", (event) =>
      Effect.sync(() => void seen.push({ source: event.source, present: "source" in event })),
    )
    return seen
  })

const call = (sessionID: Session.ID, id: string) => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name: "shell", input: { command: "echo ok" } },
})

describe("CP-ocp-097 3.14 shell source reaches create.before", () => {
  it.live("the agent shell tool supplies its session, message and call, one per call", () =>
    withLocation(({ created, hooks, tools }) =>
      Effect.gen(function* () {
        const seen = yield* probe(hooks)
        for (const id of ["call-source-first", "call-source-second"]) {
          const result = yield* executeTool(tools, call(created.id, id))
          expect(result.status).toBe("completed")
        }
        expect(seen).toEqual(
          ["call-source-first", "call-source-second"].map((callID) => ({
            present: true,
            source: {
              type: "tool",
              sessionID: created.id,
              messageID: toolIdentity.messageID,
              callID: CallID.make(callID),
            },
          })),
        )
      }),
    ),
  )

  it.live("the user's ! shell supplies its session and the message ID its row then receives", () =>
    withLocation(({ created, hooks, sessions }) =>
      Effect.gen(function* () {
        const seen = yield* probe(hooks)
        yield* sessions.shell({ sessionID: created.id, command: "echo ok" })

        const rows = yield* sessions.messages({ sessionID: created.id, order: "asc" })
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ type: "shell", command: "echo ok" })
        expect(seen).toEqual([
          { present: true, source: { type: "session", sessionID: created.id, messageID: rows[0]?.id } },
        ])
      }),
    ),
  )

  it.live("a caller-supplied ! shell message ID is the source's message ID and the row's ID", () =>
    withLocation(({ created, hooks, sessions }) =>
      Effect.gen(function* () {
        const seen = yield* probe(hooks)
        const id = SessionMessage.ID.make("msg_shell_source_supplied")
        yield* sessions.shell({ sessionID: created.id, id, command: "echo ok" })

        const rows = yield* sessions.messages({ sessionID: created.id, order: "asc" })
        expect(rows.map((row) => row.id)).toEqual([id])
        expect(seen).toEqual([{ present: true, source: { type: "session", sessionID: created.id, messageID: id } }])
      }),
    ),
  )

  it.live("a caller that supplies no source leaves the key absent, as upstream does", () =>
    withLocation(({ hooks, shell }) =>
      Effect.gen(function* () {
        const seen = yield* probe(hooks)
        const info = yield* shell.create({ command: "echo ok", timeout: 0 })
        yield* shell.wait(info.id)
        expect(seen).toEqual([{ present: false, source: undefined }])
      }),
    ),
  )
})

// Both plugin forms receive the hook event through the real host and adapter. Activation is the production path;
// the event is triggered directly because this layer has no Shell service.
const adapted = testEffect(PluginTestLayer)

const toolSource = {
  type: "tool",
  sessionID: Session.ID.make("ses_shell_source_forms"),
  messageID: SessionMessage.ID.make("msg_shell_source_forms"),
  callID: CallID.make("call-shell-source-forms"),
} as const satisfies NonNullable<Source>
const sessionSource = {
  type: "session",
  sessionID: toolSource.sessionID,
  messageID: toolSource.messageID,
} as const satisfies NonNullable<Source>

// Compile-time: the Effect and Promise forms declare the same union, and consumers can narrow it by `type`.
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
const formsAgree: Equal<EffectShellCreateBefore["source"], PromiseShellCreateBefore["source"]> = true
const describeSource = (source: PromiseShellCreateBefore["source"]) =>
  source === undefined ? "none" : source.type === "tool" ? source.callID : source.messageID

describe("CP-ocp-097 3.14 shell source in both plugin forms", () => {
  adapted.live("Effect and Promise plugins see the same source, or none", () =>
    Effect.gen(function* () {
      expect(formsAgree).toBe(true)
      const plugins = yield* Plugin.Service
      const hooks = yield* PluginHooks.Service
      const effectSaw: Seen[] = []
      const promiseSaw: Seen[] = []
      const promiseNarrowed: string[] = []
      yield* plugins.activate([
        {
          id: "shell-source-effect",
          revision: "1",
          effect: (ctx) =>
            ctx.shell
              .hook("create.before", (event) =>
                Effect.sync(() => void effectSaw.push({ source: event.source, present: "source" in event })),
              )
              .pipe(Effect.asVoid),
        },
        {
          ...fromPromise({
            id: "shell-source-promise",
            async setup(ctx) {
              await ctx.shell.hook("create.before", async (event) => {
                await Promise.resolve()
                promiseSaw.push({ source: event.source, present: "source" in event })
                promiseNarrowed.push(describeSource(event.source))
              })
            },
          }),
          revision: "1",
        },
      ])
      yield* plugins.awaitActivation

      const trigger = (source?: NonNullable<Source>) =>
        hooks.trigger("shell", "create.before", {
          command: "echo fixture",
          cwd: ".",
          timeout: 1_000,
          shell: "sh",
          env: {},
          ...(source === undefined ? {} : { source }),
        })
      yield* trigger(toolSource)
      yield* trigger(sessionSource)
      yield* trigger()

      const expected = [
        { present: true, source: toolSource },
        { present: true, source: sessionSource },
        { present: false, source: undefined },
      ]
      expect(effectSaw).toEqual(expected)
      expect(promiseSaw).toEqual(expected)
      expect(promiseNarrowed).toEqual([toolSource.callID, sessionSource.messageID, "none"])
    }),
  )
})
