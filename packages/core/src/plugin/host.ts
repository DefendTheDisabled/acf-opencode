export * as PluginHost from "./host.js"

import { Plugin } from "@opencode/plugin/effect"
import type { IntegrationActionRegistration, IntegrationMethodRegistration } from "@opencode/plugin/effect/integration"
import { EventManifest } from "@opencode/schema/event-manifest"
import type { Event } from "@opencode/schema/event"
import { ServerConfig } from "@opencode/schema/mcp"
import { App } from "../app.js"
import { CacheHold } from "../acf/cache-hold/service.js"
import { ContextBinding } from "../acf/context/binding.js"
import { CacheHoldInvalidation } from "../acf/cache-hold/invalidation.js"
import type { NoticeWithdraw } from "../acf/notice/withdraw.js"
import { Effect, Schema, Scope, Stream } from "effect"
import { Agent } from "../agent.js"
import { Artifact } from "../artifact.js"
import { AISDK } from "../aisdk.js"
import { Automation } from "../automation.js"
import { Command } from "../command.js"
import { Credential } from "../credential.js"
import { Environment } from "../environment/index.js"
import { Bus } from "../bus.js"
import { Integration } from "../integration.js"
import { IntegrationConnection } from "../integration/connection.js"
import { KV } from "../kv.js"
import { Location } from "../location.js"
import { LocationServiceMap } from "../location-service-map.js"
import { Model } from "../model.js"
import { Mcp } from "../mcp/index.js"
import { Session } from "../session.js"
import { InstructionEntry } from "../session/instruction-entry.js"
import { PersistentPty } from "../persistent-pty.js"
import { Provider } from "../provider.js"
import { Reference } from "../reference.js"
import { Rpc } from "../rpc.js"
import { AbsolutePath, type DeepMutable } from "../schema.js"
import { Skill } from "../skill.js"
import { Tool } from "../tool.js"
import { Workspace } from "../workspace.js"
import { Vcs } from "../vcs.js"
import { WebSearch } from "../websearch.js"
import { Worktree } from "../worktree.js"
import { WorktreeStrategies } from "../worktree/strategies.js"
import { Generate } from "../generate.js"
import { Permission } from "../permission.js"
import { PluginHooks } from "./hooks.js"
import { PluginStorageKey } from "./storage-key.js"
import type { Interface } from "../plugin.js"
import { LayerNode } from "@opencode/util/effect/layer-node"

const mutable = <T>(value: T) => value as DeepMutable<T>

// Plugins hold client-shaped connections (plain string IDs); Core's carry branded IDs.
function credentialConnection(connection: {
  readonly id: string
  readonly label: string
  readonly method: IntegrationConnection.CredentialInfo["method"]
  readonly methodID?: string
  readonly status?: IntegrationConnection.Status
}): IntegrationConnection.CredentialInfo {
  return {
    type: "credential",
    id: Credential.ID.make(connection.id),
    label: connection.label,
    method: connection.method,
    ...(connection.methodID === undefined ? {} : { methodID: Integration.MethodID.make(connection.methodID) }),
    ...(connection.status === undefined ? {} : { status: connection.status }),
  }
}
type RpcEvent = Event.Payload & {
  readonly type: `rpc.${string}`
  readonly location: Location.Ref
  readonly data: Readonly<Record<string, unknown>>
}
const isRpcType = (type: string): type is RpcEvent["type"] => type.startsWith("rpc.")
const isRpcEvent = (event: Event.Payload): event is RpcEvent => isRpcType(event.type)
const isPublicEvent = (event: Event.Payload): event is EventManifest.ServerEvent | RpcEvent =>
  EventManifest.isServer(event) || isRpcEvent(event)
// Internal registrar: activation can attribute hooks without exposing an owner override to plugin code.
const registrars = new WeakMap<Plugin.Context, PluginHooks.Interface["register"]>()
const contexts = new WeakMap<Plugin.Context, ContextBinding.Factory>()
type Reload = Agent.Interface["reload"]
// Agent.reload is stable per Location; weak keys retain no disposed service graph.
const defaults = new WeakMap<Reload, Map<string, Set<Permission.Ruleset>>>()
export function permissionDefaults(reload: Reload) {
  const registry = defaults.get(reload) ?? new Map<string, Set<Permission.Ruleset>>()
  defaults.set(reload, registry)
  return registry
}

