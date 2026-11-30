/**
 * CP-ocp-097 §17.32 Q-AT: the session runner never sends a user-only note (review §5 items 2 and 5).
 *
 * Each case builds two sessions with the same rows: the "note" twin also holds user-only notes, and the "plain" twin
 * does not. The captured provider request bodies (the offline Anthropic fixture's actual HTTP bodies) must be
 * byte-identical once each session's own ID is normalized. That one comparison covers note content, the input
 * estimate reaching the output limit, cache placement and, under a label template, every label ordinal.
 *
 * The note twin also carries confusable marks (string "true", number 1, a top-level userOnly beside unrelated `acf`
 * keys). They stay ordinary model input, so the same comparison rejects an over-broad mark predicate, including a
 * SQL `json_extract` count that would treat 1 as true.
 *
 * Notes are published through the real Bus projection; nothing here uses the note API, so the file loads on a801.
 * On a801 every case is expected to fail on its note assertion.
 */
import { expect } from "bun:test"
import { OpenAIChat } from "@opencode/ai/protocols"
import type { LabelTemplate } from "@opencode/plugin/effect/acf-context"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextStore } from "@opencode/core/acf/context/store"
import { ordinals, plan } from "@opencode/core/acf/context/labels"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Session } from "@opencode/core/session"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { toLLMMessagesWithSources } from "@opencode/core/session/runner/to-llm-message"
import { Snapshot } from "@opencode/core/snapshot"
import { ToolOutput } from "@opencode/core/tool-output"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { Context, DateTime, Effect, Layer } from "effect"
import { handlerLayer } from "../../../../ai/test/lib/http"
import { sseEvents } from "../../../../ai/test/lib/sse"
import { frames, model, outputs } from "../../fixture/cache-hold"
import { makePluginRunnerTestLayer, PluginTestLayer } from "../../plugin/fixture"
import { testEffect } from "../../lib/effect"
import { fixtureRows, template } from "./suite"

const BODY = "QAT-NOTE-BODY-9a4b: management receipt, user only"
const TITLE = "QAT-NOTE-TITLE-9a4b"
const ORIGINAL = "long original content"
/** Ordinary model input in both twins; only the note twin's copies carry the confusable marks. */
const CONTROLS: ReadonlyArray<{ readonly text: string; readonly metadata?: Record<string, unknown> }> = [
  { text: "QAT-CONTROL-PLAIN-9a4b" },
  { text: "QAT-CONTROL-STRING-9a4b", metadata: { acf: { userOnly: "true" } } },
  { text: "QAT-CONTROL-NUMBER-9a4b", metadata: { acf: { userOnly: 1 } } },
  { text: "QAT-CONTROL-OUTSIDE-9a4b", metadata: { userOnly: true, acf: { other: true } } },
]

interface RunState {
  readonly bodies: string[]
  reply?: string
}
class Run extends Context.Service<Run, RunState>()("test/user-only-requests") {}
const it = testEffect(
  Layer.unwrap(
    Effect.sync(() => {
      const run: RunState = { bodies: [] }
      return makePluginRunnerTestLayer([
        LayerNodePlatform.httpClient.replace(
          handlerLayer((input) =>
            Effect.sync(() => {
              if (new URL(input.request.url).hostname !== "anthropic.test")
                return input.respond("unavailable", { status: 500 })
              run.bodies.push(input.text)
              return input.respond(run.reply ?? frames("end_turn", { input_tokens: 123, output_tokens: 1 }), {
                headers: { "content-type": "text/event-stream" },
              })
            }),
          ),
        ),
        Snapshot.node.replace(Snapshot.noopLayer),
        ToolOutput.node.replace(outputs),
        SessionRunnerModel.node.replace(
          Layer.succeed(SessionRunnerModel.Service, {
            select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
            resolve: () => Effect.succeed(model()),
          }),
        ),
        Model.node.replace(
          Layer.mock(Model.Service, { available: () => Effect.succeed([]), get: () => Effect.undefined }),
        ),
      ]).pipe(Layer.provideMerge(Layer.succeed(Run, run)))
    }),
  ),
)

