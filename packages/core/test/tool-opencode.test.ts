import { expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Database } from "@opencode/core/database/database"
import { Git } from "@opencode/core/git"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { ProjectTable } from "@opencode/core/project/sql"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { OpenCodeTools } from "@opencode/core/tool/plugin/opencode"
import { WorktreeTable } from "@opencode/core/worktree/sql"
import { WorktreeStrategies } from "@opencode/core/worktree/strategies"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMove } from "@opencode/core/session/move"
import { Model } from "@opencode/schema/model"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Effect, Layer } from "effect"
import { tempGlobalLayer } from "./fixture/global"
import { git, initRepo } from "./fixture/git"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, toolIdentity } from "./lib/tool"
import { makePluginTestLayer, PluginTestLayer } from "./plugin/fixture"

const it = testEffect(PluginTestLayer)

const alpha = { id: "test/alpha", name: "Alpha", released: 300, variants: ["fast"], cost: [], status: "beta" }
const beta = { id: "other/beta", name: "Beta", released: 200, variants: [], cost: [], status: "active" }
const gamma = { id: "other/gamma", name: "Gamma Flash", released: 100, variants: [], cost: [], status: "active" }
const gammaFree = { ...gamma, id: "other/gamma-free", name: "Gamma Flash Free" }
const gammaOld = {
  id: "other/gamma-old",
  name: "Gamma Flash Old",
  released: 50,
  variants: [],
  cost: [],
  status: "active",
}

it.effect("groups available models by provider with paging", () =>
  Effect.gen(function* () {
    const catalog = yield* Provider.Service
    const plugins = yield* Plugin.Service
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const pluginHost = yield* PluginHost.make(plugins, "test")
    yield* catalog.transform((editor) => {
      editor.update(Provider.ID.make("other"), (provider) => {
        provider.name = "Other Provider"
      })
      editor.models.update(Provider.ID.make("test"), Model.ID.make("alpha"), (model) => {
        model.name = "Alpha"
        model.time.released = 300
        model.variants = [{ id: Model.VariantID.make("fast") }]
        model.status = "beta"
      })
      editor.models.update(Provider.ID.make("other"), Model.ID.make("beta"), (model) => {
        model.name = "Beta"
        model.time.released = 200
      })
      editor.models.update(Provider.ID.make("other"), Model.ID.make("gamma"), (model) => {
        model.name = "Gamma Flash"
        model.time.released = 100
        model.family = Model.Family.make("gamma")
      })
      // Same family and release day as gamma, like a free and a paid offering of one model.
      editor.models.update(Provider.ID.make("other"), Model.ID.make("gamma-free"), (model) => {
        model.name = "Gamma Flash Free"
        model.time.released = 100
        model.family = Model.Family.make("gamma")
      })
      editor.models.update(Provider.ID.make("other"), Model.ID.make("gamma-old"), (model) => {
        model.name = "Gamma Flash Old"
        model.time.released = 50
        model.family = Model.Family.make("gamma")
      })
      editor.models.update(Provider.ID.make("other"), Model.ID.make("disabled"), (model) => {
        model.time.released = 400
        model.enabled = false
      })
    })
    yield* OpenCodeTools.Plugin.effect(pluginHost)
    // The caller runs on `test`, which sorts first despite `other` coming earlier alphabetically.
    const session = yield* sessions.create({
      location: Location.Ref.make({ directory: location.directory }),
      model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("alpha") }),
    })
    const registry = yield* Tool.Service
    const run = (input: Record<string, unknown>) =>
      executeTool(registry, {
        sessionID: session.id,
        ...toolIdentity,
        call: {
          type: "tool-call",
          id: `call-${JSON.stringify(input)}`,
          name: "execute",
          input: { code: `return await tools.opencode.models(${JSON.stringify(input)})` },
        },
      }).pipe(Effect.map((result) => JSON.parse(result.content?.[0]?.type === "text" ? result.content[0].text : "")))

    // Grouped by provider, newest first within each, disabled models excluded.
    expect(yield* run({})).toEqual({
      providers: [
        { id: "test", name: "test", models: [alpha] },
        { id: "other", name: "Other Provider", models: [beta, gamma, gammaFree] },
      ],
      total: 4,
      next: null,
    })

    // Paging slices the ordered list, so a page can end inside a provider group.
    expect(yield* run({ limit: 2 })).toEqual({
      providers: [
        { id: "test", name: "test", models: [alpha] },
        { id: "other", name: "Other Provider", models: [beta] },
      ],
      total: 4,
      next: 2,
    })
    expect(yield* run({ limit: 2, offset: 2 })).toEqual({
      providers: [{ id: "other", name: "Other Provider", models: [gamma, gammaFree] }],
      total: 4,
      next: null,
    })

    expect(yield* run({ provider: "other provider" })).toMatchObject({ total: 3, providers: [{ id: "other" }] })
    expect(yield* run({ provider: "test" })).toEqual({
      providers: [{ id: "test", name: "test", models: [alpha] }],
      total: 1,
      next: null,
    })

    // Every word of the query must appear somewhere in the reference or display name, ignoring case.
    expect(yield* run({ query: "GAMMA" })).toEqual({
      providers: [{ id: "other", name: "Other Provider", models: [gamma, gammaFree, gammaOld] }],
      total: 3,
      next: null,
    })
    expect(yield* run({ query: "test/" })).toMatchObject({ total: 1, providers: [{ id: "test" }] })
    expect(yield* run({ query: "other flash" })).toMatchObject({
      total: 3,
      providers: [{ models: [gamma, gammaFree, gammaOld] }],
    })
    expect(yield* run({ query: "gamma beta" })).toEqual({ providers: [], total: 0, next: null })

    // Browsing hides older versions of a family unless `all` is set; same-day siblings stay. Searches list every match.
    expect(yield* run({ all: true })).toMatchObject({
      total: 5,
      providers: [{ id: "test" }, { id: "other", models: [beta, gamma, gammaFree, gammaOld] }],
    })
    expect(yield* run({ query: "old" })).toMatchObject({ total: 1, providers: [{ models: [gammaOld] }] })
    expect(yield* run({ provider: "other", query: "alpha" })).toEqual({ providers: [], total: 0, next: null })
  }),
)