function registerDefaults(reload: Reload, entries: Set<Permission.Ruleset>, rules: Permission.Ruleset) {
  return Effect.gen(function* () {
    // Plugin data can bypass the types; decode it before it reaches Core's agent transform or the evaluator.
    const entry = Schema.decodeUnknownSync(Permission.Ruleset)(rules).map((rule) => ({ ...rule }))
    if (entry.some((rule) => /[*?]/.test(rule.action)))
      return yield* Effect.die(new Error("Permission defaults require literal actions"))
    entries.add(entry)
    const dispose = Effect.uninterruptible(Effect.suspend(() => (entries.delete(entry) ? reload() : Effect.void)))
    yield* Effect.addFinalizer(() => dispose)
    yield* reload()
    return { dispose }
  }).pipe(Effect.uninterruptible)
}

// Upstream #61137 makes one host per plugin with its real ID (Plugin.load does). ACF: `binding` is the ACF
// context-management seam (V2-22/V2-23), shared by every plugin's host.
export const make = Effect.fn("PluginHost.make")(function* (
  plugin: Pick<Interface, "list">,
  pluginID: string,
  binding?: ContextBinding.Input,
) {
  const app = yield* App.Service
  const agents = yield* Agent.Service
  const artifacts = yield* Artifact.Service
  const automations = yield* Automation.Service
  const aisdk = yield* AISDK.Service
  const providers = yield* Provider.Service
  const models = yield* Model.Service
  const commands = yield* Command.Service
  const bus = yield* Bus.Service
  const integration = yield* Integration.Service
  const kv = yield* KV.Service
  const mcp = yield* Mcp.Service
  const environment = yield* Environment.Service
  const location = yield* Location.Service
  const reference = yield* Reference.Service
  const rpc = yield* Rpc.Service
  const skill = yield* Skill.Service
  const tools = yield* Tool.Service
  const vcs = yield* Vcs.Service
  const websearch = yield* WebSearch.Service
  const generate = yield* Generate.Service
  const generateText = (input: Generate.TextInput) => generate.text(input).pipe(Effect.map((text) => ({ text })))
  const permission = yield* Permission.Service
  const hooks = yield* PluginHooks.Service
  const sessions = yield* Session.Service
  const holds = yield* CacheHold.Service
  const instructionEntries = yield* InstructionEntry.Service
  const persistentPty = yield* PersistentPty.Service
  const locations = yield* LocationServiceMap.Service
  const worktrees = yield* Worktree.Service
  const worktreeStrategies = yield* WorktreeStrategies.Service
  const invalidateCachePrefix = CacheHoldInvalidation.make({
    location,
    get: sessions.get,
    holds,
    remote: (ref) => CacheHold.Service.pipe(Effect.provide(locations.get(ref))),
  })
  const currentWorktreeStrategies = environment.local ? worktreeStrategies : undefined
  const locationInfo = (current: Location.Interface = location) =>
    new Location.Info({
      directory: current.directory,
      workspaceID: current.workspaceID,
      project: current.project,
    })
  const locationRef = (input?: { readonly location?: { readonly directory?: string; readonly workspace?: string } }) =>
    input?.location === undefined
      ? undefined
      : Location.Ref.make({
          directory: AbsolutePath.make(input.location.directory ?? location.directory),
          workspaceID:
            input.location.workspace === undefined ? location.workspaceID : Workspace.ID.make(input.location.workspace),
        })
  const isCurrentLocation = (ref: Location.Ref) =>
    ref.directory === location.directory && ref.workspaceID === location.workspaceID
  const response = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.map((data) => ({ location: locationInfo(), data })))
  const atLocation = <A, E, R>(ref: Location.Ref, effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      return { location: locationInfo(yield* Location.Service), data: yield* effect }
    }).pipe(Effect.provide(locations.get(ref)))

  const sessionPermission = (input: Parameters<Plugin.Context["permission"]["get"]>[0]) =>
    permission
      .get(input.requestID)
      .pipe(
        Effect.flatMap((request) =>
          request?.sessionID === input.sessionID
            ? Effect.succeed(request)
            : Effect.fail(new Error(`Permission request not found: ${input.requestID}`)),
        ),
      )

  const decodeWorktree = Schema.decodeUnknownEffect(Worktree.Info)
  const decodeWorktrees = Schema.decodeUnknownEffect(Schema.Array(Worktree.ListEntry))
  // A context made here directly (tests, built-ins) has one owner; plugin activations each get their own (`activation`).
  const owned = ownedIntegration(integration, {})
  const permissions = new Set<Permission.Ruleset>()
  permissionDefaults(agents.reload).set(pluginID, permissions)

  const listAgents = Effect.fn("PluginHost.listAgents")((ref: Location.Ref) =>
    atLocation(
      ref,
      Effect.flatMap(Agent.Service, (agents) => agents.list()),
    ).pipe(Effect.orDie),
  )

  const getAgent = Effect.fn("PluginHost.getAgent")((ref: Location.Ref, id: Agent.ID) =>
    atLocation(
      ref,
      Effect.flatMap(Agent.Service, (agents) => agents.get(id)),
    ).pipe(Effect.orDie),
  )

  // Keep the instance graph's inferred types independent of Session handles.
  const context: Plugin.Context = {
    app,
    location: locationInfo(),
    options: {},
    rpc: Object.assign(rpc.client, { register: rpc.register }),
    agent: {
      get: (input) => {
        const ref = locationRef(input)
        const output =
          ref && !isCurrentLocation(ref) ? getAgent(ref, input.agentID) : response(agents.get(input.agentID))
        return output.pipe(
          Effect.flatMap((result) =>
            result.data
              ? Effect.succeed({ ...result, data: result.data })
              : Effect.fail(new Error(`Agent not found: ${input.agentID}`)),
          ),
        )
      },
      list: (input) => {
        const ref = locationRef(input)
        if (ref && !isCurrentLocation(ref)) return listAgents(ref)
        return response(agents.list())
      },
      reload: agents.reload,
      transform: (callback) =>
        agents.transform((editor) => {
          callback({
            list: editor.list,
            get: (id) => editor.get(Agent.ID.make(id)),
            default: (id) => editor.default(id === undefined ? undefined : Agent.ID.make(id)),
            update: (id, update) => editor.update(Agent.ID.make(id), update),
            remove: (id) => editor.remove(Agent.ID.make(id)),
          })
        }),
    },
    aisdk: {
      hook: (name, callback, options) => {
        if (name === "sdk") {
          return aisdk.hook.sdk((event) => {
            if (options?.providerID !== undefined && options.providerID !== event.model.providerID) return Effect.void
            const output = {
              model: mutable(event.model),
              package: event.package,
              options: event.options,
              sdk: event.sdk,
            }
            // oxlint-disable-next-line no-restricted-globals -- The generic hook callback remains a union after narrowing by hook name.
            return Reflect.apply(callback, undefined, [output]).pipe(
              Effect.tap(() => Effect.sync(() => (event.sdk = output.sdk))),
            )
          })
        }
        return aisdk.hook.language((event) => {
          if (options?.providerID !== undefined && options.providerID !== event.model.providerID) return Effect.void
          const output = {
            model: mutable(event.model),
            options: event.options,
            sdk: event.sdk,
            language: event.language,
          }
          // oxlint-disable-next-line no-restricted-globals -- The generic hook callback remains a union after narrowing by hook name.
          return Reflect.apply(callback, undefined, [output]).pipe(
            Effect.tap(() => Effect.sync(() => (event.language = output.language))),
          )
        })
      },
    },
    provider: {
      list: () => response(providers.available()),
      get: (input) =>
        providers
          .get(Provider.ID.make(input.providerID))
          .pipe(
            Effect.flatMap((provider) =>
              provider === undefined
                ? Effect.fail(new Error(`Provider not found: ${input.providerID}`))
                : response(Effect.succeed(provider)),
            ),
          ),
      reload: providers.reload,
      transform: (callback) =>
        providers.transform((editor) => {
          callback({
            list: editor.list,
            get: (id) => editor.get(Provider.ID.make(id)),
            add: (definition) =>
              editor.add({
                ...definition,
                sourceConnection: definition.sourceConnection && connectionInfo(definition.sourceConnection),
              }),
            update: (id, update) => editor.update(Provider.ID.make(id), update),
            remove: (id) => editor.remove(Provider.ID.make(id)),
            models: {
              set: (id, models) => editor.models.set(Provider.ID.make(id), models),
              update: (providerID, modelID, update) =>
                editor.models.update(Provider.ID.make(providerID), Model.ID.make(modelID), update),
              remove: (providerID, modelID) =>
                editor.models.remove(Provider.ID.make(providerID), Model.ID.make(modelID)),
            },
          })
        }),
    },
    model: {
      list: (input) => response(models.available(input?.types)),
      default: () => response(models.default()),
      reload: models.reload,
      transform: (callback) =>
        models.transform((editor) =>
          callback({
            list: (providerID) => editor.list(providerID === undefined ? undefined : Provider.ID.make(providerID)),
            get: (providerID, modelID) => editor.get(Provider.ID.make(providerID), Model.ID.make(modelID)),
            update: (providerID, modelID, update) =>
              editor.update(Provider.ID.make(providerID), Model.ID.make(modelID), update),
            remove: (providerID, modelID) => editor.remove(Provider.ID.make(providerID), Model.ID.make(modelID)),
            default: {
              get: editor.default.get,
              set: (providerID, modelID) => editor.default.set(Provider.ID.make(providerID), Model.ID.make(modelID)),
            },
            provider: {
              list: editor.provider.list,
              get: (id) => editor.provider.get(Provider.ID.make(id)),
            },
          }),
        ),
    },
    command: {
      list: () => response(commands.list()),
      reload: commands.reload,
      transform: commands.transform,
    },
    credential: {
      activate: (input) => integration.connection.activate(input.credentialID),
    },
    event: {
      // The bus only delivers the requested types, which TypeScript cannot follow through the generic signature.
      subscribe: ((input?: { readonly types?: ReadonlyArray<string> }) => {
        if (!input?.types?.length) return bus.subscribe().pipe(Stream.filter(isPublicEvent))
        const unknown = new Array<string>()
        const [first, ...rest] = input.types.flatMap((type) => {
          if (isRpcType(type)) return [Rpc.eventDefinition(type)]
          const definition = EventManifest.Server.get(type)
          if (!definition) unknown.push(type)
          return definition ? [definition] : []
        })
        const events = first ? bus.subscribe([first, ...rest]) : Stream.never
        if (unknown.length === 0) return events
        return Stream.unwrap(
          Effect.logWarning("ignoring unknown event types", { pluginID, types: unknown }).pipe(Effect.as(events)),
        )
      }) as Plugin.Context["event"]["subscribe"],
    },
    experimental: {
      terminal: {
        read: (input) => persistentPty.read(input.sessionID, input.lines),
      },
      generate: {
        text: generateText,
        image: generate.image,
        decisions: generate.decisions,
      },
      artifact: {
        reload: artifacts.reload,
        transform: (callback) =>
          artifacts.transform((editor) => {
            callback({
              add: (definition) =>
                editor.add({
                  id: Artifact.ProviderID.make(definition.id),
                  name: definition.name,
                  capabilities: definition.capabilities,
                  prompt: definition.prompt,
                  create: definition.create,
                  read: definition.read,
                  update: definition.update,
                  delete: definition.delete,
                }),
              remove: (id) => editor.remove(Artifact.ProviderID.make(id)),
              default: {
                get: () => editor.default.get(),
                set: (providerID) =>
                  editor.default.set(providerID === undefined ? undefined : Artifact.ProviderID.make(providerID)),
              },
            })
          }),
      },
      automation: {
        // A plugin has no UI listener to answer an interactive ask, so asks settle unattended, as they do over HTTP.
        // A JavaScript plugin can pass any shape, so validate it against the type-side schema before storing it.
        create: (input) =>
          Schema.decodeUnknownEffect(Schema.toType(Automation.CreateInput))(input).pipe(
            Effect.mapError((error) => new Automation.InvalidError({ reason: error.message })),
            Effect.flatMap((decoded) => automations.create(decoded)),
            Effect.provideService(Permission.Unattended, []),
          ),
        list: (input) => automations.list(input),
        delete: (input) => automations.remove(input.automationID),
      },
    },
    generate: {
      text: generateText,
    },
    integration: {
      list: () => response(integration.list()),
      get: Effect.fn(function* (input) {
        const item = yield* integration.get(Integration.ID.make(input.integrationID))
        if (!item) return yield* Effect.fail(new Error(`Integration not found: ${input.integrationID}`))
        return yield* response(Effect.succeed(item))
      }),
      connect: {
        key: (input) =>
          integration.connection.key({
            integrationID: Integration.ID.make(input.integrationID),
            key: input.key,
            answer: input.answer,
            label: input.label,
          }),
        external: (input) =>
          integration.connection.external({
            integrationID: Integration.ID.make(input.integrationID),
            methodID: Integration.MethodID.make(input.methodID),
            answer: input.answer,
            label: input.label,
          }),
      },
      oauth: {
        connect: (input) =>
          response(
            integration.oauth.connect({
              integrationID: Integration.ID.make(input.integrationID),
              methodID: Integration.MethodID.make(input.methodID),
              answer: input.answer,
              label: input.label,
            }),
          ),
        status: (input) =>
          response(
            integration.oauth.status({
              integrationID: Integration.ID.make(input.integrationID),
              attemptID: Integration.AttemptID.make(input.attemptID),
            }),
          ),
        complete: (input) =>
          integration.oauth.complete({
            integrationID: Integration.ID.make(input.integrationID),
            attemptID: Integration.AttemptID.make(input.attemptID),
            code: input.code,
          }),
        cancel: (input) =>
          integration.oauth.cancel({
            integrationID: Integration.ID.make(input.integrationID),
            attemptID: Integration.AttemptID.make(input.attemptID),
          }),
      },
      command: {
        connect: (input) =>
          response(
            integration.command.connect({
              integrationID: Integration.ID.make(input.integrationID),
              methodID: Integration.MethodID.make(input.methodID),
              label: input.label,
            }),
          ),
        status: (input) =>
          response(
            integration.command.status({
              integrationID: Integration.ID.make(input.integrationID),
              attemptID: Integration.AttemptID.make(input.attemptID),
            }),
          ),
        cancel: (input) =>
          integration.command.cancel({
            integrationID: Integration.ID.make(input.integrationID),
            attemptID: Integration.AttemptID.make(input.attemptID),
          }),
      },
      action: {
        run: (input) =>
          response(
            integration.action.run({
              integrationID: Integration.ID.make(input.integrationID),
              actionID: Integration.ActionID.make(input.actionID),
              answer: input.answer,
            }),
          ),
      },
      reload: integration.reload,
      connection: {
        remove: owned.remove,
        update: owned.update,
        active: (id) => integration.connection.active(Integration.ID.make(id)),
        resolve: (connection) => integration.connection.resolve(connectionInfo(connection)),
        status: (input) =>
          integration.connection.status({
            integrationID: Integration.ID.make(input.integrationID),
            connection: connectionInfo(input.connection),
            status: input.status,
          }),
      },
      transform: owned.transform,
    },
    mcp: {
      list: (input) => {
        const ref = locationRef(input)
        if (ref && !isCurrentLocation(ref))
          return atLocation(
            ref,
            Effect.flatMap(Mcp.Service, (mcp) => mcp.servers()),
          )
        return response(mcp.servers())
      },
      reload: mcp.reload,
      transform: (callback) =>
        mcp.transform((editor) => {
          callback({
            list: () => editor.list().map(([name, config]) => [name, mutable(config)]),
            get: (name) => mutable(editor.get(name)),
            set: (name, config) => editor.set(name, Schema.decodeUnknownSync(ServerConfig)(config)),
            update: editor.update,
            remove: editor.remove,
          })
        }),
    },
    permission: {
      defaults: (rules) => registerDefaults(agents.reload, permissions, rules),
      hook: (name, callback) => hooks.register("permission", name, callback),
      list: (input) => permission.forSession(input.sessionID),
      get: sessionPermission,
      reply: (input) =>
        sessionPermission(input).pipe(
          Effect.andThen(() =>
            permission.reply({ requestID: input.requestID, reply: input.decision, message: input.message }),
          ),
        ),
      // Plain rejections stay defects, as for built-in tools, so they end the step.
      assert: (input) =>
        permission.assert(input).pipe(
          Effect.catchTags({
            "Permission.BlockedError": (error) => Effect.fail(new Tool.Error({ message: error.message, error })),
            "Permission.CorrectedError": (error) => Effect.fail(new Tool.Error({ message: error.feedback, error })),
            "Session.NotFoundError": (error) =>
              Effect.fail(new Tool.Error({ message: `Session not found: ${error.sessionID}`, error })),
          }),
        ),
    },
    plugin: {
      list: () => response(plugin.list()),
    },
    reference: {
      list: () => response(reference.list()),
      reload: reference.reload,
      transform: (callback) =>
        reference.transform((editor) => {
          callback({
            add: (name, source) => editor.add(name, Schema.decodeUnknownSync(Reference.Source)(source)),
            remove: editor.remove,
            list: editor.list,
            get: editor.get,
          })
        }),
    },
    skill: {
      list: () => response(skill.list()),
      reload: skill.reload,
      transform: (callback) =>
        skill.transform((editor) => {
          callback({
            list: () => mutable(editor.list()),
            get: editor.get,
            add: (value) => editor.add(Schema.decodeUnknownSync(Skill.Info)(value)),
            update: editor.update,
            remove: editor.remove,
          })
        }),
    },
    storage: storage(kv, pluginID),
    shell: {
      hook: (name, callback) => hooks.register("shell", name, callback),
    },
    tool: {
      transform: tools.transform,
      reload: tools.reload,
      list: tools.list,
      hook: (name, callback) => hooks.register("tool", name, callback),
    },
    vcs: {
      get: () => response(vcs.info()),
      base: () => response(vcs.base()),
      branch: {
        list: (input) => response(vcs.branches({ search: input?.search, limit: input?.limit })),
      },
      status: () => response(vcs.status()),
      diff: (input) => response(vcs.diff(input.mode, { context: input.context, base: input.base })),
      transform: vcs.transform,
      reload: vcs.reload,
    },
    websearch: {
      providers: () => response(websearch.providers()),
      query: (input) =>
        response(
          websearch.query({
            query: input.query,
            providerID: input.providerID === undefined ? undefined : WebSearch.ID.make(input.providerID),
          }),
        ),
      reload: websearch.reload,
      transform: (callback) =>
        websearch.transform((editor) => {
          callback({
            add: (definition) =>
              editor.add({
                id: WebSearch.ID.make(definition.id),
                name: definition.name,
                execute: definition.execute,
              }),
            default: {
              get: editor.default.get,
              set: (selection) =>
                editor.default.set(
                  selection === false || selection === "random" ? selection : WebSearch.ID.make(selection),
                ),
            },
          })
        }),
    },
    worktree: {
      list: worktrees.list,
      create: (input) => worktrees.create(input, currentWorktreeStrategies),
      refresh: (input) => worktrees.refresh(input, currentWorktreeStrategies).pipe(Effect.asVoid),
      remove: (input) => worktrees.remove(input, currentWorktreeStrategies),
      reload: worktreeStrategies.reload,
      transform: (callback) =>
        worktreeStrategies.transform((editor) =>
          callback({
            add: (definition) =>
              editor.add({
                id: Worktree.StrategyID.make(definition.id),
                create: (input) => definition.create(input).pipe(Effect.flatMap(decodeWorktree)),
                remove: (input) => definition.remove(input),
                list: (directory) => definition.list(directory).pipe(Effect.flatMap(decodeWorktrees)),
              }),
          }),
        ),
    },
    session: {
      note: sessions.note,
      changes: sessions.changes,
      changesRevision: sessions.changesRevision,
      hook: (name, callback, options) => hooks.register("session", name, callback, options),
      messages: sessions.messages,
      refreshInstructions: sessions.refreshInstructions,
      invalidateCachePrefix,
      list: sessions.list,
      create: (input) =>
        sessions.create({
          id: input?.id,
          title: input?.title,
          agent: input?.agent,
          model: input?.model,
          metadata: input?.metadata,
          permissions: input?.permissions,
          ...(input?.parentID === undefined
            ? {
                location:
                  input?.location ??
                  Location.Ref.make({ directory: location.directory, workspaceID: location.workspaceID }),
              }
            : { parentID: input.parentID }),
        }),
      get: (input) => sessions.get(input.sessionID),
      remove: (input) => sessions.remove(input.sessionID),
      switchAgent: sessions.switchAgent,
      switchModel: sessions.switchModel,
      prompt: sessions.prompt,
      generate: sessions.generate,
      command: (input) => sessions.command({ ...input, command: input.name }),
      compact: sessions.compact,
      update: Effect.fn(function* (input) {
        yield* sessions.get(input.sessionID)
        if (input.title !== undefined) yield* sessions.rename({ sessionID: input.sessionID, title: input.title })
        if (input.metadata !== undefined)
          yield* sessions.setMetadata({ sessionID: input.sessionID, metadata: input.metadata })
        if (input.permissions !== undefined)
          yield* sessions.setPermissions({ sessionID: input.sessionID, permissions: input.permissions })
        if (input.archived !== undefined)
          yield* (input.archived ? sessions.archive : sessions.unarchive)(input.sessionID)
      }),
      move: sessions.move,
      synthetic: (input) => sessions.synthetic(input),
      interrupt: (input) =>
        sessions
          .interrupt(input.sessionID, { resume: input.resume })
          .pipe(Effect.map((interrupted) => ({ interrupted }))),
      wait: (input) => sessions.wait(input.sessionID),
      context: (input) => sessions.context(input.sessionID),
      instructions: {
        entry: {
          list: Effect.fn(function* (input) {
            yield* sessions.get(input.sessionID)
            return yield* instructionEntries.list(input.sessionID)
          }),
          put: Effect.fn(function* (input) {
            const key = yield* Schema.decodeUnknownEffect(InstructionEntry.Key)(input.key)
            yield* sessions.get(input.sessionID)
            yield* instructionEntries.put({ ...input, key })
          }),
          remove: Effect.fn(function* (input) {
            const key = yield* Schema.decodeUnknownEffect(InstructionEntry.Key)(input.key)
            yield* sessions.get(input.sessionID)
            yield* instructionEntries.remove({ ...input, key })
          }),
        },
      },
    },
  }
  registrars.set(context, hooks.register)
  if (binding) contexts.set(context, ContextBinding.make(binding))
  return context
})

