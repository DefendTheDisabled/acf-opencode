import { Agent } from "@opencode/core/agent"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { App } from "@opencode/core/app"
import { Artifact } from "@opencode/core/artifact"
import { BlobStore } from "@opencode/core/blob-store"
import { AISDK } from "@opencode/core/aisdk"
import { Automation } from "@opencode/core/automation"
import { Command } from "@opencode/core/command"
import { Config } from "@opencode/core/config"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { Flag } from "@opencode/core/flag"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { AppProcess } from "@opencode/util/process"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { FileSystem } from "@opencode/core/filesystem"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Form } from "@opencode/core/form"
import { Generate } from "@opencode/core/generate"
import { Git } from "@opencode/core/git"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { Integration } from "@opencode/core/integration"
import { Job } from "@opencode/core/job"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { Mcp } from "@opencode/core/mcp/index"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { ModelsDev } from "@opencode/core/models-dev"
import { Npm } from "@opencode/util/npm"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { SessionStore } from "@opencode/core/session/store"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionTransfer } from "@opencode/core/session/transfer"
import { SharedCache } from "@opencode/core/shared-cache"
import { InstructionEntry } from "@opencode/core/session/instruction-entry"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Permission } from "@opencode/core/permission"
import { PermissionSaved } from "@opencode/core/permission/saved"
import { Reference } from "@opencode/core/reference"
import { Rpc } from "@opencode/core/rpc"
import { Skill } from "@opencode/core/skill"
import { SkillDiscovery } from "@opencode/core/skill/discovery"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Tool } from "@opencode/core/tool"
import { Vcs } from "@opencode/core/vcs"
import { VideoGeneration } from "@opencode/core/video-generation"
import { WebSearch } from "@opencode/core/websearch"
import { Worktree } from "@opencode/core/worktree"
import { WorktreeStrategies } from "@opencode/core/worktree/strategies"
import { SessionRunnerLLM } from "@opencode/core/session/runner/llm"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { LocationLifecycle } from "@opencode/core/location-lifecycle"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionContext } from "@opencode/core/session/context"
import { SessionContentFilter } from "@opencode/core/session/content-filter"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextHooks } from "@opencode/core/acf/context/hooks"
import { ContextRelease } from "@opencode/core/acf/context/release"
import { ContextStore } from "@opencode/core/acf/context/store"
import { ContextFigure } from "@opencode/core/acf/context/figure"
import { ContextPrepare } from "@opencode/core/acf/context/prepare"
import { Effect, Layer } from "effect"
import { tempLocationLayer } from "../fixture/location"
import { emptyMcpLayer } from "../fixture/mcp"
import { offlineModels } from "../fixture/models"

const npmLayer = Layer.succeed(
  Npm.Service,
  Npm.Service.of({
    add: (name) => Effect.succeed({ directory: "", name }),
    resolve: (name) => Effect.succeed({ directory: "", name }),
    check: () => Effect.succeed(false),
    update: (name) => Effect.succeed({ directory: "", name }),
    follows: () => Effect.succeed(false),
    reject: () => Effect.succeed(false),
    which: () => Effect.undefined,
  }),
)

const generateLayer = Layer.succeed(
  Generate.Service,
  Generate.Service.of({
    text: () => Effect.succeed(""),
    image: () => Effect.die("unused"),
    decisions: () => Effect.die("unused"),
    video: {
      start: () => Effect.die("unused"),
      status: () => Effect.die("unused"),
      result: () => Effect.die("unused"),
      cancel: () => Effect.die("unused"),
    },
  }),
)

const configLayer = Config.testLayer()

const permissionLayer = Layer.succeed(
  Permission.Service,
  Permission.Service.of({
    close: Effect.void,
    ask: (input) => Effect.succeed({ id: input.id ?? Permission.ID.create(), effect: "ask" }),
    assert: () => Effect.void,
    assertNotDenied: () => Effect.void,
    allows: () => Effect.succeed(false),
    reply: () => Effect.void,
    temporary: {
      list: () => Effect.die("unexpected temporary.list"),
      remove: () => Effect.die("unexpected temporary.remove"),
    },
    get: () => Effect.succeed(undefined),
    forSession: () => Effect.succeed([]),
    list: () => Effect.succeed([]),
    nested: () => Effect.void,
  }),
)

