// CP-ocp-083 §9.1: real shell tool, Job, Session and SubagentJob; fake LLM only.
// Author: Associate-GPT 2026-10-26T17:13-05:00.
import { describe, expect } from "bun:test"
import { DateTime, Deferred, Effect, Exit, Fiber, Layer, Stream } from "effect"
import { AIError, InvalidRequestError, LanguageModel, Message } from "@opencode/ai"
import { OpenAIChat } from "@opencode/ai/protocols"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { Job } from "@opencode/core/job"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionContext } from "@opencode/core/session/context"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionNotice } from "@opencode/core/session/notice"
import { AttachedReturn } from "@opencode/core/session/attached-return"
import { SubagentCompletion } from "@opencode/core/session/subagent-completion"
import { Shell } from "@opencode/core/shell"
import { DelegationText } from "@opencode/core/acf/delegation/text"
import { Money } from "@opencode/schema/money"
import { testEffect } from "./lib/effect"
import frozen from "./fixture/cp083-shell-schema.json"
import { executeTool } from "./lib/tool"
import {
  Controls,
  callTool,
  childOf,
  gatedSay,
  interceptJobWrites,
  makeTrace,
  newWorld,
  parentModel,
  say,
  seedJob,
  type Responder,
  type WorldType,
} from "./track-e-harness"

const it = testEffect(Layer.empty)
const config = (on = true) => ({
  experimental: { subagent_depth: 4, subagent_attached_return: on },
  compaction: { auto: false },
})
const command = process.platform === "win32" ? "[Console]::Out.WriteLine('GRANTED')" : "printf 'GRANTED\\n'"
const text = (result: { content?: ReadonlyArray<{ type: string; text?: string }> }) =>
  result.content?.map((part) => part.text ?? "").join("\n") ?? ""
const world = (steps: Record<string, readonly Responder[]> = {}, on = true, controls?: Controls) =>
  newWorld({
    trace: makeTrace("cp083"),
    shell: true,
    retry: [],
    controls,
    config: config(on),
    rootPrompt: "[[R]] caller",
    steps,
  })

// Instrument an existing instance boundary, with scoped restoration. No module mocks or product test seams.
const replace = <O extends object, K extends keyof O>(object: O, key: K, value: O[K]) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const old = object[key]
      Reflect.set(object, key, value)
      return old
    }),
    (old) =>
      Effect.sync(() => {
        Reflect.set(object, key, old)
      }),
  )

const services = (w: WorldType) =>
  Effect.gen(function* () {
    const local = w.rt.locations.get(w.location)
    return yield* Effect.gen(function* () {
      return {
        shell: yield* Shell.Service,
        hooks: yield* PluginHooks.Service,
        config: yield* Config.Service,
        model: yield* SessionRunnerModel.Service,
        requests: (yield* SessionContext.Service).request,
      }
    }).pipe(Effect.provide(local))
  })

// A real command runs, but its result becomes visible to Job only when the test opens the gate.
const gateShell = (w: WorldType) =>
  Effect.gen(function* () {
    const local = yield* services(w)
    const original = local.shell.result
    const seen: Parameters<Shell.Interface["result"]>[0][] = []
    yield* replace(local.shell, "result", (info) =>
      Effect.gen(function* () {
        const index = seen.length + 1
        seen.push(info)
        yield* w.controls.signal(`shell:${index}`)
        yield* w.controls.hold(`shell:${index}`)
        return yield* original(info)
      }),
    )
    return { ...local, seen }
  })

const invoke = (w: WorldType, input: Record<string, unknown>, owner = w.root.id) =>
  executeTool(w.registry, {
    sessionID: owner,
    agent: Agent.ID.make("build"),
    messageID: SessionMessage.ID.create(),
    call: { type: "tool-call", id: SessionMessage.ID.create(), name: "shell", input },
  })

const rows = (w: WorldType, owner: Session.ID) =>
  Effect.gen(function* () {
    const pending = yield* w.rt.sessions.inbox(owner)
    const stored = yield* w.rt.store.messages({ sessionID: owner, order: "asc" })
    return [
      ...stored.flatMap((row) =>
        row.type === "synthetic" ? [{ id: row.id, text: row.text, metadata: row.metadata }] : [],
      ),
      ...pending.flatMap((row) =>
        row.type === "synthetic" ? [{ id: row.id, text: row.payload.text, metadata: row.payload.metadata }] : [],
      ),
    ]
  }).pipe(Effect.orDie)

const acknowledgements = (w: WorldType) =>
  Effect.gen(function* () {
    const done = new Map<string, Deferred.Deferred<void>>()
    const latch = (id: string) => {
      const found = done.get(id)
      if (found) return found
      const created = Deferred.makeUnsafe<void>()
      done.set(id, created)
      return created
    }
    const original = w.rt.jobs.completeBackground
    yield* replace(w.rt.jobs, "completeBackground", (id) =>
      original(id).pipe(Effect.andThen(Deferred.succeed(latch(id), undefined))),
    )
    return (id: string) => Deferred.await(latch(id))
  })

// Event-driven state wait: reads are rearmed by Job's version, never a timer or repeated model call.
const recordOf = (w: WorldType, owner: Session.ID) =>
  Effect.gen(function* () {
    while (true) {
      const version = w.rt.jobs.version()
      const found = (yield* w.rt.jobs.pendingBackground).find(
        (record) => record.recovery.kind === "shell" && record.recovery.sessionID === owner,
      )
      if (found) return found
      yield* w.rt.jobs.changed(version)
    }
  })

const event = (w: WorldType, type: string, owner: Session.ID) =>
  w.rt.bus.subscribe().pipe(
    Stream.filter(
      (event) =>
        event.type === type &&
        typeof event.data === "object" &&
        event.data !== null &&
        "sessionID" in event.data &&
        event.data.sessionID === owner,
    ),
    Stream.take(1),
    Stream.runCollect,
    Effect.forkChild({ startImmediately: true }),
  )

const token = (result: { metadata?: Record<string, unknown> }) => {
  expect(typeof result.metadata?.notificationID).toBe("string")
  return String(result.metadata?.notificationID)
}