const approvals = { assertions: [] as Permission.AssertInput[], rejectEdit: false }
const worktreeIt = testEffect(
  makePluginTestLayer(
    permissionLayer({
      assert: (input) =>
        Effect.sync(() => approvals.assertions.push(input)).pipe(
          Effect.andThen(
            approvals.rejectEdit && input.action === "edit"
              ? Effect.fail(new Permission.CorrectedError({ feedback: "Keep this worktree" }))
              : Effect.void,
          ),
        ),
    }),
  ),
)

worktreeIt.live("creates, lists, and removes worktrees for the plugin's project", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const strategies = yield* WorktreeStrategies.Service
    const database = yield* Database.Service
    const parent = yield* tmpdirScoped()
    yield* Effect.promise(() => initRepo(location.directory))
    yield* database.db
      .insert(ProjectTable)
      .values({
        id: location.project.id,
        worktree: location.directory,
        sandboxes: [],
        time_created: 1,
        time_updated: 1,
      })
      .onConflictDoUpdate({ target: ProjectTable.id, set: { worktree: location.directory } })
      .run()
      .pipe(Effect.orDie)
    yield* database.db
      .insert(WorktreeTable)
      .values({ project_id: location.project.id, directory: location.directory })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* strategies.transform((editor) => editor.configure({ directory: AbsolutePath.make(parent.path) }))
    yield* OpenCodeTools.Plugin.effect(yield* PluginHost.make(plugins, "test"))
    const session = yield* sessions.create({ location: Location.Ref.make({ directory: location.directory }) })
    const registry = yield* Tool.Service
    const program = (code: string) =>
      executeTool(registry, {
        sessionID: session.id,
        ...toolIdentity,
        call: { type: "tool-call", id: `call-${code}`, name: "execute", input: { code } },
      })
    const call = (name: string, input: Record<string, unknown>) =>
      program(`return await tools.opencode.${name}(${JSON.stringify(input)})`)
    const run = (name: string, input: Record<string, unknown>) =>
      call(name, input).pipe(
        Effect.map((result) => JSON.parse(result.content?.[0]?.type === "text" ? result.content[0].text : "")),
      )
    const directory = path.join(parent.path, "task")

    expect(yield* run("worktree_create", { name: " task " })).toEqual({ directory })
    expect(yield* Effect.promise(() => fs.stat(directory).then((stat) => stat.isDirectory()))).toBe(true)
    expect((yield* run("worktree_list", {})).worktrees).toContainEqual({ directory, strategy: "git" })

    // The project checkout is not a removable worktree.
    expect(yield* call("worktree_remove", { directory: location.directory })).toMatchObject({
      content: [
        {
          type: "text",
          text: `Unable to remove ${location.directory}: it is not a worktree of this project. Use worktree_list to see the project's worktrees.`,
        },
      ],
      metadata: { error: true },
    })
    expect(yield* Effect.promise(() => fs.stat(location.directory).then((stat) => stat.isDirectory()))).toBe(true)

    // A dirty worktree is kept, and the failure leaves the choice to force removal to the model.
    yield* Effect.promise(() => fs.writeFile(path.join(directory, "draft.txt"), "draft"))
    expect(yield* call("worktree_remove", { directory })).toMatchObject({
      content: [{ type: "text", text: `Unable to remove worktree ${directory}: it has modified or untracked files.` }],
    })
    expect(yield* Effect.promise(() => Bun.file(path.join(directory, "draft.txt")).exists())).toBe(true)
    yield* Effect.promise(() => fs.rm(path.join(directory, "draft.txt")))

    // Removal requires the same approval as editing files in the worktree. Rejection feedback reaches the
    // program and the execute result, as it would reach the model from a direct call.
    approvals.assertions.length = 0
    approvals.rejectEdit = true
    expect(yield* call("worktree_remove", { directory })).toMatchObject({
      content: [{ type: "text", text: "Keep this worktree" }],
      metadata: { error: true },
    })
    expect(
      yield* program(
        `try { await tools.opencode.worktree_remove(${JSON.stringify({ directory })}) } catch (error) { return error.message }`,
      ),
    ).toMatchObject({ content: [{ type: "text", text: "Keep this worktree" }] })
    expect(yield* Effect.promise(() => Bun.file(path.join(directory, ".git")).exists())).toBe(true)
    approvals.rejectEdit = false

    // Relative paths resolve from the session's directory for both approval and removal.
    expect(yield* run("worktree_remove", { directory: path.relative(location.directory, directory) })).toEqual({
      directory,
      removed: true,
    })
    expect(yield* Effect.promise(() => Bun.file(path.join(directory, ".git")).exists())).toBe(false)
    // Permission resources always use forward slashes, including on Windows.
    const resource = directory.replaceAll("\\", "/")
    expect(approvals.assertions).toMatchObject([
      { action: "edit", resources: [resource], save: ["*"], sessionID: session.id },
      { action: "edit", resources: [resource], save: ["*"], sessionID: session.id },
      { action: "edit", resources: [resource], save: ["*"], sessionID: session.id },
    ])
    expect((yield* run("worktree_list", {})).worktrees).not.toContainEqual({ directory, strategy: "git" })
  }),
)

