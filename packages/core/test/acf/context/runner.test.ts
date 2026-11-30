import { expect, spyOn } from "bun:test"
import { Message, type LLMRequest } from "@opencode/ai/effect"
import { HOOK_BUDGETS } from "@opencode/plugin/effect/acf-context"
import type { SessionContext as HookContext } from "@opencode/plugin/effect/session"
import type {
  FloorInput,
  PreRenderFacts,
  PreparedInput,
  ProjectInput,
  OwnerHooks,
  LabelTemplate,
  CommitResult,
  FloorBatch,
  OwnsFacts,
  Projection,
  RegisterInput,
} from "@opencode/plugin/effect/acf-context"
import type { Instance } from "@opencode/core/instance/service"
import { Bus } from "@opencode/core/bus"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextFigure } from "@opencode/core/acf/context/figure"
import { ContextHooks } from "@opencode/core/acf/context/hooks"
import { ContextMeter } from "@opencode/core/acf/context/meter"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextOwnership } from "@opencode/core/acf/context/ownership"
import { ContextPrepare } from "@opencode/core/acf/context/prepare"
import { ContextHandover } from "@opencode/core/acf/context/handover"
import { ContextRelease } from "@opencode/core/acf/context/release"
import { ContextView } from "@opencode/core/acf/context/view"
import { ContextReadings } from "@opencode/core/acf/context/readings"
import { ContextStore } from "@opencode/core/acf/context/store"
import { Session } from "@opencode/core/session"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionContext } from "@opencode/core/session/context"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionEvent } from "@opencode/schema/session-event"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Snapshot } from "@opencode/core/snapshot"
import { ToolOutput } from "@opencode/core/tool-output"
import { McpTool } from "@opencode/core/tool/mcp"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Queue, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { handlerLayer } from "../../../../ai/test/lib/http"
import { sseEvents } from "../../../../ai/test/lib/sse"
import { frames, info as catalogInfo, model, outputs } from "../../fixture/cache-hold"
import { makePluginRunnerTestLayer } from "../../plugin/fixture"
import { testEffect } from "../../lib/effect"
import { eq, sql } from "drizzle-orm"
import { ContextSessionTable } from "@opencode/core/acf/context/tables"
import { SessionNotice } from "@opencode/core/session/notice"
import { drain } from "../../lib/clock"
import { template } from "./suite"

interface RunState {
  model: SessionRunnerModel.Resolved
  requests: unknown[]
  mcpBootWaits: boolean[]
  overflow: number
  failures: number
  reply?: string
}
class Run extends Context.Service<Run, RunState>()("test/context-runner") {}
const layer = Layer.unwrap(
  Effect.gen(function* () {
    const run: RunState = { model: model(), requests: [], mcpBootWaits: [], overflow: 0, failures: 0 }
    return makePluginRunnerTestLayer([
      LayerNodePlatform.httpClient.replace(
        handlerLayer((input) =>
          Effect.sync(() => {
            run.requests.push(JSON.parse(input.text))
            if (run.failures > 0) {
              run.failures--
              return input.respond(
                JSON.stringify({ type: "error", error: { type: "api_error", message: "retryfixture" } }),
                { status: 500, headers: { "content-type": "application/json" } },
              )
            }
            if (run.overflow > 0) {
              run.overflow--
              return input.respond(
                JSON.stringify({
                  type: "error",
                  error: { type: "invalid_request_error", message: "prompt is too long: 210000 tokens" },
                }),
                { status: 400, headers: { "content-type": "application/json" } },
              )
            }
            return input.respond(run.reply ?? frames("end_turn", { input_tokens: 123, output_tokens: 1 }), {
              headers: { "content-type": "text/event-stream" },
            })
          }),
        ),
      ),
      Snapshot.node.replace(Snapshot.noopLayer),
      ToolOutput.node.replace(outputs),
      McpTool.node.replace(
        Layer.mock(McpTool.Service, {
          // Records which member ran: upstream split the flush into two members (with and without the boot grace).
          flush: Effect.sync(() => void run.mcpBootWaits.push(false)),
          flushWithBootGrace: Effect.sync(() => void run.mcpBootWaits.push(true)),
        }),
      ),
      SessionRunnerModel.node.replace(
        Layer.mock(SessionRunnerModel.Service, {
          // ACF: upstream v2.4.3 context preparation also calls select for the tool policy's catalog model.
          select: () => Effect.sync(() => ({ info: catalogInfo(run.model), variant: run.model.ref.variant })),
          resolve: () => Effect.sync(() => run.model),
        }),
      ),
      Model.node.replace(Layer.mock(Model.Service, { available: () => Effect.succeed([]) })),
    ]).pipe(Layer.provideMerge(Layer.succeed(Run, run)))
  }),
)
const it = testEffect(layer)
const setup = Effect.fn(function* (originalText = "long original content") {
  const run = yield* Run
  const sessions = yield* Session.Service
  const location = yield* Location.Service
  const session = yield* sessions.create({
    title: "context fixture",
    location: Location.Ref.make({ directory: location.directory, workspaceID: location.workspaceID }),
  })
  const bus = yield* Bus.Service
  const original = yield* bus.publish(SessionEvent.Synthetic, { sessionID: session.id, text: originalText })
  const owners = yield* ContextOwners.Service
  const store = yield* ContextStore.Service
  const holds = yield* CacheHold.Service
  const db = (yield* Database.Service).db
  const runner = yield* SessionRunner.Service
  const hooks = yield* PluginHooks.Service
  yield* (yield* SessionCompaction.Service).transform((editor) => editor.configure({ auto: false, buffer: "20%" }))
  yield* (yield* Agent.Service).transform((editor) =>
    editor.update(Agent.defaultID, (agent) => {
      agent.mode = "primary"
    }),
  )
  const commits = yield* ContextCommit.make(holds.invalidate)
  const before: PreRenderFacts[] = []
  const projects: ProjectInput[] = []
  const floors: FloorInput[] = []
  const prepared: PreparedInput[] = []
  const contexts: Array<{ id: SessionMessage.ID | undefined; notices: PreRenderFacts["notices"] | undefined }> = []
  const overrides: { -readonly [K in keyof OwnerHooks]?: OwnerHooks[K] } = {}
  const register = (
    custom: Partial<OwnerHooks> = {},
    labels: LabelTemplate | null = null,
    owns: RegisterInput["owns"] = () => Effect.succeed(true),
  ) =>
    owners.register("icm", {
      owner: "icm",
      api: 1,
      owns,
      labels,
      hooks: {
        preRender: (facts) => {
          before.push(facts)
          return overrides.preRender?.(facts) ?? Effect.void
        },
        project: (facts) => {
          projects.push(facts)
          return overrides.project?.(facts) ?? Effect.succeed({ figure: 123, overTrigger: false })
        },
        floor: (facts) => {
          floors.push(facts)
          return overrides.floor?.(facts) ?? Effect.succeed({})
        },
        prepared: (facts) => {
          prepared.push(facts)
          return overrides.prepared?.(facts) ?? Effect.void
        },
        lifecycle: () => Effect.void,
        ...custom,
      },
    })
  yield* hooks.register("session", "context", (event) =>
    Effect.sync(() => {
      contexts.push({ id: event.assistantMessageID, notices: event.notices })
      if (event.notices?.requestOnly !== "refuse") (event.tail ??= []).push(Message.user("last plugin tail"))
    }),
  )
  const prompt = () =>
    sessions
      .prompt({ sessionID: session.id, text: "continue", resume: false })
      .pipe(Effect.andThen(runner.drain({ sessionID: session.id })))
  return {
    run,
    sessions,
    session,
    original,
    owners,
    store,
    holds,
    db,
    bus,
    commits,
    hooks,
    before,
    projects,
    floors,
    prepared,
    contexts,
    overrides,
    register,
    prompt,
  }
})
const text = (request: LLMRequest) =>
  request.messages
    .flatMap((message) => message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])))
    .join("\n")
const shorten = (f: Effect.Success<ReturnType<typeof setup>>, facts: FloorInput): FloorBatch => ({
  base: facts.revision,
  records: [
    {
      id: "floor-short",
      kind: "replace",
      field: "text",
      target: { messageID: SessionMessage.ID.fromEvent(f.original.id) },
      value: "short measured content",
    },
  ],
})

// Native and declined sessions do not call owner preRender. Observe the real before input without changing it,
// alongside the actual context hook; the managed case additionally checks the owner's delivered PreRenderFacts.
const policy = Effect.fn(function* (f: Effect.Success<ReturnType<typeof setup>>) {
  const preparation = yield* ContextPrepare.Service
  const original = preparation.before
  const facts: ContextPrepare.Facts[] = []
  const contexts: Array<HookContext["compaction"]> = []
  const spy = spyOn(preparation, "before").mockImplementation((input) => {
    facts.push(input)
    return original(input)
  })
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      spy.mockRestore()
    }),
  )
  yield* f.hooks.register("session", "context", (event) =>
    Effect.sync(() => {
      contexts.push(event.compaction)
    }),
  )
  return { facts, contexts }
})

for (const mode of ["managed", "native"] as const)
  it.effect(`effective compaction auto: ${mode} reports the gate's policy in facts and the context hook`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      yield* f.register({}, null, () => Effect.succeed(mode === "managed"))
      const observed = yield* policy(f)
      const compaction = yield* SessionCompaction.Service
      yield* compaction.transform((editor) => editor.configure({ auto: true, buffer: "20%" }))
      yield* f.prompt()
      const state = yield* f.store.session(f.session.id)
      expect(f.owners.mode(state, f.session.id)).toBe(mode)
      expect(state?.handoverID).toBeUndefined()
      expect(f.before).toHaveLength(mode === "managed" ? 1 : 0)
      const expected = {
        auto: mode === "native",
        buffer: "20%",
        ceiling: SessionCompaction.ceiling(f.run.model.limit, "20%"),
      }
      expect(observed.facts).toHaveLength(1)
      expect(observed.facts[0]!.capacity).toMatchObject(expected)
      if (mode === "managed") expect(f.before[0]!.capacity).toMatchObject(expected)
      expect(observed.contexts).toEqual([expected])
      expect(yield* compaction.settings).toMatchObject({ auto: true, buffer: "20%" })
      expect(f.run.requests).toHaveLength(1)
    }),
  )