// ACF: one node list shared by the plugin and runner test layers (upstream lists its nodes inline). Upstream's
// v2.4.3 additions (App, Flag, Automation, BlobStore, ModelsDev, InstructionDiscovery, SessionInbox, SharedCache,
// VideoGeneration) are kept beside ACF's (CacheHold, Git, ModelResolver, SessionStore, PermissionSaved).
const nodes = [
  App.node,
  CacheHold.node,
  AppProcess.node,
  FileSystem.node,
  FSUtil.node,
  Location.node,
  Npm.node,
  Credential.node,
  Config.node,
  Flag.node,
  Database.node,
  Environment.node,
  FileAccess.node,
  Global.node,
  // ACF: internal plugins can use Git (session_move's worktree check).
  Git.node,
  Bus.node,
  Form.node,
  Generate.node,
  LayerNodePlatform.httpClient,
  Plugin.node,
  Agent.node,
  Artifact.node,
  AISDK.node,
  Automation.node,
  BlobStore.node,
  Provider.node,
  Model.node,
  ModelResolver.node,
  ModelsDev.node,
  Command.node,
  InstructionDiscovery.node,
  Integration.node,
  Job.node,
  KV.node,
  Mcp.node,
  SessionInbox.node,
  Session.node,
  SessionStore.node,
  SharedCache.node,
  InstructionEntry.node,
  PersistentPty.node,
  LocationServiceMap.node,
  Permission.node,
  PermissionSaved.node,
  PluginHooks.node,
  Reference.node,
  Rpc.node,
  Skill.node,
  SkillDiscovery.node,
  Tool.node,
  Vcs.node,
  VideoGeneration.node,
  Watcher.node,
  WebSearch.node,
  Worktree.node,
  WorktreeStrategies.node,
] as const

const defaults = [
  Location.node.replace(tempLocationLayer),
  Npm.node.replace(npmLayer),
  Config.node.replace(configLayer),
  Mcp.node.replace(emptyMcpLayer),
  Generate.node.replace(generateLayer),
  offlineModels,
] as const

// ACF callers pass replacement lists as the second argument; native callers pass their generation layer there, and
// may add replacements as a third argument (upstream's form).
const isReplacements = (
  input: LayerNode.Replacements | Layer.Layer<Generate.Service>,
): input is LayerNode.Replacements => Array.isArray(input)

// ACF: `permission: null` keeps the real Permission node.
export const makePluginTestLayer = (
  permission: Layer.Layer<Permission.Service> | null = permissionLayer,
  input: LayerNode.Replacements | Layer.Layer<Generate.Service> = [],
  replacements: LayerNode.Replacements = [],
) =>
  AppNodeBuilder.build(LayerNode.group(nodes), [
    ...defaults,
    ...(permission === null ? [] : [Permission.node.replace(permission)]),
    ...(isReplacements(input) ? input : [Generate.node.replace(input)]),
    ...replacements,
  ]).pipe(Layer.provideMerge(configLayer))

// Keep the extra native runner tags explicit: an optional spread loses their output types.
export const makePluginRunnerTestLayer = (changes: LayerNode.Replacements = []) =>
  AppNodeBuilder.build(
    LayerNode.group([
      ...nodes,
      SessionRunnerLLM.node,
      SessionModelRequest.node,
      LocationLifecycle.node,
      SessionProjector.node,
      SessionCompaction.node,
      SessionTransfer.node,
      SessionContext.node,
      SessionContentFilter.node,
      ContextOwners.node,
      ContextHooks.node,
      ContextRelease.node,
      ContextStore.node,
      ContextFigure.node,
      ContextPrepare.node,
    ]),
    [...defaults, ...changes],
  ).pipe(Layer.provideMerge(configLayer))

export const PluginTestLayer = makePluginTestLayer()
