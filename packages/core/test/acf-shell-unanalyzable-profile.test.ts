// ACF: B refused every shell command its portable scanner could not analyze, and so does this build. v2.4.3 asks for
// such a command as a whole (any folder, then the command) unless a shell Deny is configured. The subcommands and
// folders it reaches are unknown, so no shell Deny and no outside-folder Ask or Deny can be honored for them: not the
// agent's rules, not a role profile's rules for the issuing model, and not a permission hook such as managed policy,
// which matches each folder named. Every case below is refused with nothing asked, including rules that allow
// everything, and the opposed controls show that each restriction is live where a folder is named.
import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Cause, Deferred, Effect, Exit } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { FileAccess } from "@opencode/core/file-access"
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
import { ShellPermissions } from "@opencode/core/shell/permissions"
import { Tool } from "@opencode/core/tool"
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
// An unterminated quote: the portable scanner cannot analyze it.
const command = 'echo "unterminated'
const refusal = "Neither the shell rules nor the outside-folder rules can be checked against it, so it is refused"

type Rule = { readonly action: string; readonly resource: string; readonly effect: "allow" | "ask" | "deny" }
const rule = (action: string, resource: string, effect: Rule["effect"]): Rule => ({ action, resource, effect })

// Every shell command and every outside folder asks, as in ACF's template, then `folders`; `policies` are managed
// policy statements in the same configuration.
const location = Effect.fn("UnanalyzableProfileTest.location")(function* (
  folders: ReadonlyArray<Rule>,
  policies: ReadonlyArray<object>,
) {
  const directory = yield* tmpdirScoped()
  yield* Effect.promise(() =>
    fs.writeFile(
      path.join(directory.path, "opencode.json"),
      JSON.stringify({
        agents: {
          actor: {
            mode: "all",
            permissions: [rule("shell", "*", "ask"), rule("external_directory", "*", "ask"), ...folders],
          },
        },
        ...(policies.length ? { policies } : {}),
      }),
    ),
  )
  return { target: Location.Ref.make({ directory: AbsolutePath.make(directory.path) }), directory: directory.path }
})

// Records the model that issued the step, as the session runner does, so permission checks can bind its rules.
const issuer = Effect.fn("UnanalyzableProfileTest.issuer")(function* (sessionID: Session.ID, model: Model.Ref) {
  const messageID = SessionMessage.ID.create()
  const bus = yield* Bus.Service
  yield* bus.publish(SessionEvent.Step.Started, { sessionID, assistantMessageID: messageID, agent: id, model, started: 0 })
  yield* bus.publish(SessionEvent.Step.Streamed, { sessionID, assistantMessageID: messageID })
  return messageID
})

type Deny = "issuing" | "issuing-folders" | "other" | "none"

// Authorizes the unanalyzable command, answering any ask Once. `probe` lists outside folders (relative to the project's
// parent) to submit as ordinary named requests afterwards, the opposed controls.
const run = Effect.fn("UnanalyzableProfileTest.run")(function* (
  deny: Deny,
  folders: ReadonlyArray<Rule> = [],
  options: { readonly policies?: ReadonlyArray<object>; readonly probe?: ReadonlyArray<string> } = {},
) {
  const { target, directory } = yield* location(folders, options.policies ?? [])
  const locations = yield* LocationServiceMap.Service
  return yield* Effect.gen(function* () {
    yield* Plugin.awaitActivation
    const agents = yield* Agent.Service
    const shellDeny = [rule("shell", "rm *", "deny")]
    const folderDeny = [rule("external_directory", "*/secret/*", "deny")]
    yield* agents.transform((editor) => {
      Agent.profiles(editor, { enabled: true })
      editor.update(id, (agent) => {
        agent.modelPermissions = {
          "test/m": deny === "issuing" ? shellDeny : deny === "issuing-folders" ? folderDeny : [],
          "test/n": deny === "other" ? shellDeny : [],
        }
      })
    })
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ location: target, agent: id, model: ref("test/m") })
    const messageID = yield* issuer(session.id, ref("test/m"))
    const access = yield* FileAccess.Service
    const permissions = yield* Permission.Service
    const cwd = yield* access.resolve({ path: directory, kind: "directory" })
    const context = { sessionID: session.id, agent: id, messageID, id: Tool.CallID.make("call_unanalyzable") }
    const done = yield* Deferred.make<Exit.Exit<void, unknown>>()
    yield* ShellPermissions.authorize(access, {
      command,
      program: "bash",
      target: cwd,
      context,
      // What the shell tool passes: the agent's and session's own rules.
      policy: Effect.gen(function* () {
        const agent = yield* agents.resolve(id)
        return Permission.Policy.fromRules(agent?.permissions ?? [], session.permissions ?? [])
      }),
    }).pipe(
      Effect.exit,
      Effect.flatMap((exit) => Deferred.succeed(done, exit)),
      Effect.forkScoped,
    )
    // Answer each ask Once and record it, until the authorization settles.
    const asked: Array<{ action: string; resources: ReadonlyArray<string>; save?: ReadonlyArray<string> }> = []
    for (let turn = 0; turn < 500 && !(yield* Deferred.isDone(done)); turn++) {
      for (const request of yield* permissions.list()) {
        asked.push({ action: request.action, resources: request.resources, save: request.save })
        yield* permissions.reply({ requestID: request.id, reply: "once" })
      }
      yield* Effect.sleep("10 millis")
    }
    const exit = yield* Deferred.await(done)
    // The opposed controls: an ordinary request naming a folder, which never asks under these rules.
    const parent = path.dirname(directory).replaceAll("\\", "/")
    const probes = yield* Effect.forEach(options.probe ?? [], (folder) =>
      permissions
        .assert({
          action: "external_directory",
          resources: [folder === "*" ? "*" : `${parent}/${folder}/*`],
          ...Permission.invocation(context),
        })
        .pipe(Effect.exit, Effect.map((result) => (Exit.isSuccess(result) ? "allow" : "deny"))),
    )
    return { asked, exit, probes }
  }).pipe(Effect.provide(locations.get(target)))
})