it.effect(
  "effective compaction auto: a deferred handover stays false, then native handover reports configured true",
  () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const registration = yield* f.register()
      yield* f.prompt()
      const observed = yield* policy(f)
      const compaction = yield* SessionCompaction.Service
      yield* compaction.transform((editor) => editor.configure({ auto: true, buffer: "20%" }))
      f.run.failures = 1
      const scheduled = yield* Queue.unbounded<{ readonly id: SessionMessage.ID; readonly at: number }>()
      yield* f.bus.subscribe(SessionEvent.RetryScheduled).pipe(
        Stream.runForEach((event) => Queue.offer(scheduled, { id: event.data.assistantMessageID, at: event.data.at })),
        Effect.forkScoped({ startImmediately: true }),
      )
      const pending = yield* f.prompt().pipe(Effect.forkScoped)
      const retry = yield* Effect.raceFirst(
        Queue.take(scheduled),
        Fiber.join(pending).pipe(Effect.andThen(Effect.die("runner ended before the deferred-handover retry"))),
      )
      yield* registration.dispose()
      yield* f.register({}, null, () => Effect.succeed(false))
      yield* TestClock.setTime(retry.at)
      yield* Fiber.join(pending)
      const deferred = yield* f.store.session(f.session.id)
      const rows = yield* f.sessions.messages({ sessionID: f.session.id, order: "asc" })
      expect(f.owners.mode(deferred, f.session.id)).toBe("managed")
      expect(deferred?.handoverID).toBeUndefined()
      expect(rows.some((row) => row.type === "compaction")).toBe(false)
      expect(rows.find((row) => row.id === retry.id)).toMatchObject({ type: "assistant" })
      // The current decline suppresses owner hooks on retry, but cannot enable native compaction before the handover.
      expect(f.before).toHaveLength(2)
      const expected = {
        auto: false,
        buffer: "20%",
        ceiling: SessionCompaction.ceiling(f.run.model.limit, "20%"),
      }
      expect(observed.facts.map((input) => input.capacity)).toMatchObject([expected, expected])
      expect(observed.contexts).toEqual([expected, expected])
      yield* f.prompt()
      const native = yield* f.store.session(f.session.id)
      expect(f.owners.mode(native, f.session.id)).toBe("native")
      expect(native?.handoverID).toBeDefined()
      expect(observed.facts.at(-1)!.capacity).toMatchObject({ ...expected, auto: true })
      expect(observed.contexts.at(-1)).toEqual({ ...expected, auto: true })
      expect(yield* compaction.settings).toMatchObject({ auto: true, buffer: "20%" })
    }),
)

for (const decision of ["decline", "throw"] as const)
  it.effect(`manual /compact after a current ${decision} hands over only a deliberate decline`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const registration = yield* f.register()
      yield* f.prompt()
      expect((yield* f.store.session(f.session.id))?.owner).toBe("icm")
      yield* registration.dispose()
      yield* f.register({}, null, () => (decision === "decline" ? Effect.succeed(false) : Effect.die("owns failed")))
      f.run.reply = sseEvents(
        {
          type: "message_start",
          message: {
            id: "summary",
            type: "message",
            role: "assistant",
            model: "claude-test",
            content: [],
            usage: { input_tokens: 123, output_tokens: 1 },
          },
        },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "## Objective\n- native summary" },
        },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      )
      const requests = f.run.requests.length
      f.run.mcpBootWaits.length = 0
      yield* f.sessions.compact({ sessionID: f.session.id })
      yield* (yield* SessionRunner.Service).drain({ sessionID: f.session.id })
      // The serialized ownership check never extends MCP grace, even in a session with usage.
      expect(f.run.mcpBootWaits[0]).toBe(false)
      const rows = yield* f.sessions.messages({ sessionID: f.session.id, order: "asc" })
      const compactions = rows.filter((row) => row.type === "compaction")
      const state = yield* f.store.session(f.session.id)
      if (decision === "decline") {
        // The boundary must precede the manual marker; otherwise the writer defers and native compaction is refused.
        expect(compactions.map((row) => row.status)).toEqual(["completed", "completed"])
        expect(compactions[0]!.metadata).toMatchObject({ acf: { handover: { owner: "icm" } } })
        expect(compactions[1]!.metadata?.acf).toBeUndefined()
        expect(f.run.requests).toHaveLength(requests + 1)
        expect(f.run.mcpBootWaits.slice(1)).toContain(true)
        expect(state?.handoverID).toBe(compactions[0]!.id)
        return
      }
      expect(compactions).toMatchObject([{ status: "failed", error: { type: "context-managed" } }])
      expect(compactions).toHaveLength(1)
      expect(f.run.requests).toHaveLength(requests)
      expect(state?.handoverID).toBeUndefined()
    }),
  )

it.effect("W-1 real return advances the next PreRenderFacts revision and preserves the owner's state", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* f.register()
    yield* f.prompt()
    expect(f.before).toHaveLength(1)
    const before = f.before[0]!.revision
    yield* f.db
      .update(ContextSessionTable)
      .set({
        handover_id: SessionMessage.ID.fromEvent(f.original.id),
        state_version: 7,
        state: false,
      })
      .where(eq(ContextSessionTable.session_id, f.session.id))
      .run()
    yield* f.prompt()
    expect(f.before).toHaveLength(2)
    const returned = (yield* f.store.session(f.session.id))!
    expect(f.before[1]!.revision).toBe(returned.revision)
    expect(f.before[1]!.revision).toBeGreaterThan(before)
    expect(returned.handoverID).toBeUndefined()
    expect(returned.state).toEqual({ version: 7, blob: false })
  }),
)

it.effect("Q-AN a prepared timeout followed by a late preRender stores no inactive notice on the next load", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* f.register()
    const state = (yield* f.owners.enroll({
      sessionID: f.session.id,
      parentID: f.session.parentID,
      agent: Agent.defaultID,
      model: f.run.model.ref,
    }))!
    expect(
      yield* f.commits.commit("icm", f.session.id, {
        base: state.revision,
        author: { kind: "preparation" },
        records: [
          {
            id: "qan-carrier",
            kind: "carrier",
            anchor: SessionMessage.ID.fromEvent(f.original.id),
            text: "managed summary",
          },
        ],
      }),
    ).toMatchObject({ ok: true })
    // Live management records make the inactive-notice guard meaningful.
    const prepared = yield* Deferred.make<void>()
    f.overrides.prepared = () => Deferred.succeed(prepared, undefined).pipe(Effect.andThen(Effect.never))
    const first = yield* f.prompt().pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(prepared)
    yield* TestClock.adjust(HOOK_BUDGETS.prepared + 1)
    yield* Fiber.join(first)
    const status = f.owners.status(yield* f.store.session(f.session.id))

    const before = yield* Deferred.make<void>()
    f.overrides.preRender = () => Deferred.succeed(before, undefined).pipe(Effect.andThen(Effect.never))
    f.overrides.prepared = () => Effect.void
    const second = yield* f.prompt().pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(before)
    yield* TestClock.adjust(HOOK_BUDGETS.preRender + 1)
    yield* Fiber.join(second)
    const notices = (yield* SessionHistory.load(f.db, f.session.id, f.run.model.ref)).filter(
      (row) => row.type === "synthetic" && SessionNotice.marker(row.metadata)?.producer === "acf.context",
    )
    // Assert durable output before the saved status so old-code calibration reaches the real notice failure.
    expect(notices).toEqual([])
    expect(status).toBe("active")
    expect(f.before).toHaveLength(2)
    expect(f.prepared).toHaveLength(2)
    expect(f.run.requests).toHaveLength(2)
    expect(JSON.stringify(f.run.requests[1])).not.toMatch(/Context management is (inactive|degraded)/)
  }),
)

for (const failure of ["throw", "timeout"] as const)
  it.effect(
    `no-row owns ${failure} is asked once per load; only a throw stores one failing notice, then enrollment recovers`,
    () =>
      Effect.gen(function* () {
        const f = yield* setup()
        const started = yield* Deferred.make<void>()
        const calls = { count: 0 }
        const observed: Array<{
          calls: number
          enrolled: boolean
          mode: ContextOwners.Mode
          notices: number
          before: number
        }> = []
        yield* f.hooks.register("session", "context", () =>
          Effect.gen(function* () {
            const state = yield* f.store.session(f.session.id)
            const rows = yield* SessionHistory.load(f.db, f.session.id, f.run.model.ref).pipe(Effect.orDie)
            observed.push({
              calls: calls.count,
              enrolled: state?.owner !== undefined,
              mode: f.owners.mode(state, f.session.id),
              before: f.before.length,
              notices: rows.filter(
                (row) => row.type === "synthetic" && SessionNotice.marker(row.metadata)?.producer === "acf.context",
              ).length,
            })
          }),
        )
        yield* f.register({}, null, () =>
          Effect.suspend(() => {
            calls.count++
            if (calls.count > 1) return Effect.succeed(true)
            return Deferred.succeed(started, undefined).pipe(
              Effect.andThen(failure === "throw" ? Effect.die("owns temporarily failed") : Effect.never),
            )
          }),
        )
        const pending = yield* Effect.forkChild(f.prompt())
        yield* Deferred.await(started)
        if (failure === "timeout") yield* TestClock.adjust(HOOK_BUDGETS.owns)
        yield* Fiber.join(pending)
        expect(observed[0]).toEqual({
          calls: 1,
          enrolled: false,
          mode: "managed",
          before: 0,
          notices: failure === "throw" ? 1 : 0,
        })
        const notices = yield* contextNotices(f)
        const expected = `Context management is inactive (icm owns failed; it will be retried on the next load). The owner has not enrolled this session; native compaction remains disabled. ${compactionAdvice}`
        expect(notices.map((row) => row.text)).toEqual(failure === "throw" ? [expected] : [])
        expect([f.before.length, f.projects.length, f.floors.length, f.prepared.length]).toEqual([0, 0, 0, 0])
        if (failure === "throw") expect(JSON.stringify(f.run.requests[0])).toContain(expected)
        yield* f.prompt()
        expect(calls.count).toBe(2)
        expect((yield* f.store.session(f.session.id))?.owner).toBe("icm")
      }),
  )

for (const status of ["first-action", "active", "failing", "incompatible", "absent", "no-row-failing"] as const)
  it.effect(`manual /compact is terminal context-managed for ${status}, and resolves before its running marker`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const markers: boolean[] = []
      const registered = yield* f.register({}, null, () =>
        Effect.gen(function* () {
          markers.push(
            (yield* SessionHistory.load(f.db, f.session.id, "latest").pipe(Effect.orDie)).some(
              (row) => row.type === "compaction" && row.status === "running",
            ),
          )
          if (status === "no-row-failing") return yield* Effect.die("owns failed")
          return true
        }),
      )
      if (status !== "first-action" && status !== "no-row-failing") yield* f.prompt()
      if (status === "failing") {
        f.owners.failed(f.session.id, "project")
        f.owners.failed(f.session.id, "project")
      }
      if (status === "absent" || status === "incompatible") yield* registered.dispose()
      if (status === "incompatible")
        yield* f.owners
          .register("icm", {
            owner: "icm",
            api: 2,
            owns: () => Effect.succeed(true),
            hooks: {
              preRender: () => Effect.void,
              project: () => Effect.succeed({ figure: 0, overTrigger: false }),
              floor: () => Effect.succeed({}),
              prepared: () => Effect.void,
              lifecycle: () => Effect.void,
            },
          })
          .pipe(Effect.exit)
      const requests = f.run.requests.length
      yield* f.sessions.compact({ sessionID: f.session.id })
      yield* (yield* SessionRunner.Service).drain({ sessionID: f.session.id })
      expect(f.run.requests).toHaveLength(requests)
      expect(markers.every((running) => !running)).toBe(true)
      const rows = yield* f.sessions.messages({ sessionID: f.session.id, order: "asc" })
      const compactions = rows.filter((row) => row.type === "compaction")
      expect(compactions).toHaveLength(1)
      expect(compactions[0]).toMatchObject({
        status: "failed",
        error: {
          type: "context-managed",
          message: "/compact is disabled while a context-management plugin is active.",
        },
      })
      if (status === "first-action") expect((yield* f.store.session(f.session.id))?.owner).toBe("icm")
      if (status === "no-row-failing") expect(yield* f.store.session(f.session.id)).toBeUndefined()
    }),
  )

