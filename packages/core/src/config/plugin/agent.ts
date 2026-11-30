export * as ConfigAgentPlugin from "./agent.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Document, Info, type Entry } from "@opencode/schema/config"
import { ConfigAgent } from "@opencode/schema/config/agent"
import path from "path"
import { Effect, Option, Result, SchemaIssue, SchemaParser } from "effect"
import { Agent } from "../../agent.js"
import { Config } from "../../config.js"
import { ConfigMarkdown } from "../markdown.js"
import { ConfigEntryObserver } from "./entry-observer.js"
import { FSUtil } from "@opencode/util/fs-util"
import { ConfigAgentV1 } from "../../v1/config/agent.js"
import { ConfigMigrateV1 } from "../../v1/config/migrate.js"
import { Global } from "@opencode/util/global"
import { Permission } from "../../permission.js"
import type { FileAccess } from "../../file-access.js"
import type { ReadTool } from "../../tool/plugin/read.js"
import type { EditTool } from "../../tool/plugin/edit.js"
import { AbsolutePath } from "../../schema.js"
import { AcfDelegationConfig } from "../../acf/delegation/config.js"
import { PluginHost } from "../../plugin/host.js"
import { Wildcard } from "../../util/wildcard.js"
import { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import { ProfileAgent } from "../../acf/profiles/agent.js"
import { ProfileConfig } from "../../acf/profiles/config.js"
import { ProfileSystem } from "../../acf/profiles/system.js"
import { Model } from "../../model.js"

const legacySources = [
  { pattern: "{agent,agents}/**/*.md", primary: false },
  { pattern: "{mode,modes}/*.md", primary: true },
] as const
// Keep in sync with the legacySources patterns and the name-strip regex in decode.
const sourceDirectories = ["agent", "agents", "mode", "modes"] as const
const decodeAgent = SchemaParser.decodeUnknownResult(ConfigAgent.Info)
const decodeLegacyAgent = SchemaParser.decodeUnknownResult(ConfigAgentV1.Info)
const formatIssue = SchemaIssue.makeFormatterDefault()
type PathAction = FileAccess.ExternalDirectoryAuthorization["action"] | typeof ReadTool.name | typeof EditTool.name
const agentKeys = new Set(["name", "variant", "superseded_by", "unavailable", ...Object.keys(ConfigAgent.Info.fields)])
// Fields only V2 understands. A file that uses any of them is read as V2, whatever else it contains.
const nativeKeys = ["permissions", "request", "system", "disabled", "superseded_by", "unavailable"]

type Source = {
  readonly documents: Document[]
  readonly lost: readonly ProfileAgent.Loss[]
  readonly declarations: readonly ProfileAgent.Loss[]
}

export const Plugin = define({
  id: "opencode.config.agent",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const agents = yield* Agent.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const loadEntry = Effect.fnUntraced(function* (entry: Entry) {
      if (entry.type === "document") return { documents: [entry], lost: [], declarations: [] } satisfies Source
      if (entry.type !== "directory") return { documents: [], lost: [], declarations: [] } satisfies Source
      const files = yield* discover(fs, entry.path)
      const loaded = yield* Effect.forEach(files, (file) =>
        fs.readFileStringSafe(file.filepath).pipe(
          Effect.flatMap((content) => (content ? decode(file, content) : Effect.succeed(undefined))),
          Effect.orElseSucceed(() => undefined),
        ),
      )
      return {
        documents: loaded.flatMap((item) => item?.documents ?? []),
        lost: loaded.flatMap((item) => item?.lost ?? []),
        declarations: loaded.flatMap((item) => item?.declarations ?? []),
      } satisfies Source
    })
    const load = Effect.fn("ConfigAgentPlugin.load")(function* () {
      const entries = yield* config.entries()
      // ACF: CP-ocp-117. Agent files keep every field; whether role features apply is derived from what they declare.
      const sources = yield* Effect.forEach(entries, (entry) => loadEntry(entry))
      const documents = sources.flatMap((source) => source.documents)
      yield* AcfDelegationConfig.diagnose(documents)
      const lost = [...(config.profileLosses?.(entries) ?? []), ...sources.flatMap((source) => source.lost)]
      const declarations = [
        ...sources.flatMap((source) => source.declarations),
        ...documents.flatMap((document) =>
          Object.entries(document.info.agents ?? {}).flatMap(([id, item]) =>
            ProfileConfig.declaration(id, item, document.path),
          ),
        ),
      ]
      // ACF: CP-ocp-117. Role features apply to the whole configuration once it declares one anywhere: a model-tagged
      // system prompt, model_permissions, or a superseded_by/unavailable retirement (a lost declaration counts too).
      // Then every agent gets role semantics, as the old experimental.acf_role_profiles switch did. model_profiles
      // alone is profile selection, not a role feature.
      const active =
        lost.length > 0 ||
        declarations.length > 0 ||
        documents.some((document) =>
          Object.values(document.info.agents ?? {}).some((item) => ConfigAgent.retired(item)),
        )
      const models = active ? Option.getOrUndefined(yield* Effect.serviceOption(Model.Service)) : undefined
      const catalog =
        active && models ? new Set((yield* models.all()).map((model) => `${model.providerID}/${model.id}`)) : undefined
      for (const document of documents)
        for (const [provider, value] of Object.entries(document.info.providers ?? {}))
          for (const model of Object.keys(value.models ?? {})) catalog?.add(`${provider}/${model}`)
      const fields = new Map<string, { system?: string; modelPermissions?: string }>()
      const resolutions: Record<string, ConfigAgent.Retirement> = Object.create(null)
      for (const document of documents) {
        for (const [id, item] of Object.entries(document.info.agents ?? {})) {
          if (ConfigAgent.retired(item)) {
            resolutions[id] = item
            fields.delete(id)
            continue
          }
          if (Object.hasOwn(resolutions, id)) {
            if (!ProfileConfig.replacement(item)) {
              resolutions[id] = {
                unavailable: `Cannot resolve agent ${id}: a partial definition cannot override its supersession or retirement.`,
              }
              continue
            }
            delete resolutions[id]
            fields.delete(id)
          }
          const current = fields.get(id) ?? {}
          const source = document.path ?? "configuration"
          if (item.system !== undefined) current.system = `${source}:agents.${id}.system`
          if (item.model_permissions !== undefined)
            current.modelPermissions = `${source}:agents.${id}.model_permissions`
          fields.set(id, current)
          if (!active || !ProfileSystem.tagged(item.system)) continue
          const checked = Effect.try(() =>
            ProfileSystem.compile(item.system, undefined, { source: current.system, models: catalog }),
          )
          const rendered = yield* checked.pipe(Effect.option)
          if (Option.isNone(rendered)) continue // The final Agent generation retains and refuses the invalid definition.
          for (const diagnostic of rendered.value.diagnostics)
            if (diagnostic.type === "unknown-selector")
              yield* Effect.logWarning("unknown configured model selector", diagnostic)
        }
      }
      return {
        documents,
        scope: {
          enabled: active,
          lost,
          declarations,

          sources: fields,
          models: catalog,
          ...(Object.keys(resolutions).length ? { resolutions } : {}),
        } satisfies ProfileAgent.Scope,
      }
    })
    const loaded = yield* ConfigEntryObserver.observeSources({
      config,
      event: ctx.event,
      directories: sourceDirectories,
      // ACF: Publish one snapshot so documents and their role evidence enter the same Agent generation.
      load: () => load().pipe(Effect.map((snapshot) => [snapshot])),
      reload: ctx.agent.reload(),
    })
    // ACF: The observer returns only after the initial load; every load supplies one snapshot. Role scope is internal.
    yield* agents.transform((editor) => {
      const snapshot = loaded.documents[0]
      Agent.profiles(editor, snapshot.scope)
      for (const loss of snapshot.scope.enabled ? snapshot.scope.lost : [])
        editor.update(Agent.ID.make(loss.agent), (agent) => {
          if (loss.mode !== undefined) agent.mode = loss.mode
          if (loss.hidden !== undefined) agent.hidden = loss.hidden
        })
      const user = expandPermissions(
        snapshot.documents.flatMap((document) => document.info.permissions ?? []),
        global.home,
      )
      const literal = user.filter((rule) => !/[*?]/.test(rule.action))
      const permissions = [...user]
      for (const rule of Array.from(PluginHost.permissionDefaults(ctx.agent.reload).values()).flatMap((entries) =>
        Array.from(entries).flat(),
      )) {
        const named = literal.filter((item) => Wildcard.match(rule.action, item.action))
        if (named.some((item) => item.resource === "*")) continue
        const first = named[0]
        // Do not move user rules: a wildcard after this resource literal can still override the default.
        permissions.splice(first ? permissions.indexOf(first) : permissions.length, 0, rule)
      }
      const configuredDefault = Config.latest(snapshot.documents, "default_agent")
      if (configuredDefault !== undefined) editor.default(Agent.ID.make(configuredDefault))
      for (const current of editor.list()) {
        editor.update(current.id, (agent) => agent.permissions.push(...permissions))
      }

      const retired = new Set<string>()
      for (const document of snapshot.documents) {
        for (const [id, item] of Object.entries(document.info.agents ?? {})) {
          const agentID = Agent.ID.make(id)
          if (ConfigAgent.retired(item)) {
            retired.add(id)
            editor.remove(agentID)
            continue
          }
          if (retired.has(id)) {
            editor.remove(agentID)
            if (!ProfileConfig.replacement(item)) continue
            retired.delete(id)
          }
          if (item.disabled) {
            editor.remove(agentID)
            continue
          }

          const exists = editor.get(agentID) !== undefined
          editor.update(agentID, (agent) => {
            if (!exists) agent.permissions.push(...permissions)
            // ACF (CP-ocp-055 D-9): profiles set the model; a scalar model never overrides an agent with profiles.
            AcfDelegationConfig.apply(agent, item)
            if (item.model !== undefined && agent.modelProfiles === undefined)
              agent.model = {
                id: item.model.model,
                providerID: item.model.providerID,
                ...(item.model.variant === undefined ? {} : { variant: item.model.variant }),
              }
            if (item.request !== undefined) {
              Object.assign(agent.request.headers, item.request.headers ?? {})
              Object.assign(agent.request.body, item.request.body ?? {})
            }
            if (item.system !== undefined) agent.system = item.system
            if (item.description !== undefined) agent.description = item.description
            if (item.mode !== undefined) agent.mode = item.mode
            if (item.hidden !== undefined) agent.hidden = item.hidden
            if (item.color !== undefined) agent.color = item.color
            if (item.steps !== undefined) agent.steps = item.steps
            if (item.permissions !== undefined) {
              agent.permissions.push(...expandPermissions(item.permissions, global.home))
            }
            // Never feed model literals into `user` or the S12 literal-suppression scan. Resolution appends
            // this model-only contribution AFTER the complete native global/S12/agent prefix and before session rules.
            if (snapshot.scope.enabled && item.model_permissions !== undefined) {
              agent.modelPermissions ??= {}
              for (const [model, rules] of Object.entries(item.model_permissions))
                agent.modelPermissions[model] = [
                  ...(agent.modelPermissions[model] ?? []),
                  ...expandPermissions(rules, global.home).map((rule) => ({ ...rule })),
                ]
            }
          })
        }
      }
    })
    if (loaded.documents[0].scope.enabled)
      for (const agent of yield* agents.list())
        for (const collision of AcfAgentIdentity.collisions(agent.modelProfiles))
          yield* Effect.logWarning("ambiguous model-profile membership", { agent: agent.id, ...collision })
  }),
})

