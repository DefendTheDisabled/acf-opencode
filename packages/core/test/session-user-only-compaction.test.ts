/**
 * CP-ocp-097 §17.32 Q-AT: the compaction service never lowers a user-only note (review §5 items 2 and 5).
 *
 * A note is a synthetic row with a nonblank `description`, a `text` body and `metadata.acf.userOnly === true`. Each
 * note here is published through the real Bus projection with no context owner, so the converter and
 * `SessionRecentText` exclusions must hold on their own. Nothing here uses the note API, so the file loads on a801.
 *
 * On a801 every "Q-AT" sink test is expected to fail on its note assertion. Tests named "control" pass there too:
 * they show each instrument sees an ordinary synthetic, so a passing note assertion is not a blind instrument.
 */
import { expect } from "bun:test"
import { LLMClient, LLMEvent, LanguageModel, type LLMRequest } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { llmClient } from "@opencode/core/effect/app-node-platform"
import { Instructions } from "@opencode/core/instructions/index"
import { Location } from "@opencode/core/location"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionSnapshot } from "@opencode/core/session/snapshot-coverage"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import type { PresentedMessage } from "@opencode/plugin/effect/acf-context"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { DateTime, Effect, Layer, Schema, Stream } from "effect"
import { testEffect } from "./lib/effect"

const BODY = "QAT-NOTE-BODY-5d1e: management receipt, user only"
const TITLE = "QAT-NOTE-TITLE-5d1e"
const CONTROL = "QAT-CONTROL-ORDINARY-5d1e"
const REFUSED = "QAT-REFUSED-CONTENT-5d1e"

const requests: LLMRequest[] = []
const model = LanguageModel.make({ id: "summary-model", provider: "test", route: OpenAIChat.route })
const client = Layer.mock(LLMClient.Service)({
  stream: (request: LLMRequest) => {
    requests.push(request)
    return Stream.make(
      LLMEvent.textDelta({ id: "summary", text: "## Objective\n- summary" }),
      LLMEvent.stepFinish({
        index: 0,
        reason: { normalized: "stop" },
        usage: {
          inputTokens: 15,
          outputTokens: 6,
          nonCachedInputTokens: 10,
          cacheReadInputTokens: 3,
          cacheWriteInputTokens: 2,
          reasoningTokens: 2,
        },
      }),
      LLMEvent.finish({ reason: { normalized: "stop" } }),
    )
  },
  generate: () => Effect.die("unused"),
})
const resolved = SessionRunnerModel.resolved(model, {
  capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
  cost: [],
  limit: { context: 200_000, output: 32_000 },
})
const native = { ...resolved, compaction: { type: "native" as const } }
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      SessionCompaction.node,
      SessionModelRequest.node,
      PluginHooks.node,
      ContextOwners.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      llmClient.replace(client),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
    ],
  ),
)

// Past the default 170k ceiling of the 200k window: an automatic compaction is due unless something else skips it.
const OVER = { measured: 190_000, estimated: 0 }
const UNAVAILABLE = {
  status: "failed",
  error: { type: "compaction.unavailable", message: "Nothing to compact yet" },
} as const

for (const reason of ["manual", "auto", "overflow"] as const)
  it.effect(`Q-AT ${reason} summary requests omit a note and equal the same history without it`, () =>
    Effect.gen(function* () {
      const run = Effect.fnUntraced(function* (marked: boolean) {
        const session = yield* insertSession(Session.ID.create())
        yield* append(session.id, [textUser("Earlier question"), answered("Earlier answer", 1_000)])
        if (marked) yield* note(session.id)
        yield* append(session.id, [synthetic(CONTROL), textUser("Latest question")])
        const messages = yield* load(session.id)
        const start = requests.length
        const compaction = yield* SessionCompaction.Service
        const result =
          reason === "manual"
            ? yield* compactManually(session, messages)
            : yield* compaction.compact({ reason, context: loaded(session, messages), estimate: OVER })
        expect(result).toEqual({ status: "completed" })
        return requests.slice(start)
      })
      const marked = yield* run(true)
      const plain = yield* run(false)
      expect(marked.length).toBeGreaterThan(0)
      expect(JSON.stringify(marked.map((request) => request.messages))).toContain(CONTROL)
      expect(JSON.stringify(marked).includes(BODY)).toBe(false)
      expect(JSON.stringify(marked).includes(TITLE)).toBe(false)
      // Content, order, cache placement and the estimate-fitted output limit all match the note-free history.
      expect(marked.map(sent)).toEqual(plain.map(sent))
    }),
  )