for (const incompatible of ["unknown-kind", "malformed-body", "stored-api", "stored-schema"] as const)
  it.effect(`manual /compact refuses ${incompatible} as context-managed without entering preview`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      yield* f.register()
      yield* f.prompt()
      const state = (yield* f.store.session(f.session.id))!
      const committed = yield* f.commits.commit("icm", f.session.id, {
        base: state.revision,
        author: { kind: "operator" },
        records: [{ id: "future", kind: "carrier", anchor: SessionMessage.ID.fromEvent(f.original.id), text: "valid" }],
      })
      expect(committed.ok).toBe(true)
      if (incompatible === "unknown-kind")
        yield* f.db.run(sql`UPDATE _acf_context_record SET kind='future-kind' WHERE session_id=${f.session.id}`)
      if (incompatible === "malformed-body")
        yield* f.db.run(sql`UPDATE _acf_context_record SET body='{' WHERE session_id=${f.session.id}`)
      if (incompatible === "stored-api" || incompatible === "stored-schema")
        yield* f.db
          .update(ContextSessionTable)
          .set(incompatible === "stored-api" ? { api_version: 2 } : { schema_version: 2 })
          .where(eq(ContextSessionTable.session_id, f.session.id))
          .run()
      const preview = spyOn(SessionHistory, "preview").mockImplementation(() =>
        Effect.die("A managed manual command must be refused before presentation preview"),
      )
      yield* Effect.gen(function* () {
        const requests = f.run.requests.length
        yield* f.sessions.compact({ sessionID: f.session.id })
        yield* (yield* SessionRunner.Service).drain({ sessionID: f.session.id })
        expect(preview).not.toHaveBeenCalled()
        expect(f.run.requests).toHaveLength(requests)
        const rows = yield* f.sessions.messages({ sessionID: f.session.id, order: "asc" })
        expect(rows.filter((row) => row.type === "compaction")).toMatchObject([
          {
            status: "failed",
            error: {
              type: "context-managed",
              message: "/compact is disabled while a context-management plugin is active.",
            },
          },
        ])
      }).pipe(Effect.ensuring(Effect.sync(() => preview.mockRestore())))
    }),
  )

it.effect("a never-enrolled current decline still runs native manual compaction", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* f.register({}, null, () => Effect.succeed(false))
    yield* f.prompt()
    const requests = f.run.requests.length
    f.run.reply = sseEvents(
      {
        type: "message_start",
        message: {
          id: "summary",
          type: "message",
          role: "assistant",
          model: "claude-test",
          content: [],
          usage: { input_tokens: 123, output_tokens: 1 },
        },
      },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "## Objective\n- native summary" },
      },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    )
    yield* f.sessions.compact({ sessionID: f.session.id })
    yield* (yield* SessionRunner.Service).drain({ sessionID: f.session.id })
    expect(yield* f.store.session(f.session.id)).toBeUndefined()
    expect(f.run.requests).toHaveLength(requests + 1)
    const rows = yield* f.sessions.messages({ sessionID: f.session.id, order: "asc" })
    expect(rows.filter((row) => row.type === "compaction")).toMatchObject([{ status: "completed" }])
  }),
)

// Q-AS (CP-ocp-097 17.29): owns receives the stored session's parent as its fourth argument at both runner
// resolution sites: the prompt load and the manual /compact control. A configured agent is exempt only as a
// subagent, so each top-level control shares the subagent's agent and must not be declined by its name. The
// recording owner never requires the facts: a Core that passes none records undefined, and the exact-facts
// assertion fails first, not the fixture.
const nativeSummary = sseEvents(
  {
    type: "message_start",
    message: {
      id: "summary",
      type: "message",
      role: "assistant",
      model: "claude-test",
      content: [],
      usage: { input_tokens: 123, output_tokens: 1 },
    },
  },
  {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "## Objective\n- native summary" },
  },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
)

for (const path of ["prompt", "compact"] as const)
  for (const subagent of [false, true])
    it.effect(
      `Q-AS ${path === "prompt" ? "prompt load" : "manual /compact"} resolves a same-agent ${subagent ? "subagent as native" : "top-level session as managed"} from its stored parent`,
      () =>
        Effect.gen(function* () {
          const f = yield* setup()
          const runner = yield* SessionRunner.Service
          const asked: Array<{ session: string; agent: string; facts: OwnsFacts | undefined }> = []
          const target = subagent
            ? yield* f.sessions.create({ parentID: f.session.id, title: "subagent", agent: Agent.defaultID })
            : f.session
          // The subagent gets the parent's history shape, so both targets compact the same way.
          if (subagent)
            yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: target.id, text: "long original content" })
          const send = f.sessions
            .prompt({ sessionID: target.id, text: "continue", resume: false })
            .pipe(Effect.andThen(runner.drain({ sessionID: target.id })))
          // The manual site must be the owner's first question: a prior prompt under the same registration would be
          // answered from the per-session cache and hide it. So that history is built before any owner registers.
          if (path === "compact") yield* send
          yield* f.register({}, null, (session, agent, _model, facts) =>
            Effect.sync(() => {
              asked.push({ session, agent, facts })
              return !(agent === Agent.defaultID && facts?.parentID !== undefined)
            }),
          )
          const requests = f.run.requests.length
          if (path === "prompt") yield* send
          if (path === "compact") {
            f.run.reply = nativeSummary
            yield* f.sessions.compact({ sessionID: target.id })
            yield* runner.drain({ sessionID: target.id })
          }
          // Facts first: a Core that passes none must fail here, not on a later behavior.
          expect(asked).toStrictEqual([
            { session: target.id, agent: Agent.defaultID, facts: { parentID: subagent ? f.session.id : undefined } },
          ])
          const state = yield* f.store.session(target.id)
          expect(f.owners.mode(state, target.id)).toBe(subagent ? "native" : "managed")
          expect(state?.owner).toBe(subagent ? undefined : "icm")
          // Only a managed manual /compact is refused before the offline fake provider.
          expect(f.run.requests).toHaveLength(requests + (path === "compact" && !subagent ? 0 : 1))
          if (path === "prompt") expect(f.before).toHaveLength(subagent ? 0 : 1)
          if (path === "compact") {
            const compactions = (yield* f.sessions.messages({ sessionID: target.id, order: "asc" })).filter(
              (row) => row.type === "compaction",
            )
            expect(compactions).toHaveLength(1)
            expect(compactions[0]).toMatchObject(
              subagent ? { status: "completed" } : { status: "failed", error: { type: "context-managed" } },
            )
          }
        }),
    )

it.effect("XR-1 import discards a cached no; a fresh accepting owns reconciles and pre-renders the next prompt", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const checked = { owns: 0, imported: false }
    const events: string[] = []
    yield* f.register(
      {
        lifecycle: (event) => {
          events.push(event.type)
          return event.type === "retired" ? Effect.die("pending reconcile") : Effect.void
        },
      },
      null,
      () =>
        Effect.sync(() => {
          checked.owns++
          return checked.imported
        }),
    )
    yield* f.prompt()
    expect(checked.owns).toBe(1)
    expect(f.before).toHaveLength(0)
    expect(f.projects).toHaveLength(0)
    const imported = yield* f.commits.commit("icm", f.session.id, {
      base: 0,
      author: { kind: "import", anchor: SessionMessage.ID.fromEvent(f.original.id) },
      records: [],
      groups: [],
      state: { version: 1, blob: { imported: true } },
    })
    expect(imported.ok).toBe(true)
    if (!imported.ok) throw new Error(JSON.stringify(imported.rejected))
    checked.imported = true
    const hooks = yield* ContextHooks.Service
    yield* hooks.lifecycle({ type: "retired", sessionID: f.session.id, ids: ["stale"], reason: "content-changed" })
    yield* f.prompt()
    expect(checked.owns).toBe(2)
    expect(events).toEqual(["retired", "reconcile"])
    expect(f.before).toHaveLength(1)
    expect(f.before[0]!.revision).toBe(imported.revision)
    expect(f.projects).toHaveLength(1)
    expect(f.prepared).toHaveLength(1)
    expect(f.run.requests).toHaveLength(2)
  }),
)

it.effect("XR-1 a continuing decline after import is rechecked and hands over exactly once without owner hooks", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const checked = { owns: 0 }
    const events: string[] = []
    yield* f.register(
      {
        lifecycle: (event) =>
          Effect.sync(() => {
            events.push(event.type)
          }),
      },
      null,
      () =>
        Effect.sync(() => {
          checked.owns++
          return false
        }),
    )
    yield* f.prompt()
    expect(checked.owns).toBe(1)
    const imported = yield* f.commits.commit("icm", f.session.id, {
      base: 0,
      author: { kind: "import", anchor: SessionMessage.ID.fromEvent(f.original.id) },
      records: [],
      groups: [],
      state: { version: 1, blob: { imported: true } },
    })
    expect(imported.ok).toBe(true)
    yield* f.prompt()
    expect(checked.owns).toBe(2)
    const state = (yield* f.store.session(f.session.id))!
    expect(state.owner).toBe("icm")
    expect(state.handoverID).toBeDefined()
    expect(f.owners.mode(state, f.session.id)).toBe("native")
    expect(f.owners.allowed(state)).toBe(false)
    expect(events).toEqual([])
    expect(f.before).toHaveLength(0)
    expect(f.projects).toHaveLength(0)
    expect(f.floors).toHaveLength(0)
    expect(f.prepared).toHaveLength(0)
    expect(f.run.requests).toHaveLength(2)
    const rows = yield* f.sessions.messages({ sessionID: f.session.id, order: "asc" })
    expect(rows.filter((row) => row.type === "compaction")).toMatchObject([
      { id: state.handoverID, status: "completed", metadata: { acf: { handover: { owner: "icm" } } } },
    ])
    yield* f.prompt()
    expect(
      (yield* f.sessions.messages({ sessionID: f.session.id, order: "asc" })).filter(
        (row) => row.type === "compaction",
      ),
    ).toHaveLength(1)
    expect(f.run.requests).toHaveLength(3)
    expect(events).toEqual([])
    expect(f.before).toHaveLength(0)
  }),
)

