import fs from "fs/promises"
import path from "path"
import { describe, expect, test } from "bun:test"
import { $ } from "bun"
import { Cause, Duration, Effect, Exit, Fiber, Layer, Queue, Stream } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { filesystem } from "@opencode/util/effect/app-node-platform"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Location } from "@opencode/core/location"
import { FileAccess } from "@opencode/core/file-access"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Agent } from "@opencode/core/agent"
import { Job } from "@opencode/core/job"
import { Session } from "@opencode/core/session"
import { SessionEnvironment } from "@opencode/core/session/environment"
import { SessionExecution } from "@opencode/core/session/execution"
import { Permission } from "@opencode/core/permission"
import { PermissionSaved } from "@opencode/core/permission/saved"
import { Plugin } from "@opencode/core/plugin"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Shell } from "@opencode/core/shell"
import { ShellParse } from "@opencode/core/shell/parse"
import { ShellSelect } from "@opencode/core/shell/select"
import { ShellTool } from "@opencode/core/tool/plugin/shell"
import { Tool } from "@opencode/core/tool"
import { nestedTempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"

// CP062 DD-1: a shell command that names a wildcard expression or a metacharacter path. These tests run the real
// ShellTool, FileAccess, Permission and PermissionSaved services (only the session executor is inert) and read the
// external_directory request the user would be shown: its resources, its save list and its pattern provenance.
// A command that needs approval is rejected before any process starts. The commands that are allowed to run are
// read-only listings, plus a marker file inside the fixture's own project.

type Fixture = {
  readonly active: string
  readonly outside: string
  readonly repo: string
  readonly marker: string
}

const sessionID = Session.ID.make("ses_named_path_test")
const sessionModel = Model.Ref.make({ id: Model.ID.make("test"), providerID: Provider.ID.make("test") })
const pwsh = process.env.SHELL_SCAN_PWSH ?? Bun.which("pwsh") ?? Bun.which("powershell")

const slash = (value: string) => value.replaceAll("\\", "/")
const at = (root: string, ...parts: string[]) => slash(path.join(root, ...parts))
const completed = { _tag: "Success", value: { status: "completed" } }

const shellPluginSupervisor = makeLocationNode({
  name: "test/shell-plugins",
  layer: Layer.effectDiscard(registerToolPlugin(ShellTool.Plugin)),
  deps: [
    Config.node,
    FSUtil.node,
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

const nodes = LayerNode.group([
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
])

// The nested Global keeps the outside fixture beyond the temp policy's reach, so the requests are the ordinary ones.
const permissionIt = testEffect(
  AppNodeBuilder.build(LayerNode.group([nodes, PermissionSaved.node]), [
    SessionExecution.node.replace(SessionExecution.noopLayer),
    Global.node.replace(nestedTempGlobalLayer),
    PluginSupervisor.node.replace(shellPluginSupervisor),
    offlineModels,
  ]),
)
const powershell = pwsh ? permissionIt.live : permissionIt.live.skip
// sh only has to be scannable: every command that uses it is rejected before a process starts.
const posix = Bun.which("sh") ? permissionIt.live : permissionIt.live.skip

const allowShell: Permission.Ruleset = [{ action: "shell", resource: "*", effect: "allow" }]

const configure = (rules: Permission.Ruleset) =>
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    yield* agents.transform((editor) =>
      editor.update(toolIdentity.agent, (agent) => {
        agent.permissions = [...rules]
      }),
    )
  })

const call = (input: typeof ShellTool.Input.Type, id: string) => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name: "shell", input },
})

const withSession = <A, E, R>(directory: string, body: (registry: Tool.Interface) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory) })
    yield* sessions.create({ id: sessionID, title: "named path test", location, model: sessionModel })
    const locations = yield* LocationServiceMap.Service
    const locationLayer = locations.get(location)
    return yield* Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      yield* plugins.awaitActivation
      const registry = yield* Tool.Service
      return yield* body(registry)
    }).pipe(Effect.provide(locationLayer), Effect.ensuring(locations.invalidate(location)))
  })