describe("CP-083 schema and upstream controls", () => {
  it.live("T-1 registered hooks preserve a frozen base schema and do not mutate shared properties", () =>
    Effect.gen(function* () {
      const w = yield* world()
      const local = yield* services(w)
      const baseline = (yield* w.registry.snapshot()).definitions.find((tool) => tool.name === "shell")!
      // Captured through the real registry at ee0e63d5ea, before the production cherry-pick.
      const state = { on: false }
      const entries = yield* local.config.entries()
      yield* replace(local.config, "entries", () =>
        Effect.succeed(
          entries.map((entry) =>
            entry.type === "document"
              ? {
                  ...entry,
                  info: {
                    ...entry.info,
                    experimental: { ...entry.info.experimental, subagent_attached_return: state.on },
                  },
                }
              : entry,
          ),
        ),
      )
      const snapshot = yield* w.registry.snapshot()
      const model = SessionRunnerModel.resolved(
        LanguageModel.make({ id: "child", provider: "test", route: OpenAIChat.route }),
        {
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          cost: [],
          limit: { context: 200_000, output: 32_000 },
        },
      )
      for (const on of [false, true, false, true]) {
        state.on = on
        for (const kind of ["primary", "compaction", "generate"] as const) {
          expect(yield* local.hooks.has("session", kind === "primary" ? "context" : kind)).toBe(true)
          const prepared = yield* local.requests[kind]({
            session: w.root,
            agent: Agent.ID.make("build"),
            model,
            tools: snapshot,
            system: [],
            messages: [Message.user("schema")],
            notices: { requestOnly: "allow", source: "user" },
          })
          const found = prepared.request.tools.find((tool) => tool.name === "shell")!
          if (!("inputSchema" in found)) return yield* Effect.die("Expected shell function, not namespace")
          const schema = found.inputSchema
          if (!on) expect(schema).toEqual(frozen)
          if (on) expect(schema.properties).toHaveProperty("attach")
        }
        const refuse = yield* local.requests.primary({
          session: w.root,
          agent: Agent.ID.make("build"),
          model,
          tools: snapshot,
          system: [],
          messages: [Message.user("schema")],
          notices: { requestOnly: "refuse", source: "user" },
        })
        const found = refuse.request.tools.find((tool) => tool.name === "shell")!
        if (!("inputSchema" in found)) return yield* Effect.die("Expected shell function, not namespace")
        if (!on) expect(found.inputSchema).toEqual(frozen)
        expect(baseline.inputSchema.properties).toHaveProperty("attach")
      }
    }),
  )

  for (const on of [false, true])
    it.live(`T-2/T-3 unmarked native completion and Stop preservation (switch ${on})`, () =>
      Effect.gen(function* () {
        const w = yield* world({ R: [() => say("NATIVE-WAKE")] }, on)
        yield* gateShell(w)
        const ack = yield* acknowledgements(w)
        const result = yield* invoke(w, { command, background: true, ...(on ? {} : { attach: true }) })
        expect(text(result)).not.toContain("This command is attached")
        expect(text(result)).not.toContain("This command is not attached")
        expect(result.metadata).not.toHaveProperty("attach")
        const record = yield* recordOf(w, w.root.id)
        expect(record.recovery).not.toHaveProperty("attach")
        yield* w.rt.subagents.stop(w.root.id)
        expect((yield* w.rt.jobs.get(record.id))?.status).toBe("running")
        const wake = yield* event(w, "session.execution.started", w.root.id)
        yield* w.controls.release("shell:1")
        yield* ack(record.notificationID)
        yield* Fiber.join(wake)
        expect(
          (yield* rows(w, w.root.id)).find((row) => row.id === record.notificationID)?.metadata,
        ).not.toHaveProperty(SessionNotice.KEY)
      }),
    )
})

describe("CP-083 invocation and answer fidelity", () => {
  for (const async of [false, true])
    it.live(`T-4 attached command returns only the post-notice answer (async=${async})`, () =>
      Effect.gen(function* () {
        const controls = new Controls()
        const w = yield* newWorld({
          trace: makeTrace("cp083-t4"),
          shell: true,
          retry: [],
          controls,
          config: config(),
          rootPrompt: "[[R]] caller",
          steps: {
            C: [
              () => callTool("shell", { command, background: true, attach: true }),
              () => gatedSay(controls, "yield", "YIELD-BEFORE-GRANT"),
              ({ request }) => {
                expect(JSON.stringify(request.messages)).toContain("GRANTED")
                expect(JSON.stringify(request.messages)).not.toContain(DelegationText.STATUS)
                return say("ANSWER-AFTER-GRANT")
              },
            ],
          },
        })
        yield* gateShell(w)
        const ack = yield* acknowledgements(w)
        const launched = yield* w
          .call({ agent: "reviewer", description: "C", prompt: "[[C]] wait", async }, "t4")
          .pipe(Effect.forkChild({ startImmediately: true }))
        yield* controls.reached("shell:1")
        const owner = w.rt.trace.idOf("C") as Session.ID
        const record = yield* recordOf(w, owner)
        expect(record.recovery).toHaveProperty("attach", true)
        if (async) expect((yield* Fiber.join(launched)).metadata?.status).toBe("running")
        yield* controls.reached("yield")
        const closing = yield* w.rt.execution.closing(owner)
        yield* controls.signal("expect-hold")
        yield* controls.release("yield")
        expect(
          yield* Effect.raceFirst(
            controls.reached("coordinator-held").pipe(Effect.as(true)),
            closing.pipe(Effect.as(false)),
          ),
        ).toBe(true)
        const waiting = yield* w.rt.store.messages({ sessionID: owner, order: "asc" })
        const receipt = waiting
          .flatMap((row) => (row.type === "assistant" ? row.content : []))
          .find((part) => part.type === "tool" && part.name === "shell")
        expect(receipt).toMatchObject({
          type: "tool",
          state: { status: "completed", metadata: { attach: true, status: "running" } },
        })
        if (receipt?.type === "tool" && receipt.state.status === "completed")
          expect(JSON.stringify(receipt.state.content)).toContain("This command is attached")
        yield* controls.release("shell:1")
        yield* ack(record.notificationID)
        if (!async) {
          const result = yield* Fiber.join(launched)
          expect(text(result)).toContain("ANSWER-AFTER-GRANT")
          expect(text(result)).not.toContain("YIELD-BEFORE-GRANT")
        }
        if (async) {
          // Await this generation, not a later unrelated wake of the same session.
          const completed = yield* w.rt.jobs.wait({ id: owner })
          expect(completed.info?.output).toContain("ANSWER-AFTER-GRANT")
          expect(completed.info?.output).not.toContain("YIELD-BEFORE-GRANT")
        }
      }),
    )

  it.live("T-4 two attached commands own distinct notice identities; T-13 roots are never held", () =>
    Effect.gen(function* () {
      const w = yield* world({ R: [() => say("ROOT-WOKE-ON-COMMAND")] })
      yield* gateShell(w)
      const ack = yield* acknowledgements(w)
      const first = yield* invoke(w, { command, background: true, attach: true })
      const second = yield* invoke(w, { command, background: true, attach: true })
      expect(token(first)).not.toBe(token(second))
      expect(yield* w.rt.execution.isActive(w.root.id)).toBe(false)
      for (const [index, result] of [first, second].entries()) {
        const started = yield* event(w, "session.execution.started", w.root.id)
        yield* w.controls.release(`shell:${index + 1}`)
        yield* ack(token(result))
        if (index === 0) yield* Fiber.join(started)
      }
      const notice = (yield* rows(w, w.root.id)).filter((row) => row.metadata?.source === "shell")
      expect(new Set(notice.map((row) => row.id)).size).toBe(2)
    }),
  )

  it.live("T-4 out-of-order command notices clear only their own debt, not the other command", () =>
    Effect.gen(function* () {
      const controls = new Controls()
      const w = yield* newWorld({
        trace: makeTrace("cp083-two"),
        shell: true,
        retry: [],
        controls,
        config: config(),
        rootPrompt: "[[R]] caller",
        steps: {
          C: [
            () => callTool("shell", { command, background: true, attach: true }),
            () => callTool("shell", { command, background: true, attach: true }),
            () => gatedSay(controls, "yield", "WAIT-TWO"),
            () => gatedSay(controls, "one-left", "WAIT-ONE"),
            () => say("BOTH-COMPLETE"),
          ],
        },
      })
      yield* gateShell(w)
      const ack = yield* acknowledgements(w)
      const receipt = yield* w.call({ agent: "reviewer", description: "C", prompt: "[[C]] task", async: true }, "two")
      const owner = childOf(receipt)
      yield* controls.reached("yield")
      const records = (yield* w.rt.jobs.pendingBackground).filter((row) => row.recovery.kind === "shell")
      expect(records).toHaveLength(2)
      expect(records[0]!.notificationID).not.toBe(records[1]!.notificationID)
      yield* controls.signal("expect-hold")
      yield* controls.release("yield")
      yield* controls.reached("coordinator-held")
      yield* controls.release("shell:2")
      yield* controls.reached("one-left")
      expect(yield* AttachedReturn.owed(w.rt.jobs, w.rt.database.db, owner)).toHaveLength(1)
      const ended = yield* event(w, "session.step.ended", owner)
      yield* controls.release("one-left")
      yield* Fiber.join(ended)
      yield* controls.release("shell:1")
      yield* ack(token(receipt))
      const body = (yield* rows(w, w.root.id)).find((row) => row.id === token(receipt))!.text
      expect(body).toContain("BOTH-COMPLETE")
      expect(body).not.toContain("WAIT-TWO")
      expect(body).not.toContain("WAIT-ONE")
    }),
  )
})