it.effect("M2 assembly imports a frozen map, prepares and floors it, then meters the prepared figure", () =>
  Effect.gen(function* () {
    const f = yield* setup("M3 imported original")
    const second = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.session.id, text: "M3 kept original" })
    const first = SessionMessage.ID.fromEvent(f.original.id)
    const kept = SessionMessage.ID.fromEvent(second.id)
    yield* f.register({}, template)
    const imported = yield* f.commits.commit("icm", f.session.id, {
      base: 0,
      author: { kind: "import", anchor: kept },
      records: [
        { id: "imported-carrier", kind: "carrier", anchor: first, text: "M3 frozen summary" },
        {
          id: "imported-omit",
          kind: "omit",
          intervals: [{ lo: f.original.durable.seq, hi: f.original.durable.seq }],
          unit: "imported-carrier",
        },
      ],
      groups: [{ author: { messageID: kept }, records: ["imported-carrier", "imported-omit"] }],
      labelMap: [
        { messageID: first, ordinal: 19 },
        { messageID: kept, ordinal: 7 },
      ],
      state: { version: 1, blob: { imported: true } },
      labels: template,
    })
    expect(imported.ok).toBe(true)
    if (!imported.ok) throw new Error(JSON.stringify(imported.rejected))
    f.overrides.project = () => Effect.succeed({ figure: 1000 - f.projects.length, overTrigger: true })
    f.overrides.floor = (facts) =>
      Effect.succeed({
        commit: {
          base: facts.revision,
          records: [
            {
              id: "after-import",
              kind: "replace",
              field: "text",
              target: { messageID: kept },
              value: "M2 floored text",
            },
          ],
        },
      })
    yield* f.prompt()
    expect(f.before).toHaveLength(2)
    expect(f.before[0]!.revision).toBe(imported.revision)
    expect(f.before[1]!.revision).toBeGreaterThan(imported.revision)
    expect(f.contexts).toHaveLength(2)
    expect(f.projects).toHaveLength(2)
    expect(f.floors).toHaveLength(1)
    expect(f.prepared).toHaveLength(1)
    expect(f.run.requests).toHaveLength(1)
    expect(f.projects[0]!.assistantMessageID).toBe(f.projects[1]!.assistantMessageID)
    expect(f.projects[0]!.attempt).toBe(f.projects[1]!.attempt)
    expect(f.prepared[0]!.floor).toEqual({ mode: "prepare", accepted: "commit" })
    expect(f.prepared[0]!.revision).toBe(f.before[1]!.revision)
    expect(text(f.prepared[0]!.request)).toContain("M3 frozen summary")
    expect(text(f.prepared[0]!.request)).toContain("M2 floored text")
    expect(f.prepared[0]!.request.messages.find((message) => message.id === kept)?.content.at(-1)).toMatchObject({
      type: "text",
      text: "\n\u003cicm-id>msg0007\u003c/icm-id>",
    })
    expect(text(f.prepared[0]!.request)).toContain("\u003cicm-id>msg0020\u003c/icm-id>")
    expect(text(f.prepared[0]!.request)).not.toContain("M3 imported original")
    expect([...f.projects[1]!.sources.values()].some((source) => source.row === "ctx_imported-carrier")).toBe(true)
    const view = yield* ContextView.view(f.db, f.session.id, { presented: false })
    expect(view.rows.find((row) => row.id === first)?.ordinal).toBe(19)
    expect(view.rows.find((row) => row.id === kept)?.ordinal).toBe(7)
    const readings = yield* ContextReadings.read(f.db, f.session.id, {})
    expect(readings).toHaveLength(1)
    expect(readings[0]!.revision).toBe(f.prepared[0]!.revision)
    expect(readings[0]!.attempt).toBe(f.prepared[0]!.attempt)
    const figures = yield* ContextFigure.Service
    const release = yield* ContextRelease.make().pipe(Effect.provideService(ContextOwners.Service, f.owners))
    const instances: Instance.Interface = {
      live: () => Effect.succeed(true),
      provide: () => (effect) =>
        effect.pipe(
          Effect.provideService(ContextFigure.Service, figures),
          Effect.provideService(ContextRelease.Service, release),
        ) as never,
    }
    expect((yield* ContextMeter.attach(instances, f.session)).acfContextFigure?.figure).toBe(998)
    // Lost evidence: the old tail released and re-enrolled the session to show the cached 998 was not resurrected
    // until a fresh preparation (321). That reset path no longer exists; the unenrolled-figure gate itself is
    // covered in meter.test.ts.
  }),
)

it.effect(
  "native prepare rerenders once with the same row/attempt and observes the final request and load revision",
  () =>
    Effect.gen(function* () {
      const f = yield* setup()
      // CP-ocp-108: the final request's plugin tail is the request-only (allow) path, which a model opts in to.
      f.run.model = { ...f.run.model, notices: { requestOnly: "allow" } }
      f.overrides.project = () => Effect.succeed({ figure: 1000 - f.projects.length, overTrigger: true })
      f.overrides.floor = (facts) =>
        Effect.succeed({
          commit: {
            base: facts.revision,
            records: [
              {
                id: "short",
                kind: "replace",
                field: "text",
                target: { messageID: SessionMessage.ID.fromEvent(f.original.id) },
                value: "short replacement",
              },
            ],
          },
        })
      yield* f.register()
      yield* f.prompt()
      expect(f.before).toHaveLength(2)
      expect(f.projects).toHaveLength(2)
      expect(f.contexts).toHaveLength(2)
      expect(f.floors).toHaveLength(1)
      expect(f.prepared).toHaveLength(1)
      expect(f.run.requests).toHaveLength(1)
      expect(f.before[1]!.revision).toBe((yield* f.store.session(f.session.id))!.revision)
      expect(f.projects[0]!.assistantMessageID).toBe(f.projects[1]!.assistantMessageID)
      expect(f.projects[0]!.attempt).toBe(f.projects[1]!.attempt)
      expect(f.contexts.map((item) => item.id)).toEqual(f.projects.map((item) => item.assistantMessageID))
      expect(text(f.projects[0]!.request)).toContain("long original content")
      expect(text(f.prepared[0]!.request)).toContain("short replacement")
      expect(text(f.prepared[0]!.request)).toContain("last plugin tail")
      expect(f.prepared[0]!.request).toBe(f.projects[1]!.request)
      expect(f.prepared[0]!.floor).toEqual({ mode: "prepare", accepted: "commit" })
      expect(f.prepared[0]!.revision).toBe(f.before[1]!.revision)
      expect(f.prepared[0]!.population).toEqual({ boundary: 0, skipped: [] })
      const readings = yield* ContextReadings.read(f.db, f.session.id, {})
      expect(readings).toHaveLength(1)
      expect(readings[0]!.revision).toBe(f.prepared[0]!.revision)
      expect(readings[0]!.attempt).toBe(f.prepared[0]!.attempt)
      expect((yield* ContextFigure.Service).get(f.session.id)?.figure).toBe(f.projects[1] ? 998 : -1)
    }),
)

for (const writer of ["preRender", "background", "state"] as const)
  it.effect(`Q-AL ${writer} during the real floor re-render cannot add unmeasured presentation`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const opened = yield* Deferred.make<void>()
      const done = yield* Deferred.make<void>()
      const results: CommitResult[] = []
      const write = Effect.gen(function* () {
        const state = (yield* f.store.session(f.session.id))!
        results.push(
          yield* f.commits.commit("icm", f.session.id, {
            base: state.revision,
            author: { kind: writer === "preRender" ? "preparation" : "operator" },
            records:
              writer === "state"
                ? []
                : [
                    {
                      id: "unmeasured",
                      kind: "carrier",
                      anchor: SessionMessage.ID.fromEvent(f.original.id),
                      text: "UNMEASURED BACKGROUND EXPANSION",
                    },
                  ],
            ...(writer === "state" ? { state: { version: 1, blob: "memo in window" } } : {}),
          }),
        )
      })
      const background =
        writer === "background"
          ? yield* Deferred.await(opened).pipe(
              Effect.andThen(write),
              Effect.ensuring(Deferred.succeed(done, undefined)),
              Effect.forkChild,
            )
          : undefined
      f.overrides.project = () => Effect.succeed({ figure: 1000, overTrigger: true })
      f.overrides.floor = (facts) => Effect.succeed({ commit: shorten(f, facts) })
      f.overrides.preRender = () =>
        f.before.length === 2
          ? writer === "background"
            ? Deferred.succeed(opened, undefined).pipe(Effect.andThen(Deferred.await(done)))
            : write
          : Effect.void
      yield* f.register()
      yield* f.prompt()
      if (background) yield* Fiber.join(background)
      expect(f.before).toHaveLength(2)
      expect(results).toHaveLength(1)
      // The old-code calibration must expose the actual expanded provider body, not just a rejected-result mismatch.
      expect(JSON.stringify(f.run.requests)).not.toContain("UNMEASURED BACKGROUND EXPANSION")
      expect(results[0]!.ok).toBe(writer === "state")
      if (writer !== "state") expect(results[0]).toEqual({ ok: false, rejected: [{ code: "floor-window" }] })
      if (writer === "state")
        expect((yield* f.store.session(f.session.id))?.state).toEqual({ version: 1, blob: "memo in window" })
      expect(f.prepared[0]!.floor).toEqual({ mode: "prepare", accepted: "commit" })
      expect(text(f.prepared[0]!.request)).toContain("short measured content")
      expect((yield* f.store.records(f.session.id)).some((record) => record.id === "unmeasured")).toBe(false)
    }),
  )

it.effect("Q-AL a floor window belongs to its session, not the owner or the process", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* f.register()
    const location = yield* Location.Service
    const other = yield* f.sessions.create({ title: "other window control", location })
    const anchor = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: other.id, text: "other original" })
    yield* f.owners.enroll({
      sessionID: other.id,
      parentID: other.parentID,
      agent: Agent.defaultID,
      model: f.run.model.ref,
    })
    const results: CommitResult[] = []
    f.overrides.project = () => Effect.succeed({ figure: 1000, overTrigger: true })
    f.overrides.floor = (facts) => Effect.succeed({ commit: shorten(f, facts) })
    f.overrides.preRender = () =>
      f.before.length !== 2
        ? Effect.void
        : Effect.gen(function* () {
            const state = (yield* f.store.session(other.id))!
            results.push(
              yield* f.commits.commit("icm", other.id, {
                base: state.revision,
                author: { kind: "operator" },
                records: [
                  {
                    id: "other-write",
                    kind: "carrier",
                    anchor: SessionMessage.ID.fromEvent(anchor.id),
                    text: "other summary",
                  },
                ],
              }),
            )
          })
    yield* f.prompt()
    expect(results).toMatchObject([{ ok: true }])
    expect((yield* f.store.records(other.id)).map((record) => record.id)).toEqual(["other-write"])
  }),
)

for (const ending of ["prepared", "failure", "interruption"] as const)
  it.effect(`Q-AL the whole render-loop cleanup closes the window after ${ending}`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const context = yield* SessionContext.Service
      const opened = yield* Deferred.make<void>()
      const inside: CommitResult[] = []
      const reload: { restore?: () => void } = {}
      f.overrides.project = () => Effect.succeed({ figure: 1000, overTrigger: true })
      f.overrides.floor = (facts) =>
        Effect.sync(() => {
          if (ending !== "prepared") {
            const mock = spyOn(context, "load").mockImplementation(() =>
              ending === "failure"
                ? Effect.die("Q-AL deliberate re-render load failure")
                : Deferred.succeed(opened, undefined).pipe(Effect.andThen(Effect.never)),
            )
            reload.restore = () => mock.mockRestore()
          }
          return { commit: shorten(f, facts) }
        })
      f.overrides.prepared = () =>
        Effect.gen(function* () {
          const state = (yield* f.store.session(f.session.id))!
          inside.push(
            yield* f.commits.commit("icm", f.session.id, {
              base: state.revision,
              author: { kind: "operator" },
              records: [
                {
                  id: "inside-prepared",
                  kind: "carrier",
                  anchor: SessionMessage.ID.fromEvent(f.original.id),
                  text: "too early",
                },
              ],
            }),
          )
        })
      yield* f.register()
      const result = yield* Effect.gen(function* () {
        if (ending !== "interruption") return yield* f.prompt().pipe(Effect.exit)
        const fiber = yield* f.prompt().pipe(Effect.forkChild)
        yield* Deferred.await(opened)
        yield* Fiber.interrupt(fiber)
        return yield* Fiber.await(fiber)
      }).pipe(Effect.ensuring(Effect.sync(() => reload.restore?.())))
      expect(Exit.isSuccess(result)).toBe(ending === "prepared")
      if (Exit.isFailure(result))
        expect(
          ending === "interruption"
            ? Cause.hasInterruptsOnly(result.cause)
            : Cause.pretty(result.cause).includes("Q-AL deliberate re-render load failure"),
        ).toBe(true)
      if (ending === "prepared") expect(inside).toEqual([{ ok: false, rejected: [{ code: "floor-window" }] }])
      const state = (yield* f.store.session(f.session.id))!
      const after = yield* f.commits.commit("icm", f.session.id, {
        base: state.revision,
        author: { kind: "operator" },
        records: [
          {
            id: "after-render",
            kind: "carrier",
            anchor: SessionMessage.ID.fromEvent(f.original.id),
            text: "next preparation",
          },
        ],
      })
      expect(after.ok).toBe(true)
      expect((yield* f.store.records(f.session.id)).some((record) => record.id === "floor-short")).toBe(true)
    }),
  )