// active: the project and working directory. outside: beyond the project. outside/repo: a real external repository.
const withFixture = <A, E, R>(
  portable: boolean,
  body: (registry: Tool.Interface, fixture: Fixture) => Effect.Effect<A, E, R>,
  shell = pwsh ?? "pwsh",
  name = "active",
) =>
  Effect.acquireUseRelease(
    Effect.promise(() => tmpdir()),
    (tmp) =>
      Effect.gen(function* () {
        const fixture = {
          active: path.join(tmp.path, name),
          outside: path.join(tmp.path, "outside"),
          repo: path.join(tmp.path, "outside", "repo"),
          marker: path.join(tmp.path, name, "marker"),
        }
        yield* Effect.promise(async () => {
          for (const directory of [
            path.join(fixture.active, "Artifacts_local"),
            path.join(tmp.path, "active2", "Artifacts_remote"),
            path.join(fixture.outside, "Artifacts_1"),
            path.join(fixture.outside, "Artifacts_2"),
            path.join(fixture.outside, "alpha", "bin"),
            path.join(fixture.outside, "beta", "bin"),
            path.join(fixture.repo, ".git"),
            path.join(fixture.repo, "a[1]"),
            path.join(fixture.repo, "a[12]"),
            path.join(fixture.repo, "a1"),
            path.join(fixture.repo, "a2"),
            path.join(fixture.repo, "b"),
          ])
            await fs.mkdir(directory, { recursive: true })
          for (const name of ["a[1]", "a1", "b"]) await Bun.write(path.join(fixture.repo, name, "f.txt"), name)
          await Bun.write(path.join(fixture.repo, "a1", "f.pdf"), "outside the literal bracket folder")
          await $`git init --quiet ${fixture.repo}`.quiet()
          await Bun.write(
            path.join(fixture.active, "opencode.json"),
            JSON.stringify({ experimental: { portable_shell_scanner: portable } }),
          )
        })
        return yield* withSession(fixture.active, (registry) =>
          Effect.gen(function* () {
            const selection = yield* ShellSelect.Service
            yield* selection.transform((editor) => editor.configure(shell))
            yield* configure(allowShell)
            return yield* body(registry, fixture)
          }),
        )
      }),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
  )

// Runs one shell call and answers each permission request in order. A call that finishes before raising the request an
// answer was for ends the answers early, and a request nobody answered fails the run with its resources.
const drive = (
  registry: Tool.Interface,
  fixture: Fixture,
  command: string,
  replies: ReadonlyArray<Permission.Reply>,
  workdir?: string,
) =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    const bus = yield* Bus.Service
    yield* Effect.promise(() => fs.rm(fixture.marker, { force: true }))
    const queue = yield* Queue.unbounded<Permission.Request>()
    yield* bus.subscribe(Permission.Event.Asked).pipe(
      Stream.runForEach((event) => Queue.offer(queue, event.data)),
      Effect.forkScoped({ startImmediately: true }),
    )
    const execution = yield* executeTool(
      registry,
      call({ command, ...(workdir === undefined ? {} : { workdir }) }, `call-${Permission.ID.create()}`),
    ).pipe(Effect.forkScoped)
    const requests: Permission.Request[] = []
    for (const reply of replies) {
      const request = yield* Effect.raceFirst(Queue.take(queue), Fiber.await(execution).pipe(Effect.as(undefined)))
      if (request === undefined) break
      expect(yield* permission.forSession(sessionID)).toEqual([request])
      // The command's own side effect must wait for the answer.
      expect(yield* Effect.promise(() => Bun.file(fixture.marker).exists())).toBe(false)
      yield* permission.reply({ requestID: request.id, reply })
      requests.push(request)
    }
    const exit = yield* Effect.raceFirst(
      Fiber.await(execution),
      Queue.take(queue).pipe(
        Effect.flatMap((extra) =>
          Effect.die(new Error(`Unexpected permission request: ${extra.action} ${JSON.stringify(extra.resources)}`)),
        ),
      ),
    )
    expect(yield* permission.list()).toEqual([])
    return { exit, requests }
  }).pipe(Effect.scoped, Effect.timeout(Duration.seconds(15)))

// The part of a request a user decides on: what is asked, what an Always would persist and whether it is a pattern.
const shape = (request: Permission.Request) => ({
  resources: request.resources,
  save: request.save,
  patterns: request.metadata?.[Permission.PATTERNS],
})

