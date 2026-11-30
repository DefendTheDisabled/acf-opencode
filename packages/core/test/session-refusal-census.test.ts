// T-17a: source-discovered registration sites, independent of the hand-listed callback fixture.
// The scan is deliberately syntactic: an unresolved dynamic hook name fails rather than disappearing.
import { expect, test } from "bun:test"
import path from "node:path"
import * as ts from "typescript"

// ACF: v2.4.3 re-census. Upstream #64515 (007afb1b0c) moved the patch/edit swap and the websearch gate out of their
// tools' context callbacks into tool/model-policy.ts, applied by session/context.ts before any hook, so patch.ts and
// websearch.ts no longer register one. Upstream #66278 (d09b189ba1) added codemode-agents.ts, whose builtin
// callback (registered only with the codemode_agents flag, off in ACF source runs) edits only event.tools: it
// removes or reshapes its output tool and never touches messages, the tail or options, so the refusal barrier has
// nothing to guard there. Upstream's other new internal plugins register no context callback. Upstream #66538
// (6c26549955) dropped the Kimi prompt optimizer; the remaining optimizers still edit only event.system[0].
const sites = [
  ["acf/delegation/plugin.ts", 2],
  ["acf/interlink/plugin.ts", 1],
  ["acf/speed/plugin.ts", 1],
  ["plugin/goal.ts", 1],
  ["plugin/identity.ts", 1],
  ["plugin/optimize.ts", 1],
  ["plugin/plan.ts", 1],
  ["plugin/provider/claude-agent/instructions.ts", 1],
  ["plugin/provider/claude-agent/session.ts", 1],
  ["plugin/provider/openai.ts", 1],
  ["plugin/verbosity.ts", 1],
  ["plugin/warming.ts", 1],
  ["tool/plugin/codemode-agents.ts", 1],
  ["tool/plugin/opencode.ts", 1],
  ["tool/plugin/shell.ts", 1],
  ["tool/plugin/subagent.ts", 1],
] as const
const parse = (text: string) => ts.createSourceFile("census.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
const unwrap = (node: ts.Expression): ts.Expression =>
  ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)
    ? unwrap(node.expression)
    : node