// Raw transcript fixture constructors use the schema, not a second answer/yield implementation.
const at = DateTime.makeUnsafe(0)
const reply = (body: string) =>
  SessionMessage.Assistant.make({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: Agent.ID.make("reviewer"),
    model: parentModel,
    finish: "stop",
    cost: Money.USD.zero,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: at, completed: at },
    content: [{ type: "text", text: body }],
  })
const launch = (notice: SessionMessage.ID) => ({
  ...reply(""),
  finish: "tool-calls" as const,
  content: [
    SessionMessage.AssistantTool.make({
      type: "tool",
      id: "call",
      name: "shell",
      time: { created: at },
      state: {
        status: "completed",
        input: {},
        content: [{ type: "text", text: "running" }],
        metadata: { status: "running", attach: true, notificationID: notice },
      },
    }),
  ],
})
const notice = (id: SessionMessage.ID) =>
  SessionMessage.Synthetic.make({
    id,
    type: "synthetic",
    text: "<shell>GRANTED</shell>",
    metadata: { source: "shell", attach: true },
    time: { created: at },
  })

describe("CP-083 raw answer classification", () => {
  it.effect("T-5 exact command identity, earlier answer, new-invocation debt and raw post-compaction history", () =>
    Effect.sync(() => {
      const old = SessionMessage.ID.create()
      const current = SessionMessage.ID.create()
      const before = reply("GENUINE-ANSWER-BEFORE-LAUNCH")
      const waiting = reply("YIELD")
      const answer = reply("FINAL")
      const raw = [before, launch(current), notice(old), waiting, notice(current), answer]
      const eligibility = SubagentCompletion.eligibility(raw)
      expect(eligibility.get(before.id)).toBe(true)
      expect(eligibility.get(waiting.id)).toBe(false)
      expect(eligibility.get(answer.id)).toBe(true)
      expect(SubagentCompletion.select(raw).earlier.map((row) => row.id)).toEqual([before.id])
      const debt = [{ notificationID: current }]
      expect(SubagentCompletion.eligibility([waiting, notice(old)], debt).get(waiting.id)).toBe(false)
      expect(SubagentCompletion.eligibility([notice(current), answer], debt).get(answer.id)).toBe(true)
      expect(SubagentCompletion.launchOf(launch(current).content[0]!)).toBeUndefined()
      // The raw store, rather than a compacted provider context with the receipt removed, is the caller's classifier.
      expect(SubagentCompletion.eligibility(raw).get(waiting.id)).not.toBe(
        SubagentCompletion.eligibility([waiting]).get(waiting.id),
      )
    }),
  )
})

const wakes = (w: WorldType) =>
  Effect.gen(function* () {
    const seen: Session.ID[] = []
    const original = w.rt.execution.wake
    yield* replace(w.rt.execution, "wake", (id) =>
      Effect.sync(() => {
        seen.push(id)
      }).pipe(Effect.andThen(original(id))),
    )
    return seen
  })

const blocked = (w: WorldType) =>
  Effect.gen(function* () {
    const original = w.rt.jobs.block
    yield* replace(w.rt.jobs, "block", (input) =>
      Effect.gen(function* () {
        const fiber = yield* original(input).pipe(Effect.forkChild({ startImmediately: true }))
        if (input.id.startsWith("sh_")) yield* w.controls.signal("blocking")
        return yield* Fiber.join(fiber)
      }),
    )
  })