export const requirements = LayerNode.group([
  CacheHold.node,
  App.node,
  Agent.node,
  Artifact.node,
  AISDK.node,
  Automation.node,
  Provider.node,
  Model.node,
  Command.node,
  Bus.node,
  Integration.node,
  KV.node,
  Mcp.node,
  Environment.node,
  Location.node,
  Reference.node,
  Rpc.node,
  Skill.node,
  Tool.node,
  Vcs.node,
  WebSearch.node,
  Worktree.node,
  WorktreeStrategies.node,
  Generate.node,
  Permission.node,
  PluginHooks.node,
  Session.node,
  InstructionEntry.node,
  PersistentPty.node,
  LocationServiceMap.node,
])

export function storage(kv: KV.Interface, pluginID: string): Plugin.Context["storage"] {
  const namespace = PluginStorageKey.namespace(pluginID)
  return {
    get: (key) => kv.get(namespace + key),
    set: (key, value) => kv.set(namespace + key, value),
    remove: (key) => kv.remove(namespace + key),
    scan: (options) =>
      kv
        .scan({
          prefix: namespace + options.prefix,
          after: options.after === undefined ? undefined : namespace + options.after,
          limit: options.limit,
        })
        .pipe(
          Effect.map((result) => {
            const entries = result.entries.map((entry) => ({
              key: entry.key.slice(namespace.length),
              value: entry.value,
            }))
            if (result.next === undefined) return { entries }
            return { entries, next: result.next.slice(namespace.length) }
          }),
        ),
  }
}