// ACF: upstream's #62204 (session_move asks external_directory before leaving the project) came without a test. The
// destination becomes the session's directory, so everything under it counts as inside the project afterwards.
const moveCalls: Array<Parameters<SessionMove.Interface["move"]>[0]> = []
const moveApprovals = { assertions: [] as Permission.AssertInput[], reject: false }
const recordedApprovals = permissionLayer({
  assert: (input) =>
    Effect.sync(() => moveApprovals.assertions.push(input)).pipe(
      Effect.andThen(
        moveApprovals.reject && input.action === "external_directory"
          ? Effect.fail(new Permission.CorrectedError({ feedback: "Stay in the project" }))
          : Effect.void,
      ),
    ),
})
const moveIt = testEffect(
  makePluginTestLayer(recordedApprovals, [
    Global.node.replace(tempGlobalLayer),
    SessionMove.node.replace(
      Layer.succeed(SessionMove.Service, { move: (input) => Effect.sync(() => void moveCalls.push(input)) }),
    ),
  ]),
)
// The real move service, so a refusal is seen to leave nothing queued and the session where it was.
const realMoveIt = testEffect(makePluginTestLayer(recordedApprovals, [Global.node.replace(tempGlobalLayer)]))
// Real paths a test chooses for given directories, each answer taken in turn: folder names Windows cannot hold, and a
// folder that changes while an ask is open.
const realPaths = new Map<string, string[]>()
const chosenRealPaths = FSUtil.node.mapLayer((layer) =>
  Layer.effect(
    FSUtil.Service,
    Effect.gen(function* () {
      const filesystem = yield* FSUtil.Service
      return FSUtil.Service.of({
        ...filesystem,
        realPath: (target) => {
          const next = realPaths.get(target)?.shift()
          return next === undefined ? filesystem.realPath(target) : Effect.succeed(next)
        },
      })
    }),
  ).pipe(Layer.provide(layer)),
)
const chosenMoveIt = testEffect(
  makePluginTestLayer(recordedApprovals, [
    Global.node.replace(tempGlobalLayer),
    FSUtil.node.replace(chosenRealPaths),
    SessionMove.node.replace(
      Layer.succeed(SessionMove.Service, { move: (input) => Effect.sync(() => void moveCalls.push(input)) }),
    ),
  ]),
)