it.effect("Q-AL an unaccepted floor closes its window before prepared and send", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const results: CommitResult[] = []
    f.overrides.project = () => Effect.succeed({ figure: 1000, overTrigger: true })
    f.overrides.prepared = () =>
      Effect.gen(function* () {
        const state = (yield* f.store.session(f.session.id))!
        results.push(
          yield* f.commits.commit("icm", f.session.id, {
            base: state.revision,
            author: { kind: "operator" },
            records: [
              {
                id: "after-none",
                kind: "carrier",
                anchor: SessionMessage.ID.fromEvent(f.original.id),
                text: "future preparation",
              },
            ],
          }),
        )
      })
    yield* f.register()
    yield* f.prompt()
    expect(f.before).toHaveLength(1)
    expect(results).toMatchObject([{ ok: true }])
    expect(f.prepared[0]!.floor).toEqual({ mode: "prepare", accepted: "none" })
    expect(f.run.requests).toHaveLength(1)
  }),
)

it.effect("Q-AL an accepted prepare floor still permits the same step's late floor", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    f.run.overflow = 1
    f.overrides.project = () => Effect.succeed({ figure: 1000, overTrigger: f.projects.length === 1 })
    f.overrides.floor = (facts) =>
      Effect.succeed({
        commit: {
          base: facts.revision,
          records: [
            {
              id: `round-${facts.mode}`,
              kind: "carrier",
              anchor: SessionMessage.ID.fromEvent(f.original.id),
              text: `${facts.mode} summary`,
            },
          ],
        },
      })
    yield* f.register()
    yield* f.prompt()
    expect(f.floors.map((facts) => facts.mode)).toEqual(["prepare", "late"])
    expect((yield* f.store.records(f.session.id)).map((record) => record.id)).toEqual(["round-prepare", "round-late"])
    expect(f.run.requests).toHaveLength(2)
  }),
)

it.effect("Q-AL the floor's fallback keeps its private exemption and loaded-tail binding", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    f.overrides.project = () => Effect.succeed({ figure: 1000, overTrigger: true })
    f.overrides.floor = (facts) =>
      Effect.gen(function* () {
        yield* f.bus.publish(SessionEvent.Synthetic, {
          sessionID: f.session.id,
          text: "arrived after the measured load",
        })
        return {
          commit: {
            base: facts.revision,
            records: [
              {
                id: "invalid",
                kind: "carrier" as const,
                anchor: SessionMessage.ID.make("msg_missing"),
                text: "invalid",
              },
            ],
          },
          fallback: shorten(f, facts),
        }
      })
    yield* f.register()
    yield* f.prompt()
    expect(f.prepared[0]!.floor).toMatchObject({
      mode: "prepare",
      accepted: "fallback",
      rejected: [{ batch: "commit" }],
    })
    expect(
      (yield* f.store.records(f.session.id)).map((record) => ({ id: record.id, author: record.authorSeq })),
    ).toEqual([{ id: "floor-short", author: f.floors[0]!.tailSeq }])
    expect(text(f.prepared[0]!.request)).toContain("short measured content")
  }),
)

it.effect("Q-AL a real ownership handover writes through an accepted floor window and takes the native return", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const database = yield* Database.Service
    const scope = yield* Effect.context<Scope.Scope>()
    const ownership = ContextOwnership.make({
      db: f.db,
      owners: f.owners,
      store: f.store,
      inventory: () => ({ complete: false, requested: new Set<string>(), loaded: new Set<string>() }),
      handover: (id, input) =>
        ContextHandover.handover(id, input).pipe(
          Effect.provideService(Database.Service, database),
          Effect.provideService(Bus.Service, f.bus),
        ),
    })
    const resolved: ContextOwners.Mode[] = []
    f.overrides.project = () => Effect.succeed({ figure: 1000, overTrigger: true })
    f.overrides.floor = (facts) => Effect.succeed({ commit: shorten(f, facts) })
    f.overrides.preRender = () =>
      f.before.length !== 2
        ? Effect.void
        : Effect.gen(function* () {
            yield* f.register({}, null, () => Effect.succeed(false)).pipe(Effect.provide(scope), Effect.orDie)
            resolved.push(
              yield* ownership.resolve({
                sessionID: f.session.id,
                parentID: f.session.parentID,
                agent: Agent.defaultID,
                model: f.run.model.ref,
              }),
            )
          })
    yield* f.register()
    yield* f.prompt()
    expect(resolved).toEqual(["native"])
    const state = (yield* f.store.session(f.session.id))!
    expect(state.handoverID).toBeDefined()
    expect(
      (yield* f.sessions.messages({ sessionID: f.session.id, order: "asc" })).filter(
        (row) => row.type === "compaction",
      ),
    ).toMatchObject([{ id: state.handoverID, metadata: { acf: { handover: { owner: "icm" } } } }])
    expect(f.run.requests).toHaveLength(1)
    expect(JSON.stringify(f.run.requests)).toContain("short measured content")
    // The native early return still executes the runner's cleanup. Return to the same owner then permits a commit.
    yield* f.register()
    expect(
      yield* ownership.resolve({
        sessionID: f.session.id,
        parentID: f.session.parentID,
        agent: Agent.defaultID,
        model: f.run.model.ref,
      }),
    ).toBe("managed")
    const current = (yield* f.store.session(f.session.id))!
    expect(
      (yield* f.commits.commit("icm", f.session.id, {
        base: current.revision,
        author: { kind: "operator" },
        records: [
          {
            id: "after-native-return",
            kind: "carrier",
            anchor: current.handoverID ?? state.handoverID!,
            text: "next use",
          },
        ],
      })).ok,
    ).toBe(true)
  }),
)

it.effect("Q-AL the window opens before the floor computes, not after its batch is accepted", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const results: CommitResult[] = []
    f.overrides.project = () => Effect.succeed({ figure: 1000, overTrigger: true })
    f.overrides.floor = (facts) =>
      Effect.gen(function* () {
        results.push(
          yield* f.commits.commit("icm", f.session.id, {
            base: facts.revision,
            author: { kind: "operator" },
            records: [
              {
                id: "during-compute",
                kind: "carrier",
                anchor: SessionMessage.ID.fromEvent(f.original.id),
                text: "not measured",
              },
            ],
          }),
        )
        return { commit: shorten(f, facts) }
      })
    yield* f.register()
    yield* f.prompt()
    expect(results).toEqual([{ ok: false, rejected: [{ code: "floor-window" }] }])
    expect(f.prepared[0]!.floor).toEqual({ mode: "prepare", accepted: "commit" })
    expect((yield* f.store.records(f.session.id)).map((record) => record.id)).toEqual(["floor-short"])
  }),
)

it.effect("Q-AL a public preparation memo gets no private floor tail and may stale both returned batches", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const results: CommitResult[] = []
    const tails: number[] = []
    f.overrides.project = () => Effect.succeed({ figure: 1000, overTrigger: true })
    f.overrides.floor = (facts) =>
      Effect.gen(function* () {
        const arrived = yield* f.bus.publish(SessionEvent.Synthetic, {
          sessionID: f.session.id,
          text: "new public tail",
        })
        tails.push(arrived.durable.seq)
        results.push(
          yield* f.commits.commit(
            "icm",
            f.session.id,
            {
              base: facts.revision,
              author: { kind: "preparation" },
              records: [],
              state: { version: 1, blob: "legal memo during compute" },
            },
            facts.tailSeq,
          ),
        )
        return { commit: shorten(f, facts), fallback: shorten(f, facts) }
      })
    yield* f.register()
    yield* f.prompt()
    expect(results).toMatchObject([{ ok: true }])
    const view = yield* ContextView.view(f.db, f.session.id, { presented: false })
    expect(view.commits.map((commit) => commit.authorSeq)).toEqual(tails)
    expect(tails[0]!).toBeGreaterThan(f.floors[0]!.tailSeq)
    expect(f.prepared[0]!.floor).toEqual({
      mode: "prepare",
      accepted: "none",
      rejected: [
        { batch: "commit", rejections: [{ code: "stale-base" }] },
        { batch: "fallback", rejections: [{ code: "stale-base" }] },
      ],
    })
    expect(f.before).toHaveLength(1)
    expect(view.records).toHaveLength(0)
  }),
)

it.effect("unknown-window facts and serving notice policy match the actual context event", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    f.run.model = { ...f.run.model, limit: { context: 0, output: 0 }, notices: { requestOnly: "refuse" } }
    yield* f.register()
    yield* f.prompt()
    expect(f.before[0]!.capacity).toEqual({
      context: 0,
      input: 0,
      output: 0,
      auto: false,
      buffer: "20%",
      ceiling: Number.POSITIVE_INFINITY,
    })
    expect(f.before[0]!.notices).toEqual(f.contexts[0]!.notices!)
    expect(f.before[0]!.model).toEqual(f.run.model.ref)
    expect(f.projects[0]!.notices).toEqual(f.before[0]!.notices)
  }),
)

it.effect("null-template no-record enrollment keeps raw bytes and still binds a prepared attempt", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* f.register()
    yield* f.prompt()
    const presented = yield* SessionHistory.loadPresented(f.db, f.session.id, "latest")
    const raw = yield* SessionHistory.load(f.db, f.session.id, "latest")
    expect(presented).toEqual(raw)
    expect(f.prepared).toHaveLength(1)
    expect((yield* ContextReadings.read(f.db, f.session.id, {}))[0]!.revision).toBe(f.prepared[0]!.revision)
  }),
)

it.effect("a state-only context-hook commit does not relabel the revision of the sent load", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* f.register()
    yield* f.hooks.register("session", "context", () =>
      Effect.gen(function* () {
        const state = (yield* f.store.session(f.session.id))!
        const committed = yield* f.commits.commit("icm", f.session.id, {
          base: state.revision,
          author: { kind: "preparation" },
          records: [],
          state: { version: 1, blob: "later" },
        })
        expect(committed.ok).toBe(true)
      }),
    )
    yield* f.prompt()
    expect(f.prepared[0]!.revision).toBe(f.before[0]!.revision)
    expect((yield* f.store.session(f.session.id))!.revision).toBeGreaterThan(f.prepared[0]!.revision)
    expect((yield* ContextReadings.read(f.db, f.session.id, {}))[0]!.revision).toBe(f.prepared[0]!.revision)
  }),
)