it.effect("Q-AT notes beside refused and snapshot-recovered turns leave their handling unchanged", () =>
  Effect.gen(function* () {
    const run = Effect.fnUntraced(function* (marked: boolean) {
      const session = yield* insertSession(Session.ID.create())
      yield* append(session.id, [textUser("First question"), refused(REFUSED)])
      if (marked) yield* note(session.id)
      yield* append(session.id, [textUser("Second question"), recovered("Recovered answer")])
      if (marked) yield* note(session.id)
      yield* append(session.id, [textUser("Latest question")])
      const start = requests.length
      expect(yield* compactManually(session, yield* load(session.id))).toEqual({ status: "completed" })
      return requests.slice(start)
    })
    const marked = yield* run(true)
    const plain = yield* run(false)
    const text = JSON.stringify(marked.map((request) => request.messages))
    // Controls: refused content stays out and the snapshot-recovered line stays in (CP-ocp-053, CP-ocp-042).
    expect(text).toContain(SessionSnapshot.RECOVERED)
    expect(text).not.toContain(REFUSED)
    expect(text.includes(BODY)).toBe(false)
    expect(marked.map(sent)).toEqual(plain.map(sent))
  }),
)

it.effect("Q-AT kept text rebuilt from the kept start leaves out a note after it", () =>
  Effect.gen(function* () {
    const session = yield* insertSession(Session.ID.create())
    yield* append(session.id, [textUser("Earlier question"), textUser("Latest question")])
    yield* note(session.id)
    expect(yield* compactManually(session, yield* load(session.id))).toEqual({ status: "completed" })
    const store = yield* SessionStore.Service
    const context = yield* store.context(session.id)
    // The checkpoint is now the first row the next primary request reads; its recent text is the kept-text sink.
    expect(context[0]).toMatchObject({ type: "compaction", metadata: { recent: "[User]: Latest question" } })
    expect(JSON.stringify(toLLMMessages(context, resolved.ref)).includes(BODY)).toBe(false)
    expect(JSON.stringify(requests.at(-1)?.messages).includes(BODY)).toBe(false)
  }),
)

it.effect("Q-AT a note beside a previous checkpoint's kept text is never the kept start (D26)", () =>
  Effect.gen(function* () {
    const run = Effect.fnUntraced(function* (marked: boolean) {
      const session = yield* insertSession(Session.ID.create())
      // A receipt written right after a checkpoint, before the assistant continues: the case where upstream's
      // "keep everything after a summary that already kept text" start would otherwise land on the note.
      yield* append(session.id, [checkpoint("[User]: Earlier kept request")])
      const written = marked ? yield* note(session.id) : undefined
      const continuing = textAssistant("Continuing after the checkpoint")
      yield* append(session.id, [continuing])
      expect(yield* compactManually(session, yield* load(session.id))).toEqual({ status: "completed" })
      const store = yield* SessionStore.Service
      const latest = (yield* store.messages({ sessionID: session.id, order: "asc" })).findLast(
        (row) => row.type === "compaction" && row.status === "completed",
      )
      return {
        keepID: latest?.metadata?.keepID,
        noteID: written && SessionMessage.ID.fromEvent(written.id),
        continuingID: continuing.id,
        context: yield* store.context(session.id),
      }
    })
    const marked = yield* run(true)
    const plain = yield* run(false)
    expect(plain.keepID).toBe(plain.continuingID)
    expect(marked.keepID).not.toBe(marked.noteID)
    expect(marked.keepID).toBe(marked.continuingID)
    expect(JSON.stringify(marked.context).includes(BODY)).toBe(false)
    expect(JSON.stringify(toLLMMessages(marked.context, resolved.ref)).includes(BODY)).toBe(false)
  }),
)

for (const kind of ["summary", "native"] as const) {
  it.effect(`Q-AT a ${kind} compaction of notes alone has nothing to compact`, () =>
    Effect.gen(function* () {
      const session = yield* insertSession(Session.ID.create())
      yield* note(session.id)
      const start = requests.length
      const result = yield* compactManually(session, yield* load(session.id), kind === "native" ? native : resolved)
      expect(requests.slice(start)).toEqual([])
      expect(result).toEqual(UNAVAILABLE)
    }),
  )

  it.effect(`control: a ${kind} compaction of one ordinary synthetic has something to compact`, () =>
    Effect.gen(function* () {
      const session = yield* insertSession(Session.ID.create())
      yield* append(session.id, [synthetic(CONTROL)])
      const start = requests.length
      const result = yield* compactManually(session, yield* load(session.id), kind === "native" ? native : resolved)
      if (kind === "summary") {
        expect(result).toEqual({ status: "completed" })
        expect(JSON.stringify(requests.slice(start))).toContain(CONTROL)
        return
      }
      // Past the "anything to compact?" check, the mock route cannot compact natively and no request is sent.
      expect(result).toMatchObject({ status: "failed", error: { type: "provider.unsupported-operation" } })
    }),
  )
}