/**
 * The context one plugin activation receives: its own storage namespace, and its own `Integration.Owner` for the
 * sign-in methods it registers and the stored rows of those methods it may remove or rename. The owner is captured
 * here, so it holds whichever fiber later calls the plugin's functions (an action's run, an RPC or event handler).
 */
export function activation(
  host: Plugin.Context,
  input: {
    readonly pluginID: string
    readonly contextSource?: string
    readonly builtin?: boolean
    readonly notice?: {
      readonly sessions: Pick<Session.Interface, "synthetic" | "withdrawNotice">
      readonly writer?: NoticeWithdraw.Writer
    }
    readonly kv: KV.Interface
    readonly integration: Integration.Interface
  },
  scope: Scope.Scope,
): Plugin.Context {
  const owned = ownedIntegration(input.integration, {})
  const context = contexts.get(host)?.(input.pluginID, scope, input.contextSource)
  const notice = input.notice
  const registry = permissionDefaults(host.agent.reload)
  const permissions = new Set<Permission.Ruleset>()
  registry.delete(input.pluginID)
  registry.set(input.pluginID, permissions)
  return {
    ...host,
    ...(context ? { context } : {}),
    permission: {
      ...host.permission,
      defaults: (rules) => registerDefaults(host.agent.reload, permissions, rules).pipe(Scope.provide(scope)),
    },
    storage: storage(input.kv, input.pluginID),
    session: {
      ...host.session,
      ...(notice
        ? {
            synthetic: (params) => notice.sessions.synthetic(params, notice.writer),
            withdrawNotice: (params) => notice.sessions.withdrawNotice(params, notice.writer),
          }
        : {}),
      hook: (name, callback, options) =>
        registrars.get(host)?.("session", name, callback, options, {
          id: input.pluginID,
          builtin: input.builtin === true,
        }) ?? host.session.hook(name, callback, options),
    },
    integration: {
      ...host.integration,
      transform: owned.transform,
      connection: { ...host.integration.connection, remove: owned.remove, update: owned.update },
    },
  }
}