function expandPermissions(rules: Permission.Ruleset, home: string): Permission.Ruleset {
  // Expand only resources tools resolve as filesystem paths. Bash resources are raw shell text:
  // rewriting `$HOME/private/**` would miss `$HOME/private/key`, and safe expansion needs shell-aware parsing.
  return rules.map((rule) =>
    isPathAction(rule.action) ? { ...rule, resource: expandHome(rule.resource, home) } : rule,
  )
}

function isPathAction(action: string): action is PathAction {
  return (Permission.pathActions satisfies readonly PathAction[]).some((item) => item === action)
}

function expandHome(resource: string, home: string) {
  if (resource === "~" || resource === "$HOME") return home
  const relative = resource.startsWith("~/")
    ? resource.slice(2)
    : resource.startsWith("$HOME/") || resource.startsWith("$HOME\\")
      ? resource.slice(6)
      : undefined
  if (relative !== undefined) return (path.posix.isAbsolute(home) ? path.posix : path.win32).join(home, relative)
  return resource
}

function discover(fs: FSUtil.Interface, directory: string) {
  return Effect.forEach(legacySources, (source) =>
    fs
      .scan(source.pattern, { cwd: directory, absolute: true, dot: true, symlink: true, ignore: FSUtil.ignoreGlobs })
      .pipe(
        Effect.map((files) => files.toSorted().map((filepath) => ({ directory, filepath, primary: source.primary }))),
      ),
  ).pipe(
    Effect.map((files) => files.flat()),
    Effect.orElseSucceed(() => []),
  )
}