// A directory link: on Windows a junction, which needs no special rights.
const link = (target: string, at: string) =>
  Effect.promise(() => fs.symlink(target, at, process.platform === "win32" ? "junction" : "dir"))
const remote = "https://example.test/acme/app.git"

const prepareMove = Effect.gen(function* () {
  moveCalls.length = 0
  moveApprovals.assertions.length = 0
  moveApprovals.reject = false
  const plugins = yield* Plugin.Service
  const sessions = yield* Session.Service
  const location = yield* Location.Service
  const database = yield* Database.Service
  const global = yield* Global.Service
  const parent = yield* tmpdirScoped()
  const outside = yield* tmpdirScoped()
  const worktree = path.join(parent.path, "linked")
  const clone = path.join(parent.path, "clone")
  const stale = path.join(parent.path, "stale")
  const forged = path.join(parent.path, "forged")
  const forgedAdmin = path.join(parent.path, "forged-admin")
  realPaths.clear()
  yield* Effect.promise(async () => {
    await initRepo(location.directory)
    await git(location.directory, "remote", "add", "origin", remote)
    await fs.mkdir(path.join(location.directory, "packages", "app"), { recursive: true })
    // A linked worktree of the project's repository, outside the project.
    await git(location.directory, "worktree", "add", "--detach", worktree)
    await fs.mkdir(path.join(worktree, "feature"))
    // An independent clone with the same remote: the same project ID, but another repository.
    await fs.mkdir(clone)
    await initRepo(clone)
    await git(clone, "remote", "add", "origin", remote)
    // A row that outlived its checkout: the folder is there, the repository is not.
    await fs.mkdir(stale)
    // A checkout whose own Git files name the project's common directory, with its administrative folder outside it,
    // so the project's repository does not list it as a worktree.
    await fs.mkdir(forged)
    await fs.mkdir(forgedAdmin)
    await fs.copyFile(
      path.join(location.directory, ".git", "worktrees", "linked", "HEAD"),
      path.join(forgedAdmin, "HEAD"),
    )
    await fs.writeFile(path.join(forgedAdmin, "commondir"), path.join(location.directory, ".git") + "\n")
    await fs.writeFile(path.join(forgedAdmin, "gitdir"), path.join(forged, ".git") + "\n")
    await fs.writeFile(path.join(forged, ".git"), `gitdir: ${forgedAdmin}\n`)
  })
  yield* database.db
    .insert(ProjectTable)
    .values({ id: location.project.id, worktree: location.directory, sandboxes: [], time_created: 1, time_updated: 1 })
    .onConflictDoUpdate({ target: ProjectTable.id, set: { worktree: location.directory } })
    .run()
    .pipe(Effect.orDie)
  yield* database.db
    .insert(WorktreeTable)
    .values(
      [location.directory, worktree, clone, stale, forged].map((directory) => ({
        project_id: location.project.id,
        directory: AbsolutePath.make(directory),
      })),
    )
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* OpenCodeTools.Plugin.effect(yield* PluginHost.make(plugins, "test"))
  const session = yield* sessions.create({ location: Location.Ref.make({ directory: location.directory }) })
  const registry = yield* Tool.Service
  const move = (directory: string) =>
    executeTool(registry, {
      sessionID: session.id,
      ...toolIdentity,
      call: {
        type: "tool-call",
        id: `call-${directory}`,
        name: "execute",
        input: { code: `return await tools.opencode.session.move(${JSON.stringify({ directory })})` },
      },
    })
  const asked = () => moveApprovals.assertions.filter((item) => item.action === "external_directory")
  return {
    location,
    global,
    database,
    sessions,
    session,
    worktree,
    clone,
    stale,
    forged,
    outside: outside.path,
    move,
    asked,
  }
})
const slash = (value: string) => value.replaceAll("\\", "/")