describe("CP-083 Stop", () => {
  for (const target of ["owner", "parent", "root"] as const)
    it.live(`T-7 Stop ${target} cancels and removes attached commands without a successor`, () =>
      Effect.gen(function* () {
        const controls = new Controls()
        const w = yield* newWorld({
          trace: makeTrace("cp083-stop"),
          controls,
          shell: true,
          retry: [],
          config: config(),
          rootPrompt: "[[R]] caller",
          steps: {
            C: [
              () => callTool("shell", { command, background: true, attach: true }),
              () => gatedSay(controls, "held", "WAITING"),
            ],
            R: [() => say("ROOT")],
          },
        })
        const local = yield* gateShell(w)
        const ack = yield* acknowledgements(w)
        const log = yield* wakes(w)
        const receipt =
          target === "root"
            ? yield* invoke(w, { command, background: true, attach: true })
            : yield* w.call({ agent: "reviewer", description: "C", prompt: "[[C]] task", async: true }, "stop")
        const owner = target === "root" ? w.root.id : childOf(receipt)
        const record = yield* recordOf(w, owner)
        if (target !== "root") {
          yield* controls.reached("held")
          const ended = yield* event(w, "session.step.ended", owner)
          yield* controls.release("held")
          yield* Fiber.join(ended)
        }
        log.length = 0
        const stopped = target === "parent" ? w.root.id : owner
        yield* w.rt.subagents.stop(stopped)
        yield* ack(record.notificationID)
        const row = (yield* rows(w, owner)).find((row) => row.id === record.notificationID)!
        expect(row.metadata?.[SessionNotice.KEY]).toMatchObject({ producer: "shell", key: record.notificationID })
        expect(row.metadata?.attach).toBe(true)
        expect(row.text).toContain('state="cancelled"')
        expect(log.filter((id) => id === owner)).toEqual([])
        expect(
          Exit.isFailure(
            yield* local.shell
              .get(record.recovery.kind === "shell" ? (record.recovery.shellID as never) : ("" as never))
              .pipe(Effect.exit),
          ),
        ).toBe(true)
        const summary = (yield* rows(w, stopped)).find((row) => row.metadata?.source === "subagent-stop")!
        expect(summary.text).toContain("process exit is not confirmed here")
        expect(summary.text).toContain(record.id)
        expect(summary.text).toContain(command)
        if (target !== "root") {
          yield* ack(token(receipt))
          const returned = (yield* rows(w, w.root.id)).find((row) => row.id === token(receipt))!.text
          expect(returned).toContain('state="cancelled"')
          expect(returned).toContain("stopped by a stop request")
          expect(returned).not.toContain("WAITING")
        }
      }),
    )

  it.live("T-7 a command finishing inside the walk is passive; a command-free summary is byte-identical", () =>
    Effect.gen(function* () {
      const w = yield* world()
      yield* gateShell(w)
      const ack = yield* acknowledgements(w)
      const receipt = yield* invoke(w, { command, background: true, attach: true })
      const live = w.rt.jobs.live
      yield* replace(
        w.rt.jobs,
        "live",
        live.pipe(
          Effect.tap(() => w.controls.signal("census")),
          Effect.tap(() => w.controls.hold("census")),
        ),
      )
      const stopping = yield* w.rt.subagents.stop(w.root.id).pipe(Effect.forkChild({ startImmediately: true }))
      yield* w.controls.reached("census")
      yield* w.controls.release("shell:1")
      yield* ack(token(receipt))
      yield* w.controls.release("census")
      yield* Fiber.join(stopping)
      expect(
        (yield* rows(w, w.root.id)).find((row) => row.id === token(receipt))?.metadata?.[SessionNotice.KEY],
      ).toMatchObject({ producer: "shell" })
      const c = yield* w.rt.sessions.create({ parentID: w.root.id, title: "C", agent: Agent.ID.make("reviewer") })
      yield* w.rt.jobs.start({
        id: c.id,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: w.root.id,
          childSessionID: c.id,
          agent: "reviewer",
          description: "C",
        },
        run: Effect.never,
      })
      yield* w.rt.subagents.stop(w.root.id)
      const summary = (yield* rows(w, w.root.id)).filter((row) => row.metadata?.source === "subagent-stop").at(-1)!
      expect(summary.text).toBe(
        `Stop request: 1 subagent session(s) under this session were stopped.\n- C (reviewer, sessionID ${c.id}): cancelled\nThe branch stop finished.`,
      )
    }),
  )

  for (const kind of ["attached", "unmarked", "person"] as const)
    it.live(`T-7 TUI resume:true distinguishes ${kind} pending input`, () =>
      Effect.gen(function* () {
        const controls = new Controls()
        const w = yield* newWorld({
          trace: makeTrace("cp083-steer"),
          shell: true,
          retry: [],
          controls,
          config: config(),
          steps: { R: [() => gatedSay(controls, "busy", "old"), () => gatedSay(controls, "successor", "new")] },
          rootPrompt: "[[R]] task",
          wake: true,
        })
        yield* controls.reached("busy")
        if (kind === "person")
          yield* w.rt.sessions.prompt({ sessionID: w.root.id, text: "[[R]] person steer", resume: false })
        if (kind !== "person")
          yield* w.rt.sessions.synthetic({
            sessionID: w.root.id,
            text: "shell result",
            resume: false,
            metadata: { source: "shell", ...(kind === "attached" ? { attach: true } : {}) },
          })
        yield* w.rt.subagents.stop(w.root.id, { resume: true })
        if (kind === "attached") {
          expect(w.rt.script.count("R")).toBe(1)
          expect(yield* w.rt.execution.isActive(w.root.id)).toBe(false)
        }
        if (kind !== "attached") {
          yield* controls.reached("successor")
          expect(w.rt.script.count("R")).toBe(2)
          yield* controls.release("successor")
        }
      }),
    )

  it.live("T-7b old descendants cannot register after the epoch; a genuine successor can", () =>
    Effect.gen(function* () {
      const w = yield* world()
      yield* gateShell(w)
      const c = yield* w.rt.sessions.create({ parentID: w.root.id, title: "C", agent: Agent.ID.make("reviewer") })
      const input = {
        id: c.id,
        type: "subagent",
        recovery: {
          kind: "subagent" as const,
          parentSessionID: w.root.id,
          childSessionID: c.id,
          agent: "reviewer",
          description: "C",
        },
        run: Effect.never,
      }
      yield* w.rt.jobs.start(input)
      const live = w.rt.jobs.live
      const state = { first: true }
      yield* replace(
        w.rt.jobs,
        "live",
        Effect.gen(function* () {
          const snapshot = yield* live
          if (state.first) {
            state.first = false
            yield* w.controls.signal("census")
            yield* w.controls.hold("census")
          }
          return snapshot
        }),
      )
      const stopping = yield* w.rt.subagents.stop(w.root.id).pipe(Effect.forkChild({ startImmediately: true }))
      yield* w.controls.reached("census")
      const refused = yield* invoke(w, { command, background: true, attach: true }, c.id)
      expect(refused.status).toBe("error")
      expect((yield* w.rt.jobs.pendingBackground).filter((record) => record.recovery.kind === "shell")).toEqual([])
      yield* w.rt.jobs.cancel(c.id)
      yield* w.rt.jobs.start(input)
      const successor = yield* invoke(w, { command, background: true, attach: true }, c.id)
      expect(successor.status).toBe("completed")
      expect(successor.metadata?.attach).toBe(true)
      yield* w.controls.release("census")
      yield* Fiber.join(stopping)
      const record = yield* recordOf(w, c.id)
      expect((yield* w.rt.jobs.get(record.id))?.status).toBe("running")
      yield* w.rt.jobs.cancel(record.id)
    }),
  )

  for (const own of [true, false])
    it.live(`T-7c Ctrl+B publication after first census is caught after ${own ? "own" : "descendant"} closure`, () =>
      Effect.gen(function* () {
        const w = yield* world({
          R: [() => callTool("shell", { command, attach: true })],
          C: [() => callTool("shell", { command, attach: true })],
        })
        yield* gateShell(w)
        yield* blocked(w)
        const ack = yield* acknowledgements(w)
        const log = yield* wakes(w)
        // T-7c holds every shell record's write before it commits (an upsert whose `kind` value is "shell").
        const publication = yield* interceptJobWrites(
          w.rt.database,
          (write) => write.sql.startsWith('insert into "job"') && write.params.includes("shell"),
          (statement) =>
            w.controls
              .signal("publication")
              .pipe(Effect.andThen(w.controls.hold("publication")), Effect.andThen(statement)),
        )
        const waiting = w.rt.jobs.wait
        yield* replace(w.rt.jobs, "wait", (input) =>
          waiting(input).pipe(
            Effect.tap(() => (input.id.startsWith("sh_") ? w.controls.hold("observer") : Effect.void)),
          ),
        )
        if (own) yield* w.rt.execution.wake(w.root.id)
        if (!own) yield* w.call({ agent: "reviewer", description: "C", prompt: "[[C]] task", async: true }, "race")
        yield* w.controls.reached("blocking")
        const owner = own ? w.root.id : (w.rt.trace.idOf("C") as Session.ID)
        const promotion = yield* w.rt.jobs
          .backgroundAll({ sessionID: owner })
          .pipe(Effect.forkChild({ startImmediately: true }))
        yield* w.controls.reached("publication")
        const live = w.rt.jobs.live
        yield* replace(w.rt.jobs, "live", live.pipe(Effect.tap(() => w.controls.signal("first-census"))))
        const stopping = yield* w.rt.subagents.stop(w.root.id).pipe(Effect.forkChild({ startImmediately: true }))
        yield* w.controls.reached("first-census")
        yield* w.controls.release("publication")
        const promoted = yield* Fiber.join(promotion)
        expect(promoted).toHaveLength(1)
        // The held write was this command's own publication.
        expect(publication.seen[0]?.params).toContain(promoted[0]!.notificationID)
        yield* Fiber.join(stopping)
        log.length = 0
        yield* w.controls.release("observer")
        yield* ack(promoted[0]!.notificationID!)
        const result = (yield* rows(w, owner)).find((row) => row.id === promoted[0]!.notificationID)!
        expect(result.metadata?.[SessionNotice.KEY]).toMatchObject({ producer: "shell" })
        expect(log.filter((id) => id === owner)).toEqual([])
      }),
    )
})