for (const override of [false, true])
  it.effect(`floor recomputes the default hook fit before the owner refit; first-pass hook override=${override}`, () =>
    Effect.gen(function* () {
      const f = yield* setup("x".repeat(32000))
      f.run.model = { ...f.run.model, limit: { context: 10000, output: 8000 } }
      f.overrides.project = () => Effect.succeed({ figure: 20000, overTrigger: true })
      f.overrides.floor = (facts) =>
        Effect.succeed({
          commit: {
            base: facts.revision,
            records: [
              {
                id: "fit",
                kind: "replace",
                field: "text",
                target: { messageID: SessionMessage.ID.fromEvent(f.original.id) },
                value: "short",
              },
            ],
          },
        })
      if (override)
        yield* f.hooks.register("session", "context", (event) =>
          Effect.sync(() => {
            if (f.contexts.length === 1) event.options.maxTokens = 1777
          }),
        )
      yield* f.register()
      yield* f.prompt()
      expect(f.projects[0]!.request.maxTokens).toBe(override ? 1777 : 1024)
      expect(f.projects[1]!.request.maxTokens).toBe(override ? 1777 : 8000)
      // Q-AU then fits the owner's 20K projection to this fixture's 10K window, retaining the 1,024 minimum.
      expect(f.prepared[0]!.request.maxTokens).toBe(1024)
    }),
  )

it.effect("floor author stays bound to the loaded tail when a new durable row arrives inside the hook", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    f.overrides.project = () => Effect.succeed({ figure: 1000, overTrigger: true })
    f.overrides.floor = (facts) =>
      Effect.gen(function* () {
        yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.session.id, text: "arrived after load" })
        return {
          commit: {
            base: facts.revision,
            records: [
              {
                id: "bound",
                kind: "carrier" as const,
                anchor: SessionMessage.ID.fromEvent(f.original.id),
                text: "summary",
              },
            ],
          },
        }
      })
    yield* f.register()
    yield* f.prompt()
    expect((yield* f.store.records(f.session.id))[0]!.authorSeq).toBe(f.floors[0]!.tailSeq)
  }),
)

it.effect("a state-only preRender commit leaves the actual cache-hold epoch unchanged", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* f.holds.configure({ ...CacheHold.defaults, enabled: true })
    f.overrides.preRender = (facts) =>
      Effect.gen(function* () {
        const epoch = f.holds.epoch(f.session.id)
        expect(epoch).toBeDefined()
        expect(
          (yield* f.commits.commit("icm", f.session.id, {
            base: facts.revision,
            author: { kind: "preparation" },
            records: [],
            state: { version: 1, blob: "state only" },
          })).ok,
        ).toBe(true)
        expect(f.holds.epoch(f.session.id)).toBe(epoch)
      })
    yield* f.register()
    yield* f.prompt()
    expect(f.before).toHaveLength(1)
  }),
)

for (const missing of [false, true])
  it.effect(
    `late floor keeps facts unchanged and re-prepares on a new assistant/attempt; missing projection=${missing}`,
    () =>
      Effect.gen(function* () {
        const f = yield* setup()
        f.run.overflow = 1
        f.run.model = { ...f.run.model, limit: { context: 500000, input: 200000, output: 10000 } }
        if (missing)
          f.overrides.project = () =>
            f.projects.length === 1
              ? Effect.die("no first figure")
              : Effect.succeed({ figure: 123, overTrigger: false })
        f.overrides.floor = (facts) =>
          Effect.succeed({
            commit: {
              base: facts.revision,
              records: [
                {
                  id: "late",
                  kind: "replace",
                  field: "text",
                  target: { messageID: SessionMessage.ID.fromEvent(f.original.id) },
                  value: "late replacement",
                },
              ],
            },
          })
        yield* f.register()
        yield* f.prompt()
        expect(f.run.requests).toHaveLength(2)
        expect(f.floors).toHaveLength(1)
        const floor = f.floors[0]!
        expect(floor.mode).toBe("late")
        if (floor.mode !== "late") throw new Error("Expected a late floor")
        expect(floor.projected).toBe(missing ? 0 : 123)
        expect(floor.target).toBe(floor.projected)
        expect(floor.counts).toEqual({ input: 210000, limit: 200000, unit: "tokens" })
        expect(floor.rejected).toBeDefined()
        expect(f.prepared).toHaveLength(2)
        expect(f.prepared[0]!.assistantMessageID).not.toBe(f.prepared[1]!.assistantMessageID)
        expect(f.prepared[1]!.attempt).toBe(f.prepared[0]!.attempt + 1)
        expect(f.prepared[1]!.floor).toEqual({ mode: "late", accepted: "commit" })
        expect(text(f.prepared[1]!.request)).toContain("late replacement")
        const readings = yield* ContextReadings.read(f.db, f.session.id, {})
        expect(readings).toHaveLength(1)
        expect(readings[0]!.assistantMessageID).toBe(f.prepared[1]!.assistantMessageID)
        expect(readings[0]!.attempt).toBe(f.prepared[1]!.attempt)
      }),
  )

it.effect(
  "a project timeout with a failing owner still takes the counted late recovery and Compacted re-preparation",
  () =>
    Effect.gen(function* () {
      const f = yield* setup()
      f.run.overflow = 1
      f.run.model = { ...f.run.model, limit: { context: 500000, input: 200000, output: 10000 } }
      const started = yield* Deferred.make<void>()
      const statuses: ContextOwners.Status[] = []
      f.overrides.project = () =>
        f.projects.length === 1
          ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.succeed({ figure: 123, overTrigger: false })
      // Keep the unavailable prepared stimulus; an explicit standing floor failure pins the failing-owner guard.
      f.overrides.prepared = () => (f.prepared.length === 1 ? Effect.die("prepared also unavailable") : Effect.void)
      f.overrides.floor = (facts) =>
        Effect.gen(function* () {
          statuses.push(f.owners.status(yield* f.store.session(f.session.id)))
          return {
            commit: {
              base: facts.revision,
              records: [
                {
                  id: "timeout-late",
                  kind: "replace" as const,
                  field: "text" as const,
                  target: { messageID: SessionMessage.ID.fromEvent(f.original.id) },
                  value: "late after timed-out project",
                },
              ],
            },
          }
        })
      yield* f.register()
      f.owners.failed(f.session.id, "floor")
      f.owners.failed(f.session.id, "floor")
      const fiber = yield* f.prompt().pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(started)
      yield* drain
      yield* TestClock.adjust(HOOK_BUDGETS.project + 1)
      const outcome = yield* Fiber.join(fiber)
      expect(outcome._tag).toBe("Success")
      expect(statuses).toEqual(["failing"])
      expect(f.run.requests).toHaveLength(2)
      expect(f.floors).toHaveLength(1)
      const floor = f.floors[0]!
      expect(floor).toMatchObject({ mode: "late", projected: 0, target: 0 })
      if (floor.mode !== "late") throw new Error("Expected a late floor")
      expect(floor.counts).toEqual({ input: 210000, limit: 200000, unit: "tokens" })
      expect(floor.rejected).toBeDefined()
      expect(f.prepared).toHaveLength(2)
      expect(f.prepared[1]!.assistantMessageID).not.toBe(f.prepared[0]!.assistantMessageID)
      expect(f.prepared[1]!.attempt).toBe(f.prepared[0]!.attempt + 1)
      expect(f.prepared[1]!.floor).toEqual({ mode: "late", accepted: "commit" })
      expect(text(f.prepared[1]!.request)).toContain("late after timed-out project")
    }),
)

// The former "released" status case is removed with release; only an absent owner can still be skipped here.
it.effect("late recovery skips an absent owner after real preparation", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    f.run.overflow = 1
    const registered = yield* f.register()
    f.overrides.prepared = () => registered.dispose()
    const outcome = yield* f.prompt().pipe(Effect.exit)
    expect(outcome._tag).toBe("Failure")
    expect(f.owners.status(yield* f.store.session(f.session.id))).toBe("absent")
    expect(f.projects).toHaveLength(1)
    expect(f.prepared).toHaveLength(1)
    expect(f.run.requests).toHaveLength(1)
    expect(f.floors).toEqual([])
  }),
)

it.effect("a second provider overflow is visible and never runs a second late round", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    f.run.overflow = 2
    f.overrides.floor = (facts) =>
      Effect.succeed({ commit: { base: facts.revision, records: [], state: { version: 1, blob: "late" } } })
    yield* f.register()
    const outcome = yield* f.prompt().pipe(Effect.exit)
    expect(outcome._tag).toBe("Failure")
    expect(f.run.requests).toHaveLength(2)
    expect(f.floors).toHaveLength(1)
    const rows = yield* SessionHistory.load(f.db, f.session.id, "latest")
    expect(rows.some((row) => row.type === "assistant" && row.error?.message.includes("prompt is too long"))).toBe(true)
  }),
)

it.effect("rejected late batches leave no next prepared call and take the visible upstream failure path", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    f.run.overflow = 1
    f.overrides.floor = () => Effect.succeed({ commit: { base: -1, records: [] }, fallback: { base: -2, records: [] } })
    yield* f.register()
    const outcome = yield* f.prompt().pipe(Effect.exit)
    expect(outcome._tag).toBe("Failure")
    expect(f.run.requests).toHaveLength(1)
    expect(f.prepared).toHaveLength(1)
    expect(f.floors).toHaveLength(1)
    expect(yield* f.store.commits(f.session.id)).toEqual([])
  }),
)

interface Seam {
  readonly resolves: Array<{ readonly resumed: boolean | undefined }>
  readonly handovers: Array<{ readonly owner: string; readonly newestSeq: number; readonly current: boolean }>
}
class OwnershipSeam extends Context.Service<OwnershipSeam, Seam>()("test/context-ownership-seam") {}
// The runner captures this seam when its layer builds; restore the spy with that layer's scope.
const seamed = Layer.unwrap(
  Effect.gen(function* () {
    const seam: Seam = { resolves: [], handovers: [] }
    const make = ContextOwnership.make
    const spy = spyOn(ContextOwnership, "make").mockImplementation((deps) => {
      const real = make({
        ...deps,
        handover: (sessionID, input) =>
          Effect.gen(function* () {
            seam.handovers.push({ owner: input.owner, newestSeq: input.newestSeq, current: yield* input.check })
            return yield* deps.handover(sessionID, input)
          }),
      })
      return {
        resolve: (input) =>
          Effect.sync(() => void seam.resolves.push({ resumed: input.resumed })).pipe(
            Effect.andThen(real.resolve(input)),
          ),
      }
    })
    yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()))
    return layer.pipe(Layer.provideMerge(Layer.succeed(OwnershipSeam, seam)))
  }),
)
const seamIt = testEffect(seamed)