moveIt.live("session_move does not ask when the destination is inside the project or a linked worktree of it", () =>
  Effect.gen(function* () {
    const t = yield* prepareMove
    const destinations = [
      path.join(t.location.directory, "packages", "app"),
      t.worktree,
      path.join(t.worktree, "feature"),
    ].map((directory) => AbsolutePath.make(directory))
    for (const directory of destinations) yield* t.move(directory)

    expect(t.asked()).toEqual([])
    expect(moveCalls.map((call) => call.directory)).toEqual(destinations)
  }),
)

// ACF: a stored row proves no membership. A clone with the same remote shares the project ID, and a row can outlive its
// checkout; both are moves out of the project.
moveIt.live("session_move asks for a worktree row that is not now a checkout of the project's repository", () =>
  Effect.gen(function* () {
    const t = yield* prepareMove
    yield* t.move(t.clone)
    yield* t.move(t.stale)

    expect(t.asked()).toMatchObject([
      { action: "external_directory", resources: [`${slash(t.clone)}/*`] },
      { action: "external_directory", resources: [`${slash(t.stale)}/*`] },
    ])
    expect(moveCalls.map((call) => call.directory)).toEqual([t.clone, t.stale].map((item) => AbsolutePath.make(item)))
  }),
)

// ACF: the repository's worktree list is read exactly, so a linked worktree whose name begins with a space or ends with
// a no-break space (both legal on Windows) is the worktree Git registered, and moves into it do not ask. A path that
// itself ends in whitespace is refused before any ask (below), so the second move goes into a folder inside it.
moveIt.live("session_move does not ask for a linked worktree whose name begins or ends with whitespace", () =>
  Effect.gen(function* () {
    const t = yield* prepareMove
    const spaced = path.join(t.outside, " wt")
    const nbsp = path.join(t.outside, "wt\u00A0")
    yield* Effect.promise(async () => {
      for (const worktree of [spaced, nbsp]) {
        await git(t.location.directory, "worktree", "add", "--detach", worktree)
        await fs.mkdir(path.join(worktree, "feature"))
      }
    })
    yield* t.database.db
      .insert(WorktreeTable)
      .values(
        [spaced, nbsp].map((directory) => ({
          project_id: t.location.project.id,
          directory: AbsolutePath.make(directory),
        })),
      )
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    const destinations = [spaced, path.join(nbsp, "feature")].map((directory) => AbsolutePath.make(directory))
    for (const directory of destinations) yield* t.move(directory)

    expect(t.asked()).toEqual([])
    expect(moveCalls.map((call) => call.directory)).toEqual(destinations)
  }),
)