describe("CP-083 observer handoff", () => {
  it.live("T-8b a job settled before explicit background publication still delivers exactly once", () =>
    Effect.gen(function* () {
      const w = yield* world()
      const ack = yield* acknowledgements(w)
      const original = w.rt.jobs.background
      yield* replace(w.rt.jobs, "background", (id, options) =>
        w.rt.jobs.wait({ id }).pipe(Effect.andThen(original(id, options))),
      )
      const result = yield* invoke(w, { command, background: true, attach: true })
      yield* ack(token(result))
      const delivered = (yield* rows(w, w.root.id)).filter((row) => row.id === token(result))
      expect(delivered).toHaveLength(1)
      expect(delivered[0]!.text).toContain("GRANTED")
    }),
  )

  for (const promote of [false, true])
    it.live(`T-8c ${promote ? "Ctrl+B/finished race" : "ordinary foreground"} has one inline delivery owner`, () =>
      Effect.gen(function* () {
        const w = yield* world()
        yield* gateShell(w)
        const ack = yield* acknowledgements(w)
        const original = w.rt.jobs.block
        const state: { notification?: string } = {}
        yield* replace(w.rt.jobs, "block", (input) =>
          Effect.gen(function* () {
            const native = yield* original(input).pipe(Effect.forkChild({ startImmediately: true }))
            if (promote) {
              const moved = yield* w.rt.jobs.backgroundAll({ sessionID: input.sessionID })
              expect(moved).toHaveLength(1)
              state.notification = moved[0]!.notificationID
            }
            yield* w.controls.release("shell:1")
            const finished = yield* w.rt.jobs.wait({ id: input.id })
            yield* Fiber.join(native)
            if (!finished.info) return yield* Effect.die("Job disappeared")
            // Force the real native block race's finished-Info-with-notification-ID branch.
            return { type: "finished" as const, info: finished.info }
          }),
        )
        const result = yield* invoke(w, { command, attach: true })
        expect(text(result)).toContain("GRANTED")
        expect(result.metadata?.status).not.toBe("running")
        if (state.notification) yield* ack(state.notification)
        expect((yield* rows(w, w.root.id)).filter((row) => row.metadata?.source === "shell")).toEqual([])
        expect(yield* AttachedReturn.owed(w.rt.jobs, w.rt.database.db, w.root.id)).toEqual([])
      }),
    )

  it.live("T-8d interruption after observer fork raises its handoff and the observer exits debt-free", () =>
    Effect.gen(function* () {
      const w = yield* world()
      const state: { handoff?: Deferred.Deferred<boolean>; id?: string } = {}
      const original = w.rt.subagents.command
      yield* replace(w.rt.subagents, "command", (input) =>
        original(input).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              state.handoff = input.handoff
              state.id = input.id
            }),
          ),
          Effect.tap(() => w.controls.signal("registered")),
          Effect.tap(() => w.controls.hold("registration")),
        ),
      )
      const get = w.rt.jobs.get
      yield* replace(w.rt.jobs, "get", (id) =>
        get(id).pipe(Effect.tap(() => (id === state.id ? w.controls.signal("observer-ended") : Effect.void))),
      )
      const call = yield* invoke(w, {
        command: process.platform === "win32" ? "Start-Sleep -Seconds 600" : "sleep 600",
        background: true,
        attach: true,
      }).pipe(Effect.forkChild({ startImmediately: true }))
      yield* w.controls.reached("registered")
      yield* Fiber.interrupt(call)
      expect(state.handoff).toBeDefined()
      expect(yield* Deferred.await(state.handoff!)).toBe(false)
      expect((yield* get(state.id!))?.status).toBe("cancelled")
      yield* w.controls.reached("observer-ended")
      expect(yield* w.rt.jobs.pendingBackground).toEqual([])
    }),
  )

  for (const attach of [false, true])
    it.live(`T-8 Ctrl+B keeps the foreground command's attach=${attach} choice`, () =>
      Effect.gen(function* () {
        const controls = new Controls()
        const w = yield* world(
          {
            C: [
              () => callTool("shell", { command, attach }),
              () => gatedSay(controls, "receipt", "WAITING"),
              () => say("AFTER-RESULT"),
            ],
          },
          true,
          controls,
        )
        yield* gateShell(w)
        yield* blocked(w)
        const ack = yield* acknowledgements(w)
        const call = yield* w
          .call({ agent: "reviewer", description: "C", prompt: "[[C]] task" }, "ctrlb")
          .pipe(Effect.forkChild({ startImmediately: true }))
        yield* w.controls.reached("blocking")
        const owner = w.rt.trace.idOf("C") as Session.ID
        const moved = yield* w.rt.jobs.backgroundAll({ sessionID: owner })
        expect(moved).toHaveLength(1)
        yield* controls.reached("receipt")
        const part = (yield* w.rt.store.messages({ sessionID: owner, order: "asc" }))
          .flatMap((row) => (row.type === "assistant" ? row.content : []))
          .find((part) => part.type === "tool" && part.name === "shell")
        expect(part).toMatchObject({ type: "tool", state: { status: "completed", metadata: { status: "running" } } })
        if (part?.type === "tool" && part.state.status === "completed") {
          if (attach) {
            expect(part.state.metadata).toMatchObject({ attach: true, notificationID: moved[0]!.notificationID })
            expect(text(part.state)).toContain("This command is attached")
          }
          if (!attach) {
            expect(part.state.metadata).not.toHaveProperty("attach")
            expect(part.state.metadata).not.toHaveProperty("notificationID")
            expect(text(part.state)).not.toContain("This command is attached")
          }
        }
        yield* controls.release("receipt")
        if (!attach) expect(text(yield* Fiber.join(call))).toContain("WAITING")
        yield* w.controls.release("shell:1")
        yield* ack(moved[0]!.notificationID!)
        if (attach) expect(text(yield* Fiber.join(call))).toContain("AFTER-RESULT")
      }),
    )

  it.live("T-8 interruption just after Ctrl+B still delivers and acknowledges its cancellation", () =>
    Effect.gen(function* () {
      const w = yield* world()
      yield* gateShell(w)
      yield* blocked(w)
      const ack = yield* acknowledgements(w)
      const original = w.rt.jobs.block
      yield* replace(w.rt.jobs, "block", (input) =>
        original(input).pipe(Effect.tap(() => w.controls.hold("block-return"))),
      )
      const call = yield* invoke(w, { command, attach: true }).pipe(Effect.forkChild({ startImmediately: true }))
      yield* w.controls.reached("blocking")
      const moved = yield* w.rt.jobs.backgroundAll({ sessionID: w.root.id })
      yield* Fiber.interrupt(call)
      yield* ack(moved[0]!.notificationID!)
      expect((yield* rows(w, w.root.id)).filter((row) => row.id === moved[0]!.notificationID)).toHaveLength(1)
    }),
  )
})