const array = (source: ts.SourceFile, node: ts.Expression): ts.ArrayLiteralExpression => {
  const value = unwrap(node)
  if (ts.isArrayLiteralExpression(value)) return value
  if (ts.isIdentifier(value)) {
    const found: ts.Expression[] = []
    const visit = (item: ts.Node) => {
      if (ts.isVariableDeclaration(item) && ts.isIdentifier(item.name) && item.name.text === value.text && item.initializer)
        found.push(item.initializer)
      ts.forEachChild(item, visit)
    }
    visit(source)
    if (found.length === 1) return array(source, found[0]!)
  }
  throw new Error(`T-17 census: unresolved hook-kind array ${node.getText(source)}; re-census the roster`)
}
const kinds = (source: ts.SourceFile, call: ts.CallExpression): readonly string[] => {
  const first = call.arguments[0]
  if (first && ts.isStringLiteralLike(first)) return [first.text]
  if (!first || !ts.isIdentifier(first)) throw new Error("T-17 census: non-literal hook name needs review")
  for (let parent: ts.Node | undefined = call.parent; parent; parent = parent.parent) {
    if (ts.isForOfStatement(parent) && ts.isVariableDeclarationList(parent.initializer) &&
        parent.initializer.declarations.some((item) => ts.isIdentifier(item.name) && item.name.text === first.text))
      return array(source, parent.expression).elements.map((item) => {
        if (ts.isStringLiteralLike(item)) return item.text
        throw new Error("T-17 census: computed loop kind needs review")
      })
    if (ts.isArrowFunction(parent) && parent.parameters.some((item) => ts.isIdentifier(item.name) && item.name.text === first.text) &&
        ts.isCallExpression(parent.parent) && parent.parent.arguments[1] === parent && parent.parent.arguments[0])
      return array(source, parent.parent.arguments[0]).elements.map((item) => {
        if (ts.isStringLiteralLike(item)) return item.text
        throw new Error("T-17 census: computed forEach kind needs review")
      })
  }
  throw new Error(`T-17 census: unresolved dynamic hook name ${first.text}; re-census the roster`)
}
const count = (text: string, forwarder = false) => {
  const source = parse(text)
  const result = { context: 0 }
  const visit = (node: ts.Node) => {
    // The native host activation fallback forwards an arbitrary name; it does not register a builtin.
    // Exempt only this exact call shape, not the whole file or arbitrary dynamic hook names.
    if (forwarder && ts.isCallExpression(node) && node.expression.getText(source) === "host.session.hook" &&
        node.arguments.map((item) => item.getText(source)).join(",") === "name,callback,options") return
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "hook" &&
        ts.isPropertyAccessExpression(node.expression.expression) && node.expression.expression.name.text === "session" &&
        kinds(source, node).includes("context")) result.context++
    ts.forEachChild(node, visit)
  }
  visit(source)
  return result.context
}
const entries = (text: string, name: string) => {
  const source = parse(text)
  const declarations: ts.VariableDeclaration[] = []
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) declarations.push(node)
    ts.forEachChild(node, visit)
  }
  visit(source)
  expect(declarations, `T-17 actual ${name} list`).toHaveLength(1)
  const initializer = declarations[0]?.initializer
  if (!initializer) throw new Error(`T-17 missing actual ${name} list`)
  return array(source, initializer).elements.map((node) => node.getText(source))
}
test("T-17a registration scanner distinguishes real calls, kind loops and confusable non-registrations", () => {
  expect(count('ctx.session.hook("context", cb)')).toBe(1)
  expect(count('for (const kind of ["context", "title"] as const) ctx.session.hook(kind, cb)')).toBe(1)
  expect(count('const KINDS = ["context", "generate"] as const; Effect.forEach(KINDS, kind => ctx.session.hook(kind, cb))')).toBe(1)
  expect(count('const context = "context"; hooks.trigger("session", "context", event); ctx.session.hook("title", cb)')).toBe(0)
  expect(count('// ctx.session.hook("context", cb)\nconst example = `ctx.session.hook("context", cb)`')).toBe(0)
  expect(count('const KINDS = ["compaction", "generate"] as const; Effect.forEach(KINDS, kind => ctx.session.hook(kind, cb))')).toBe(0)
  expect(count('host.session.hook(name, callback, options)', true)).toBe(0)
  expect(count('host.session.hook(name, callback, options); ctx.session.hook("context", cb)', true)).toBe(1)
  expect(() => count('ctx.session.hook(unknownKind, cb)')).toThrow("re-census")
  // A new context site and a nearby non-context call must give opposite verdicts against the same pin.
  const positive = 'ctx.session.hook("context", cb)'
  expect(count(`${positive}; ctx.session.hook("context", cb)`)).not.toBe(count(positive))
  expect(count(`${positive}; ctx.session.hook("compaction", cb)`)).toBe(count(positive))
})
test("T-17a actual source census and native lists pin 16 context registration sites (17 calls) including post speed", async () => {
  const root = path.resolve(import.meta.dir, "../src")
  const discovered: Array<readonly [string, number]> = []
  for (const directory of [root, path.resolve(root, "../../plugin-browser/src")]) {
    for await (const file of new Bun.Glob("**/*.ts").scan({ cwd: directory, onlyFiles: true })) {
      if (file.endsWith(".d.ts") || /\.(?:test|typecheck)\.ts$/.test(file)) continue
      const total = count(await Bun.file(path.join(directory, file)).text(), directory === root && file.replaceAll("\\", "/") === "plugin/host.ts")
      if (total) discovered.push([path.relative(root, path.join(directory, file)).replaceAll("\\", "/"), total])
    }
  }
  discovered.sort((a, b) => a[0].localeCompare(b[0], "en"))
  expect(discovered, "T-17 registration drift: update the census, actual activation and refuse/allow controls together").toEqual([...sites])
  expect(discovered.reduce((sum, item) => sum + item[1], 0)).toBe(17)
  const internal = await Bun.file(path.join(root, "plugin/internal.ts")).text()
  const pre = ["PlanPlugin.Plugin", "GoalPlugin.Plugin", "...ProviderPlugins", "PatchTool.Plugin", "...OptimizePlugin.Plugins", "VerbosityPlugin.Plugin", "IdentityPlugin.Plugin", "OpenCodeTools.Plugin", "ShellTool.Plugin", "SubagentTool.Plugin", "AcfDelegation.Plugin", "AcfInterlinkPlugin.Plugin", "WebSearchTool.Plugin", "WarmingPlugin.Plugin"]
  expect(entries(internal, "pre").filter((entry) => pre.includes(entry))).toEqual(pre)
  const post = entries(internal, "post")
  expect(post.filter((entry) => pre.includes(entry))).toEqual([])
  expect(post.filter((entry) => entry === "AcfSpeed.Plugin")).toEqual(["AcfSpeed.Plugin"])
  expect(post.at(-1)).toBe("AcfSpeed.Plugin")
  const providers = entries(await Bun.file(path.join(root, "plugin/provider.ts")).text(), "ProviderPlugins")
  expect(providers.filter((entry) => ["OpenAIPlugin", "ClaudeAgentPlugin"].includes(entry))).toEqual(["OpenAIPlugin", "ClaudeAgentPlugin"])
  // Exported optimizer tool helpers are NOT active builtins. Object.values(OptimizePlugin) is a false roster.
  expect(entries(await Bun.file(path.join(root, "plugin/optimize.ts")).text(), "Plugins")).toEqual(["OpenAIPlugin", "AnthropicPlugin", "ArceePlugin", "MetaPlugin"])
})