it.effect("Q-AT a note after a completed checkpoint keeps automatic compaction from running again", () =>
  Effect.gen(function* () {
    const compaction = yield* SessionCompaction.Service
    const run = Effect.fnUntraced(function* (after: "note" | "nothing" | "synthetic") {
      const session = yield* insertSession(Session.ID.create())
      yield* append(session.id, [textUser("Before the checkpoint"), checkpoint("")])
      if (after === "note") yield* note(session.id)
      if (after === "synthetic") yield* append(session.id, [synthetic(CONTROL)])
      const messages = yield* load(session.id)
      expect(messages[0]).toMatchObject({ type: "compaction", status: "completed" })
      const start = requests.length
      const result = yield* compaction.compact({ reason: "auto", context: loaded(session, messages), estimate: OVER })
      return { status: result.status, sent: requests.slice(start) }
    })
    // Controls: the bare checkpoint is skipped, and a real newer row (an ordinary synthetic) is not.
    expect((yield* run("nothing")).status).toBe("skipped")
    const ordinary = yield* run("synthetic")
    expect(ordinary.status).toBe("completed")
    expect(JSON.stringify(ordinary.sent)).toContain(CONTROL)
    const noted = yield* run("note")
    expect(JSON.stringify(noted.sent).includes(BODY)).toBe(false)
    expect(noted).toEqual({ status: "skipped", sent: [] })
  }),
)

it.effect(
  "Q-AT background summaries omit notes, and a note never pushes a held summary's kept tail over its limit",
  () =>
    Effect.gen(function* () {
      const compaction = yield* SessionCompaction.Service
      yield* compaction.transform((editor) => editor.configure({ background: true }))
      const session = yield* insertSession(Session.ID.create())
      // 200k window: compaction at 170k, a background summary from 144.5k. The anchor ends past that point.
      yield* append(session.id, [textUser("First question"), answered("First answer", 80_000)])
      yield* note(session.id)
      const anchor = answered("Second answer", 156_000)
      yield* append(session.id, [textUser("Second question"), anchor])
      // About 40k estimated tokens: alone past the 30k a swapped-in summary may keep verbatim beside it.
      yield* note(session.id, `${BODY}\n${"x".repeat(160_000)}`)
      yield* append(session.id, [textUser("Third question"), answered("Third answer", 182_000)])
      const all = yield* load(session.id)
      const near = all.slice(0, all.findIndex((message) => message.id === anchor.id) + 1)
      const start = requests.length
      yield* compaction.precompute(Effect.succeed(loaded(session, near)))
      expect(yield* compaction.compact({ reason: "auto", context: loaded(session, all) })).toEqual({
        status: "completed",
      })
      const sent = requests.slice(start)
      // The background request summarized the prefix before the anchor, without the note inside it.
      expect(JSON.stringify(sent[0]?.messages)).toContain("Second question")
      expect(JSON.stringify(sent).includes(BODY)).toBe(false)
      // The held summary was swapped in: the tail since the anchor is small once the note is not counted.
      expect(sent).toHaveLength(1)
      const store = yield* SessionStore.Service
      expect((yield* store.context(session.id))[0]).toMatchObject({
        type: "compaction",
        metadata: {
          keepID: anchor.id,
          recent: "[Assistant]: Second answer\n\n[User]: Third question\n\n[Assistant]: Third answer",
        },
      })
    }),
)

it.effect("Q-AT input estimates are unchanged by a note, with and without a measured anchor", () =>
  Effect.gen(function* () {
    for (const anchored of [false, true]) {
      const run = Effect.fnUntraced(function* (marked: boolean) {
        const session = yield* insertSession(Session.ID.create())
        yield* append(session.id, [
          textUser("Question"),
          anchored ? answered("Answer", 10_000) : textAssistant("Answer"),
        ])
        if (marked) yield* note(session.id, `${BODY}\n${"y".repeat(4_000)}`)
        yield* append(session.id, [textUser("Follow-up")])
        return SessionCompaction.estimatePrompt(loaded(session, yield* load(session.id)))
      })
      expect(yield* run(true)).toEqual(yield* run(false))
    }
  }),
)

// ---- fixture ----

/** Published as a plugin's receipt would be: the real projection, no inbox, no wake. */
const note = (sessionID: Session.ID, body = BODY) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    return yield* bus.publish(SessionEvent.Synthetic, {
      sessionID,
      text: body,
      description: TITLE,
      metadata: { acf: { userOnly: true } },
    })
  })

/** The send-relevant request: everything but per-session headers, cache key and per-row message IDs. */
const sent = (request: LLMRequest) =>
  JSON.stringify({
    system: request.system,
    tools: request.tools,
    // Upstream v2.4.3 moved the generation knobs to the top level of the request.
    generation: {
      maxTokens: request.maxTokens,
      temperature: request.temperature,
      topP: request.topP,
      topK: request.topK,
      frequencyPenalty: request.frequencyPenalty,
      presencePenalty: request.presencePenalty,
      seed: request.seed,
      stop: request.stop,
    },
    messages: request.messages.map((message) => ({
      role: message.role,
      content: message.content,
      requestOnly: message.requestOnly,
    })),
  })