const saved = (w: WorldType, owner: Session.ID, extra: Partial<Job.Background> = {}, attach = true) =>
  Effect.gen(function* () {
    const id = SessionMessage.ID.create()
    const record: Job.Background = {
      id: `sh_${id.slice(-12)}`,
      notificationID: id,
      status: "running",
      recovery: {
        kind: "shell",
        sessionID: owner,
        shellID: "sh_recovered",
        command: "DO-NOT-RERUN",
        ...(attach ? { attach: true } : {}),
      },
      ...extra,
    }
    return yield* seedJob(w.rt.database, record)
  })

describe("CP-083 raw-history consumers", () => {
  for (const compact of [false, true])
    it.live(`T-5 follow-up cannot leak an early or bundled yield (compacted=${compact})`, () =>
      Effect.gen(function* () {
        const controls = new Controls()
        const w = yield* newWorld({
          trace: makeTrace("cp083-follow"),
          shell: true,
          retry: [],
          controls,
          config: config(),
          rootPrompt: "[[R]] caller",
          steps: {
            C: [
              () => callTool("shell", { command, background: true, attach: true }),
              () => gatedSay(controls, "yield", "YIELD-MUST-NOT-RETURN"),
              () => gatedSay(controls, "follow", "SECOND-YIELD"),
              () => say("ONLY-AFTER-RESULT"),
            ],
          },
        })
        yield* gateShell(w)
        const ack = yield* acknowledgements(w)
        const receipt = yield* w.call(
          { agent: "reviewer", description: "C", prompt: "[[C]] task", async: true },
          "follow-first",
        )
        const owner = childOf(receipt)
        yield* controls.reached("yield")
        const first = yield* event(w, "session.step.ended", owner)
        yield* controls.release("yield")
        yield* Fiber.join(first)
        if (compact) {
          yield* w.rt.bus.publish(SessionEvent.Compaction.Started, { sessionID: owner, reason: "manual" })
          yield* w.rt.bus.publish(SessionEvent.Compaction.Ended, {
            sessionID: owner,
            reason: "manual",
            text: "[[C]] Summary without the command receipt",
          })
        }
        yield* w.call(
          { agent: "reviewer", description: "C", sessionID: owner, prompt: "[[C]] follow up", async: true },
          "follow-second",
        )
        yield* controls.reached("follow")
        const second = yield* event(w, "session.step.ended", owner)
        yield* controls.release("follow")
        yield* Fiber.join(second)
        const pending = yield* recordOf(w, owner)
        expect((yield* rows(w, w.root.id)).filter((row) => row.metadata?.reply !== undefined)).toEqual([])
        yield* controls.release("shell:1")
        yield* ack(pending.notificationID)
        yield* ack(token(receipt))
        const returned = (yield* rows(w, w.root.id)).filter((row) => row.metadata?.source === "subagent")
        expect(returned).toHaveLength(1)
        expect(returned[0]!.text).toContain("ONLY-AFTER-RESULT")
        expect(returned[0]!.text).not.toContain("YIELD-MUST-NOT-RETURN")
        expect(returned[0]!.text).not.toContain("SECOND-YIELD")
      }),
    )

  it.live("T-5 non-interrupt failure while a command is owed labels waiting text as partial, not an answer", () =>
    Effect.gen(function* () {
      const controls = new Controls()
      const w = yield* newWorld({
        trace: makeTrace("cp083-failure"),
        shell: true,
        retry: [],
        controls,
        config: config(),
        rootPrompt: "[[R]] caller",
        steps: {
          C: [
            () => callTool("shell", { command, background: true, attach: true }),
            () => gatedSay(controls, "yield", "WAITING-PARTIAL"),
            () =>
              Stream.fail(new AIError({ reason: new InvalidRequestError({ message: "CONTROLLED-DRAIN-FAILURE" }) })),
            () => gatedSay(controls, "new-debt", "NEW-RUN-YIELD"),
            () => say("NEW-RUN-AFTER-RESULT"),
          ],
        },
      })
      yield* gateShell(w)
      const receipt = yield* w.call(
        { agent: "reviewer", description: "C", prompt: "[[C]] task", async: true },
        "failure",
      )
      const owner = childOf(receipt)
      const ack = yield* acknowledgements(w)
      yield* controls.reached("yield")
      const ended = yield* event(w, "session.step.ended", owner)
      yield* controls.signal("expect-hold")
      yield* controls.release("yield")
      yield* Fiber.join(ended)
      yield* controls.reached("coordinator-held")
      yield* w.call(
        { agent: "reviewer", description: "C", sessionID: owner, prompt: "[[C]] follow", async: true },
        "fail-follow",
      )
      yield* ack(token(receipt))
      const body = (yield* rows(w, w.root.id)).find((row) => row.id === token(receipt))!.text
      expect(body).toContain("CONTROLLED-DRAIN-FAILURE")
      expect(body).toContain(SubagentCompletion.EARLIER_WORK)
      expect(body).toContain("WAITING-PARTIAL")
      expect(body).not.toContain(SubagentCompletion.EARLIER_HEADING)
      const continued = yield* w
        .call({ agent: "reviewer", description: "C", sessionID: owner, prompt: "[[C]] new invocation" }, "debt")
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* controls.reached("new-debt")
      const newend = yield* event(w, "session.step.ended", owner)
      yield* controls.release("new-debt")
      yield* Fiber.join(newend)
      yield* controls.release("shell:1")
      const outcome = text(yield* Fiber.join(continued))
      expect(outcome).toContain("NEW-RUN-AFTER-RESULT")
      expect(outcome).not.toContain("NEW-RUN-YIELD")
    }),
  )

  for (const policy of ["allow", "refuse"] as const)
    it.live(`T-6 mixed results emit zero only on the final command result (${policy})`, () =>
      Effect.gen(function* () {
        const controls = new Controls()
        const has = (request: Parameters<Responder>[0]["request"]) =>
          JSON.stringify(request.messages).includes(DelegationText.STATUS)
        const w = yield* newWorld({
          trace: makeTrace("cp083-status"),
          shell: true,
          retry: [],
          controls,
          config: config(),
          rootPrompt: "[[R]] caller",
          steps: {
            C: [
              () => callTool("subagent", { agent: "reviewer", description: "G", prompt: "[[G]] task", async: true }),
              () => callTool("shell", { command, background: true, attach: true }),
              () => gatedSay(controls, "yield", "WAITING-FOR-BOTH"),
              ({ request }) => {
                expect(has(request)).toBe(false)
                return gatedSay(controls, "after-child", "STILL-WAITING-COMMAND")
              },
              ({ request }) => {
                expect(has(request)).toBe(true)
                return say("ALL-RESULTS-HERE")
              },
            ],
            G: [() => gatedSay(controls, "grandchild", "G-RESULT")],
          },
        })
        const local = yield* services(w)
        const resolve = local.model.resolve
        yield* replace(local.model, "resolve", (session, available) =>
          resolve(session, available).pipe(Effect.map((model) => ({ ...model, notices: { requestOnly: policy } }))),
        )
        yield* gateShell(w)
        const ack = yield* acknowledgements(w)
        const receipt = yield* w.call(
          { agent: "reviewer", description: "C", prompt: "[[C]] task", async: true },
          "status",
        )
        const owner = childOf(receipt)
        yield* controls.reached("yield")
        const initial = yield* event(w, "session.step.ended", owner)
        yield* controls.release("yield")
        yield* Fiber.join(initial)
        yield* controls.release("grandchild")
        yield* controls.reached("after-child")
        const after = yield* event(w, "session.step.ended", owner)
        yield* controls.release("after-child")
        yield* Fiber.join(after)
        yield* controls.release("shell:1")
        yield* ack(token(receipt))
        const stored = (yield* rows(w, owner)).filter((row) => row.text === DelegationText.STATUS)
        expect(stored).toHaveLength(policy === "refuse" ? 1 : 0)
      }),
    )

  it.live("T-6 exhausted commands suppress zero and command-only runs never trigger the subagent line", () =>
    Effect.gen(function* () {
      const w = yield* world()
      const c = yield* w.rt.sessions.create({ parentID: w.root.id, title: "C", agent: Agent.ID.make("reviewer") })
      yield* w.rt.jobs.start({
        id: c.id,
        type: "subagent",
        recovery: {
          kind: "subagent",
          childSessionID: c.id,
          parentSessionID: w.root.id,
          description: "C",
          agent: "reviewer",
        },
        run: Effect.never,
      })
      yield* w.rt.bus.publish(SessionEvent.Synthetic, {
        sessionID: c.id,
        text: "command result",
        metadata: { source: "shell", attach: true },
      })
      expect(yield* w.rt.subagents.zero(c.id)).toBe(false)
      yield* w.rt.bus.publish(SessionEvent.Synthetic, {
        sessionID: c.id,
        text: "child result",
        metadata: { source: "subagent", childID: "ses_grandchild" },
      })
      expect(yield* w.rt.subagents.zero(c.id)).toBe(true)
      yield* saved(w, c.id, { status: "completed", evidence: true, exhausted: true })
      expect(yield* w.rt.subagents.zero(c.id)).toBe(false)
    }),
  )
})

