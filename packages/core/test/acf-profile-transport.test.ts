import { expect } from "bun:test"
import { Context, Effect, Layer } from "effect"
import { SystemPart } from "@opencode/ai"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { Mcp } from "@opencode/core/mcp/index"
import { Model } from "@opencode/core/model"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Session } from "@opencode/core/session"
import { SessionContentFilter } from "@opencode/core/session/content-filter"
import { SessionContext } from "@opencode/core/session/context"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStore } from "@opencode/core/session/store"
import { Snapshot } from "@opencode/core/snapshot"
import { Tool } from "@opencode/core/tool"
import { McpTool } from "@opencode/core/tool/mcp"
import { ToolOutput } from "@opencode/core/tool-output"
import { Skill } from "@opencode/core/skill"
import { AbsolutePath } from "@opencode/core/schema"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { handlerLayer } from "../../ai/test/lib/http"
import { frames, model, outputs, setup } from "./fixture/cache-hold"
import { emptyMcp } from "./fixture/mcp"
import { testEffect } from "./lib/effect"
import { makePluginRunnerTestLayer } from "./plugin/fixture"

const a = model()
const b = model("plugin", "fallback")
const server = Mcp.ServerName.make("fixture")
const tool = McpTool.name(server, "tool")
const guide = "MODEL-INDEPENDENT GUIDE mentions fixture_tool even when the answering model cannot call it."
const role = [
  "COMMON ROLE.",
  '  \\<acf-model ids="literal/example">',
  '<acf-model ids="anthropic/claude-opus-5-5">',
  "A ROLE ONLY.",
  "</acf-model>",
  '<acf-model ids="anthropic/fallback">',
  "B ROLE ONLY.",
  "</acf-model>",
  "ROLE END.",
].join("\n")
const expected = (id: string) =>
  [
    "COMMON ROLE.",
    '  <acf-model ids="literal/example">',
    id === "fallback" ? "B ROLE ONLY." : "A ROLE ONLY.",
    "ROLE END.",
  ].join("\n")
interface Body {
  model: string
  system?: Array<{ type: string; text?: string }>
  tools?: Array<{ name: string }>
  messages: Array<{ content: Array<{ text?: string }> }>
}
const state = () => ({
  refusing: false,
  refusal: false,
  snapshots: 0,
  selections: 0,
  servings: 0,
  loads: [] as Array<{ selected: string; served: string }>,
  wire: [] as Body[],
  hookText: [] as string[],
})
class Run extends Context.Service<Run, ReturnType<typeof state>>()("test/profile-transport") {}
const layer = Layer.unwrap(
  Effect.sync(() => {
    const run = state()
    const http = handlerLayer((input) =>
      Effect.sync(() => {
        const body: Body = JSON.parse(input.text)
        run.wire.push(body)
        const refuse = body.model === a.ref.id && run.refusal
        if (refuse) run.refusal = false
        return input.respond(frames(refuse ? "refusal" : "end_turn", { input_tokens: 20, output_tokens: 1 }), {
          headers: { "content-type": "text/event-stream" },
        })
      }),
    )
    return makePluginRunnerTestLayer([
      LayerNodePlatform.httpClient.replace(http),
      Snapshot.node.replace(Snapshot.noopLayer),
      ToolOutput.node.replace(outputs),
      Mcp.node.replace(
        Layer.succeed(
          Mcp.Service,
          Mcp.Service.of({
            ...emptyMcp,
            instructions: () => Effect.succeed([{ server, instructions: guide }]),
            tools: () =>
              Effect.succeed([
                {
                  server,
                  name: "tool",
                  description: "native MCP fixture",
                  inputSchema: { type: "object", properties: {} },
                  codemode: false,
                },
              ]),
          }),
        ),
      ),
      Model.node.replace(
        Layer.mock(Model.Service, {
          available: () =>
            Effect.succeed([
              Model.Info.default(a.ref.providerID, a.ref.id),
              Model.Info.default(b.ref.providerID, b.ref.id),
            ]),
          default: () => Effect.succeed(Model.Info.default(a.ref.providerID, a.ref.id)),
        }),
      ),
      SessionRunnerModel.node.replace(
        SessionRunnerModel.node.mapLayer((base) =>
          Layer.effect(
            SessionRunnerModel.Service,
            Effect.map(SessionRunnerModel.Service, (models) => ({
              // Upstream's tool policy reads the real selection; only the provider transport is faked.
              ...models,
              resolve: (session) =>
                Effect.succeed({
                  ...(session.model?.id === b.ref.id ? b : a),
                  notices: { default: run.refusing ? "refuse" : "allow" },
                }),
            })),
          ).pipe(Layer.provide(base)),
        ),
      ),
      Tool.node.replace(
        Tool.node.mapLayer((base) =>
          Layer.effect(
            Tool.Service,
            Effect.map(Tool.Service, (registry) => ({
              ...registry,
              snapshot: (rules) =>
                Effect.sync(() => {
                  run.snapshots++
                }).pipe(Effect.andThen(registry.snapshot(rules))),
            })),
          ).pipe(Layer.provide(base)),
        ),
      ),
      SessionContext.node.replace(
        SessionContext.node.mapLayer((base) =>
          Layer.effect(
            SessionContext.Service,
            Effect.map(SessionContext.Service, (context) => ({
              ...context,
              select: (id) =>
                Effect.sync(() => {
                  run.selections++
                }).pipe(Effect.andThen(context.select(id))),
              serving: (session) =>
                Effect.sync(() => {
                  run.servings++
                }).pipe(Effect.andThen(context.serving(session))),
              load: (selection, serving) => {
                expect(serving).toBeDefined()
                run.loads.push({ selected: serving!.selected.ref.id, served: serving!.served.ref.id })
                return context.load(selection, serving)
              },
            })),
          ).pipe(Layer.provide(base)),
        ),
      ),
    ]).pipe(Layer.provideMerge(Layer.succeed(Run, run)))
  }),
)
const it = testEffect(layer)
const noticeRows = (sessionID: Session.ID) =>
  SessionStore.Service.use((store) => store.context(sessionID)).pipe(
    Effect.map((rows) => rows.filter((row) => row.type === "system" && row.metadata?.notice === "instructions").length),
  )