const load = (sessionID: Session.ID) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    return yield* SessionHistory.load(db, sessionID, resolved.ref)
  })

const textUser = (text: string) =>
  SessionMessage.User.make({
    id: SessionMessage.ID.create(),
    type: "user",
    text,
    time: { created: DateTime.makeUnsafe(0) },
  })

const synthetic = (text: string) =>
  SessionMessage.Synthetic.make({
    id: SessionMessage.ID.create(),
    type: "synthetic",
    text,
    time: { created: DateTime.makeUnsafe(0) },
  })

const textAssistant = (text: string) =>
  Schema.decodeUnknownSync(SessionMessage.Assistant)({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: Agent.defaultID,
    model: { id: "summary-model", providerID: "test" },
    content: [{ type: "text", text }],
    time: { created: 0, completed: 1 },
  })

/** An assistant reply whose provider usage measured `input` prompt tokens. */
const answered = (text: string, input: number) =>
  Schema.decodeUnknownSync(SessionMessage.Assistant)({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: Agent.defaultID,
    model: { id: "summary-model", providerID: "test" },
    content: [{ type: "text", text }],
    tokens: { input, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, completed: 1 },
  })

/** A response the provider's content filter refused: stored for diagnosis, never sent again. */
const refused = (text: string) =>
  Schema.decodeUnknownSync(SessionMessage.Assistant)({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: Agent.defaultID,
    model: { id: "summary-model", providerID: "test" },
    content: [{ type: "text", text }],
    finish: "content-filter",
    time: { created: 0, completed: 1 },
  })

/** A response after which snapshot capture resumed: its converter adds the recovered line after it. */
const recovered = (text: string) =>
  Schema.decodeUnknownSync(SessionMessage.Assistant)({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: Agent.defaultID,
    model: { id: "summary-model", providerID: "test" },
    content: [{ type: "text", text }],
    snapshotNotice: { scope: "session", episode: "qat", fingerprint: "qat", condition: "fixture", resumed: true },
    time: { created: 0, completed: 1 },
  })

/** A completed summary checkpoint; nonblank `recent` is kept text stored before kept-message references. */
const checkpoint = (recent: string) =>
  SessionMessage.CompactionCompleted.make({
    id: SessionMessage.ID.create(),
    type: "compaction",
    status: "completed",
    reason: "auto",
    summary: "## Objective\n- earlier work",
    ...(recent ? { metadata: { recent } } : {}),
    time: { created: DateTime.makeUnsafe(0) },
  })

const insertSession = (id: Session.ID) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({ id, project_id: Project.ID.global, slug: id, directory: "/project", title: id, version: "test" })
      .run()
      .pipe(Effect.orDie)
    const store = yield* SessionStore.Service
    const session = yield* store.get(id)
    if (!session) return yield* Effect.die(`session missing: ${id}`)
    return session
  })

/** Stores messages after every row the session already has, so they interleave correctly with published notes. */
const append = (sessionID: Session.ID, messages: readonly SessionMessage.Info[]) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const latest = Math.max(0, yield* Bus.latestSequence(db, sessionID))
    yield* db
      .insert(SessionMessageTable)
      .values(
        messages.map((message, index) => {
          const { id, type, ...data } = Schema.encodeSync(SessionMessage.Info)(message)
          return {
            id: SessionMessage.ID.make(id),
            session_id: sessionID,
            type,
            seq: latest + index + 1,
            time_created: 0,
            data,
          }
        }),
      )
      .run()
      .pipe(Effect.orDie)
    yield* Bus.reserveSequence(db, sessionID, latest + messages.length)
  })

const loaded = (session: Session.Info, messages: readonly PresentedMessage[], selected = resolved) => ({
  session,
  messages,
  model: selected,
  agent: { id: Agent.defaultID, info: Agent.Info.default(Agent.defaultID) },
  initial: [{ key: Instructions.Key.make("test/session"), text: "Session instructions" }],
  tools: { definitions: [], execute: () => Effect.die("Compaction must not execute tools") },
})

/** Opens the compaction's message as the runner does when it delivers `/compact`, then compacts. */
const compactManually = (session: Session.Info, messages: readonly PresentedMessage[], selected = resolved) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const compaction = yield* SessionCompaction.Service
    const inputID = SessionMessage.ID.create()
    yield* bus.publish(SessionEvent.Compaction.Started, { sessionID: session.id, reason: "manual", inputID })
    return yield* compaction.compact({ reason: "manual", context: loaded(session, messages, selected), inputID })
  })