describe("CP-083 recovery, termination and exhaustion", () => {
  for (const on of [false, true])
    it.live(`T-1/T-3 unattached command returns its subagent at turn-end (switch=${on})`, () =>
      Effect.gen(function* () {
        const w = yield* world(
          {
            C: [
              () => callTool("shell", { command, background: true, ...(on ? {} : { attach: true }) }),
              () => say("UNATTACHED-ANSWER"),
              () => say("LATE-NATIVE-WAKE"),
            ],
          },
          on,
        )
        yield* gateShell(w)
        const ack = yield* acknowledgements(w)
        const result = yield* w.call({ agent: "reviewer", description: "C", prompt: "[[C]] work" }, "default")
        expect(text(result)).toContain("UNATTACHED-ANSWER")
        const record = yield* recordOf(w, childOf(result))
        expect(record.recovery).not.toHaveProperty("attach")
        const part = (yield* w.rt.store.messages({ sessionID: childOf(result), order: "asc" }))
          .flatMap((row) => (row.type === "assistant" ? row.content : []))
          .find((part) => part.type === "tool" && part.name === "shell")
        const receipt = part?.type === "tool" && part.state.status === "completed" ? text(part.state) : ""
        expect(receipt).toContain("You will be notified automatically")
        expect(receipt.includes("This command is not attached")).toBe(on)
        yield* w.controls.release("shell:1")
        yield* ack(record.notificationID)
      }),
    )
  for (const kind of ["timeout", "remove"] as const)
    it.live(`T-9 ${kind} settles attached debt and admits the terminal notice`, () =>
      Effect.gen(function* () {
        const controls = new Controls()
        const input = {
          command:
            kind === "timeout" ? (process.platform === "win32" ? "Start-Sleep -Seconds 60" : "sleep 60") : command,
          background: true,
          attach: true,
          ...(kind === "timeout" ? { timeout: 1 } : {}),
        }
        const w = yield* newWorld({
          trace: makeTrace("cp083-terminal"),
          shell: true,
          retry: [],
          controls,
          config: config(),
          rootPrompt: "[[R]] caller",
          steps: {
            C: [
              () => callTool("shell", input),
              () => gatedSay(controls, "yield", "WAITING-TERMINAL"),
              () => say("TERMINAL-ANSWER"),
            ],
          },
        })
        const local = yield* gateShell(w)
        const ack = yield* acknowledgements(w)
        const result = yield* w.call(
          { agent: "reviewer", description: "C", prompt: "[[C]] task", async: true },
          "terminal",
        )
        const owner = childOf(result)
        yield* controls.reached("yield")
        const record = yield* recordOf(w, owner)
        yield* controls.signal("expect-hold")
        yield* controls.release("yield")
        yield* controls.reached("coordinator-held")
        if (kind === "remove") {
          yield* local.shell.remove(record.id as never)
        }
        yield* controls.release("shell:1")
        yield* ack(record.notificationID)
        yield* ack(token(result))
        const row = (yield* rows(w, owner)).find((row) => row.id === record.notificationID)!
        expect(row.text).toContain(kind === "timeout" ? "exceeded timeout" : 'state="error"')
        expect(yield* AttachedReturn.owed(w.rt.jobs, w.rt.database.db, owner)).toEqual([])
        expect((yield* rows(w, w.root.id)).find((row) => row.id === token(result))!.text).toContain("TERMINAL-ANSWER")
      }),
    )

  for (const kind of ["ordinary", "stored", "fresh", "unmarked"] as const)
    it.live(`T-10 restart preserves first admission (${kind}) and continues later work`, () =>
      Effect.gen(function* () {
        const controls = new Controls()
        const w = yield* newWorld({
          trace: makeTrace("cp083-restart"),
          shell: true,
          retry: [],
          controls,
          config: config(),
          rootPrompt: "[[R]] resume",
          steps: { R: [() => gatedSay(controls, "recovered", "RESUMED")] },
        })
        const record = yield* saved(w, w.root.id, { evidence: true }, kind !== "unmarked")
        if (kind === "ordinary" || kind === "stored")
          yield* w.rt.sessions.synthetic({
            id: record.notificationID,
            sessionID: w.root.id,
            text: "FIRST-ADMISSION-UNCHANGED",
            resume: false,
            metadata: {
              source: "shell",
              attach: true,
              ...(kind === "stored" ? { [SessionNotice.KEY]: { producer: "shell", key: record.notificationID } } : {}),
            },
          })
        yield* w.rt.store.claim(w.root.id)
        const local = yield* services(w)
        const original = local.shell.create
        const calls: unknown[] = []
        yield* replace(local.shell, "create", (input, before) =>
          Effect.sync(() => {
            calls.push(input)
          }).pipe(Effect.andThen(original(input, before))),
        )
        yield* w.rt.restart.resumeSuspendedSessions
        yield* controls.reached("recovered")
        const retained = (yield* rows(w, w.root.id)).filter((row) => row.id === record.notificationID)
        expect(retained).toHaveLength(1)
        const row = retained[0]!
        if (kind === "ordinary" || kind === "stored") expect(row.text).toBe("FIRST-ADMISSION-UNCHANGED")
        if (kind === "ordinary" || kind === "unmarked") expect(row.metadata).not.toHaveProperty(SessionNotice.KEY)
        if (kind === "stored" || kind === "fresh")
          expect(row.metadata?.[SessionNotice.KEY]).toMatchObject({ producer: "shell", key: record.notificationID })
        expect(calls).toEqual([])
        expect(yield* w.rt.jobs.pendingBackground).toEqual([])
        yield* controls.release("recovered")
      }),
    )

  for (const async of [false, true])
    it.live(`T-10 ${async ? "async" : "foreground"} owner restart obeys admission-before-request and no rerun`, () =>
      Effect.gen(function* () {
        const controls = new Controls()
        const w = yield* newWorld({
          trace: makeTrace("cp083-owner-restart"),
          shell: true,
          retry: [],
          controls,
          config: config(),
          rootPrompt: "[[R]] caller",
          steps: {
            C: [
              ({ request }) => {
                expect(JSON.stringify(request.messages)).toContain("Command cancelled because the server restarted")
                return gatedSay(controls, "resumed-child", "RECOVERED-ANSWER")
              },
            ],
          },
        })
        const c = yield* w.rt.sessions.create({ parentID: w.root.id, title: "C", agent: Agent.ID.make("reviewer") })
        yield* w.rt.sessions.prompt({ sessionID: c.id, text: "[[C]] task", resume: false })
        yield* w.rt.store.claim(c.id)
        const shell = yield* saved(w, c.id)
        if (async) {
          const id = SessionMessage.ID.create()
          yield* seedJob(w.rt.database, {
            id: c.id,
            notificationID: id,
            status: "running",
            recovery: {
              kind: "subagent",
              childSessionID: c.id,
              parentSessionID: w.root.id,
              agent: "reviewer",
              description: "C",
            },
          })
        }
        yield* w.rt.restart.resumeSuspendedSessions
        expect((yield* rows(w, c.id)).find((row) => row.id === shell.notificationID)?.text).toContain(
          "Command cancelled because the server restarted",
        )
        if (!async) {
          expect(w.rt.script.count("C")).toBe(0)
          yield* w.rt.execution.wake(c.id)
        }
        yield* controls.reached("resumed-child")
        expect(yield* AttachedReturn.owed(w.rt.jobs, w.rt.database.db, c.id)).toEqual([])
        yield* controls.release("resumed-child")
      }),
    )

  it.live("T-11 admission exhaustion releases the hold, discloses the missing result and labels the yield", () =>
    Effect.gen(function* () {
      const controls = new Controls()
      const w = yield* newWorld({
        trace: makeTrace("cp083-exhausted"),
        shell: true,
        retry: [],
        controls,
        config: config(),
        rootPrompt: "[[R]] caller",
        steps: {
          C: [
            () => callTool("shell", { command, background: true, attach: true }),
            () => gatedSay(controls, "yield", "PRE-RESULT-YIELD"),
          ],
        },
      })
      yield* gateShell(w)
      const synthetic = w.rt.sessions.synthetic
      yield* replace(w.rt.sessions, "synthetic", (input) =>
        input.metadata?.source === "shell" ? Effect.die("CONTROLLED-ADMISSION-FAILURE") : synthetic(input),
      )
      const call = yield* w
        .call({ agent: "reviewer", description: "C", prompt: "[[C]] wait" }, "exhaustion")
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* controls.reached("yield")
      const owner = w.rt.trace.idOf("C") as Session.ID
      const ended = yield* event(w, "session.step.ended", owner)
      yield* controls.release("yield")
      yield* Fiber.join(ended)
      yield* controls.release("shell:1")
      const completed = text(yield* Fiber.join(call))
      expect(completed).toContain("Incomplete: the result of attached command")
      expect(completed).toContain(SubagentCompletion.LAST_REPLY)
      expect(completed).toContain("PRE-RESULT-YIELD")
      const failed = yield* w.rt.subagents.exhausted(
        { kind: "subagent", childSessionID: owner, parentSessionID: w.root.id, agent: "reviewer", description: "C" },
        "CONTROLLED-FAILURE",
      )
      expect(failed).toContain("Incomplete: the result of attached command")
      expect(failed).toContain(SubagentCompletion.LAST_REPLY)
      expect(failed).toContain(SubagentCompletion.EARLIER_WORK)
      expect(failed).toContain("PRE-RESULT-YIELD")
      expect(yield* w.rt.subagents.zero(owner)).toBe(false)
    }),
  )

  it.live("T-12 a legacy shell record decodes unchanged and never counts as owed", () =>
    Effect.gen(function* () {
      const w = yield* world()
      const legacy = yield* saved(w, w.root.id, {}, false)
      expect(yield* w.rt.jobs.pendingBackground).toEqual([legacy])
      expect(yield* AttachedReturn.outstanding(w.rt.jobs, w.rt.database.db, w.root.id)).toEqual([])
    }),
  )
})
