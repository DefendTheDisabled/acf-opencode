import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Layer } from "effect"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environments } from "@opencode/core/environment/environments"
import { WorkspaceConnector } from "@opencode/core/environment/workspace-connector"
import { Environment, makeMemoryDriver } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { Machines } from "@opencode/core/machine/machines"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionCwd } from "@opencode/core/session/cwd"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionTable } from "@opencode/core/session/sql"
import { toSessionError } from "@opencode/core/session/to-session-error"
import { Tool } from "@opencode/core/tool"
import { CdTool } from "@opencode/core/tool/plugin/cd"
import { execute } from "@opencode/core/tool/runtime"
import { Worktree } from "@opencode/core/worktree"
import { Workspace } from "@opencode/core/workspace"
import { WorkspaceDriver } from "@opencode/core/workspace/driver"
import { SessionMessage } from "@opencode/schema/session-message"
import { Tool as ToolSchema } from "@opencode/schema/tool"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { location } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
// ACF: CP-ocp-107 restart-scoped approvals are a required member of the permission service.
import { defaultTemporary } from "./lib/permission"
import { noToolCalls } from "./lib/tool"

const it = testEffect(Layer.empty)

const makeContext = (sessionID: SessionSchema.ID) => ({
  sessionID,
  agent: Agent.ID.make("build"),
  messageID: SessionMessage.ID.make("msg_cd"),
  id: ToolSchema.CallID.make("call_cd"),
  progress: () => Effect.void,
  tool: noToolCalls,
})

const makeSandboxDriver = (calls: string[], memory = makeMemoryDriver()) =>
  WorkspaceDriver.make({
    create: ({ workspaceID }) => {
      calls.push("create")
      return Effect.succeed({ binding: { workspaceID } })
    },
    connect: () => {
      calls.push("connect")
      return Effect.succeed(memory)
    },
    suspendForIdle: () => Effect.void,
    destroy: () => Effect.void,
  })

const buildLayer = (options: {
  readonly directory: AbsolutePath
  readonly dataDirectory?: string
  readonly workspaceID?: Workspace.ID
  readonly driver: WorkspaceDriver.Interface
  readonly machinesFlag?: boolean
  readonly assertions?: Permission.AssertInput[]
  readonly permissionBehavior?: "allow" | "block" | "correct"
  readonly worktrees?: readonly AbsolutePath[]
  /** ACF: runs while an outside-folder ask is open, before it is answered. */
  readonly whileAsked?: () => Promise<void>
}) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Environment.node,
      Environments.node,
      FileAccess.node,
      Flag.node,
      // ACF: cd decides on the real folder a path on this server reaches.
      FSUtil.node,
      Machines.node,
      Permission.node,
      Plugin.node,
      PluginHost.requirements,
      Session.node,
      Tool.node,
      Workspace.node,
    ]),
    [
      WorkspaceConnector.node.replace(Workspace.connectorNode),
      Location.node.replace(
        Layer.succeed(
          Location.Service,
          Location.Service.of(location({ directory: options.directory, workspaceID: options.workspaceID })),
        ),
      ),
      Global.node.replace(
        Global.layerWith({
          config: options.dataDirectory ?? options.directory,
          tmp: options.dataDirectory ?? options.directory,
        }),
      ),
      Flag.node.replace(Flag.testLayer([], { overrides: options.machinesFlag === false ? "-machines" : "machines" })),
      Permission.node.replace(
        Layer.mock(Permission.Service, {
          temporary: defaultTemporary,
          assert: (input) => {
            options.assertions?.push(input)
            if (options.whileAsked && input.action === "external_directory")
              return Effect.promise(options.whileAsked)
            if (options.permissionBehavior === "block" && input.action === "external_directory")
              return Effect.fail(
                new Permission.BlockedError({
                  permission: input.action,
                  resources: [...input.resources],
                  rules: [],
                }),
              )
            if (options.permissionBehavior === "correct" && input.action === "external_directory")
              return Effect.fail(new Permission.CorrectedError({ feedback: "Stay inside this repo." }))
            return Effect.void
          },
        }),
      ),
      ...(options.worktrees
        ? [
            Worktree.node.replace(
              Layer.mock(Worktree.Service, {
                list: () =>
                  Effect.succeed(
                    options.worktrees!.map((directory) => ({
                      directory,
                      branch: "feature",
                      name: path.basename(directory),
                      managed: true,
                    })),
                  ),
              }),
            ),
          ]
        : []),
      WorkspaceDriver.node.replace(
        Layer.succeed(
          WorkspaceDriver.RegistryService,
          WorkspaceDriver.RegistryService.of({
            get: (provider) =>
              provider === "fake"
                ? Effect.succeed(options.driver)
                : Effect.fail(new WorkspaceDriver.ProviderNotFound({ provider })),
          }),
        ),
      ),
    ],
  )