type IntegrationDomain = Plugin.Context["integration"]

function ownedIntegration(integration: Integration.Interface, owner: Integration.Owner) {
  const transform: IntegrationDomain["transform"] = (callback) =>
    integration.transform((editor) => {
      callback({
        list: () => mutable(editor.list()),
        get: (id) => mutable(editor.get(Integration.ID.make(id))),
        update: (id, update) => editor.update(Integration.ID.make(id), update),
        remove: (id) => editor.remove(Integration.ID.make(id)),
        method: {
          list: (id) => editor.method.list(Integration.ID.make(id)),
          update: (input) => editor.method.update(methodImplementation(input), owner),
          remove: (id, method) =>
            editor.method.remove(Integration.ID.make(id), Schema.decodeUnknownSync(Integration.Method)(method)),
        },
        action: {
          list: (id) => editor.action.list(Integration.ID.make(id)),
          update: (input) => editor.action.update(actionImplementation(input)),
          remove: (id, actionID) => editor.action.remove(Integration.ID.make(id), Integration.ActionID.make(actionID)),
        },
      })
    })
  const remove: IntegrationDomain["connection"]["remove"] = (credentialID, options) =>
    integration.connection.remove(Credential.ID.make(credentialID), {
      owner,
      ifInactive: options?.ifInactive === true,
    })
  // Only the label is forwarded, whatever else the caller passes.
  const update: IntegrationDomain["connection"]["update"] = (credentialID, input) =>
    integration.connection.update(Credential.ID.make(credentialID), { label: input.label }, { owner })
  return { transform, remove, update }
}