const declined = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) &&
  exit.cause.reasons.some((reason) => Cause.isDieReason(reason) && reason.defect instanceof Permission.DeclinedError)

// How a command that never asked ended: it ran, errored or failed with no permission request at all.
const ended = (exit: Exit.Exit<{ readonly status: string }, unknown>) =>
  `${Exit.isSuccess(exit) ? exit.value.status : "failed"} without a permission request`

const listing = (expression: string) => `Get-ChildItem -Path '${expression}' -Name`
const script = (fixture: Fixture, ...statements: string[]) =>
  [...statements, `Set-Content -LiteralPath '${fixture.marker}' -Value done`].join("; ")

type Row = {
  readonly name: string
  readonly statements: (fixture: Fixture) => string[]
  readonly expected: (fixture: Fixture) => { resources: string[]; save: string[]; patterns?: string[] }
}

// A savable pattern is requested, and would be saved, exactly as written.
const named = (resource: string) => ({ resources: [resource], save: [resource], patterns: [resource] })

const rows: ReadonlyArray<Row> = [
  {
    name: "trailing wildcard with native separators",
    statements: (fixture) => [listing(path.join(fixture.outside, "Artifacts_*"))],
    expected: (fixture) => named(at(fixture.outside, "Artifacts_*")),
  },
  {
    name: "mid-path wildcard",
    statements: (fixture) => [listing(at(fixture.outside, "*", "bin"))],
    expected: (fixture) => named(at(fixture.outside, "*", "bin")),
  },
  {
    name: "relative expression resolved against the working directory",
    statements: () => [listing("../outside/Art*")],
    expected: (fixture) => named(at(fixture.outside, "Art*")),
  },
  {
    name: "quoted -Path star is a pattern",
    statements: (fixture) => [listing(at(fixture.outside, "*"))],
    expected: (fixture) => named(at(fixture.outside, "*")),
  },
  {
    // Same text as the row above; only the provenance differs, and a literal name must not get pattern matching.
    name: "quoted -LiteralPath star is a literal name, not a glob",
    statements: (fixture) => [`Get-ChildItem -LiteralPath '${at(fixture.outside, "*")}' -Name`],
    expected: (fixture) => ({ resources: [at(fixture.outside, "*")], save: [at(fixture.outside, "*")] }),
  },
  {
    // A glob directory followed by `..` leaves the project. The static parent must come from the resolved path:
    // choosing it from the text before the first wildcard would see "." and ask for nothing.
    name: "dot-dot after a wildcard is resolved before the approval parent is chosen",
    statements: () => [`Get-Content -Path 'Art*/../../outside/x.txt'`],
    expected: (fixture) => ({ resources: [at(fixture.outside, "*")], save: [at(fixture.outside, "*")] }),
  },
  {
    // An operand that starts with a wildcard used to be dropped, so this escape was never reviewed at all.
    name: "dot-dot after a leading wildcard is still reviewed",
    statements: () => [`Get-ChildItem -Path '*/../../outside' -Name`],
    expected: (fixture) => ({ resources: [at(fixture.outside, "*")], save: [at(fixture.outside, "*")] }),
  },
  {
    // The rule engine treats a trailing space-star as "optional arguments", so a saved copy would match more.
    name: "trailing space-star is shown but cannot be saved",
    statements: (fixture) => [listing(`${slash(fixture.outside)}/Artifacts *`)],
    expected: (fixture) => ({
      resources: [`${slash(fixture.outside)}/Artifacts *`],
      save: [],
      patterns: [`${slash(fixture.outside)}/Artifacts *`],
    }),
  },
  {
    name: "bracket class is shown as written and cannot be saved",
    statements: (fixture) => [listing(at(fixture.repo, "a[12]"))],
    expected: (fixture) => ({
      resources: [at(fixture.repo, "a[12]")],
      save: [],
      patterns: [at(fixture.repo, "a[12]")],
    }),
  },
  {
    name: "directory-changing command with a pattern",
    statements: (fixture) => [`Set-Location -Path '${at(fixture.outside, "Artifacts_*")}'`],
    expected: (fixture) => named(at(fixture.outside, "Artifacts_*")),
  },
  {
    // The old trim asked for, and would save, the repository root here.
    name: "LiteralPath inside a bracket folder of a real external repository stays at its own folder",
    statements: (fixture) => [`Get-Content -LiteralPath '${at(fixture.repo, "a[1]", "f.txt")}'`],
    expected: (fixture) => ({
      resources: [at(fixture.repo, "a[1]", "*")],
      save: [at(fixture.repo, "a[1]", "*")],
    }),
  },
  {
    // Control: an ordinary path keeps the repository-wide save it always had.
    name: "ordinary path in the same repository keeps the repository save",
    statements: (fixture) => [`Get-Content -LiteralPath '${at(fixture.repo, "b", "f.txt")}'`],
    expected: (fixture) => ({ resources: [at(fixture.repo, "b", "*")], save: [at(fixture.repo, "*")] }),
  },
  {
    // The folder is never created: an explicit directory operand needs no filesystem and no Windows-invalid name.
    name: "literal star in a directory name offers no save",
    statements: (fixture) => [`Set-Location -LiteralPath '${at(fixture.outside, "lit*dir")}'`],
    expected: (fixture) => ({ resources: [at(fixture.outside, "lit*dir", "*")], save: [] }),
  },
  {
    name: "literal question mark in a directory name offers no save",
    statements: (fixture) => [`Get-Content -LiteralPath '${at(fixture.outside, "lit?dir", "f.txt")}'`],
    expected: (fixture) => ({ resources: [at(fixture.outside, "lit?dir", "*")], save: [] }),
  },
  {
    name: "one unsavable pattern removes Always for the whole batch",
    statements: (fixture) => [listing(at(fixture.outside, "Artifacts_*")), listing(at(fixture.repo, "a[12]"))],
    expected: (fixture) => ({
      resources: [at(fixture.outside, "Artifacts_*"), at(fixture.repo, "a[12]")],
      save: [],
      patterns: [at(fixture.outside, "Artifacts_*"), at(fixture.repo, "a[12]")],
    }),
  },
  {
    name: "a batch of savable patterns saves every expression",
    statements: (fixture) => [listing(at(fixture.outside, "Artifacts_*")), listing(at(fixture.outside, "*", "bin"))],
    expected: (fixture) => ({
      resources: [at(fixture.outside, "Artifacts_*"), at(fixture.outside, "*", "bin")],
      save: [at(fixture.outside, "Artifacts_*"), at(fixture.outside, "*", "bin")],
      patterns: [at(fixture.outside, "Artifacts_*"), at(fixture.outside, "*", "bin")],
    }),
  },
]