const decode = Effect.fnUntraced(function* (
  file: { directory: string; filepath: string; primary: boolean },
  content: string,
) {
  const fallback = path
    .relative(file.directory, file.filepath)
    .replaceAll("\\", "/")
    .replace(/^(agent|agents|mode|modes)\//, "")
    .replace(/\.md$/, "")
  const markdown = ConfigMarkdown.parseOption(content)
  if (!markdown) {
    yield* Effect.logWarning("agent file skipped", { filepath: file.filepath, reason: "markdown" })
    // ACF: Preserve recognizable role losses under the file ID when frontmatter cannot be decoded.
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)?.[1]
    const lost = ProfileConfig.declaration(
      fallback,
      {
        ...(frontmatter && /^[ \t]*model_permissions[ \t]*:/m.test(frontmatter) ? { model_permissions: {} } : {}),
        system: content,
      },
      file.filepath,
    )
    return { documents: [], lost, declarations: [] } satisfies Source
  }
  const name = typeof markdown.data.name === "string" ? markdown.data.name : fallback
  const body = markdown.content.trim()
  // ACF: A string `name` selects the record's ID; it is not a definition field that invalidates a retirement.
  const retirementInput: Record<string, unknown> = { ...markdown.data, ...(body ? { system: body } : {}) }
  if (typeof retirementInput.name === "string") delete retirementInput.name
  const retirement = ProfileConfig.retirement(name, retirementInput)
  if (retirement)
    return {
      documents: [
        new Document({
          type: "document",
          path: AbsolutePath.make(file.filepath),
          info: Info.make({ agents: { [name]: retirement } }),
        }),
      ],
      lost: ProfileConfig.losses({ agents: { [name]: retirementInput } }),
      declarations: [],
    } satisfies Source
  const keys = Object.keys(markdown.data)
  const unsupported = keys.filter((key) => !agentKeys.has(key))
  const legacy = unsupported.length > 0 && !keys.some((key) => nativeKeys.includes(key))
  if (!legacy && unsupported.length > 0)
    yield* Effect.logWarning("ignored unsupported agent fields", { path: file.filepath, fields: unsupported })
  // Native files join a legacy model + variant without sending request/permissions through migration.
  const decoded = legacy
    ? Result.map(
        decodeLegacyAgent({ name, ...markdown.data, prompt: body }, { errors: "all" }),
        ConfigMigrateV1.migrateAgent,
      )
    : decodeAgent({ ...ConfigMarkdown.joinLegacyVariant(markdown.data), system: body }, { errors: "all" })
  const declarations = ProfileConfig.declaration(name, { ...markdown.data, system: body }, file.filepath)
  if (Result.isFailure(decoded)) {
    yield* Effect.logWarning("agent file skipped", {
      filepath: file.filepath,
      reason: "frontmatter",
      issue: formatIssue(decoded.failure),
    })
    // ACF: Do not silently lose the role declaration with the undecodable definition.
    return { documents: [], lost: declarations, declarations: [] } satisfies Source
  }
  const lost =
    legacy && Object.hasOwn(markdown.data, "model_permissions")
      ? declarations.map((loss) => ({
          ...loss,
          reason: "model_permissions requires native permissions syntax; it is not a provider request option",
        }))
      : []
  // Native rules may still name the media tools by their old experimental names.
  const renameTools = (rules: Permission.Ruleset) =>
    rules.map((rule) => ({ ...rule, action: ConfigMigrateV1.renamedTool(rule.action) }))
  const permissions = decoded.success.permissions && renameTools(decoded.success.permissions)
  // ACF: Rename model-scoped rules too; e.g. a configured deny must follow the renamed tool.
  const modelPermissions =
    decoded.success.model_permissions &&
    Object.fromEntries(Object.entries(decoded.success.model_permissions).map(([key, rules]) => [key, renameTools(rules)]))
  const agent =
    permissions || modelPermissions
      ? ConfigAgent.Info.make({ ...decoded.success, permissions, model_permissions: modelPermissions })
      : decoded.success
  const info = Info.make({
    agents: { [name]: file.primary ? ConfigAgent.Info.make({ ...agent, mode: "primary" }) : agent },
  })
  return {
    documents: [new Document({ type: "document", path: AbsolutePath.make(file.filepath), info })],
    lost,
    declarations,
  } satisfies Source
})
