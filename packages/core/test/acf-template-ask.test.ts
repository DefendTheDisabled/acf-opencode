// ACF: the public example configuration (acf/config/opencode.example.jsonc) must ask before an agent's file tools reach
// the launcher's home, where the service keeps its password (state/opencode/service-local.json, and
// config/opencode/service-local.json once one is set) next to the user's own configuration. The home is the launcher's
// default, ~/acf-oc-home, with the project elsewhere. The files are dummies; no credential or service is involved.
import { expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { type ParseError, parse } from "jsonc-parser"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { ConfigAgentPlugin } from "@opencode/core/config/plugin/agent"
import { FileAccess } from "@opencode/core/file-access"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { Document, Info } from "@opencode/schema/config"
import { Global } from "@opencode/util/global"
import { Effect, Schema } from "effect"
import { tempGlobalLayer } from "./fixture/global"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { toolIdentity } from "./lib/tool"
import { agentHost, host } from "./plugin/host"
import { makePluginTestLayer } from "./plugin/fixture"

const asked: Permission.AssertInput[] = []
const it = testEffect(
  makePluginTestLayer(permissionLayer({ assert: (input) => Effect.sync(() => void asked.push(input)) }), [
    Global.node.replace(tempGlobalLayer),
  ]),
)
const template = path.join(import.meta.dir, "..", "..", "..", "acf", "config", "opencode.example.jsonc")
const roles = ["principal", "partner", "associate", "assistant"]
const slash = (value: string) => value.replaceAll("\\", "/")

it.live("the example configuration asks before Read, Grep or Glob reach the launcher home", () =>
  Effect.gen(function* () {
    asked.length = 0
    const global = yield* Global.Service
    const agents = yield* Agent.Service
    const access = yield* FileAccess.Service
    const location = yield* Location.Service
    const user = yield* tmpdirScoped()
    const home = path.join(user.path, "acf-oc-home")
    const files = [
      path.join(home, "state", "opencode", "service-local.json"),
      path.join(home, "config", "opencode", "service-local.json"),
      path.join(home, "config", "opencode", "opencode.jsonc"),
    ]
    yield* Effect.promise(async () => {
      for (const file of files) {
        await fs.mkdir(path.dirname(file), { recursive: true })
        await fs.writeFile(file, '{ "password": "dummy, not a credential" }\n')
      }
    })
    // The template with its one placeholder rule filled in as its comment says: OpenCode's temp folder.
    const errors: ParseError[] = []
    const text = yield* Effect.promise(() => fs.readFile(template, "utf8"))
    const info = parse(text.replace("<OpenCode temp folder>", slash(global.tmp)), errors, { allowTrailingComma: true })
    expect(errors).toEqual([])
    yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
      Effect.provide(
        Config.testLayer([new Document({ type: "document", info: Schema.decodeUnknownSync(Info)(info) })]),
      ),
    )
    // The project is elsewhere: neither folder contains the other.
    expect([path.relative(home, location.directory), path.relative(location.directory, home)]).toEqual([
      expect.stringMatching(/^\.\./),
      expect.stringMatching(/^\.\./),
    ])

    // What each tool resolves and authorizes for a path outside the project, as in read.ts, grep.ts and glob.ts.
    const invocation = {
      ...toolIdentity,
      sessionID: Session.ID.make("ses_template_ask"),
      id: Tool.CallID.make("call_template_ask"),
    }
    for (const file of files) yield* access.authorizeRead(file, invocation)
    for (const directory of [home, ...files.map((file) => path.dirname(file))]) {
      yield* access.authorizeExternal([yield* access.resolve({ path: directory })], invocation)
      yield* access.authorizeExternal([yield* access.resolve({ path: directory, kind: "directory" })], invocation)
    }
    const external = asked.filter((input) => input.action === "external_directory")
    expect(external.length).toBe(files.length + 2 * (files.length + 1))

    // Every role in the template asks for every one of them, as Permission's own evaluation scopes the folder.
    for (const role of roles) {
      const rules = (yield* agents.get(Agent.ID.make(role)))?.permissions
      expect(rules).toBeDefined()
      for (const input of external) {
        const rule = Permission.scoped(input)
        expect(input.resources.map((resource) => [resource, rule(resource, rules!).effect])).toEqual(
          input.resources.map((resource) => [resource, "ask"]),
        )
      }
    }

    // The check can tell an ask from an allow: a rule allowing the home folder, which this setup must not have, does.
    const principal = (yield* agents.get(Agent.ID.make("principal")))!.permissions
    const allowed = [
      ...principal,
      { action: "external_directory", resource: `${slash(home)}/**`, effect: "allow" as const },
    ]
    for (const input of external)
      expect(input.resources.map((resource) => Permission.scoped(input)(resource, allowed).effect)).toEqual(
        input.resources.map(() => "allow"),
      )
    // And a file inside the project is not an outside folder at all.
    asked.length = 0
    yield* access.authorizeRead(path.join(location.directory, "README.md"), invocation)
    expect(asked.filter((input) => input.action === "external_directory")).toEqual([])
  }),
)