describe("CP062 DD-1 named paths through the shell authorization", () => {
  for (const portable of [false, true]) {
    const scanner = portable ? "native" : "legacy"

    powershell(`${scanner}: every named expression reaches the Permission request complete and unrewritten`, () =>
      withFixture(portable, (registry, fixture) =>
        Effect.gen(function* () {
          const actual = yield* Effect.forEach(rows, (row) =>
            drive(registry, fixture, script(fixture, ...row.statements(fixture)), ["reject"]).pipe(
              Effect.map((result) => {
                const request = result.requests[0]
                return request === undefined
                  ? { name: row.name, ended: ended(result.exit) }
                  : { name: row.name, ...shape(request), declined: declined(result.exit) }
              }),
            ),
          )
          expect(actual).toEqual(
            rows.map((row) => {
              const expected = row.expected(fixture)
              return { name: row.name, ...expected, patterns: expected.patterns, declined: true }
            }),
          )
        }),
      ),
    )

    powershell(`${scanner}: a pattern inside the project raises no external request`, () =>
      withFixture(portable, (registry, fixture) =>
        Effect.gen(function* () {
          const result = yield* drive(registry, fixture, script(fixture, listing("Artifacts_*")), [])
          expect(result.requests).toEqual([])
          expect(result.exit).toMatchObject(completed)
          expect(yield* Effect.promise(() => Bun.file(fixture.marker).exists())).toBe(true)
        }),
      ),
    )

    powershell(`${scanner}: relative globs keep the bracket-named cwd literal and remain internal`, () =>
      withFixture(
        portable,
        (registry, fixture) =>
          Effect.gen(function* () {
            const internal = yield* drive(
              registry,
              fixture,
              script(fixture, `${listing("Artifacts_*")} -ErrorAction Stop`),
              [],
            )
            expect(internal.requests).toEqual([])
            expect(internal.exit).toMatchObject(completed)
            expect(yield* Effect.promise(() => Bun.file(fixture.marker).exists())).toBe(true)
            const parent = yield* drive(registry, fixture, script(fixture, listing("../outside/Art*")), ["reject"])
            const resource = at(fixture.outside, "Art*")
            expect(parent.requests.map(shape)).toEqual([named(resource)])
            expect(declined(parent.exit)).toBe(true)
          }),
        pwsh ?? "pwsh",
        "active[2024]",
      ),
    )

    powershell(`${scanner}: climbing out and re-typing a bracketed cwd is not an inherited literal prefix`, () =>
      withFixture(
        portable,
        (registry, fixture) =>
          Effect.gen(function* () {
            const resource = at(path.dirname(fixture.active), "active[2024]", "Art*")
            const result = yield* drive(registry, fixture, script(fixture, listing("../active[2024]/Art*")), ["reject"])
            expect(result.requests.map(shape)).toEqual([{ resources: [resource], save: [], patterns: [resource] }])
            expect(declined(result.exit)).toBe(true)
          }),
        pwsh ?? "pwsh",
        "active[2024]",
      ),
    )

    powershell(`${scanner}: an external cwd's literal Allow does not cover a re-typed class sibling`, () =>
      withFixture(portable, (registry, fixture) =>
        Effect.gen(function* () {
          const folder = at(fixture.repo, "a[1]", "*")
          const resource = at(fixture.repo, "a[1]", "*.pdf")
          yield* configure([...allowShell, { action: "external_directory", resource: folder, effect: "allow" }])
          const result = yield* drive(
            registry,
            fixture,
            script(fixture, listing("../a[1]/*.pdf")),
            ["reject"],
            path.join(fixture.repo, "a[1]"),
          )
          expect(result.requests.map(shape)).toEqual([
            { resources: [folder, resource], save: [], patterns: [resource] },
          ])
          expect(declined(result.exit)).toBe(true)
        }),
      ),
    )

    powershell(`${scanner}: an Always for a bracket LiteralPath saves its own folder, not the repository`, () =>
      withFixture(portable, (registry, fixture) =>
        Effect.gen(function* () {
          const saved = yield* PermissionSaved.Service
          const persisted = saved.list().pipe(Effect.map((items) => items.map((item) => [item.action, item.resource])))
          const folder = at(fixture.repo, "a[1]", "*")
          const command = script(fixture, `Get-Content -LiteralPath '${at(fixture.repo, "a[1]", "f.txt")}'`)

          const first = yield* drive(registry, fixture, command, ["always"])
          expect(first.requests.map(shape)).toEqual([{ resources: [folder], save: [folder], patterns: undefined }])
          expect(first.exit).toMatchObject(completed)
          expect(yield* persisted).toEqual([["external_directory", folder]])

          const again = yield* drive(registry, fixture, command, [])
          expect(again.requests).toEqual([])
          expect(again.exit).toMatchObject(completed)
          expect(yield* Effect.promise(() => Bun.file(fixture.marker).exists())).toBe(true)

          // The saved brackets are literal characters, not a class: the sibling a class would match still asks.
          const sibling = yield* drive(
            registry,
            fixture,
            script(fixture, `Get-Content -LiteralPath '${at(fixture.repo, "a1", "f.txt")}'`),
            ["reject"],
          )
          expect(sibling.requests.map(shape)).toEqual([
            { resources: [at(fixture.repo, "a1", "*")], save: [at(fixture.repo, "*")], patterns: undefined },
          ])
          expect(declined(sibling.exit)).toBe(true)
          expect(yield* persisted).toEqual([["external_directory", folder]])
        }),
      ),
    )

    powershell(`${scanner}: an Always for a bracket class persists nothing and the next run asks again`, () =>
      withFixture(portable, (registry, fixture) =>
        Effect.gen(function* () {
          const saved = yield* PermissionSaved.Service
          const bracketed = at(fixture.repo, "a[12]")
          const command = script(fixture, listing(bracketed))

          const first = yield* drive(registry, fixture, command, ["always"])
          expect(first.requests.map(shape)).toEqual([{ resources: [bracketed], save: [], patterns: [bracketed] }])
          expect(first.exit).toMatchObject(completed)
          expect(yield* saved.list()).toEqual([])

          const again = yield* drive(registry, fixture, command, ["reject"])
          expect(again.requests.map(shape)).toEqual([{ resources: [bracketed], save: [], patterns: [bracketed] }])
          expect(declined(again.exit)).toBe(true)
        }),
      ),
    )

    // `?` and `*` are adjacent here on purpose: a naive rule match lets one question mark cover the star's text.
    powershell(`${scanner}: a saved narrow question mark is reused as written but does not admit a broader star`, () =>
      withFixture(portable, (registry, fixture) =>
        Effect.gen(function* () {
          const saved = yield* PermissionSaved.Service
          const persisted = saved.list().pipe(Effect.map((items) => items.map((item) => [item.action, item.resource])))
          const question = at(fixture.outside, "Artifacts_?")
          const star = at(fixture.outside, "Artifacts_*")

          const first = yield* drive(registry, fixture, script(fixture, listing(question)), ["always"])
          expect(first.requests.map(shape)).toEqual([{ resources: [question], save: [question], patterns: [question] }])
          expect(first.exit).toMatchObject(completed)
          expect(yield* persisted).toEqual([["external_directory", question]])

          const repeat = yield* drive(registry, fixture, script(fixture, listing(question)), [])
          expect(repeat.requests).toEqual([])
          expect(repeat.exit).toMatchObject(completed)

          const broader = yield* drive(registry, fixture, script(fixture, listing(star)), ["reject"])
          expect(broader.requests.map(shape)).toEqual([{ resources: [star], save: [star], patterns: [star] }])
          expect(declined(broader.exit)).toBe(true)
          expect(yield* persisted).toEqual([["external_directory", question]])
        }),
      ),
    )

    powershell(`${scanner}: an Allow spelled like a bracket class does not admit the class expression`, () =>
      withFixture(portable, (registry, fixture) =>
        Effect.gen(function* () {
          const bracketed = at(fixture.repo, "a[12]")
          yield* configure([...allowShell, { action: "external_directory", resource: bracketed, effect: "allow" }])
          const result = yield* drive(registry, fixture, script(fixture, listing(bracketed)), ["reject"])
          expect(result.requests.map(shape)).toEqual([{ resources: [bracketed], save: [], patterns: [bracketed] }])
          expect(declined(result.exit)).toBe(true)
        }),
      ),
    )

    powershell(`${scanner}: equal-looking literal and pattern scopes stay unsavable in either batch order`, () =>
      withFixture(portable, (registry, fixture) =>
        Effect.gen(function* () {
          const literal = `Get-ChildItem -LiteralPath '${at(fixture.repo, "a[12]")}' -Name`
          const pattern = listing(at(fixture.repo, "a[12]", "*"))
          const resource = at(fixture.repo, "a[12]", "*")
          yield* configure([
            ...allowShell,
            { action: "external_directory", resource: at(fixture.repo, "a?", "*"), effect: "allow" },
          ])
          for (const statements of [
            [literal, pattern],
            [pattern, literal],
          ]) {
            const result = yield* drive(registry, fixture, script(fixture, ...statements), ["reject"])
            expect(result.requests.map(shape)).toEqual([{ resources: [resource], save: [], patterns: [resource] }])
            expect(declined(result.exit)).toBe(true)
          }
        }),
      ),
    )

    powershell(`${scanner}: a configured root Allow still admits patterns beneath it`, () =>
      withFixture(portable, (registry, fixture) =>
        Effect.gen(function* () {
          yield* configure([
            ...allowShell,
            { action: "external_directory", resource: at(fixture.outside, "*"), effect: "allow" },
          ])
          const result = yield* drive(
            registry,
            fixture,
            script(fixture, listing(at(fixture.outside, "Artifacts_*")), listing(at(fixture.repo, "a[12]"))),
            [],
          )
          expect(result.requests).toEqual([])
          expect(result.exit).toMatchObject(completed)
          expect(yield* Effect.promise(() => Bun.file(fixture.marker).exists())).toBe(true)
        }),
      ),
    )

    powershell(`${scanner}: an explicit deny, broad or narrower than the star, blocks before any process starts`, () =>
      withFixture(portable, (registry, fixture) =>
        Effect.gen(function* () {
          for (const resource of [at(fixture.outside, "*"), at(fixture.outside, "Artifacts_?")]) {
            yield* configure([...allowShell, { action: "external_directory", resource, effect: "deny" }])
            const result = yield* drive(
              registry,
              fixture,
              script(fixture, listing(at(fixture.outside, "Artifacts_*"))),
              [],
            )
            expect(result.requests, resource).toEqual([])
            expect(result.exit, resource).toMatchObject({
              _tag: "Success",
              value: {
                status: "error",
                error: { message: expect.stringContaining("Permission denied: external_directory") },
              },
            })
            expect(yield* Effect.promise(() => Bun.file(fixture.marker).exists()), resource).toBe(false)
          }
        }),
      ),
    )

    // The final star of an ordinary directory request stands for the folder, not one filename character (ISC 5344).
    // A narrow configured question-mark rule therefore no longer approves it; native public evaluation is unchanged.
    powershell(`${scanner}: an ordinary directory request is not approved by a configured question-mark rule`, () =>
      withFixture(portable, (registry, fixture) =>
        Effect.gen(function* () {
          const folder = at(fixture.outside, "Artifacts_1")
          yield* configure([...allowShell, { action: "external_directory", resource: `${folder}/?`, effect: "allow" }])
          const result = yield* drive(
            registry,
            fixture,
            script(fixture, `Get-ChildItem -LiteralPath '${folder}' -Name`),
            ["reject"],
          )
          expect(result.requests.map(shape)).toEqual([
            { resources: [`${folder}/*`], save: [`${folder}/*`], patterns: undefined },
          ])
          expect(declined(result.exit)).toBe(true)
          expect(yield* Effect.promise(() => Bun.file(fixture.marker).exists())).toBe(false)
        }),
      ),
    )

    // ISC 5344: an Always for the narrow `?` expression is not the folder approval that an ordinary literal path
    // or the ordinary read seam asks for. Both carry no pattern hint and ask for the folder as `dir/*`.
    powershell(`${scanner}: a saved narrow question mark does not approve an ordinary folder request`, () =>
      withFixture(portable, (registry, fixture) =>
        Effect.gen(function* () {
          const saved = yield* PermissionSaved.Service
          const persisted = saved.list().pipe(Effect.map((items) => items.map((item) => [item.action, item.resource])))
          const folder = at(fixture.outside, "Artifacts_1")
          const question = `${folder}/?`

          const first = yield* drive(registry, fixture, script(fixture, listing(question)), ["always"])
          expect(first.requests.map(shape)).toEqual([{ resources: [question], save: [question], patterns: [question] }])
          expect(first.exit).toMatchObject(completed)
          expect(yield* persisted).toEqual([["external_directory", question]])

          // The scope it was saved for is still answered without asking.
          const repeat = yield* drive(registry, fixture, script(fixture, listing(question)), [])
          expect(repeat.requests).toEqual([])
          expect(repeat.exit).toMatchObject(completed)

          const literal = yield* drive(
            registry,
            fixture,
            script(fixture, `Get-ChildItem -LiteralPath '${folder}' -Name`),
            ["reject"],
          )
          expect(literal.requests.map(shape)).toEqual([
            { resources: [`${folder}/*`], save: [`${folder}/*`], patterns: undefined },
          ])
          expect(declined(literal.exit)).toBe(true)

          // The read seam asks for the same folder before the file's own read rule is consulted.
          const reading = yield* Effect.gen(function* () {
            const access = yield* FileAccess.Service
            const permission = yield* Permission.Service
            const bus = yield* Bus.Service
            const file = path.join(fixture.outside, "Artifacts_1", "note.txt")
            yield* Effect.promise(() => Bun.write(file, "note"))
            const asked = yield* Queue.unbounded<Permission.Request>()
            yield* bus.subscribe(Permission.Event.Asked).pipe(
              Stream.runForEach((event) => Queue.offer(asked, event.data)),
              Effect.forkScoped({ startImmediately: true }),
            )
            const read = yield* access
              .authorizeRead(file, { ...toolIdentity, sessionID, id: Tool.CallID.make("call-read-folder") })
              .pipe(Effect.forkScoped)
            const request = yield* Effect.raceFirst(Queue.take(asked), Fiber.await(read).pipe(Effect.as(undefined)))
            if (request !== undefined) yield* permission.reply({ requestID: request.id, reply: "reject" })
            return { request, exit: yield* Fiber.await(read) }
          }).pipe(Effect.scoped, Effect.timeout(Duration.seconds(15)))
          expect(reading.request && { action: reading.request.action, resources: reading.request.resources }).toEqual({
            action: "external_directory",
            resources: [`${folder}/*`],
          })
          expect(declined(reading.exit)).toBe(true)
          expect(yield* persisted).toEqual([["external_directory", question]])
        }),
      ),
    )

    posix(`${scanner}: quoted shell metacharacters are shown but cannot be saved; unquoted ones can`, () =>
      withFixture(
        portable,
        (registry, fixture) =>
          Effect.gen(function* () {
            const star = `${slash(fixture.outside)}/Artifacts_*`
            const touch = `touch '${slash(fixture.marker)}'`
            const actual = yield* Effect.forEach(
              [
                { name: "quoted", command: `cat '${star}'; ${touch}` },
                { name: "unquoted", command: `cat ${star}; ${touch}` },
              ],
              (row) =>
                drive(registry, fixture, row.command, ["reject"]).pipe(
                  Effect.map((result) => ({
                    name: row.name,
                    requests: result.requests.map(shape),
                    declined: declined(result.exit),
                  })),
                ),
            )
            expect(actual).toEqual([
              { name: "quoted", requests: [{ resources: [star], save: [], patterns: [star] }], declined: true },
              { name: "unquoted", requests: [{ resources: [star], save: [star], patterns: [star] }], declined: true },
            ])
          }),
        "sh",
      ),
    )
  }
})