// ACF: nor are a checkout's own Git files: the project's repository must list the folder as one of its worktrees.
moveIt.live("session_move asks for a checkout that names the project's repository without being its worktree", () =>
  Effect.gen(function* () {
    const t = yield* prepareMove
    // Discovery in the forged checkout reports the project's common directory, as in a genuine worktree.
    const found = yield* (yield* Git.Service).repo.discover(AbsolutePath.make(t.forged))
    expect(found && path.relative(found.commonDirectory, path.join(t.location.directory, ".git"))).toBe("")
    expect(found && path.relative(found.worktree, t.forged)).toBe("")
    yield* t.move(t.forged)

    expect(t.asked()).toMatchObject([{ action: "external_directory", resources: [`${slash(t.forged)}/*`] }])
    expect(moveCalls.map((call) => call.directory)).toEqual([AbsolutePath.make(t.forged)])
  }),
)

// ACF: the move trims what it is given, so a real folder whose path ends in whitespace (possible on POSIX, so a chosen
// real path stands in for it here) is refused rather than moved somewhere else.
chosenMoveIt.live("session_move refuses a real folder whose path ends in whitespace, before any ask", () =>
  Effect.gen(function* () {
    const t = yield* prepareMove
    const spaced = path.join(t.outside, "spaced")
    yield* Effect.promise(() => fs.mkdir(spaced))
    realPaths.set(spaced, [`${spaced} `])

    expect(yield* t.move(spaced)).toMatchObject({
      content: [{ type: "text", text: expect.stringContaining("begins or ends with whitespace") }],
      metadata: { error: true },
    })
    expect(t.asked()).toEqual([])
    expect(moveCalls).toEqual([])
  }),
)

// ACF: the path is resolved again after the ask; if it now reaches another folder, nothing moves.
chosenMoveIt.live("session_move refuses when the destination changes while the ask is open", () =>
  Effect.gen(function* () {
    const t = yield* prepareMove
    const moving = path.join(t.outside, "moving")
    const first = path.join(t.outside, "first")
    const second = path.join(t.outside, "second")
    yield* Effect.promise(async () => {
      for (const directory of [moving, first, second]) await fs.mkdir(directory)
    })
    realPaths.set(moving, [first, second])

    expect(yield* t.move(moving)).toMatchObject({
      content: [{ type: "text", text: expect.stringContaining("no longer leads to") }],
      metadata: { error: true },
    })
    expect(t.asked()).toMatchObject([{ action: "external_directory", resources: [`${slash(first)}/*`] }])
    expect(moveCalls).toEqual([])
  }),
)

moveIt.live("session_move asks external_directory before leaving the project, resolving the destination first", () =>
  Effect.gen(function* () {
    const t = yield* prepareMove
    // A relative destination resolves from the session's directory, and the move gets the absolute result.
    yield* t.move(path.relative(t.location.directory, t.outside))

    expect(t.asked()).toMatchObject([
      { action: "external_directory", resources: [`${slash(t.outside)}/*`], sessionID: t.session.id },
    ])
    expect(moveCalls).toMatchObject([{ sessionID: t.session.id, directory: t.outside, delivery: "steer" }])
  }),
)

// ACF: the decision goes by the folder a path reaches, and the move goes to that same folder.
moveIt.live("session_move decides on the folder a link reaches and moves the session there", () =>
  Effect.gen(function* () {
    const t = yield* prepareMove
    const app = path.join(t.location.directory, "packages", "app")
    yield* link(app, path.join(t.location.directory, "alias"))
    yield* link(t.outside, path.join(t.location.directory, "escape"))

    // A link that stays in the project needs no ask.
    yield* t.move("alias")
    expect(t.asked()).toEqual([])
    // A link inside the project that leads out of it asks for the folder it reaches.
    yield* t.move("escape")
    expect(t.asked()).toMatchObject([{ action: "external_directory", resources: [`${slash(t.outside)}/*`] }])
    expect(moveCalls.map((call) => call.directory)).toEqual([app, t.outside].map((item) => AbsolutePath.make(item)))
  }),
)

