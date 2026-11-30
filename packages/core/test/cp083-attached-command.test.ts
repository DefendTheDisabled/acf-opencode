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
import { executeTool } from "./lib/tool"
import {
  Controls,
  callTool,
  childOf,
  claims,
  gatedSay,
  interceptJobWrites,
  makeTrace,
  newWorld,
  parentModel,
  quiesce,
  say,
  seedJob,
  until,
  type Responder,
  type WorldType,
} from "./track-e-harness"
import { storedNoticeKey } from "@opencode/plugin/effect/session"

const it = testEffect(Layer.empty)
// CP-ocp-117: attached return is always on; `attach: true` on a command is its only opt-in.
const config = () => ({
  experimental: { subagent_depth: 4 },
  compaction: { auto: false },
})
const command = process.platform === "win32" ? "[Console]::Out.WriteLine('GRANTED')" : "printf 'GRANTED\\n'"
const text = (result: { content?: ReadonlyArray<{ type: string; text?: string }> }) =>
  result.content?.map((part) => part.text ?? "").join("\n") ?? ""
const world = (steps: Record<string, readonly Responder[]> = {}, controls?: Controls) =>
  newWorld({
    trace: makeTrace("cp083"),
    shell: true,
    retry: [],
    controls,
    config: config(),
    rootPrompt: "[[R]] caller",
    steps,
  })