type Mode = "raw" | "declined" | "enrolled" | "checkpoint" | "disabled" | "handover"
const modes: ReadonlyArray<Mode> = ["raw", "declined", "enrolled", "checkpoint", "disabled", "handover"]

const verify = (samples: readonly { readonly note: string; readonly plain: string; readonly controls: boolean }[]) => {
  for (const sample of samples.toReversed()) {
    if (sample.controls) for (const control of CONTROLS) expect(sample.note.includes(control.text)).toBe(true)
    if (!sample.controls) expect(sample.note.includes("native summary")).toBe(true)
    expect(sample.note.includes(BODY)).toBe(false)
    expect(sample.note.includes(TITLE)).toBe(false)
    expect(sample.note === sample.plain).toBe(true)
  }
}

it.effect("control: no-owner no-note primary twins produce byte-equal wire requests", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const twins = yield* f.twins(false)
    verify([yield* f.pair(twins, f.prompt)])
  }),
)

for (const mode of modes)
  it.effect(`Q-AT ${mode}: primary and session-generate bodies omit notes and equal the note-free twin`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const twins = yield* f.twins()
      const samples: { note: string; plain: string; controls: boolean }[] = []
      // raw: no owner. declined: owns answers no, so the session is never enrolled. enrolled: presented loads with
      // labels. checkpoint: a raw checkpoint keeps a note in its kept range, then the session enrolls, so the
      // presented load rebuilds kept text through its own recent-text source. disabled: enrolled, then the owner's
      // registration is gone. handover: enrolled, then a deliberate decline hands over with copied rows.
      if (mode === "checkpoint") {
        samples.push(yield* f.pair(twins, f.prompt))
        yield* f.bus.publish(SessionEvent.Synthetic, userOnly(twins.note.id))
        samples.push(yield* f.pair(twins, f.compact))
      }
      const registration =
        mode === "raw" ? undefined : yield* f.register(mode !== "declined", mode === "declined" ? null : template)
      samples.push(yield* f.pair(twins, f.prompt, mode !== "checkpoint"))
      if (mode === "disabled" || mode === "handover") {
        yield* registration!.dispose()
        if (mode === "handover") yield* f.register(false, template)
        // A second note, after the first exchange's empty assistant and inside the already enrolled population.
        yield* f.bus.publish(SessionEvent.Synthetic, userOnly(twins.note.id))
        samples.push(yield* f.pair(twins, f.prompt))
      }
      for (const session of [twins.note, twins.plain]) {
        const state = yield* f.store.session(session.id)
        if (mode === "raw" || mode === "declined") expect(state).toBeUndefined()
        if (mode === "enrolled" || mode === "checkpoint" || mode === "disabled") expect(state?.owner).toBe("icm")
        if (mode === "disabled") expect(state?.handoverID).toBeUndefined()
        if (mode === "handover") {
          expect(f.owners.mode(state, session.id)).toBe("native")
          expect(state?.handoverID).toBeDefined()
        }
      }
      // Auxiliary generation (the Goal judge's route) reads the same history.
      samples.push(yield* f.pair(twins, f.generate, mode !== "checkpoint"))
      verify(samples)
      // The raw chat still holds the original notes for people to read. Under handover this also counts copies,
      // which §17.32 Lifecycle excludes at the copy boundary; the owning lifecycle test is the parent's.
      const rows = yield* f.sessions.messages({ sessionID: twins.note.id, order: "asc" })
      expect(rows.filter((row) => row.type === "synthetic" && row.text === BODY)).toHaveLength(
        mode === "raw" || mode === "declined" || mode === "enrolled" ? 1 : 2,
      )
      if (mode === "checkpoint") {
        const context = yield* f.sessions.context(twins.note.id)
        expect(context[0]).toMatchObject({ type: "compaction", status: "completed" })
        expect(JSON.stringify(context)).not.toContain(BODY)
      }
    }),
  )