moveIt.live("session_move refuses a destination that does not exist, before any ask", () =>
  Effect.gen(function* () {
    const t = yield* prepareMove

    expect(yield* t.move(path.join(t.outside, "missing"))).toMatchObject({
      content: [{ type: "text", text: expect.stringContaining("is not an existing directory") }],
      metadata: { error: true },
    })
    expect(t.asked()).toEqual([])
    expect(moveCalls).toEqual([])
  }),
)

realMoveIt.live("session_move stays put when the external_directory ask is rejected", () =>
  Effect.gen(function* () {
    const t = yield* prepareMove
    yield* link(t.outside, path.join(t.location.directory, "escape"))
    moveApprovals.reject = true

    for (const directory of [t.outside, "escape"])
      expect(yield* t.move(directory)).toMatchObject({
        content: [{ type: "text", text: "Stay in the project" }],
        metadata: { error: true },
      })
    expect(t.asked()).toMatchObject([
      { action: "external_directory", resources: [`${slash(t.outside)}/*`] },
      { action: "external_directory", resources: [`${slash(t.outside)}/*`] },
    ])
    // Nothing was queued, and the session is where it was.
    expect(yield* SessionInbox.moveIDs(t.database.db, t.session.id)).toEqual([])
    expect((yield* t.sessions.get(t.session.id)).location.directory).toBe(t.location.directory)
  }),
)

// ACF: the shared OS temp root is read-exempt, but a session moved there would write there without any further ask.
moveIt.live("session_move treats the shared OS temp root as a write destination", () =>
  Effect.gen(function* () {
    const t = yield* prepareMove
    const destination = path.join(t.global.systemTmp!, "other-app")
    yield* Effect.promise(() => fs.mkdir(destination, { recursive: true }))

    expect(yield* t.move(destination)).toMatchObject({
      content: [{ type: "text", text: expect.stringContaining("Refusing to write inside the shared OS temp root") }],
      metadata: { error: true },
    })
    expect(t.asked()).toEqual([])
    expect(moveCalls).toEqual([])

    // The identical request repeated follows the configured rules, as it does for edit.
    yield* t.move(destination)
    expect(t.asked()).toMatchObject([{ action: "external_directory", resources: [`${slash(destination)}/*`] }])
    expect(moveCalls).toMatchObject([{ directory: destination }])
  }),
)

it.effect("adapts the worktree session_move hint to execute, direct tools, or neither", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const hooks = yield* PluginHooks.Service
    yield* OpenCodeTools.Plugin.effect(yield* PluginHost.make(plugins, "test"))
    const model = Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("alpha") })
    const trigger = (tools: Record<string, { description: string; input: Record<string, never> }>) =>
      hooks
        .trigger("session", "context", {
          sessionID: Session.ID.make("ses_opencode_hint"),
          agent: toolIdentity.agent,
          model,
          system: [],
          messages: [],
          tools,
          options: {},
        })
        .pipe(Effect.map((event) => event.system.map((part) => part.text)))

    expect(yield* trigger({ execute: { description: "execute", input: {} } })).toEqual([
      "When you create a worktree outside the current working directory and intend to use it as your primary working directory, consider using `execute` to call `tools.opencode.session.move` and make the worktree the session's working directory.",
    ])
    expect(yield* trigger({ opencode_session_move: { description: "move", input: {} } })).toEqual([
      "When you create a worktree outside the current working directory and intend to use it as your primary working directory, consider calling `opencode_session_move` to make the worktree the session's working directory.",
    ])
    expect(yield* trigger({ read: { description: "read", input: {} } })).toEqual([])
  }),
)