const decodeActionResult = Schema.decodeUnknownEffect(Integration.ActionResult)

function actionImplementation(input: IntegrationActionRegistration): Integration.ActionImplementation {
  return {
    integrationID: Integration.ID.make(input.integrationID),
    action: {
      id: Integration.ActionID.make(input.action.id),
      label: input.action.label,
      ...(input.action.form === undefined ? {} : { form: input.action.form }),
    },
    // A malformed result is a refusal with a message, not a response the server cannot encode.
    run: (answer) => input.run(answer).pipe(Effect.flatMap(decodeActionResult)),
  }
}

function methodImplementation(input: IntegrationMethodRegistration): Integration.Implementation {
  if ("authorize" in input) {
    const refresh = input.refresh
    return {
      integrationID: Integration.ID.make(input.integrationID),
      method: { ...input.method, id: Integration.MethodID.make(input.method.id) },
      authorize: (answer) =>
        input.authorize(answer).pipe(
          Effect.map((authorization) => {
            if (authorization.mode === "auto") {
              return {
                ...authorization,
                callback: authorization.callback.pipe(Effect.map(credential)),
              }
            }
            return {
              ...authorization,
              callback: (code: string) => authorization.callback(code).pipe(Effect.map(credential)),
            }
          }),
        ),
      ...(refresh ? { refresh: (value: Credential.OAuth) => refresh(value).pipe(Effect.map(credential)) } : {}),
      ...(input.revoke ? { revoke: input.revoke } : {}),
      ...(input.label ? { label: input.label } : {}),
    }
  }
  if (input.method.type === "env") {
    return {
      integrationID: Integration.ID.make(input.integrationID),
      method: input.method,
    }
  }
  if (input.method.type === "command") {
    return {
      integrationID: Integration.ID.make(input.integrationID),
      method: { ...input.method, id: Integration.MethodID.make(input.method.id) },
    }
  }
  if (input.method.type === "external") {
    return {
      integrationID: Integration.ID.make(input.integrationID),
      method: { ...input.method, id: Integration.MethodID.make(input.method.id) },
    }
  }
  return {
    integrationID: Integration.ID.make(input.integrationID),
    method: input.method,
  }
}

// ACF: a credential row also carries its sign-in methodID (changes index V2-8), so it is branded field by field.
function connectionInfo(
  connection:
    | (Parameters<typeof credentialConnection>[0] & { readonly type: "credential" })
    | IntegrationConnection.EnvInfo,
): IntegrationConnection.Info {
  return connection.type === "credential" ? credentialConnection(connection) : connection
}

function credential(value: Credential.OAuth) {
  return Credential.OAuth.make({ ...value, methodID: Integration.MethodID.make(value.methodID) })
}
