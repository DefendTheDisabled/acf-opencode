export * as McpInstructions from "./instructions.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Schema } from "effect"
import type { CodeModeCatalog } from "../codemode/catalog.js"
import { PermissionPolicy } from "../permission/policy.js"
import { Tool } from "../tool.js"
import { McpTool } from "../tool/mcp.js"
import { defaultCodeMode, normalizedName } from "../tool/runtime.js"
import { Mcp } from "./index.js"
import { Instructions } from "../instructions/index.js"

const Summary = Schema.Struct({
  server: Schema.String,
  instructions: Schema.String,
  codemode: Schema.optionalKey(Schema.Literal(false)),
})
type Summary = typeof Summary.Type

const entries = (servers: ReadonlyArray<Summary>) =>
  servers.flatMap((server) => {
    const result = [`  <server name="${server.server}">`]
    if (server.codemode !== false)
      result.push(
        `    Use tools from this server through \`execute\` under \`tools[${JSON.stringify(McpTool.namespace(server.server))}]\`.`,
      )
    result.push(...server.instructions.split("\n").map((line) => `    ${line}`), "  </server>")
    return result
  })

const render = (servers: ReadonlyArray<Summary>) =>
  ["<mcp_instructions>", ...entries(servers), "</mcp_instructions>"].join("\n")

const update = Instructions.listUpdate<Summary>({
  key: (server) => server.server,
  changed: (before, after) => before.instructions !== after.instructions || before.codemode !== after.codemode,
  entries,
  render,
  text: {
    replaced: "The available MCP server instructions have changed. This list supersedes the previous one.",
    added: "New MCP server instructions are available in addition to those previously listed:",
    changed:
      "The following MCP server instructions have changed. Each entry replaces the previously listed server with the same name:",
    removed: (names) => `Instructions for the following MCP servers are no longer available: ${names}.`,
  },
})

function catalogPaths(
  items: ReadonlyArray<CodeModeCatalog.Tool | CodeModeCatalog.Namespace>,
  prefix = "",
): ReadonlyArray<string> {
  return items.flatMap((item) => {
    const path = prefix ? `${prefix}.${item.name}` : item.name
    return item.type === "tool" ? [path] : catalogPaths(item.tools, path)
  })
}

type Callables = Pick<Tool.Snapshot, "definitions" | "codeModeCatalog"> | { readonly base: PermissionPolicy.Policy }
type Access = (tool: Mcp.Tool) => "direct" | "codemode" | undefined

export interface Interface {
  /** Lists MCP guides for snapshot callables, or base-rule callables independently of the model's execution inventory. */
  readonly load: (input: Callables) => Effect.Effect<Instructions.List>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/McpInstructions") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const mcp = yield* Mcp.Service
    const registry = yield* Tool.Service

    const access = Effect.fnUntraced(function* (input: Callables): Effect.fn.Return<Access> {
      if ("base" in input) {
        // Discovery is not a second request snapshot: use the registered MCP tools and the base rules only.
        // The model-dependent hide/direct policy changes built-in tool names, not namespaced MCP tools.
        const policy = input.base
        const registered = new Map((yield* registry.list()).map((tool) => [tool.id, tool]))
        const codeMode = Tool.codeModeAvailable(policy)
        return (tool) => {
          const entry = registered.get(McpTool.name(tool.server, tool.name))
          if (!entry || PermissionPolicy.isActionDenied(policy, entry.options?.permission ?? entry.id)) return
          return codeMode && defaultCodeMode(entry) ? "codemode" : "direct"
        }
      }
      const direct = new Set(input.definitions.map((tool) => tool.name))
      const codemode = new Set(input.codeModeCatalog ? catalogPaths(input.codeModeCatalog.tools) : [])
      return (tool) => {
        const path = `${McpTool.namespace(tool.server)}.${normalizedName({ name: tool.name })}`
        if (codemode.has(path)) return "codemode"
        if (direct.has(McpTool.name(tool.server, tool.name))) return "direct"
      }
    })

    return Service.of({
      load: Effect.fn("McpInstructions.load")(function* (input) {
        const source = (value: ReadonlyArray<Summary> | Instructions.Removed) =>
          Instructions.make<ReadonlyArray<Summary>>({
            key: Instructions.Key.make("core/mcp-guidance"),
            codec: Schema.toCodecJson(Schema.Array(Summary)),
            read: Effect.succeed(value),
            render: {
              initial: render,
              changed: update,
              removed: () => "MCP server instructions are no longer available.",
            },
          })
        const [instructions, tools] = yield* Effect.all([mcp.instructions(), mcp.tools()], {
          concurrency: "unbounded",
        })
        if (instructions.length === 0 || tools.length === 0) return source(Instructions.removed)
        const reach = yield* access(input)
        // Instructions are useful only when this Session can reach at least one server tool.
        const visible = instructions
          .flatMap((item) => {
            const paths = tools.filter((tool) => tool.server === item.server).map(reach)
            const inCodeMode = paths.includes("codemode")
            if (!inCodeMode && !paths.includes("direct")) return []
            return [
              inCodeMode
                ? { server: item.server, instructions: item.instructions }
                : { server: item.server, instructions: item.instructions, codemode: false as const },
            ]
          })
          .toSorted((a, b) => a.server.localeCompare(b.server))
        return source(visible.length === 0 ? Instructions.removed : visible)
      }),
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [Mcp.node, Tool.node] })