const seedSession = (directory: AbsolutePath, sessionID: SessionSchema.ID) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({ id: sessionID, project_id: Project.ID.global, directory, slug: "cd-test", version: "test" })
      .run()
      .pipe(Effect.orDie)
  })

const registerCd = Effect.gen(function* () {
  const plugins = yield* Plugin.Service
  const host = yield* PluginHost.make(plugins, CdTool.Plugin.id)
  yield* CdTool.Plugin.effect(host)
  const tools = yield* Tool.Service
  return (yield* tools.list()).find((tool) => tool.name === "cd")
})

describe("CdTool", () => {
  it.live("stays unregistered when the machines flag is off", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const layer = buildLayer({
        directory: AbsolutePath.make(tmp.path),
        driver: makeSandboxDriver([]),
        machinesFlag: false,
      })

      yield* Effect.gen(function* () {
        expect(yield* registerCd).toBeUndefined()
      }).pipe(Effect.provide(layer))
    }),
  )

  it.live("switches cwd across local dirs, sandboxes, and resets to default on null", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const sub = path.join(tmp.path, "sub")
      yield* Effect.promise(() => fs.mkdir(sub))
      const file = path.join(tmp.path, "note.txt")
      yield* Effect.promise(() => fs.writeFile(file, "hi"))

      const calls: string[] = []
      const memory = makeMemoryDriver()
      const dir = AbsolutePath.make(tmp.path)
      const sessionID = SessionSchema.ID.make("ses_cd_switch")
      const layer = buildLayer({ directory: dir, driver: makeSandboxDriver(calls, memory) })

      yield* Effect.gen(function* () {
        yield* seedSession(dir, sessionID)
        const cd = yield* registerCd
        if (!cd) throw new Error("expected cd tool")

        const sessions = yield* Session.Service
        const workspaces = yield* Workspace.Service

        // 1. Local subdirectory
        const localRes = yield* execute(cd, { path: "sub" }, makeContext(sessionID))
        expect(localRes.output).toEqual({ cwd: sub, environment: Environment.localID })
        expect(yield* sessions.cwd(sessionID)).toEqual({
          absolute: AbsolutePath.make(sub),
          environment: { id: Environment.localID },
        })

        // 2. Reject a file path cleanly
        const fileErr = yield* execute(cd, { path: "note.txt" }, makeContext(sessionID)).pipe(Effect.flip)
        expect(fileErr.message).toContain("not a directory")

        // 3. Switch to a cloud sandbox directory
        const wrkID = yield* workspaces.create({ provider: "fake" })
        yield* memory.overrides!.mkdir!("/workspace")
        const sandboxRes = yield* execute(cd, { path: `${wrkID}:/workspace` }, makeContext(sessionID))
        expect(sandboxRes.output).toEqual({ cwd: `${wrkID}:/workspace`, environment: Environment.ID.make(wrkID) })
        expect(yield* sessions.cwd(sessionID)).toEqual({
          absolute: AbsolutePath.make("/workspace"),
          environment: { id: Environment.ID.make(wrkID) },
        })
        expect(calls).toEqual(["create", "connect"])

        // 4. Reset to default with null (even if the current cwd points at a removed machine)
        yield* sessions.setCwd({
          sessionID,
          cwd: { absolute: AbsolutePath.make("/dead"), environment: { id: Environment.ID.make("ghost") } },
        })
        const resetRes = yield* execute(cd, { path: null }, makeContext(sessionID))
        expect(resetRes.output).toEqual({ cwd: null, environment: null })
        expect(yield* sessions.cwd(sessionID)).toBeUndefined()

        // 5. Escape a dead/removed machine cwd directly to a valid local directory
        const deadEnv = Environment.unavailable(
          Environment.ID.make("ghost"),
          new Machines.NotFound({ machine: Environment.ID.make("ghost") }),
        )
        const escaped = yield* execute(cd, { path: `local:${sub}` }, makeContext(sessionID)).pipe(
          Effect.provideService(Environment.CurrentWorkingDirectory, {
            absolute: AbsolutePath.make("/dead"),
            environment: deadEnv,
          }),
        )
        expect(escaped.output).toEqual({ cwd: sub, environment: Environment.localID })
        expect(yield* SessionCwd.read((yield* Database.Service).db, sessionID)).toEqual({
          absolute: AbsolutePath.make(sub),
          environment: { id: Environment.localID },
        })
      }).pipe(Effect.provide(layer))
    }),
  )

  it.live("enforces external_directory before probing or cold-waking a lazy sandbox and propagates feedback", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const outside = yield* tmpdirScoped()
      const calls: string[] = []
      const assertions: Permission.AssertInput[] = []
      const dir = AbsolutePath.make(tmp.path)
      const sessionID = SessionSchema.ID.make("ses_cd_perm")
      const blockedLayer = buildLayer({
        directory: dir,
        driver: makeSandboxDriver(calls),
        assertions,
        permissionBehavior: "block",
      })

      yield* Effect.gen(function* () {
        yield* seedSession(dir, sessionID)
        const cd = yield* registerCd
        if (!cd) throw new Error("expected cd tool")
        const sessions = yield* Session.Service
        const workspaces = yield* Workspace.Service

        // Denying an external local directory prevents cwd change.
        const localDenied = yield* execute(cd, { path: outside.path }, makeContext(sessionID)).pipe(Effect.flip)
        expect(localDenied._tag).toBe("Tool.Error")
        expect(yield* sessions.cwd(sessionID)).toBeUndefined()
        expect(assertions.some((item) => item.action === "external_directory")).toBe(true)

        // Denying a cold sandbox prevents cwd change AND never provisions/wakes the sandbox.
        const wrkID = yield* workspaces.create({ provider: "fake" })
        const wrkDenied = yield* execute(cd, { path: `${wrkID}:/workspace` }, makeContext(sessionID)).pipe(Effect.flip)
        expect(wrkDenied._tag).toBe("Tool.Error")
        expect(yield* sessions.cwd(sessionID)).toBeUndefined()
        expect(calls).toEqual([])
      }).pipe(Effect.provide(blockedLayer))

      // CorrectedError surfaces the user's feedback cleanly while keeping cwd unchanged.
      const correctedLayer = buildLayer({
        directory: dir,
        driver: makeSandboxDriver([]),
        permissionBehavior: "correct",
      })
      yield* Effect.gen(function* () {
        yield* seedSession(dir, sessionID)
        const cd = yield* registerCd
        if (!cd) throw new Error("expected cd tool")
        const corrected = yield* execute(cd, { path: outside.path }, makeContext(sessionID)).pipe(Effect.flip)
        expect(toSessionError(corrected)).toEqual({
          type: "permission.rejected",
          message: "Stay inside this repo.",
        })
        expect(yield* (yield* Session.Service).cwd(sessionID)).toBeUndefined()
      }).pipe(Effect.provide(correctedLayer))
    }),
  )

  // ACF: upstream exempted a folder under a stored worktree row; a row alone does not show the folder is that checkout,
  // so ACF asks for it as for any folder outside the project, before the working directory changes.
  it.live("asks for a stored worktree's folder outside the project, as for sandbox paths; inside asks nothing", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const worktreeDir = yield* tmpdirScoped()
      const assertions: Permission.AssertInput[] = []
      const dir = AbsolutePath.make(tmp.path)
      const sessionID = SessionSchema.ID.make("ses_cd_wt")
      const worktrees = [AbsolutePath.make(worktreeDir.path)]
      yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, "inside")))
      const localLayer = buildLayer({ directory: dir, driver: makeSandboxDriver([]), assertions, worktrees })

      yield* Effect.gen(function* () {
        yield* seedSession(dir, sessionID)
        const cd = yield* registerCd
        if (!cd) throw new Error("expected cd tool")
        yield* execute(cd, { path: path.join(tmp.path, "inside") }, makeContext(sessionID))
        expect(assertions).toEqual([])
        const res = yield* execute(cd, { path: worktreeDir.path }, makeContext(sessionID))
        expect(res.output).toEqual({ cwd: worktreeDir.path, environment: Environment.localID })
        expect(assertions.map((item) => item.action)).toEqual(["external_directory"])
      }).pipe(Effect.provide(localLayer))

      // Declined, the working directory stays where it was.
      const blockedLayer = buildLayer({
        directory: dir,
        driver: makeSandboxDriver([]),
        permissionBehavior: "block",
        worktrees,
      })
      const blockedSession = SessionSchema.ID.make("ses_cd_wt_blocked")
      yield* Effect.gen(function* () {
        yield* seedSession(dir, blockedSession)
        const cd = yield* registerCd
        if (!cd) throw new Error("expected cd tool")
        yield* execute(cd, { path: worktreeDir.path }, makeContext(blockedSession)).pipe(Effect.flip)
        expect(yield* (yield* Session.Service).cwd(blockedSession)).toBeUndefined()
      }).pipe(Effect.provide(blockedLayer))

      // On a sandboxed workspace Location, a sandbox path matching a host worktree path must still prompt.
      const sandboxAssertions: Permission.AssertInput[] = []
      const memory = makeMemoryDriver()
      // A sandboxed Location resolves plain paths with the host's path rules (`D:\outside-wt` on Windows), so create
      // the directory where that resolution lands for the memory driver to find it.
      const sandboxWorktreePath = AbsolutePath.make(path.resolve("/outside-wt"))
      yield* memory.overrides!.mkdir!(sandboxWorktreePath)
      const wrkID = Workspace.ID.make("wrk_wt_test")
      const sandboxLayer = buildLayer({
        directory: AbsolutePath.make("/workspace"),
        dataDirectory: tmp.path,
        workspaceID: wrkID,
        driver: makeSandboxDriver([], memory),
        assertions: sandboxAssertions,
        worktrees: [sandboxWorktreePath],
      })

      yield* Effect.gen(function* () {
        yield* seedSession(AbsolutePath.make("/workspace"), sessionID)
        const cd = yield* registerCd
        if (!cd) throw new Error("expected cd tool")
        const workspaces = yield* Workspace.Service
        yield* workspaces.create({ id: wrkID, provider: "fake" })
        yield* execute(cd, { path: sandboxWorktreePath }, makeContext(sessionID))
        expect(sandboxAssertions.some((item) => item.action === "external_directory")).toBe(true)
      }).pipe(Effect.provide(sandboxLayer))
    }),
  )

  // ACF: the decision is bound to the real folder the path reaches, as model session_move's is. A link inside the
  // project (on Windows, a junction) that leads to another folder inside it asks nothing, and the working directory is
  // that real folder; one that leads outside asks for the outside folder, and until that is approved the working
  // directory does not change.
  const link = (target: string, at: string) =>
    Effect.promise(() => fs.symlink(target, at, process.platform === "win32" ? "junction" : "dir"))
  const real = (value: string) => Effect.promise(() => fs.realpath(value))

  it.live("a link inside the project is decided by its real folder: inside asks nothing, outside asks first", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const outside = yield* tmpdirScoped()
      const dir = AbsolutePath.make(tmp.path)
      yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, "real")))
      yield* link(path.join(tmp.path, "real"), path.join(tmp.path, "near"))
      yield* link(outside.path, path.join(tmp.path, "far"))
      const assertions: Permission.AssertInput[] = []
      const sessionID = SessionSchema.ID.make("ses_cd_link")
      yield* Effect.gen(function* () {
        yield* seedSession(dir, sessionID)
        const cd = yield* registerCd
        if (!cd) throw new Error("expected cd tool")
        const sessions = yield* Session.Service
        yield* execute(cd, { path: "near" }, makeContext(sessionID))
        expect(assertions).toEqual([])
        expect((yield* sessions.cwd(sessionID))?.absolute).toBe(AbsolutePath.make(yield* real(path.join(tmp.path, "real"))))
      }).pipe(Effect.provide(buildLayer({ directory: dir, driver: makeSandboxDriver([]), assertions })))

      // The harmless double: inside by its spelling, outside by its real folder. Declined, nothing changes.
      const blocked: Permission.AssertInput[] = []
      const blockedSession = SessionSchema.ID.make("ses_cd_link_blocked")
      yield* Effect.gen(function* () {
        yield* seedSession(dir, blockedSession)
        const cd = yield* registerCd
        if (!cd) throw new Error("expected cd tool")
        const failed = yield* execute(cd, { path: "far" }, makeContext(blockedSession)).pipe(Effect.flip)
        expect(failed._tag).toBe("Tool.Error")
        expect(yield* (yield* Session.Service).cwd(blockedSession)).toBeUndefined()
        const outsideReal = yield* real(outside.path)
        expect(blocked).toMatchObject([
          {
            action: "external_directory",
            resources: [path.join(outsideReal, "*").replaceAll("\\", "/")],
            metadata: { cd: true },
          },
        ])
      }).pipe(
        Effect.provide(
          buildLayer({ directory: dir, driver: makeSandboxDriver([]), assertions: blocked, permissionBehavior: "block" }),
        ),
      )

      // Approved, the working directory is the real outside folder, not the link.
      const approved: Permission.AssertInput[] = []
      const approvedSession = SessionSchema.ID.make("ses_cd_link_approved")
      yield* Effect.gen(function* () {
        yield* seedSession(dir, approvedSession)
        const cd = yield* registerCd
        if (!cd) throw new Error("expected cd tool")
        yield* execute(cd, { path: "far" }, makeContext(approvedSession))
        expect(approved.map((item) => item.action)).toEqual(["external_directory"])
        expect((yield* (yield* Session.Service).cwd(approvedSession))?.absolute).toBe(
          AbsolutePath.make(yield* real(outside.path)),
        )
      }).pipe(Effect.provide(buildLayer({ directory: dir, driver: makeSandboxDriver([]), assertions: approved })))
    }),
  )

  // ACF: inside means inside the project, nothing else: a folder under an approved outside working directory asks again.
  it.live("a folder under a working directory approved outside the project asks again", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const outside = yield* tmpdirScoped()
      const dir = AbsolutePath.make(tmp.path)
      yield* Effect.promise(() => fs.mkdir(path.join(outside.path, "deeper")))
      const assertions: Permission.AssertInput[] = []
      const sessionID = SessionSchema.ID.make("ses_cd_deeper")
      yield* Effect.gen(function* () {
        yield* seedSession(dir, sessionID)
        const cd = yield* registerCd
        if (!cd) throw new Error("expected cd tool")
        yield* execute(cd, { path: outside.path }, makeContext(sessionID))
        // The next step runs in that working directory, which FileAccess otherwise counts as inside.
        const cwd = (yield* (yield* Session.Service).cwd(sessionID))!.absolute
        yield* execute(cd, { path: "deeper" }, makeContext(sessionID)).pipe(
          Effect.provideService(Environment.CurrentWorkingDirectory, {
            absolute: cwd,
            environment: yield* Environment.Service,
          }),
        )
        expect(assertions.map((item) => item.action)).toEqual(["external_directory", "external_directory"])
        expect(assertions[1]?.resources).toEqual([
          path.join(yield* real(outside.path), "deeper", "*").replaceAll("\\", "/"),
        ])
        // Back inside the project asks nothing.
        yield* execute(cd, { path: tmp.path }, makeContext(sessionID))
        expect(assertions).toHaveLength(2)
      }).pipe(Effect.provide(buildLayer({ directory: dir, driver: makeSandboxDriver([]), assertions })))
    }),
  )

  // ACF: the path is resolved again after the ask; a link changed while it was open refuses the change.
  it.live("a link retargeted while the ask is open refuses the change", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const first = yield* tmpdirScoped()
      const second = yield* tmpdirScoped()
      const dir = AbsolutePath.make(tmp.path)
      const at = path.join(tmp.path, "moving")
      yield* link(first.path, at)
      const sessionID = SessionSchema.ID.make("ses_cd_swap")
      const swap = async () => {
        await fs.rm(at, { recursive: false, force: true })
        await fs.symlink(second.path, at, process.platform === "win32" ? "junction" : "dir")
      }
      yield* Effect.gen(function* () {
        yield* seedSession(dir, sessionID)
        const cd = yield* registerCd
        if (!cd) throw new Error("expected cd tool")
        const failed = yield* execute(cd, { path: "moving" }, makeContext(sessionID)).pipe(Effect.flip)
        expect(failed.message).toContain("no longer leads to the folder that was checked")
        expect(yield* (yield* Session.Service).cwd(sessionID)).toBeUndefined()
      }).pipe(Effect.provide(buildLayer({ directory: dir, driver: makeSandboxDriver([]), whileAsked: swap })))
    }),
  )
})