const skillID = "model-independent-proof"
const registerSkill = Skill.Service.use((skills) =>
  skills.transform((editor) =>
    editor.add(
      Skill.Info.make({
        id: Skill.ID.make(skillID),
        name: Skill.Name.make(skillID),
        description: "MODEL-INDEPENDENT SKILL GUIDE.",
        path: AbsolutePath.make("/skills/model-independent-proof/SKILL.md"),
        content: "Shared skill body.",
      }),
    ),
  ),
)
const restrictSelected = Agent.Service.use((agents) =>
  agents.transform((editor) => {
    Agent.profiles(editor, { enabled: true })
    editor.update(Agent.defaultID, (agent) => {
      agent.mode = "primary"
      agent.system = role
      agent.modelPermissions = {
        "anthropic/claude-opus-5-5": [
          { action: tool, resource: "*", effect: "deny" },
          { action: "skill", resource: skillID, effect: "deny" },
        ],
      }
    })
  }),
)

it.live("fallback away from a restricted selected model restores the actual serving model's callables", () =>
  Effect.gen(function* () {
    const current = yield* setup
    const run = yield* Run
    yield* registerSkill
    yield* restrictSelected
    const sessions = yield* Session.Service
    yield* sessions.switchModel({ sessionID: current.root.id, model: a.ref })
    run.refusal = true
    yield* (yield* SessionContentFilter.Service).transform((editor) =>
      editor.configure({
        models: { "anthropic/claude-opus-5-5": "anthropic/fallback" },
        repeat: 1,
      }),
    )
    yield* sessions.prompt({ sessionID: current.root.id, text: "Use the accepted fallback.", resume: false })
    yield* (yield* SessionRunner.Service).drain({ sessionID: current.root.id })
    expect(run.wire.map((body) => body.model)).toEqual([a.ref.id, b.ref.id])
    expect(run.wire.map((body) => body.tools?.some((item) => item.name === tool) ?? false)).toEqual([false, true])
    for (const body of run.wire) {
      expect(JSON.stringify(body)).toContain(guide)
      expect(JSON.stringify(body)).toContain("MODEL-INDEPENDENT SKILL GUIDE.")
      expect((body.system ?? []).map((part) => part.text ?? "").join("\n")).toContain(expected(body.model))
    }
    expect(run.loads.some((load) => load.selected === a.ref.id && load.served === b.ref.id)).toBe(true)
    expect(run.snapshots).toBe(run.selections + run.loads.filter((load) => load.selected !== load.served).length)
    expect(run.servings).toBe(run.loads.length)
  }),
)

it.live(
  "selected A -> B -> A keeps MCP/skill guidance and instruction rows model-independent, with one same-key snapshot",
  () =>
    Effect.gen(function* () {
      const current = yield* setup
      const run = yield* Run
      yield* registerSkill
      yield* restrictSelected
      const sessions = yield* Session.Service
      const runner = yield* SessionRunner.Service
      const counts: number[] = []
      for (const [index, ref] of [a.ref, b.ref, a.ref].entries()) {
        yield* sessions.switchModel({ sessionID: current.root.id, model: ref })
        yield* sessions.prompt({ sessionID: current.root.id, text: `Selection ${index}.`, resume: false })
        yield* runner.drain({ sessionID: current.root.id })
        counts.push(yield* noticeRows(current.root.id))
      }
      expect(run.wire.map((body) => body.model)).toEqual([a.ref.id, b.ref.id, a.ref.id])
      expect(run.wire.map((body) => body.tools?.some((item) => item.name === tool) ?? false)).toEqual([
        false,
        true,
        false,
      ])
      expect(counts).toEqual([counts[0], counts[0], counts[0]])
      for (const body of run.wire) {
        expect(JSON.stringify(body)).toContain(guide)
        expect(JSON.stringify(body)).toContain("MODEL-INDEPENDENT SKILL GUIDE.")
      }
      expect(run.loads.every((load) => load.selected === load.served)).toBe(true)
      // A carries two nonempty rules. Removing refresh's same-key return must now add a snapshot and fail this check.
      expect(run.snapshots).toBe(run.selections)
      expect(run.servings).toBe(run.loads.length)
    }),
)