// The no-owner runner /compact runs inside the "checkpoint" mode above; this is the declining-owner route.
it.effect("Q-AT runner manual /compact under a declining owner omits notes", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const twins = yield* f.twins()
    const samples: { note: string; plain: string; controls: boolean }[] = []
    yield* f.register(false, null)
    samples.push(yield* f.pair(twins, f.prompt))
    // After the exchange, so the note falls inside the kept tail and the summary request alike.
    yield* f.bus.publish(SessionEvent.Synthetic, userOnly(twins.note.id))
    samples.push(yield* f.pair(twins, f.compact))
    verify(samples)
    const context = yield* f.sessions.context(twins.note.id)
    expect(context[0]).toMatchObject({ type: "compaction", status: "completed" })
    expect(JSON.stringify(context)).not.toContain(BODY)
    expect(yield* f.store.session(twins.note.id)).toBeUndefined()
  }),
)

// ---- terminal label-only suffix, at the real request builder ----

const builder = testEffect(PluginTestLayer)
const transport = SessionModelTransport.Service.of({
  bind: () => ({ execute: () => Effect.die("unused") }),
  close: () => Effect.void,
  closeAll: Effect.void,
})
const plainModel = SessionRunnerModel.resolved(OpenAIChat.route.model({ id: "model", provider: "test" }), {
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  cost: [],
  limit: { context: 100000, output: 10000 },
})

for (const after of ["note", "ordinary"] as const)
  builder.effect(
    `${after === "note" ? "Q-AT a note" : "control: an ordinary synthetic"} after an empty labelled assistant`,
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const location = yield* Location.Service
        const session = yield* sessions.create({
          title: "terminal fixture",
          location: Location.Ref.make({ directory: location.directory, workspaceID: location.workspaceID }),
        })
        const empty = fixtureRows().find((row) => row.message.id === "msg_empty_assistant")!
        const next = {
          seq: empty.seq + 1,
          message: SessionMessage.Synthetic.make({
            id: SessionMessage.ID.make("msg_qat_after_empty"),
            type: "synthetic",
            text: after === "note" ? BODY : CONTROLS[0]!.text,
            ...(after === "note" ? { description: TITLE, metadata: { acf: { userOnly: true } } } : {}),
            time: { created: DateTime.makeUnsafe(empty.seq + 1) },
          }),
        }
        const raw = [empty, next]
        const labels = plan(raw, ordinals(raw), template)
        const converted = toLLMMessagesWithSources(
          raw.map((row) => row.message),
          plainModel.ref,
          undefined,
          true,
          undefined,
          labels,
        )
        const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
        const prepared = yield* requests.primary({
          session,
          agent: Agent.ID.make("build"),
          model: plainModel,
          system: [],
          ...converted,
          labels,
          notices: { requestOnly: "allow", source: "user" },
        })
        const messages = prepared.request.messages
        if (after === "ordinary") {
          // Upstream behavior: the ordinary row is model input, so the placeholder is not terminal and keeps its label.
          expect(messages.find((message) => message.id === empty.message.id)).toMatchObject({ role: "assistant" })
          expect(messages.at(-1)?.role).toBe("user")
          expect(JSON.stringify(messages.at(-1))).toContain(CONTROLS[0]!.text)
          return
        }
        expect(JSON.stringify(messages).includes(BODY)).toBe(false)
        // No fake terminal user turn, and the empty assistant stays a stripped terminal placeholder: no label-only turn.
        expect(messages).toEqual([])
      }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

// ---- fixture ----

const userOnly = (sessionID: Session.ID) => ({
  sessionID,
  text: BODY,
  description: TITLE,
  metadata: { acf: { userOnly: true } },
})