const refused = (result: { readonly asked: ReadonlyArray<unknown>; readonly exit: Exit.Exit<void, unknown> }) => {
  expect(result.asked).toEqual([])
  expect(Exit.isFailure(result.exit)).toBe(true)
  const text = Exit.isFailure(result.exit) ? Cause.pretty(result.exit.cause) : ""
  expect(text).toContain("Portable shell scanner cannot analyze command: unterminated-quote")
  expect(text).toContain(refusal)
}

// Rules that allow every outside folder, after the template's ask.
const everyFolder = [rule("external_directory", "*", "allow")]

const cases: ReadonlyArray<{ readonly name: string; readonly deny: Deny; readonly folders: ReadonlyArray<Rule> }> = [
  // v2.4.3's own control, which runs the command under allow-all rules.
  { name: "rules that allow everything", deny: "none", folders: [rule("*", "*", "allow")] },
  { name: "every outside folder allowed", deny: "none", folders: everyFolder },
  { name: "every outside folder allowed, the same shell Deny for another model", deny: "other", folders: everyFolder },
  { name: "a role-profile shell Deny for the issuing model", deny: "issuing", folders: everyFolder },
  { name: "ACF's template, where outside folders ask", deny: "none", folders: [] },
  { name: "an agent's outside-folder Deny", deny: "none", folders: [...everyFolder, rule("external_directory", "*/secret/*", "deny")] },
  { name: "a role-profile outside-folder Deny for the issuing model", deny: "issuing-folders", folders: everyFolder },
  // The reviewer's contrast: a scoped Ask live over a broad Allow, and the same Ask overridden by a later broad Allow.
  { name: "a scoped Ask over a broad Allow", deny: "none", folders: [...everyFolder, rule("external_directory", "*/secret/*", "ask")] },
  { name: "a scoped Ask a later broad Allow overrides", deny: "none", folders: [rule("external_directory", "*/secret/*", "ask"), ...everyFolder] },
  // CP-ocp-062 DD-1: a narrow rule that happens to match the text `*`.
  { name: "a narrow `?` Allow", deny: "none", folders: [rule("external_directory", "?", "allow")] },
]

for (const item of cases)
  it.live(`an unanalyzable command is refused with nothing asked: ${item.name}`, () =>
    Effect.gen(function* () {
      refused(yield* run(item.deny, item.folders))
    }),
  )

// Managed policy restricts folders through a permission hook, which matches each folder named: the any-folder sample
// `*` doesn't match a rule for one folder, so no ask-or-allow over `*` could honor it. Opposed controls: under the same
// configuration a request naming that folder is denied, one naming a sibling and the `*` sample are allowed.
it.live("a managed-policy folder restriction: the command is refused; the restriction is live for the named folder", () =>
  Effect.gen(function* () {
    const result = yield* run("none", everyFolder, {
      policies: [{ action: "tool.use", resource: "external_directory:*/secret/*", effect: "deny" }],
      probe: ["secret", "sibling", "*"],
    })
    refused(result)
    expect(result.probes).toEqual(["deny", "allow", "allow"])
  }),
)

// The role-profile and agent restrictions above are live for a named folder too: they deny it, not the `*` sample.
it.live("an agent's or role profile's folder Deny is live for the named folder", () =>
  Effect.gen(function* () {
    const agent = yield* run("none", [...everyFolder, rule("external_directory", "*/secret/*", "deny")], {
      probe: ["secret", "sibling"],
    })
    expect(agent.probes).toEqual(["deny", "allow"])
    const profile = yield* run("issuing-folders", everyFolder, { probe: ["secret", "sibling"] })
    expect(profile.probes).toEqual(["deny", "allow"])
  }),
)