describe("CP062 DD-1 operand classification controls", () => {
  for (const portable of [false, true]) {
    const scanner = portable ? "native" : "legacy"
    const scan = (command: string) => Effect.runPromise(ShellParse.scan(command, "pwsh", "C:/workspace", { portable }))

    // The old trim turned this into the whole drive.
    test(`${scanner}: a root-level file keeps its complete name and an ordinary one stays plain`, async () => {
      expect((await scan("Get-Content -LiteralPath 'C:/f[1].txt'")).paths).toEqual([
        { path: "C:/f[1].txt", literal: true },
      ])
      expect((await scan("Get-Content -LiteralPath 'C:/readme.txt'")).paths).toEqual([{ path: "C:/readme.txt" }])
    })

    // A leading wildcard has no static prefix, so the old scanner dropped the operand entirely.
    test(`${scanner}: a bare quoted star is a literal name under -LiteralPath and a pattern under -Path`, async () => {
      expect((await scan("Get-ChildItem -LiteralPath '*'")).paths).toEqual([{ path: "*", literal: true }])
      expect((await scan("Get-ChildItem -Path '*'")).paths).toEqual([{ path: "*", kind: "pattern" }])
    })

    test(`${scanner}: -PSPath and -Destination are literal while positional and -Path text is a pattern`, async () => {
      expect((await scan("Get-Content -PSPath 'C:/a[1]/f.txt'")).paths).toEqual([
        { path: "C:/a[1]/f.txt", literal: true },
      ])
      expect((await scan("Copy-Item -Path 'C:/a.txt' -Destination 'C:/b[1]/c.txt'")).paths).toEqual([
        { path: "C:/a.txt" },
        { path: "C:/b[1]/c.txt", literal: true },
      ])
      expect((await scan("Get-ChildItem 'C:/a[1]'")).paths).toEqual([{ path: "C:/a[1]", kind: "pattern" }])
      expect((await scan("Get-ChildItem -Path 'C:/a[1]'")).paths).toEqual([{ path: "C:/a[1]", kind: "pattern" }])
    })
  }
})