seamIt.effect("M1 a retry's floor re-render stays resumed; a mid-attempt decline waits for the next fresh step", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const seam = yield* OwnershipSeam
    const scope = yield* Scope.Scope
    const asked: number[] = []
    const swapped = { done: false }
    f.run.failures = 1
    f.overrides.project = (facts) => Effect.succeed({ figure: 123, overTrigger: facts.attempt === 1 })
    f.overrides.floor = (facts) =>
      Effect.succeed({
        commit: {
          base: facts.revision,
          records: [
            {
              id: "short",
              kind: "replace",
              field: "text",
              target: { messageID: SessionMessage.ID.fromEvent(f.original.id) },
              value: "short replacement",
            },
          ],
        },
      })
    yield* f.register()
    // Replace the registration after retry ownership resolves but before that attempt's project and floor.
    yield* f.hooks.register("session", "context", () =>
      Effect.gen(function* () {
        if (swapped.done || f.run.requests.length !== 1) return
        swapped.done = true
        yield* f
          .register({}, null, () =>
            Effect.sync(() => {
              asked.push(seam.resolves.length)
              return false
            }),
          )
          .pipe(Effect.provideService(Scope.Scope, scope), Effect.orDie)
      }),
    )
    const scheduled = yield* Queue.unbounded<{ readonly id: SessionMessage.ID; readonly at: number }>()
    yield* f.bus.subscribe(SessionEvent.RetryScheduled).pipe(
      Stream.runForEach((event) => Queue.offer(scheduled, { id: event.data.assistantMessageID, at: event.data.at })),
      Effect.forkScoped({ startImmediately: true }),
    )
    const assistants = () =>
      f.sessions
        .messages({ sessionID: f.session.id, order: "asc" })
        .pipe(Effect.map((rows) => rows.filter((row) => row.type === "assistant").map((row) => row.id)))
    const active = yield* f.prompt().pipe(Effect.forkScoped)
    const retry = yield* Effect.raceFirst(
      Queue.take(scheduled),
      Fiber.join(active).pipe(Effect.andThen(Effect.die("runner ended before a retry was scheduled"))),
    )
    // The pre-output failure has already written the assistant row; the retry must keep it ahead of any boundary.
    expect(yield* assistants()).toEqual([retry.id])
    yield* TestClock.setTime(retry.at)
    yield* Fiber.join(active)

    expect(yield* assistants()).toEqual([retry.id])
    expect(f.run.requests).toHaveLength(2)
    expect(f.contexts.map((item) => item.id)).toEqual([retry.id, retry.id, retry.id])
    expect(f.projects.map((item) => item.attempt)).toEqual([0, 1])
    expect(f.floors).toHaveLength(1)
    expect(JSON.stringify(f.run.requests[1])).toContain("short replacement")
    expect(asked).toEqual([3])
    expect(seam.handovers).toEqual([])
    expect(seam.resolves.map((item) => item.resumed)).toEqual([false, true, true])

    // A fresh step must take the same decline, so the deferral assertions cannot pass vacuously.
    yield* f.prompt()
    expect(seam.resolves.map((item) => item.resumed)).toEqual([false, true, true, false])
    expect(seam.handovers).toMatchObject([{ owner: "icm", current: true }])
  }),
)

// Q-AW (CP-ocp-097 17.40): owner status is per session and per hook, and a hook stands failed after two consecutive
// failures of that hook with no success of it between. These drive real prompts with live management records, so the
// status notice is observed where the runner stores it (the start of the next load, before project), not by calling
// ContextNotice.store. hook-status.test.ts holds the per-hook rule cases.
type Step = "ok" | "throw" | "timeout"
type Rig = Effect.Success<ReturnType<typeof setup>>
const hang = (started: Deferred.Deferred<void>) =>
  Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
const managed = Effect.fn(function* (f: Rig) {
  const registration = yield* f.register()
  const state = yield* f.owners.enroll({
    sessionID: f.session.id,
    parentID: f.session.parentID,
    agent: Agent.defaultID,
    model: f.run.model.ref,
  })
  if (!state) throw new Error("Q-AW enrollment failed")
  // A status notice for an enrolled owner requires a live management record.
  expect(
    yield* f.commits.commit("icm", f.session.id, {
      base: state.revision,
      author: { kind: "preparation" },
      records: [
        {
          id: "qaw-carrier",
          kind: "carrier",
          anchor: SessionMessage.ID.fromEvent(f.original.id),
          text: "managed summary",
        },
      ],
    }),
  ).toMatchObject({ ok: true })
  return registration
})
const contextNotices = (f: Rig) =>
  SessionHistory.load(f.db, f.session.id, f.run.model.ref).pipe(
    Effect.map((rows) =>
      rows.filter(
        (row): row is SessionMessage.Synthetic =>
          row.type === "synthetic" && SessionNotice.marker(row.metadata)?.producer === "acf.context",
      ),
    ),
  )
const degraded =
  "Context management is degraded (icm hook failed or timed out): Core still runs its steps where they apply, but a request whose step fails is sent without that step's result, which can mean no overflow protection for that request. Tell the user about each new notice like this."
const compactionAdvice =
  "To use compaction instead, remove the context-management plugin from your configuration; each session is handed over at its next use."
// One real prompt per step. A hook that never answers signals once it has started; only then does the virtual clock
// pass its budget, so the timeout is real and nothing sleeps. Each result is read after its prompt has finished.
const loads = Effect.fn(function* (
  f: Rig,
  budget: number,
  steps: readonly Step[],
  arm: (started: Deferred.Deferred<void>, step: Step) => void,
) {
  const seen: Array<{ readonly status: ContextOwners.Status; readonly notices: number }> = []
  for (const step of steps) {
    const started = yield* Deferred.make<void>()
    arm(started, step)
    const prompt = yield* f.prompt().pipe(Effect.forkChild({ startImmediately: true }))
    if (step === "timeout") {
      yield* Deferred.await(started)
      yield* Effect.yieldNow
      yield* TestClock.adjust(budget + 1)
    }
    yield* Fiber.join(prompt)
    seen.push({
      status: f.owners.status(yield* f.store.session(f.session.id)),
      notices: (yield* contextNotices(f)).length,
    })
  }
  return seen
})

it.effect(
  "Q-AW a project timeout on every request fails the owner at the second request and stores the notice at the third load",
  () =>
    Effect.gen(function* () {
      const f = yield* setup()
      yield* managed(f)
      const seen = yield* loads(f, HOOK_BUDGETS.project, ["timeout", "timeout", "timeout"], (started) => {
        f.overrides.project = () => hang(started)
      })
      expect(seen.map((item) => item.notices)).toEqual([0, 0, 1])
      expect(seen.map((item) => item.status)).toEqual(["active", "failing", "failing"])
      // The degraded owner still participates on request three. The missing projection skips prepare-mode floor.
      expect(f.before).toHaveLength(3)
      expect(f.projects).toHaveLength(3)
      expect(f.floors).toHaveLength(0)
      expect(f.prepared).toHaveLength(3)
      expect(f.run.requests).toHaveLength(3)
      expect(JSON.stringify(f.run.requests[1])).not.toMatch(/Context management is (inactive|degraded)/)
      const notices = yield* contextNotices(f)
      expect(notices.map((row) => row.text)).toEqual([degraded])
      expect(notices[0]!.text).not.toContain(compactionAdvice)
      expect(JSON.stringify(f.run.requests[2])).toContain(degraded)
    }),
)

it.effect("Q-AW a project timeout then a project success never surfaces: the success resets the count", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* managed(f)
    const seen = yield* loads(f, HOOK_BUDGETS.project, ["timeout", "ok", "timeout", "ok"], (started, step) => {
      f.overrides.project = () =>
        step === "timeout" ? hang(started) : Effect.succeed({ figure: 123, overTrigger: false })
    })
    // Holds on the unchanged tree as well. A count that the success does not reset stands failed after request three,
    // and request four's load would then store the notice.
    expect(seen).toEqual(Array.from({ length: 4 }, () => ({ status: "active", notices: 0 })))
    expect(JSON.stringify(f.run.requests)).not.toMatch(/Context management is (inactive|degraded)/)
    expect(f.projects).toHaveLength(4)
    expect(f.prepared).toHaveLength(4)
  }),
)

it.effect("Q-AW a project throw on every request fails the owner at the second request, not at the first", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* managed(f)
    const seen = yield* loads(f, HOOK_BUDGETS.project, ["throw", "throw", "throw"], () => {
      f.overrides.project = () => Effect.die(new Error("Q-AW project threw"))
    })
    // One throw is one failure (the invoker used to report a project throw twice), and the preRender and prepared
    // successes around it are not successes of project.
    expect(seen.map((item) => item.notices)).toEqual([0, 0, 1])
    expect(seen.map((item) => item.status)).toEqual(["active", "failing", "failing"])
    expect(f.before).toHaveLength(3)
    expect(f.prepared).toHaveLength(3)
  }),
)

it.effect("a floor timeout on every request never fails the owner or stores a status notice", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* managed(f)
    f.overrides.project = () => Effect.succeed({ figure: 1000, overTrigger: true })
    const seen = yield* loads(f, HOOK_BUDGETS.floor, ["timeout", "timeout", "timeout"], (started) => {
      f.overrides.floor = () => hang(started)
    })
    // A missed floor wait is not an owner failure: counting it would store a false failure notice at the third load.
    expect(seen).toEqual(Array.from({ length: 3 }, () => ({ status: "active", notices: 0 })))
    expect(JSON.stringify(f.run.requests)).not.toMatch(/Context management is (inactive|degraded)/)
    // The stimulus took effect: every request ran project, really timed out in floor, then ran prepared.
    expect(f.projects).toHaveLength(3)
    expect(f.floors).toHaveLength(3)
    expect(f.prepared).toHaveLength(3)
  }),
)

it.effect("two floor throws despite successful projection store a degraded notice on the third request", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* managed(f)
    f.overrides.project = () => Effect.succeed({ figure: 1000, overTrigger: true })
    const seen = yield* loads(f, HOOK_BUDGETS.floor, ["throw", "throw", "throw"], () => {
      f.overrides.floor = () => Effect.die(new Error("floor threw"))
    })
    expect(seen.map((item) => item.notices)).toEqual([0, 0, 1])
    expect(seen.map((item) => item.status)).toEqual(["active", "failing", "failing"])
    expect(f.projects).toHaveLength(3)
    expect(f.floors).toHaveLength(3)
    expect(f.prepared).toHaveLength(3)
    expect(f.run.requests).toHaveLength(3)
    const notices = yield* contextNotices(f)
    expect(notices.map((row) => row.text)).toEqual([degraded])
    expect(notices[0]!.text).not.toContain(compactionAdvice)
    expect(JSON.stringify(f.run.requests[2])).toContain(degraded)
  }),
)

it.effect("an absent owner keeps the inactive notice and compaction advice without calling owner hooks", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const registration = yield* managed(f)
    f.overrides.project = () => Effect.succeed({ figure: 1000, overTrigger: true })
    yield* f.prompt()
    const calls = () => [f.before.length, f.projects.length, f.floors.length, f.prepared.length]
    expect(calls()).toEqual([1, 1, 1, 1])
    expect(yield* contextNotices(f)).toEqual([])
    yield* registration.dispose()
    expect(f.owners.status(yield* f.store.session(f.session.id))).toBe("absent")
    yield* f.prompt()
    yield* f.prompt()
    expect(calls()).toEqual([1, 1, 1, 1])
    expect(f.run.requests).toHaveLength(3)
    const expected = `Context management is inactive (icm not loaded; its installation source is not recorded). Earlier management stays in force; no new decisions or overflow protection. ${compactionAdvice}`
    const notices = yield* contextNotices(f)
    expect(notices.map((row) => row.text)).toEqual([expected])
    expect(notices[0]!.text).toContain(compactionAdvice)
    for (const request of f.run.requests.slice(1)) expect(JSON.stringify(request)).toContain(expected)
  }),
)

const status = (f: Rig) => f.store.session(f.session.id).pipe(Effect.map((state) => f.owners.status(state)))

const floorThrows = (f: Rig) => {
  f.overrides.project = () => Effect.succeed({ figure: 1000, overTrigger: true })
  f.overrides.floor = () => Effect.die("floor threw")
}