const summaryReply = sseEvents(
  {
    type: "message_start",
    message: {
      id: "reply",
      type: "message",
      role: "assistant",
      model: "claude-test",
      content: [],
      usage: { input_tokens: 123, output_tokens: 1 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "## Objective\n- native summary" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
)

const setup = Effect.fn(function* () {
  const run = yield* Run
  const sessions = yield* Session.Service
  const location = yield* Location.Service
  const bus = yield* Bus.Service
  const owners = yield* ContextOwners.Service
  const store = yield* ContextStore.Service
  const runner = yield* SessionRunner.Service
  const compaction = yield* SessionCompaction.Service
  const agents = yield* Agent.Service
  yield* compaction.transform((editor) => editor.configure({ auto: false }))
  yield* agents.transform((editor) =>
    editor.update(Agent.defaultID, (agent) => {
      agent.mode = "primary"
    }),
  )
  // Same title in both twins: an untitled session would add a title request.
  const create = sessions.create({
    title: "context fixture",
    location: Location.Ref.make({ directory: location.directory, workspaceID: location.workspaceID }),
  })
  const seed = Effect.fnUntraced(function* (sessionID: Session.ID, marked: boolean) {
    yield* bus.publish(SessionEvent.Synthetic, { sessionID, text: ORIGINAL })
    if (marked) yield* bus.publish(SessionEvent.Synthetic, userOnly(sessionID))
    for (const control of CONTROLS)
      yield* bus.publish(SessionEvent.Synthetic, {
        sessionID,
        text: control.text,
        ...(marked && control.metadata ? { metadata: control.metadata } : {}),
      })
  })
  const twins = (marked = true) =>
    Effect.gen(function* () {
      const note = yield* create
      yield* seed(note.id, marked)
      const plain = yield* create
      yield* seed(plain.id, false)
      return { note, plain }
    })
  const register = (owns: boolean, labels: LabelTemplate | null) =>
    owners.register("icm", {
      owner: "icm",
      api: 1,
      owns: () => Effect.succeed(owns),
      labels,
      hooks: {
        preRender: () => Effect.void,
        project: () => Effect.succeed({ figure: 123, overTrigger: false }),
        floor: () => Effect.succeed({}),
        prepared: () => Effect.void,
        lifecycle: () => Effect.void,
      },
    })
  /** The one provider body `act` sends for `sessionID`, with that session's own ID normalized. */
  const capture = <A, E, R>(sessionID: Session.ID, act: Effect.Effect<A, E, R>, reply?: string) =>
    Effect.gen(function* () {
      const before = run.bodies.length
      run.reply = reply
      yield* act.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            run.reply = undefined
          }),
        ),
      )
      expect(run.bodies).toHaveLength(before + 1)
      return run.bodies[before]!.replaceAll(sessionID, "<session>")
    })
  const prompt = (sessionID: Session.ID) =>
    capture(
      sessionID,
      sessions.prompt({ sessionID, text: "continue", resume: false }).pipe(Effect.andThen(runner.drain({ sessionID }))),
    )
  const generate = (sessionID: Session.ID) =>
    capture(sessionID, sessions.generate({ sessionID, prompt: "QAT generate probe" }), summaryReply)
  const compact = (sessionID: Session.ID) =>
    capture(sessionID, sessions.compact({ sessionID }).pipe(Effect.andThen(runner.drain({ sessionID }))), summaryReply)
  /** Sends the same act to both twins; the note twin's body must hold every control and equal the plain twin's. */
  const pair = <E, R>(
    twins: { readonly note: Session.Info; readonly plain: Session.Info },
    send: (sessionID: Session.ID) => Effect.Effect<string, E, R>,
    controls = true,
  ) =>
    Effect.gen(function* () {
      const note = yield* send(twins.note.id)
      const plain = yield* send(twins.plain.id)
      return { note, plain, controls }
    })
  return { run, sessions, bus, owners, store, twins, register, prompt, generate, compact, pair }
})