// Instrument an existing instance boundary, with scoped restoration. No module mocks or product test seams.
const replace = <O extends object, K extends keyof O>(object: O, key: K, value: O[K]) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const old = object[key]
      object[key] = value
      return old
    }),
    (old) =>
      Effect.sync(() => {
        object[key] = old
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
// ACF: v2.4.3's shell tool also reads a bounded result itself when a stop reaches the call through its `cancel`
// (upstream's stop path, `result(info, { wait })`); that read is the tool's own, not the result Job observes, so it is
// not gated.
const gateShell = (w: WorldType) =>
  Effect.gen(function* () {
    const local = yield* services(w)
    const original = local.shell.result
    const seen: Parameters<Shell.Interface["result"]>[0][] = []
    yield* replace(local.shell, "result", (info, options) =>
      Effect.gen(function* () {
        if (options?.wait !== undefined) return yield* original(info, options)
        const index = seen.length + 1
        seen.push(info)
        yield* w.controls.signal(`shell:${index}`)
        yield* w.controls.hold(`shell:${index}`)
        return yield* original(info)
      }),
    )
    return { ...local, seen }
  })

// ACF: v2.4.3's shell tool reads the location's permission service when a call runs, not when the plugin loads, so a
// call made directly from the test runs in the location's services, as a runner's call does.
const invoke = (w: WorldType, input: Record<string, unknown>, owner = w.root.id) =>
  executeTool(w.registry, {
    sessionID: owner,
    agent: Agent.ID.make("build"),
    messageID: SessionMessage.ID.create(),
    call: { type: "tool-call", id: SessionMessage.ID.create(), name: "shell", input },
  }).pipe(Effect.provide(w.rt.locations.get(w.location)))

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
  // CP-ocp-117: no switch removes `attach` any more, so the hooks are checked across repeated requests instead of
  // across switch flips: each request offers `attach`, and the registry's shared definition is never changed.
  it.live("T-1 registered hooks offer attach on every request and do not mutate shared properties", () =>
    Effect.gen(function* () {
      const w = yield* world()
      const local = yield* services(w)
      const baseline = (yield* w.registry.snapshot()).definitions.find((tool) => tool.name === "shell")!
      const shared = structuredClone(baseline.inputSchema)
      const snapshot = yield* w.registry.snapshot()
      const model = SessionRunnerModel.resolved(
        LanguageModel.make({ id: "child", provider: "test", route: OpenAIChat.route }),
        {
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          cost: [],
          limit: { context: 200_000, output: 32_000 },
        },
      )
      for (const round of [1, 2]) {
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
          expect(found.inputSchema.properties, `${kind} request, round ${round}`).toHaveProperty("attach")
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
        expect(found.inputSchema.properties).toHaveProperty("attach")
        expect(baseline.inputSchema).toEqual(shared)
      }
    }),
  )

  // CP-ocp-117 retired the switch-off variant: with no switch, `attach: true` is always honoured.
  it.live("T-2/T-3 unmarked native completion and Stop preservation", () =>
    Effect.gen(function* () {
      const w = yield* world({ R: [() => say("NATIVE-WAKE")] })
      yield* gateShell(w)
      const ack = yield* acknowledgements(w)
      const result = yield* invoke(w, { command, background: true })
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
      expect((yield* rows(w, w.root.id)).find((row) => row.id === record.notificationID)?.metadata).not.toHaveProperty(
        SessionNotice.KEY,
      )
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
        // ACF: v2.4.3's shell job cancel stops the command and keeps its record and output (upstream); B removed it. The
        // attached command stops either way; the kept record leaves running once the daemon reports the exit.
        yield* until(
          "attached command stopped",
          () =>
            local.shell
              .get(record.recovery.kind === "shell" ? (record.recovery.shellID as never) : ("" as never))
              .pipe(
                Effect.exit,
                Effect.map((kept) => Exit.isFailure(kept) || kept.value.status !== "running"),
              ),
          3_000,
        )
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
        // ACF: v2.4.3's resolve also takes the request (its kind and agent); passed through unchanged.
        yield* replace(local.model, "resolve", (session, available, request) =>
          resolve(session, available, request).pipe(
            Effect.map((model) => ({ ...model, notices: { requestOnly: policy } })),
          ),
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
  // CP-ocp-117 retired the switch-off variant: with no switch, `attach: true` is always honoured.
  it.live("T-1/T-3 unattached command returns its subagent at turn-end", () =>
    Effect.gen(function* () {
      const w = yield* world({
        C: [
          () => callTool("shell", { command, background: true }),
          () => say("UNATTACHED-ANSWER"),
          () => say("LATE-NATIVE-WAKE"),
        ],
      })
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
      expect(receipt).toContain("This command is not attached")
      yield* w.controls.release("shell:1")
      yield* ack(record.notificationID)
    }),
  )

  // KNOWN GAP (the November 28 lost return; repair "R1" not built). An async helper starts a background command
  // without `attach`, its run ends on an interim line (delivered to the caller as `completed`), and the command's
  // completion later wakes the helper outside any delegated run. The helper's reply to that wake reaches no caller:
  // nothing relays a reply written outside a run. This asserts today's behavior so the gap stays visible; whoever
  // builds R1 turns the final expectation into exactly one later-reply notice tied to the original delegation.
  // An explicit assertion, not `test.failing`: a failing-test marker would also pass on an unrelated harness failure.
  it.live("KNOWN GAP: an async helper's reply to its own unattached command reaches no caller", () =>
    Effect.gen(function* () {
      const w = yield* world({
        C: [
          () => callTool("shell", { command, background: true }),
          () => say("INTERIM-ANSWER"),
          () => say("LATE-FINAL-ANSWER"),
        ],
      })
      yield* gateShell(w)
      const ack = yield* acknowledgements(w)
      const receipt = yield* w.call({ agent: "reviewer", description: "C", prompt: "[[C]] work", async: true }, "late")
      const owner = childOf(receipt)
      // The first answer is the interim line, delivered once as the delegation's completed result.
      yield* ack(token(receipt))
      const first = (yield* rows(w, w.root.id)).filter((row) => row.text.includes("INTERIM-ANSWER"))
      expect(first).toHaveLength(1)
      expect(first[0]?.text).toContain('state="completed"')
      const record = yield* recordOf(w, owner)
      expect(record.recovery).not.toHaveProperty("attach")

      // The command finishes after the run settled; its notice wakes the helper, which replies.
      const late = yield* event(w, "session.step.ended", owner)
      yield* w.controls.release("shell:1")
      yield* ack(record.notificationID)
      yield* Fiber.join(late)
      yield* w.rt.sessions.wait(owner)
      // Positive control: the helper did write its final reply, in its own session.
      const written = (yield* w.rt.store.messages({ sessionID: owner, order: "asc" }))
        .flatMap((row) => (row.type === "assistant" ? row.content : []))
        .some((part) => part.type === "text" && part.text.includes("LATE-FINAL-ANSWER"))
      expect(written).toBe(true)
      // Today: the caller receives nothing after the first answer. R1 changes this to exactly one notice.
      expect((yield* rows(w, w.root.id)).filter((row) => row.text.includes("LATE-FINAL-ANSWER"))).toEqual([])
      expect((yield* rows(w, w.root.id)).filter((row) => row.text.includes("INTERIM-ANSWER"))).toHaveLength(1)
      // Reader control (review S1): a late notice in the caller is visible to the same reader, so the empty result
      // above is not the reader missing it. A future asynchronous relay needs its own end-of-delivery witness here.
      yield* w.rt.sessions.synthetic({
        sessionID: w.root.id,
        text: "control: LATE-FINAL-ANSWER",
        description: "Reader control",
        resume: false,
      })
      expect((yield* rows(w, w.root.id)).filter((row) => row.text.includes("LATE-FINAL-ANSWER"))).toHaveLength(1)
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
        // ACF: v2.4.3's shell result words a timeout as "timed out after" (upstream's ShellResult); B said "exceeded".
        expect(row.text).toContain(kind === "timeout" ? "timed out after" : 'state="error"')
        expect(yield* AttachedReturn.owed(w.rt.jobs, w.rt.database.db, owner)).toEqual([])
        expect((yield* rows(w, w.root.id)).find((row) => row.id === token(result))!.text).toContain("TERMINAL-ANSWER")
      }),
    )

  // ACF: forks (upstream's fork notice, v2.4.3). A fork is a new top-level session with copied rows under new IDs;
  // ACF's debt and finals are read from Job records and the owning session's own rows, so neither the copies nor the
  // fork notice can make a fork owe, hold or receive anything, and the original's helper keeps its debt, its hold and
  // its one final. The caller has a stored turn (a fork needs stored history), forks are stopped through the branch
  // stop, and a caller forked after its final was projected holds a copy of that final, never its delivery.
  it.live("T-9f forks of a holding helper and of its caller owe nothing and receive nothing", () =>
    Effect.gen(function* () {
      const controls = new Controls()
      const w = yield* newWorld({
        trace: makeTrace("cp083-fork"),
        shell: true,
        retry: [],
        controls,
        config: config(),
        rootPrompt: "[[R]] caller",
        wake: true,
        steps: {
          R: [() => say("ROOT-READY"), () => say("ROOT-SAW-FINAL")],
          C: [
            () => callTool("shell", { command, background: true, attach: true }),
            () => gatedSay(controls, "yield", "WAITING-FORK"),
            () => say("FORK-TERMINAL-ANSWER"),
          ],
        },
      })
      yield* until("root's first turn", () =>
        w.rt.store
          .messages({ sessionID: w.root.id, order: "asc" })
          .pipe(Effect.orDie, Effect.map((messages) => messages.some((message) => message.type === "assistant"))),
      )
      yield* w.rt.sessions.wait(w.root.id)
      yield* gateShell(w)
      const ack = yield* acknowledgements(w)
      const result = yield* w.call({ agent: "reviewer", description: "C", prompt: "[[C]] task", async: true }, "fork")
      const owner = childOf(result)
      yield* controls.reached("yield")
      const record = yield* recordOf(w, owner)
      yield* controls.signal("expect-hold")
      yield* controls.release("yield")
      yield* controls.reached("coordinator-held")

      // Fork the holding helper and its caller; give each the fork notice the fork hook admits: a stored notice
      // (admitted as a steer that never counts as input), without a wake.
      const forks = [yield* w.rt.sessions.fork({ sessionID: owner }), yield* w.rt.sessions.fork({ sessionID: w.root.id })]
      const read = { jobs: w.rt.jobs, db: w.rt.database.db, store: w.rt.store }
      for (const fork of forks) {
        expect(fork.parentID).toBeUndefined()
        yield* w.rt.sessions.synthetic({
          sessionID: fork.id,
          id: SessionMessage.ID.make(`msg_fork_notice_${fork.id}`),
          text: "<fork-notice>\nThis conversation is a fork of another conversation.\n</fork-notice>",
          description: "Fork notice",
          resume: false,
          metadata: { [storedNoticeKey]: { producer: "opencode.fork-notice", key: `fork:${fork.id}`, kind: "event" } },
        })
        expect(yield* w.rt.jobs.get(fork.id)).toBeUndefined()
        expect(yield* AttachedReturn.outstanding(w.rt.jobs, w.rt.database.db, fork.id)).toEqual([])
        expect(yield* AttachedReturn.zero(read, fork.id)).toBe(false)
        expect(yield* AttachedReturn.decide(read, fork.id, "input")).toBe("end")
      }
      // Stopping either fork through the branch stop stops nothing of the original's branch: a fork has no children
      // and no jobs.
      for (const fork of forks) yield* w.rt.subagents.stop(fork.id)
      expect((yield* w.rt.jobs.get(owner))?.status).toBe("running")
      // The original helper still owes its attached command, and its record still names it.
      expect((yield* AttachedReturn.owed(w.rt.jobs, w.rt.database.db, owner)).map((row) => row.id)).toEqual([record.id])

      yield* controls.release("shell:1")
      yield* ack(record.notificationID)
      yield* ack(token(result))
      // One final, to the original caller only; neither fork received a notice or the answer.
      const finals = (yield* rows(w, w.root.id)).filter((row) => row.text.includes("FORK-TERMINAL-ANSWER"))
      expect(finals.map((row) => String(row.id))).toEqual([token(result)])
      for (const fork of forks) {
        const copies = yield* rows(w, fork.id)
        expect(copies.filter((row) => row.text.includes("FORK-TERMINAL-ANSWER"))).toEqual([])
        expect(copies.some((row) => String(row.id) === record.notificationID || String(row.id) === token(result))).toBe(
          false,
        )
      }

      // The caller takes its final into a turn; a fork made now copies that final under a new ID, and the copy is not
      // a delivery: only the original holds the admitted notice.
      yield* until("root takes its final", () =>
        w.rt.store
          .messages({ sessionID: w.root.id, order: "asc" })
          .pipe(Effect.orDie, Effect.map((messages) => messages.some((message) => String(message.id) === token(result)))),
      )
      yield* w.rt.sessions.wait(w.root.id)
      const late = yield* w.rt.sessions.fork({ sessionID: w.root.id })
      const copied = (yield* w.rt.store.messages({ sessionID: late.id, order: "asc" })).filter(
        (message) => message.type === "synthetic" && message.text.includes("FORK-TERMINAL-ANSWER"),
      )
      expect(copied).toHaveLength(1)
      expect(String(copied[0]?.id)).not.toBe(token(result))
      expect(yield* AttachedReturn.admitted(w.rt.database.db, late.id, token(result) as SessionMessage.ID)).toBe(false)
      expect(yield* AttachedReturn.admitted(w.rt.database.db, w.root.id, token(result) as SessionMessage.ID)).toBe(true)
      expect(yield* AttachedReturn.outstanding(w.rt.jobs, w.rt.database.db, late.id)).toEqual([])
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

// ACF: review B1. Upstream's job endpoint cancels a job by closing its scope; a subagent's job only awaits the child's
// execution, so that alone would report the helper cancelled while it ran on. SubagentJob.cancel, which the endpoint
// calls, makes it the helper's branch stop. No shell here: the plain tool's `background` launches the helper.
describe("CP-083 Job cancel", () => {
  it.live("T-7j a client Job cancel of a running helper stops its branch and tells its caller once", () =>
    Effect.gen(function* () {
      const controls = new Controls()
      const w = yield* newWorld({
        trace: makeTrace("cp083-job-cancel"),
        retry: [],
        controls,
        config: config(),
        rootPrompt: "[[R]] caller",
        steps: { C: [() => gatedSay(controls, "helper", "NEVER-SENT")] },
      })
      const ack = yield* acknowledgements(w)
      const result = yield* w.call({ agent: "reviewer", description: "C", prompt: "[[C]] task", background: true }, "cancel")
      const owner = childOf(result)
      yield* controls.reached("helper")
      expect((yield* w.rt.jobs.get(owner))?.status).toBe("running")
      expect(yield* w.rt.execution.isActive(owner)).toBe(true)

      yield* w.rt.subagents.cancel(owner)
      yield* ack(token(result))
      // The helper's own execution ended with the stop, not only the job's wait on it.
      expect(yield* w.rt.execution.isActive(owner)).toBe(false)
      expect((yield* w.rt.jobs.get(owner))?.status).not.toBe("running")
      const notices = (yield* rows(w, w.root.id)).filter((row) => String(row.id) === token(result))
      expect(notices).toHaveLength(1)
      expect(notices[0]?.text).toContain('state="cancelled"')
      expect(notices[0]?.text).toContain(`stopped by a stop request to ${owner}`)
      expect((yield* rows(w, w.root.id)).some((row) => row.text.includes("NEVER-SENT"))).toBe(false)
      // A job that is not a subagent's is cancelled as upstream cancels it.
      const other = yield* w.rt.jobs.start({ id: "job_cancel_other", type: "probe", run: Effect.never })
      yield* w.rt.subagents.cancel(other.id)
      expect((yield* w.rt.jobs.get(other.id))?.status).toBe("cancelled")
    }),
  )

  // ACF: review B1. A Job cancel stops the run it looked up. When that run finishes and a successor takes the same
  // helper ID between the lookup and the stop, the cancel does nothing: the successor runs on and answers.
  it.live("T-7k a Job cancel whose run was replaced after its lookup leaves the successor running", () =>
    Effect.gen(function* () {
      const controls = new Controls()
      const w = yield* newWorld({
        trace: makeTrace("cp083-job-cancel-successor"),
        retry: [],
        controls,
        config: config(),
        rootPrompt: "[[R]] caller",
        steps: { C: [() => gatedSay(controls, "first", "FIRST-ANSWER"), () => gatedSay(controls, "second", "SECOND-ANSWER")] },
      })
      const ack = yield* acknowledgements(w)
      const first = yield* w.call({ agent: "reviewer", description: "C", prompt: "[[C]] task", background: true }, "one")
      const owner = childOf(first)
      yield* controls.reached("first")
      const looked = (yield* w.rt.jobs.get(owner))!
      expect(looked.status).toBe("running")

      // The cancel's own lookup sees the first run, then waits while it finishes and a successor starts.
      const get = w.rt.jobs.get
      const armed = { value: true }
      yield* replace(w.rt.jobs, "get", (id) =>
        get(id).pipe(
          Effect.tap(() => {
            if (!armed.value || id !== owner) return Effect.void
            armed.value = false
            return controls.signal("lookup").pipe(Effect.andThen(controls.hold("lookup")))
          }),
        ),
      )
      const cancelling = yield* w.rt.subagents.cancel(owner).pipe(Effect.forkChild({ startImmediately: true }))
      yield* controls.reached("lookup")
      yield* controls.release("first")
      yield* ack(token(first))
      yield* until("first run settled", () => get(owner).pipe(Effect.map((job) => job?.status !== "running")), 3000)
      const second = yield* w.call(
        { agent: "reviewer", description: "C", prompt: "[[C]] again", background: true, sessionID: owner },
        "two",
      )
      yield* controls.reached("second")
      const successor = (yield* get(owner))!
      expect(successor.status).toBe("running")
      expect(successor.generation).not.toBe(looked.generation)

      yield* controls.release("lookup")
      yield* Fiber.join(cancelling)
      expect((yield* get(owner))?.status).toBe("running")
      expect(yield* w.rt.execution.isActive(owner)).toBe(true)

      // The successor answers normally; nothing reports it cancelled.
      yield* controls.release("second")
      yield* ack(token(second))
      const answers = (yield* rows(w, w.root.id)).filter((row) => String(row.id) === token(second))
      expect(answers).toHaveLength(1)
      expect(answers[0]?.text).toContain("SECOND-ANSWER")
      expect(answers[0]?.text).not.toContain('state="cancelled"')
    }),
  )

  // ACF: review B1. The stop's native interrupt is session-wide, so a successor run admitted while a stop of its
  // session is still in progress starts only once that stop has finished: it is not the stopped run, and runs on.
  it.live("T-7l a successor admitted during its session's stop starts after the stop and answers", () =>
    Effect.gen(function* () {
      const controls = new Controls()
      const w = yield* newWorld({
        trace: makeTrace("cp083-stop-successor"),
        retry: [],
        controls,
        config: config(),
        rootPrompt: "[[R]] caller",
        steps: { C: [() => gatedSay(controls, "first", "NEVER-SENT"), () => gatedSay(controls, "second", "SECOND-ANSWER")] },
      })
      const ack = yield* acknowledgements(w)
      const first = yield* w.call({ agent: "reviewer", description: "C", prompt: "[[C]] task", background: true }, "one")
      const owner = childOf(first)
      yield* controls.reached("first")
      // Hold the stop in its branch walk, after its native interrupt of the first run.
      const live = w.rt.jobs.live
      const held = { value: true }
      yield* replace(
        w.rt.jobs,
        "live",
        live.pipe(
          Effect.tap(() => {
            if (!held.value) return Effect.void
            held.value = false
            return controls.signal("census").pipe(Effect.andThen(controls.hold("census")))
          }),
        ),
      )
      const stopping = yield* w.rt.subagents.stop(owner).pipe(Effect.forkChild({ startImmediately: true }))
      yield* controls.reached("census")
      yield* ack(token(first))
      const second = yield* w.call(
        { agent: "reviewer", description: "C", prompt: "[[C]] again", background: true, sessionID: owner },
        "two",
      )
      expect((yield* w.rt.jobs.get(owner))?.status).toBe("running")
      // Admitted, but not started while the stop is in progress.
      yield* Effect.sleep("100 millis")
      expect(yield* w.rt.execution.isActive(owner)).toBe(false)
      yield* controls.release("census")
      yield* Fiber.join(stopping)
      yield* controls.reached("second")
      yield* controls.release("second")
      yield* ack(token(second))
      const answers = (yield* rows(w, w.root.id)).filter((row) => String(row.id) === token(second))
      expect(answers).toHaveLength(1)
      expect(answers[0]?.text).toContain("SECOND-ANSWER")
    }),
  )

  // ACF: review B1 (third review's repro). A further follow-up joins the waiting successor: it wakes nothing, so the
  // successor still starts only once the stop has finished, takes both follow-ups in its run, and answers once.
  it.live("T-7m a follow-up joining a successor during its session's stop starts nothing until the stop ends", () =>
    Effect.gen(function* () {
      const controls = new Controls()
      const w = yield* newWorld({
        trace: makeTrace("cp083-stop-joined"),
        retry: [],
        controls,
        config: config(),
        rootPrompt: "[[R]] caller",
        steps: { C: [() => gatedSay(controls, "first", "NEVER-SENT"), () => gatedSay(controls, "second", "SECOND-ANSWER")] },
      })
      yield* Effect.addFinalizer(() =>
        Effect.forEach(["first", "second", "census"], (id) => controls.release(id), { discard: true }),
      )
      const ack = yield* acknowledgements(w)
      const first = yield* w.call({ agent: "reviewer", description: "C", prompt: "[[C]] task", background: true }, "one")
      const owner = childOf(first)
      yield* controls.reached("first")
      const live = w.rt.jobs.live
      const held = { value: true }
      yield* replace(
        w.rt.jobs,
        "live",
        live.pipe(
          Effect.tap(() => {
            if (!held.value) return Effect.void
            held.value = false
            return controls.signal("census").pipe(Effect.andThen(controls.hold("census")))
          }),
        ),
      )
      const stopping = yield* w.rt.subagents.stop(owner).pipe(Effect.forkChild({ startImmediately: true }))
      yield* controls.reached("census")
      yield* ack(token(first))
      yield* w.rt.execution.awaitIdle(owner)
      const second = yield* w.call(
        { agent: "reviewer", description: "C", prompt: "[[C]] again", background: true, sessionID: owner },
        "two",
      )
      expect(second.metadata?.receipt).toBe("started")
      const third = yield* w.call(
        { agent: "reviewer", description: "C", prompt: "[[C]] and this", background: true, sessionID: owner },
        "three",
      )
      expect(third.metadata?.receipt).toBe("joined-async")
      yield* Effect.sleep("100 millis")
      expect(yield* w.rt.execution.isActive(owner)).toBe(false)
      expect(stopping.pollUnsafe()).toBeUndefined()
      yield* controls.release("census")
      yield* Fiber.join(stopping)
      yield* controls.reached("second")
      // The successor's one request carries both follow-ups.
      const request = w.rt.script.requests.filter((entry) => entry.key === "C").at(-1)?.rendered.join("\n") ?? ""
      expect(request).toContain("again")
      expect(request).toContain("and this")
      yield* controls.release("second")
      yield* ack(token(second))
      const answers = (yield* rows(w, w.root.id)).filter((row) => row.text.includes("SECOND-ANSWER"))
      expect(answers).toHaveLength(1)
    }),
  )

  // ACF: review B1 (third review). A follow-up that arrives while a stop is still ending the run it would join does not
  // join it, since that run's answers would never come: it waits for the stop, then starts the successor, which answers.
  it.live("T-7n a follow-up never joins a run its session's stop is ending; it starts the successor after the stop", () =>
    Effect.gen(function* () {
      const controls = new Controls()
      const w = yield* newWorld({
        trace: makeTrace("cp083-stop-ending"),
        retry: [],
        controls,
        config: config(),
        rootPrompt: "[[R]] caller",
        steps: { C: [() => gatedSay(controls, "first", "NEVER-SENT"), () => gatedSay(controls, "second", "SECOND-ANSWER")] },
      })
      yield* Effect.addFinalizer(() =>
        Effect.forEach(["first", "second", "marked"], (id) => controls.release(id), { discard: true }),
      )
      const ack = yield* acknowledgements(w)
      const first = yield* w.call({ agent: "reviewer", description: "C", prompt: "[[C]] task", background: true }, "one")
      const owner = childOf(first)
      yield* controls.reached("first")
      // Hold the stop at its mark of the first run: the stop is registered and the first run still running.
      const mark = w.rt.jobs.mark
      const held = { value: true }
      yield* replace(w.rt.jobs, "mark", (key, marks) => {
        if (!held.value || marks.cause === undefined) return mark(key, marks)
        held.value = false
        return controls.signal("marked").pipe(Effect.andThen(controls.hold("marked")), Effect.andThen(mark(key, marks)))
      })
      const stopping = yield* w.rt.subagents.stop(owner).pipe(Effect.forkChild({ startImmediately: true }))
      yield* controls.reached("marked")
      expect((yield* w.rt.jobs.get(owner))?.status).toBe("running")
      const call = yield* w
        .call({ agent: "reviewer", description: "C", prompt: "[[C]] again", background: true, sessionID: owner }, "two")
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* Effect.sleep("100 millis")
      // The follow-up waits for the stop rather than joining the run it is ending.
      expect(call.pollUnsafe()).toBeUndefined()
      yield* controls.release("marked")
      yield* Fiber.join(stopping)
      const second = yield* Fiber.join(call)
      expect(second.metadata?.receipt).toBe("started")
      yield* controls.reached("second")
      yield* controls.release("second")
      yield* ack(token(second))
      const answers = (yield* rows(w, w.root.id)).filter((row) => String(row.id) === token(second))
      expect(answers).toHaveLength(1)
      expect(answers[0]?.text).toContain("SECOND-ANSWER")
    }),
  )

  // ACF: review B1 (third review's repro). A cancel whose lookup found no running Job is a no-op, also when the
  // helper starts again before it acts: the new run is neither cancelled nor stopped, and answers.
  it.live("T-7o a Job cancel that found no running Job leaves a run started meanwhile alone", () =>
    Effect.gen(function* () {
      const controls = new Controls()
      const w = yield* newWorld({
        trace: makeTrace("cp083-cancel-absent"),
        retry: [],
        controls,
        config: config(),
        rootPrompt: "[[R]] caller",
        steps: { C: [() => gatedSay(controls, "first", "FIRST-ANSWER"), () => gatedSay(controls, "second", "SECOND-ANSWER")] },
      })
      yield* Effect.addFinalizer(() =>
        Effect.forEach(["first", "second", "lookup"], (id) => controls.release(id), { discard: true }),
      )
      const ack = yield* acknowledgements(w)
      const one = yield* w.call({ agent: "reviewer", description: "C", prompt: "[[C]] first", background: true }, "one")
      const owner = childOf(one)
      yield* controls.reached("first")
      yield* controls.release("first")
      yield* ack(token(one))
      yield* w.rt.execution.awaitIdle(owner)
      const get = w.rt.jobs.get
      const held = { value: true }
      const looked: string[] = []
      yield* replace(w.rt.jobs, "get", (id) =>
        get(id).pipe(
          Effect.tap((info) => {
            if (!held.value || id !== owner) return Effect.void
            held.value = false
            looked.push(info?.status ?? "absent")
            return controls.signal("lookup").pipe(Effect.andThen(controls.hold("lookup")))
          }),
        ),
      )
      const cancelled = yield* w.rt.subagents.cancel(owner).pipe(Effect.forkChild({ startImmediately: true }))
      yield* controls.reached("lookup")
      expect(looked).toEqual(["absent"])
      const two = yield* w.call(
        { agent: "reviewer", description: "C", prompt: "[[C]] second", background: true, sessionID: owner },
        "two",
      )
      expect(two.metadata?.receipt).toBe("started")
      yield* controls.reached("second")
      yield* controls.release("lookup")
      yield* Fiber.join(cancelled)
      expect((yield* get(owner))?.status).toBe("running")
      expect(yield* w.rt.execution.isActive(owner)).toBe(true)
      yield* controls.release("second")
      yield* ack(token(two))
      const answer = (yield* rows(w, w.root.id)).find((row) => String(row.id) === token(two))?.text
      expect(answer).toContain("SECOND-ANSWER")
      expect(answer).not.toContain('state="cancelled"')
    }),
  )
})

// ACF: CP-ocp-065 DD-2 B with upstream #63367 (review B4). A helper was cut by a crash after it answered (C-EARLY) and
// before it read a follow-up already queued for it. The restart sweep recovers its run: the follow-up is read during
// the sweep's recovery, so the earlier answer goes to the caller at once, as an earlier reply. The caller's restart
// accounting comes first, for the earlier answer as for the final one (#63367): with an attempt left, the sweep counts
// it and resumes the caller before the helper starts; with its budget spent, the sweep ends the caller's interrupted
// turn instead, and the helper's answer, arriving after the sweep, starts a fresh turn there (as in B and upstream,
// later completions wake parents normally), never a resumption of the cut one. Either way each answer arrives once, in
// order, the earlier one while the helper is still working.
describe("CP-065 restart: an earlier answer read during the sweep", () => {
  for (const left of [true, false])
    it.live(
      `B4 reaches a caller ${left ? "with one restart attempt left" : "whose restart budget is spent"} once, without a premature wake`,
      () =>
        Effect.gen(function* () {
          const controls = new Controls()
          const w = yield* newWorld({
            trace: makeTrace("cp065-b4"),
            shell: true,
            retry: [],
            controls,
            config: config(),
            rootPrompt: "[[R]] caller",
            steps: {
              C: [() => say("C-EARLY"), () => gatedSay(controls, "c-second", "C-SECOND")],
              R: [() => gatedSay(controls, "r-first", "R-RESUMED")],
            },
          })
          const root = w.root.id
          // Before the crash: the helper's run began at `since`, it answered, and a follow-up was queued but not read.
          const c = yield* w.rt.sessions.create({ parentID: root, title: "C", agent: Agent.ID.make("reviewer") })
          const since = yield* w.rt.store.lastSeq(c.id)
          yield* w.rt.sessions.prompt({ sessionID: c.id, text: "[[C]] task", resume: false })
          yield* w.rt.execution.wake(c.id)
          yield* w.rt.execution.awaitIdle(c.id)
          expect(w.rt.script.count("C")).toBe(1)
          yield* seedJob(w.rt.database, {
            id: c.id,
            notificationID: SessionMessage.ID.create(),
            status: "running",
            recovery: { kind: "subagent", childSessionID: c.id, parentSessionID: root, agent: "reviewer", description: "C", since },
          })
          yield* w.rt.sessions.prompt({ sessionID: c.id, text: "follow-up for C", resume: false })
          yield* w.rt.store.claim(c.id)
          // The caller was running too: it is claimed, with one attempt left (9 of 10) or none (10 of 10).
          yield* w.rt.store.claim(root)
          for (let n = 0; n < (left ? 9 : 10); n++) yield* w.rt.store.countResume(root)

          // The helper's recovered run starts only once its observer, and with it the earlier-answer watcher, exists, so
          // the queued follow-up is read with the watcher in place (else the answer is bundled into the final instead).
          // The sweep is then held open, its last step being that observer, until the test lets it finish: the earlier
          // answer is admitted while the sweep still runs.
          const watched = yield* Deferred.make<void>()
          const finish = yield* Deferred.make<void>()
          const observe = w.rt.subagents.observe
          yield* replace(w.rt.subagents, "observe", (recovery, accepted, options) =>
            recovery.childSessionID === c.id
              ? observe(recovery, accepted, options).pipe(
                  Effect.ensuring(Deferred.succeed(watched, undefined)),
                  Effect.andThen(Deferred.await(finish)),
                )
              : observe(recovery, accepted, options),
          )
          const resume = w.rt.execution.resume
          yield* replace(w.rt.execution, "resume", (id) =>
            id === c.id ? Deferred.await(watched).pipe(Effect.andThen(resume(id))) : resume(id),
          )
          const answers = () =>
            rows(w, root).pipe(Effect.map((list) => list.filter((row) => row.metadata?.["source"] === "subagent")))

          const resumed = "The server restarted while you were working."
          const firstRequest = () => w.rt.script.requests.find((request) => request.key === "R")?.rendered.join("\n") ?? ""

          const sweep = yield* w.rt.restart.resumeSuspendedSessions.pipe(Effect.forkChild({ startImmediately: true }))
          if (left) {
            // The caller runs because the sweep resumed it, with its attempt already counted.
            yield* controls.reached("r-first")
            expect((yield* claims(w.rt))["R"]?.attempts).toBe(10)
            expect(firstRequest()).toContain(resumed)
          }
          // The earlier answer arrives during the sweep, while the helper is still working on the follow-up.
          yield* controls.reached("c-second")
          const early = yield* until("earlier answer admitted", () =>
            answers().pipe(Effect.map((list) => (list.length > 0 ? list : undefined))),
          )
          expect(early).toHaveLength(1)
          expect(early[0]?.text).toContain(SubagentCompletion.EARLY_HEADING)
          expect(early[0]?.text).toContain("C-EARLY")
          expect(early[0]?.metadata?.["reply"]).toEqual(expect.any(String))
          if (!left) {
            // A spent budget: the sweep ended the caller's cut turn, and the earlier answer admitted during the sweep
            // does not wake it.
            yield* Effect.sleep("100 millis")
            expect(w.rt.script.count("R")).toBe(0)
            expect(yield* w.rt.execution.isActive(root)).toBe(false)
          }
          yield* Deferred.succeed(finish, undefined)
          yield* Fiber.join(sweep)
          if (left) yield* controls.release("r-first")
          yield* controls.release("c-second")
          const all = yield* until("final answer admitted", () =>
            answers().pipe(Effect.map((list) => (list.some((row) => row.text.includes("C-SECOND")) ? list : undefined))),
          )
          if (!left) {
            // After the sweep, the final answer wakes it normally (as in B and upstream): a fresh turn that sees both
            // answers, never a resumption of the cut turn (its counter was reset with the release).
            yield* controls.reached("r-first")
            expect(firstRequest()).toContain("C-EARLY")
            expect(firstRequest()).toContain("C-SECOND")
            expect(firstRequest()).not.toContain(resumed)
            expect((yield* claims(w.rt))["R"]?.attempts).toBe(0)
            yield* controls.release("r-first")
          }
          yield* quiesce(w.rt)

          expect(all).toHaveLength(2)
          expect(all[0]?.text).toContain("C-EARLY")
          expect(all[1]?.text).toContain("C-SECOND")
          expect(all[1]?.text).not.toContain("C-EARLY")
          expect(all[1]?.metadata?.["reply"]).toBeUndefined()
          expect(yield* answers()).toHaveLength(2)
          // A spent budget: no turn of the caller ever continued the cut one.
          if (!left)
            expect(w.rt.script.requests.some((request) => request.key === "R" && request.rendered.join("\n").includes(resumed))).toBe(false)
          expect(yield* w.rt.jobs.pendingBackground).toEqual([])
        }),
    )
})