for (const gap of [false, true])
  it.effect(`F1 an under-trigger answer breaks the consecutive floor failures; between throws=${gap}`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      yield* managed(f)
      floorThrows(f)
      f.overrides.project = () => Effect.succeed({ figure: 1000, overTrigger: f.projects.length !== (gap ? 2 : 3) })
      const statuses: ContextOwners.Status[] = []
      for (const _ of [0, 1, 2]) {
        yield* f.prompt()
        statuses.push(yield* status(f))
      }
      expect(f.projects).toHaveLength(3)
      expect(f.floors).toHaveLength(2)
      expect(f.run.requests).toHaveLength(3)
      expect(statuses).toEqual(gap ? ["active", "active", "active"] : ["active", "failing", "active"])
    }),
  )

it.effect("F1 an unanswered project does not clear standing floor failures", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* managed(f)
    floorThrows(f)
    yield* f.prompt()
    yield* f.prompt()
    expect(yield* status(f)).toBe("failing")
    f.overrides.project = () => Effect.die("no projection")
    yield* f.prompt()
    expect(f.projects).toHaveLength(3)
    expect(f.floors).toHaveLength(2)
    expect(yield* status(f)).toBe("failing")
  }),
)

it.effect("F1 a timed-out project and its later answer cannot clear standing floor failures", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* managed(f)
    floorThrows(f)
    yield* f.prompt()
    yield* f.prompt()
    expect(yield* status(f)).toBe("failing")

    const timed = yield* Deferred.make<void>()
    const started = yield* Deferred.make<void>()
    const proceed = yield* Deferred.make<void>()
    const old = Promise.withResolvers<Projection>()
    f.overrides.project = () =>
      f.projects.length === 3
        ? Deferred.succeed(timed, undefined).pipe(Effect.andThen(Effect.promise(() => old.promise)))
        : Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(proceed)),
            Effect.as({ figure: 1000, overTrigger: true }),
          )
    const timeout = yield* f.prompt().pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(timed)
    yield* drain
    yield* TestClock.adjust(HOOK_BUDGETS.project + 1)
    yield* Fiber.join(timeout)
    expect(f.run.requests).toHaveLength(3)
    expect(f.floors).toHaveLength(2)
    expect(yield* status(f)).toBe("failing")

    const next = yield* f.prompt().pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(started)
    expect(f.projects).toHaveLength(4)
    expect(f.projects[3]!.assistantMessageID).not.toBe(f.projects[2]!.assistantMessageID)
    expect(f.run.requests).toHaveLength(3)
    old.resolve({ figure: 1000, overTrigger: false })
    yield* Effect.promise(() => old.promise)
    // Flush the late Promise continuation without advancing the fresh attempt's virtual timeout.
    yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)))
    expect(yield* status(f)).toBe("failing")
    yield* Deferred.succeed(proceed, undefined)
    yield* Fiber.join(next)
    expect(f.run.requests).toHaveLength(4)
    expect(f.floors).toHaveLength(3)
    // The fresh project succeeded, leaving no project failure to mask a lost floor count.
    expect(yield* status(f)).toBe("failing")
  }),
)

it.effect("F1 an over-trigger answer on the floor-disabled re-render does not reset floor", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* managed(f)
    f.overrides.project = () => Effect.succeed({ figure: 1000, overTrigger: true })
    f.overrides.floor = (facts) => Effect.succeed({ commit: shorten(f, facts) })
    f.overrides.preRender = () =>
      Effect.sync(() => {
        // The floor that opened this re-render succeeded. Seed the count after that success to probe only the
        // disabled pass; otherwise a spurious reset would leave the already-empty count unchanged.
        if (f.before.length !== 2) return
        f.owners.failed(f.session.id, "floor")
        f.owners.failed(f.session.id, "floor")
      })
    yield* f.prompt()
    expect(f.floors).toHaveLength(1)
    expect(f.projects).toHaveLength(2)
    expect(f.projects[0]!.assistantMessageID).toBe(f.projects[1]!.assistantMessageID)
    expect(f.prepared[0]!.floor).toEqual({ mode: "prepare", accepted: "commit" })
    expect(f.run.requests).toHaveLength(1)
    expect(yield* status(f)).toBe("failing")
  }),
)

it.effect("F1 an under-trigger answer only clears the floor's count, not lifecycle failures", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* managed(f)
    floorThrows(f)
    yield* f.prompt()
    yield* f.prompt()
    f.owners.failed(f.session.id, "lifecycle")
    f.owners.failed(f.session.id, "lifecycle")
    f.overrides.project = () => Effect.succeed({ figure: 1000, overTrigger: false })
    yield* f.prompt()
    expect(f.floors).toHaveLength(2)
    expect(yield* status(f)).toBe("failing")
    f.owners.succeeded(f.session.id, "lifecycle")
    expect(yield* status(f)).toBe("active")
  }),
)

for (const hook of ["preRender", "prepared"] as const)
  it.effect(`F1 an under-trigger answer leaves a standing ${hook} failure`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      yield* managed(f)
      floorThrows(f)
      f.overrides[hook] = () => Effect.die(`${hook} threw`)
      yield* f.prompt()
      expect(yield* status(f)).toBe("active")
      yield* f.prompt()
      expect(yield* status(f)).toBe("failing")

      f.overrides.project = () => Effect.succeed({ figure: 1000, overTrigger: false })
      yield* f.prompt()
      expect(f.floors).toHaveLength(2)
      expect(hook === "preRender" ? f.before : f.prepared).toHaveLength(3)
      expect(yield* status(f)).toBe("failing")

      // Only the failed hook's own success recovers the session. Floor has not run again.
      delete f.overrides[hook]
      yield* f.prompt()
      expect(f.floors).toHaveLength(2)
      expect(hook === "preRender" ? f.before : f.prepared).toHaveLength(4)
      expect(f.run.requests).toHaveLength(4)
      expect(yield* status(f)).toBe("active")
    }),
  )

const revision = (f: Rig) => f.store.session(f.session.id).pipe(Effect.map((state) => state!.revision))
const commitState = Effect.fn(function* (f: Rig, value: number) {
  const base = yield* revision(f)
  const result = yield* f.commits.commit("icm", f.session.id, {
    base,
    author: { kind: "preparation" },
    records: [],
    state: { version: 1, blob: value },
  })
  expect(result.ok).toBe(true)
  const next = yield* revision(f)
  expect(next).toBeGreaterThan(base)
  return next
})
const projectThrows = (f: Rig) => {
  f.overrides.project = () => Effect.die("project threw")
}
const startFailure = Effect.fn(function* (f: Rig) {
  projectThrows(f)
  yield* f.prompt()
  expect(yield* status(f)).toBe("active")
  yield* f.prompt()
  expect(yield* status(f)).toBe("failing")
  yield* f.prompt() // The runner stores the notice on the next load, before it runs project again.
})
const markerKey = (row: SessionMessage.Synthetic) => SessionNotice.marker(row.metadata)?.key

it.effect("F3 one failing notice survives seven real context commits", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* managed(f)
    yield* startFailure(f)
    const [notice] = yield* contextNotices(f)
    expect(notice?.text).toBe(degraded)
    const state = (yield* f.store.session(f.session.id))!
    expect(markerKey(notice!)).toBe(`${state.enrolledSeq}:failing:${state.revision}:icm hook failed or timed out`)
    for (const value of [1, 2, 3, 4, 5, 6, 7]) {
      yield* commitState(f, value)
      yield* f.prompt()
      expect(yield* status(f)).toBe("failing")
    }
    expect(f.run.requests).toHaveLength(10)
    expect((yield* contextNotices(f)).map((row) => row.id)).toEqual([notice!.id])
    expect(JSON.stringify(f.run.requests.at(-1))).toContain(degraded)
  }),
)

for (const commit of [false, true])
  it.effect(`F3 recovery only announces re-entry after a revision change; new commit=${commit}`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      yield* managed(f)
      yield* startFailure(f)
      const [first] = yield* contextNotices(f)
      expect(first?.text).toBe(degraded)
      delete f.overrides.project
      yield* f.prompt() // A successful project restores active after the notice checks for this request.
      expect(yield* status(f)).toBe("active")
      yield* f.prompt() // The notice path must actually observe active, not merely sample it in the test.
      const base = yield* revision(f)
      const next = commit ? yield* commitState(f, 1) : base
      yield* startFailure(f)
      const notices = yield* contextNotices(f)
      expect(notices[0]?.id).toBe(first!.id)
      expect(notices.map((row) => row.text)).toEqual(commit ? [degraded, degraded] : [degraded])
      expect(yield* revision(f)).toBe(next)
      if (commit) expect(markerKey(notices[1]!)).toBe(markerKey(first!)!.replace(`:${base}:`, `:${next}:`))
    }),
  )

it.effect("F3 a revert that removed the failing notice lets the runner store it again at the same key", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* managed(f)
    yield* startFailure(f)
    const [first] = yield* contextNotices(f)
    expect(first?.text).toBe(degraded)
    const base = yield* revision(f)
    yield* f.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: f.session.id, to: first!.id })
    yield* drain
    expect(yield* contextNotices(f)).toEqual([])
    expect(yield* revision(f)).toBeGreaterThan(base)
    expect(yield* status(f)).toBe("failing")
    yield* f.prompt()
    const notices = yield* contextNotices(f)
    expect(notices.map((row) => row.text)).toEqual([degraded])
    expect(notices[0]!.id).not.toBe(first!.id)
    expect(markerKey(notices[0]!)).toBe(markerKey(first!))
    expect(JSON.stringify(f.run.requests.at(-1))).toContain(degraded)
  }),
)

it.effect("F3 a changed reason starts a new episode while the owner stays failing", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* managed(f)
    yield* startFailure(f)
    const [first] = yield* contextNotices(f)
    expect(first?.text).toBe(degraded)
    const next = yield* commitState(f, 1)
    // Set the second reason after ownership resolves, without changing the real failing-hook path.
    const reason = "another preparation failure"
    f.overrides.preRender = () => Effect.sync(() => f.owners.unavailable(f.session.id, reason))
    yield* f.prompt()
    yield* f.prompt()
    expect(yield* status(f)).toBe("failing")
    const state = (yield* f.store.session(f.session.id))!
    const notices = yield* contextNotices(f)
    expect(notices.map((row) => row.text)).toEqual([degraded, degraded.replace("icm hook failed or timed out", reason)])
    expect(markerKey(notices[1]!)).toBe(`${state.enrolledSeq}:failing:${next}:${reason}`)
  }),
)

it.effect("F3 a fresh owners instance with no intervening commit honors the stored notice key", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const registered = yield* managed(f)
    yield* startFailure(f)
    const [first] = yield* contextNotices(f)
    expect(first?.text).toBe(degraded)
    const base = yield* revision(f)
    const input = f.owners.current()!.input
    yield* registered.dispose()
    const fresh = yield* ContextOwners.make()
    yield* fresh.register(input.owner, input)
    // Keep the runner's captured service object and synthetic DB, but use a genuinely fresh registry behind it.
    Object.assign(f.owners, fresh)
    expect(yield* status(f)).toBe("active")
    yield* startFailure(f)
    expect(yield* revision(f)).toBe(base)
    expect((yield* contextNotices(f)).map((row) => row.id)).toEqual([first!.id])
  }),
)