for (const refusing of [false, true])
  for (const mode of ["boundary", "fallback", "floor"] as const)
    it.live(`final encoded ${refusing ? "refuse" : "allow"} ${mode} request uses actual-model role and callables`, () =>
      Effect.gen(function* () {
        const current = yield* setup
        const run = yield* Run
        run.refusing = refusing
        const agents = yield* Agent.Service
        yield* agents.transform((editor) => {
          Agent.profiles(editor, { enabled: true })
          editor.update(Agent.defaultID, (agent) => {
            agent.mode = "primary"
            agent.system = role
            agent.modelPermissions = { "anthropic/fallback": [{ action: tool, resource: "*", effect: "deny" }] }
          })
        })
        const sessions = yield* Session.Service
        yield* sessions.switchModel({ sessionID: current.root.id, model: a.ref })
        const hooks = yield* PluginHooks.Service
        // A non-builtin hook exercises the refuse copy/barrier. The asserted evidence below is the encoded body,
        // not this event (whose apparent system text is not certification under refuse).
        yield* hooks.register("session", "context", (event) =>
          Effect.sync(() => {
            run.hookText.push(event.system.map((part) => part.text).join("\n"))
            event.system.push(SystemPart.make("HOOK APPEND."))
          }),
        )
        const floor = { preRender: 0, project: 0, floor: 0, prepared: 0 }
        if (mode === "floor") {
          const original = yield* (yield* Bus.Service).publish(SessionEvent.Synthetic, {
            sessionID: current.root.id,
            text: "ORIGINAL FLOOR TARGET",
          })
          yield* (yield* ContextOwners.Service).register("icm", {
            owner: "icm",
            api: 1,
            labels: null,
            owns: (id) => Effect.succeed(id === current.root.id),
            hooks: {
              preRender: () =>
                Effect.sync(() => {
                  floor.preRender++
                }),
              project: () => Effect.sync(() => ({ figure: (++floor.project, 100), overTrigger: true })),
              floor: (facts) =>
                Effect.sync(() => {
                  floor.floor++
                  return {
                    commit: {
                      base: facts.revision,
                      records: [
                        {
                          id: "short",
                          kind: "replace" as const,
                          field: "text" as const,
                          target: { messageID: SessionMessage.ID.fromEvent(original.id) },
                          value: "SHORT FLOOR REPLACEMENT",
                        },
                      ],
                    },
                  }
                }),
              prepared: (facts) =>
                Effect.sync(() => {
                  floor.prepared++
                  expect(facts.floor).toEqual({ mode: "prepare", accepted: "commit" })
                }),
              lifecycle: () => Effect.void,
            },
          })
        }
        if (mode === "fallback") {
          run.refusal = true
          yield* (yield* SessionContentFilter.Service).transform((editor) =>
            editor.configure({ models: { "anthropic/claude-opus-5-5": "anthropic/fallback" }, repeat: 1 }),
          )
        }
        const runner = yield* SessionRunner.Service
        const prompt = (text: string) =>
          sessions
            .prompt({ sessionID: current.root.id, text, resume: false })
            .pipe(Effect.andThen(runner.drain({ sessionID: current.root.id })))
        yield* prompt("First real runner prompt.")
        const notices = yield* noticeRows(current.root.id)
        if (mode !== "floor") yield* prompt("Next real runner prompt.")
        expect(yield* noticeRows(current.root.id)).toBe(notices)
        expect(run.wire.map((body) => body.model)).toEqual(
          mode === "fallback" ? [a.ref.id, b.ref.id, a.ref.id] : mode === "floor" ? [a.ref.id] : [a.ref.id, a.ref.id],
        )
        for (const body of run.wire) {
          const text = (body.system ?? []).map((part) => part.text ?? "").join("\n")
          expect(text).toContain(expected(body.model))
          expect(text).not.toContain(body.model === b.ref.id ? "A ROLE ONLY." : "B ROLE ONLY.")
          expect(text).not.toContain('<acf-model ids="anthropic/')
          expect(text).not.toContain('\\<acf-model ids="literal/example">')
          expect(text.split('<acf-model ids="literal/example">')).toHaveLength(2)
          expect(body.tools?.some((item) => item.name === tool) ?? false).toBe(body.model !== b.ref.id)
          expect(JSON.stringify(body)).toContain(guide)
        }
        expect(run.hookText.length).toBeGreaterThan(0)
        const fallbackLoads = run.loads.filter((load) => load.selected !== load.served).length
        expect(run.snapshots).toBe(run.selections + fallbackLoads)
        expect(run.servings).toBe(run.loads.length)
        if (mode === "floor") {
          expect(floor).toEqual({ preRender: 2, project: 2, floor: 1, prepared: 1 })
          expect(JSON.stringify(run.wire[0])).toContain("SHORT FLOOR REPLACEMENT")
          expect(JSON.stringify(run.wire[0])).not.toContain("ORIGINAL FLOOR TARGET")
        }
      }),
    )
