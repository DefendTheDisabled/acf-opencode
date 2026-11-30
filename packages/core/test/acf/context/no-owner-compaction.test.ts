/**
 * No-owner compaction differential: CP-ocp-097 §17.8 "No owner, byte-equal".
 *
 * With no context-management plugin registered, every compaction path is upstream's: the provider request bytes and
 * the stored rows (including the compaction row) are what upstream v2.4.3 produces, apart from the ACF deltas listed
 * below. The same holds with an unrelated plugin that failed, is still pending, or was dropped by the config scan.
 *
 * `no-owner-compaction.golden.json` holds what the v2.4.3 merge build produced for each scenario below. It was
 * accepted against two references, with every difference classified and the classification independently reviewed:
 * - Upstream v2.4.3 (4e517ca498), running this file there (its retry-settings node removed; the Q-AT cases do not
 *   apply). Only these ACF deltas differ, each with the content-length it moves:
 *   - the harness line naming background-result, subagent and shell notices, in place of upstream's
 *     background-result line (#64971);
 *   - the `<system-update>` harness line also naming `<system-reminder>` blocks, the older form (21b6be1acd);
 *   - on Anthropic summary requests, the cache marker on the last history message rather than on the summary
 *     instruction, which is request-only (CP-ocp-074 K1, V2-13);
 *   - `_acf_message_update` rows, the S14 change log (V2-26).
 * - The previous golden, recorded at b38510de75. Only the `<system-reminder>` clause differs (21b6be1acd): +50 bytes
 *   of system text and content-length in each of the 13 requests, no other field and no stored row. The golden before
 *   that one (the pre-Part-2 build 4aebc2f739 with upstream #64544 ported) differed only by upstream v2.4.3 changes:
 *   `<system-update>` in the harness lines (#65034); the background-result line (#64971, as reworded above); the
 *   worktree hint only when a session-move tool is available (#64515, #65080), so absent from these tool-less
 *   requests, and the cache marker then on the last remaining system block; no `metadata` on stored native-window
 *   messages (#61018); an overflow summary sent as a text transcript (#61015).
 *
 * Compared, per scenario: every request to the model hosts (method, url, every header but the per-request trace
 * headers, and the exact body text), and every row of every non-empty table except `migration` and `project`, with
 * JSON columns compared structurally and key order significant. `time_updated` is excluded: the database stamps it
 * from the wall clock. Event and message ids are minted by the fixture Bus (durable events only) or explicit, and
 * the clock is the test clock, so a changed id, sequence number or timestamp is a real difference.
 *
 * Not covered: the session runner (its loadContext and manual-path owner resolution) is not exercised, since runner
 * ids are random. The `plugins/` entries run the production plugin graph, so their request bytes include the builtin
 * plugins' system-prompt text and move if that text is edited on purpose.
 *
 * Regenerating the golden: replace the file with `{}`, run this file, and copy the block printed between
 * `NO-OWNER GOLDEN BEGIN` and `NO-OWNER GOLDEN END`. The new file counts only once every difference from the previous
 * golden, and from the same file run on the upstream release the build is based on, is classified as an upstream
 * change or a deliberate ACF delta and that classification has been reviewed independently.
 */
import { afterAll, expect, test } from "bun:test"
import { LanguageModel } from "@opencode/ai/effect"
import { AnthropicMessages } from "@opencode/ai/protocols"
import { OpenAI } from "@opencode/ai/providers"
import { Auth } from "@opencode/ai/route"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigPluginSource } from "@opencode/core/config/plugin/source"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Instance } from "@opencode/core/instance"
import { Instructions } from "@opencode/core/instructions/index"
import { Location } from "@opencode/core/location"
import { Mcp } from "@opencode/core/mcp/index"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRetrySettings } from "@opencode/core/session/retry-settings"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Snapshot } from "@opencode/core/snapshot"
import { Document, Info, type Entry } from "@opencode/schema/config"
import { Event } from "@opencode/schema/event"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Npm } from "@opencode/util/npm"
import { sql } from "drizzle-orm"
import { Context, DateTime, Deferred, Effect, Fiber, Layer, Option, Schema, Stream } from "effect"
import { HttpClientRequest } from "effect/http"
import { handlerLayer } from "../../../../ai/test/lib/http"
import { sseEvents } from "../../../../ai/test/lib/sse"
import { tempGlobalLayer } from "../../fixture/global"
import { tempLocationLayer } from "../../fixture/location"
import { emptyMcpLayer } from "../../fixture/mcp"
import { offlineModels } from "../../fixture/models"
import { tmpdir } from "../../fixture/tmpdir"
import { testEffect } from "../../lib/effect"
import golden from "./no-owner-compaction.golden.json"

const hex = (n: number) => n.toString(16).padStart(12, "0")
const messageID = (n: number) => SessionMessage.ID.make(`msg_${hex(n)}FixtureMessage`)
const sessionID = Session.ID.make("ses_stock_compaction")
const text = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

// ---- models ----

const capabilities = { tools: true, input: ["text"], output: ["text"] } satisfies Parameters<
  typeof SessionRunnerModel.resolved
>[1]["capabilities"]
const limit = { context: 200_000, output: 32_000 }

const summary = SessionRunnerModel.resolved(
  AnthropicMessages.route
    .with({
      provider: "anthropic",
      endpoint: { baseURL: "https://anthropic.test/v1/" },
      auth: Auth.header("x-api-key", "fixture-key"),
    })
    .model({ provider: "anthropic", id: "claude-fixture" }),
  { capabilities, cost: [], limit },
)
const responses = OpenAI.configure({ apiKey: "fixture-key", baseURL: "https://openai.test/v1" }).responses(
  "gpt-5.4-mini",
)
const trigger = SessionRunnerModel.resolved(responses, {
  capabilities,
  cost: [],
  limit,
  compaction: { type: "native" },
})
const endpoint = SessionRunnerModel.resolved(
  LanguageModel.update(responses, {
    route: responses.route.with({ compact: { endpoint: responses.route.compact.endpoint } }),
  }),
  { capabilities, cost: [], limit, compaction: { type: "native" } },
)

// ---- scripted provider replies ----

type Reply = { readonly body: string; readonly json: boolean }
const sse = (body: string): Reply => ({ body, json: false })
const json = (value: unknown): Reply => ({ body: JSON.stringify(value), json: true })
const written = (value: string) =>
  sse(
    sseEvents(
      {
        type: "message_start",
        message: {
          id: "msg_fixture",
          role: "assistant",
          type: "message",
          model: "claude-fixture",
          content: [],
          usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: value } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 6 } },
      { type: "message_stop" },
    ),
  )
const checkpoint = (value: string) => ({
  type: "compaction",
  id: `cmp_${value}`,
  encrypted_content: `encrypted_${value}`,
})
const usage = { input_tokens: 20, output_tokens: 4, total_tokens: 24 }
const completed = (value: string) =>
  sse(
    `data: ${JSON.stringify({
      type: "response.completed",
      response: { id: `resp_${value}`, status: "completed", output: [checkpoint(value)], usage },
    })}\n\n`,
  )
const replacement = (value: string) =>
  json({
    id: "compact_endpoint",
    object: "response.compaction",
    output: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "endpoint retained" }] },
      checkpoint(value),
    ],
    usage,
  })

// ---- wire capture ----

type Call = {
  readonly method: string
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
}
type WireState = { readonly calls: Call[]; readonly replies: Reply[] }
class Wire extends Context.Service<Wire, WireState>()("test/NoOwnerCompactionWire") {}

/** Only the model hosts are compaction traffic; builtin provider plugins also probe loopback model servers. */
const hosts = new Set(["anthropic.test", "openai.test"])
/** Tracing headers carry a fresh random trace per request; every other header is part of the request. */
const tracing = new Set(["b3", "traceparent"])
const http = (wire: WireState) =>
  handlerLayer((input) =>
    Effect.gen(function* () {
      const web = yield* HttpClientRequest.toWeb(input.request).pipe(Effect.orDie)
      if (!hosts.has(new URL(web.url).hostname)) return input.respond("unavailable", { status: 500 })
      wire.calls.push({
        method: web.method,
        url: web.url,
        headers: Object.fromEntries(
          [...web.headers.entries()].filter(([name]) => !tracing.has(name)).sort((a, b) => text(a[0], b[0])),
        ),
        body: input.text,
      })
      const reply = wire.replies.shift()
      if (!reply) return input.respond("no scripted reply", { status: 500 })
      return input.respond(reply.body, {
        status: 200,
        headers: { "content-type": reply.json ? "application/json" : "text/event-stream" },
      })
    }),
  )

/**
 * Compaction derives its running row id from the event it publishes, so durable event ids must be reproducible.
 * Ephemeral events (stream deltas) are not minted: they must not shift the durable ids. Compaction publishes through
 * `publish` only.
 */
const deterministic = Bus.configured({ persist: true }).mapLayer((layer) =>
  Layer.effect(
    Bus.Service,
    Effect.gen(function* () {
      const base = yield* Bus.Service
      const state = { next: 0 }
      const mint = () => {
        state.next += 1
        return Event.ID.make(`evt_${hex(state.next)}FixtureEvent00`)
      }
      const publish: Bus.Interface["publish"] = (definition, data, options) =>
        definition.durability === "durable" && options?.id === undefined
          ? Effect.suspend(() => base.publish(definition, data, { ...options, id: mint() }))
          : base.publish(definition, data, options)
      return Bus.Service.of({ ...base, publish })
    }),
  ).pipe(Layer.provide(layer)),
)

// ---- graphs ----

/** The compaction service on its own: no plugin machinery at all. */
const lean = Layer.unwrap(
  Effect.sync(() => {
    const wire: WireState = { calls: [], replies: [] }
    return AppNodeBuilder.build(
      LayerNode.group([
        Database.node,
        Bus.node,
        SessionProjector.node,
        SessionStore.node,
        SessionCompaction.node,
        SessionRetrySettings.node,
        SessionModelRequest.node,
        PluginHooks.node,
      ]),
      [
        Bus.node.replace(deterministic),
        LayerNodePlatform.httpClient.replace(http(wire)),
        Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
      ],
    ).pipe(Layer.provideMerge(Layer.succeed(Wire, wire)))
  }),
)
const plain = testEffect(lean)

type Gate = { readonly entered: Deferred.Deferred<void> }
class Pending extends Context.Service<Pending, Gate>()("test/NoOwnerCompactionPending") {}

/** The production plugin graph, with configured plugins; `hang` makes a package install that never finishes. */
const plugged = (entries: Entry[], hang: boolean) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const wire: WireState = { calls: [], replies: [] }
      const config = Config.testLayer(entries)
      const entered = yield* Deferred.make<void>()
      const empty = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
      )
      const npm = Layer.succeed(
        Npm.Service,
        Npm.Service.of({
          add: (name) =>
            hang
              ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.fail(new Npm.InstallFailedError({ add: [name], dir: "", cause: new Error("unexpected add") })),
          resolve: (name) => Effect.succeed({ directory: empty.path, name }),
          check: () => Effect.succeed(false),
          update: (name) =>
            Effect.fail(new Npm.InstallFailedError({ add: [name], dir: "", cause: new Error("unexpected update") })),
          which: () => Effect.undefined,
          follows: () => Effect.succeed(false),
          reject: () => Effect.succeed(false),
        }),
      )
      return AppNodeBuilder.build(
        LayerNode.group([
          Instance.graph,
          ConfigPluginSource.node,
          Database.node,
          Bus.node,
          SessionProjector.node,
          SessionStore.node,
          SessionRetrySettings.node,
          SessionModelRequest.node,
          PluginHooks.node,
        ]),
        [
          Bus.node.replace(deterministic),
          LayerNodePlatform.httpClient.replace(http(wire)),
          Location.node.replace(tempLocationLayer),
          Config.node.replace(config),
          Npm.node.replace(npm),
          Mcp.node.replace(emptyMcpLayer),
          Global.node.replace(tempGlobalLayer),
          Snapshot.node.replace(Snapshot.noopLayer),
          offlineModels,
        ],
      ).pipe(
        Layer.provideMerge(config),
        Layer.provideMerge(Layer.succeed(Wire, wire)),
        Layer.provideMerge(Layer.succeed(Pending, { entered })),
      )
    }),
  )

// ---- fixture conversation ----

const user = (n: number, value: string) =>
  SessionMessage.User.make({
    id: messageID(n),
    type: "user",
    text: value,
    time: { created: DateTime.makeUnsafe(0) },
  })
const assistant = (model: SessionRunnerModel.Resolved, n: number, value: string, input: number) =>
  Schema.decodeUnknownSync(SessionMessage.Assistant)({
    id: messageID(n),
    type: "assistant",
    agent: Agent.defaultID,
    model: { id: model.ref.id, providerID: model.ref.providerID },
    content: [{ type: "text", text: value }],
    tokens: { input, output: 2_000, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, completed: 0 },
  })

/** The latest assistant reply reports `measured` prompt tokens, as the provider does. */
const conversation = (model: SessionRunnerModel.Resolved, measured: number) => [
  user(1, "Fix the failing parser test in src/parse.ts"),
  assistant(model, 2, "I will inspect the parser and run the failing test.", 1_200),
  user(3, "Keep the exported names unchanged."),
  assistant(model, 4, "Understood. The change stays internal to the parser.", measured),
  user(5, "Where are we now?"),
]

const rows = (messages: ReadonlyArray<SessionMessage.Info>) =>
  messages.map((message, index) => {
    const { id, type, ...data } = Schema.encodeSync(SessionMessage.Info)(message)
    return {
      id: SessionMessage.ID.make(id),
      session_id: sessionID,
      type,
      seq: index + 1,
      time_created: 0,
      time_updated: 0,
      data,
    }
  })

/** Stores the session and its messages directly, as the existing compaction suites do; returns the stored session. */
const seed = (messages: ReadonlyArray<SessionMessage.Info>) =>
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
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: sessionID,
        directory: "/project",
        title: sessionID,
        version: "test",
        time_created: 0,
        time_updated: 0,
      })
      .run()
      .pipe(Effect.orDie)
    yield* db.insert(SessionMessageTable).values(rows(messages)).run().pipe(Effect.orDie)
    yield* Bus.reserveSequence(db, sessionID, messages.length)
    const store = yield* SessionStore.Service
    const session = yield* store.get(sessionID)
    if (!session) return yield* Effect.die("missing fixture session")
    return session
  })

const loaded = (
  model: SessionRunnerModel.Resolved,
  session: Session.Info,
  messages: ReadonlyArray<SessionMessage.Info>,
) => ({
  session,
  messages,
  model,
  agent: { id: Agent.defaultID, info: Agent.Info.default(Agent.defaultID) },
  initial: [{ key: Instructions.Key.make("fixture/session"), text: "Session instructions" }],
  tools: { definitions: [], execute: () => Effect.die("Compaction must not execute tools") },
})

// ---- observation ----

type Row = Readonly<Record<string, unknown>>
type Observed = {
  readonly requests: ReadonlyArray<Call>
  readonly tables: Readonly<Record<string, ReadonlyArray<Row>>>
}

/** `time_updated` is a database wall-clock stamp (Drizzle `$onUpdate`), not product content. */
const volatile = new Set(["time_updated"])
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const parsed = (value: unknown): unknown =>
  typeof value === "string" && /^[{[]/.test(value) ? Option.getOrElse(decode(value), () => value) : value
const clean = (row: Row): Row =>
  Object.fromEntries(
    Object.entries(row)
      .filter(([key]) => !volatile.has(key))
      .map(([key, value]) => [key, parsed(value)]),
  )
const position = (row: Row) => (typeof row.seq === "number" ? row.seq : 0)
const order = (a: Row, b: Row) => position(a) - position(b) || text(JSON.stringify(a), JSON.stringify(b))

/** `migration` grows with every schema change and `project` is fixture setup; every other table is compared. */
const listing = sql`select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not in ('migration', 'project') order by name`

const snapshot = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  const wire = yield* Wire
  const names = yield* db.all<{ name: string }>(listing).pipe(Effect.orDie)
  const tables: Record<string, ReadonlyArray<Row>> = {}
  for (const table of names) {
    const found = yield* db.all<Row>(sql.raw(`select * from "${table.name}"`)).pipe(Effect.orDie)
    if (found.length === 0) continue
    tables[table.name] = found.map(clean).sort(order)
  }
  const observed: Observed = { requests: [...wire.calls], tables }
  return observed
})

// ---- comparison ----

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** First difference between the recorded baseline and an observation, or undefined when they are identical. */
const difference = (expected: unknown, actual: unknown, path: string): string | undefined => {
  if (Object.is(expected, actual)) return undefined
  if (typeof expected === "string" && typeof actual === "string") {
    const found = expected.split("").findIndex((char, index) => char !== actual[index])
    const at = found === -1 ? Math.min(expected.length, actual.length) : found
    const around = (value: string) => JSON.stringify(value.slice(Math.max(0, at - 40), at + 40))
    return `${path}: text differs at index ${at} (expected ${expected.length} chars, actual ${actual.length}): expected ${around(expected)} actual ${around(actual)}`
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) return `${path}: expected ${expected.length} items, actual ${actual.length}`
    return expected
      .map((item, index) => difference(item, actual[index], `${path}[${index}]`))
      .find((found) => found !== undefined)
  }
  if (isRecord(expected) && isRecord(actual)) {
    const names = Object.keys(expected)
    if (names.join("\n") !== Object.keys(actual).join("\n"))
      return `${path}: expected keys [${names.join(", ")}], actual keys [${Object.keys(actual).join(", ")}]`
    return names
      .map((name) => difference(expected[name], actual[name], `${path}.${name}`))
      .find((found) => found !== undefined)
  }
  return `${path}: expected ${JSON.stringify(expected)}, actual ${JSON.stringify(actual)}`
}

const baseline: Readonly<Record<string, unknown>> = golden
const recorded = new Map<string, Observed>()
const flagged = new Set<string>()

/** A session with no context row and no owner is native: nothing may create enrollment or context rows. */
const contexts = (observed: Observed) => Object.keys(observed.tables).filter((name) => name.startsWith("_acf_context"))

/** `record` is false for observations that must equal an entry another test already records. */
const verify = (key: string, observed: Observed, record = true) => {
  if (record) recorded.set(key, observed)
  const expected = baseline[key]
  const found = expected === undefined ? `${key}: no recorded baseline` : difference(expected, observed, key)
  if (found !== undefined) flagged.add(key)
  expect(contexts(observed)).toEqual([])
  expect(found).toBeUndefined()
}

afterAll(() => {
  if (flagged.size === 0) return
  const entries = [...recorded].sort((a, b) => text(a[0], b[0]))
  console.log(`NO-OWNER GOLDEN BEGIN\n${JSON.stringify(Object.fromEntries(entries), null, 2)}\nNO-OWNER GOLDEN END`)
})

// ---- scenarios ----

/** Deliberate differences for the controls; the recorded scenarios use none. */
type Variation = { readonly measured?: number; readonly auto?: boolean }

const configured = (variation: Variation | undefined) =>
  Effect.gen(function* () {
    const auto = variation?.auto
    const compaction = yield* SessionCompaction.Service
    if (auto !== undefined) yield* compaction.transform((editor) => editor.configure({ auto }))
  })

const manual = (model: SessionRunnerModel.Resolved, answer: Reply, variation?: Variation) =>
  Effect.gen(function* () {
    const wire = yield* Wire
    wire.replies.push(answer)
    const messages = conversation(model, variation?.measured ?? 1_500)
    const session = yield* seed(messages)
    yield* configured(variation)
    const bus = yield* Bus.Service
    const compaction = yield* SessionCompaction.Service
    const inputID = messageID(100)
    yield* bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID })
    const result = yield* compaction.compact({ reason: "manual", context: loaded(model, session, messages), inputID })
    expect(result).toEqual({ status: "completed" })
  })

const automatic = (
  model: SessionRunnerModel.Resolved,
  reason: "auto" | "overflow",
  answer: Reply,
  variation?: Variation,
) =>
  Effect.gen(function* () {
    const wire = yield* Wire
    wire.replies.push(answer)
    const messages = conversation(model, variation?.measured ?? 172_000)
    const session = yield* seed(messages)
    yield* configured(variation)
    const compaction = yield* SessionCompaction.Service
    const context = loaded(model, session, messages)
    const result = yield* compaction.compact({ reason, context, estimate: SessionCompaction.estimatePrompt(context) })
    expect(result.status).toEqual(variation?.auto === false ? "skipped" : "completed")
  })

/** Precompute holds a summary of the early messages; a later automatic compaction consumes it without a second request. */
const precomputed = Effect.gen(function* () {
  const wire = yield* Wire
  wire.replies.push(written("## Objective\n- precomputed summary"))
  const messages = [
    ...conversation(summary, 150_000),
    assistant(summary, 6, "Working on it.", 172_000),
    user(7, "Continue."),
  ]
  const session = yield* seed(messages)
  const bus = yield* Bus.Service
  const compaction = yield* SessionCompaction.Service
  yield* compaction.transform((editor) => editor.configure({ background: true }))
  const first = loaded(summary, session, messages.slice(0, 5))
  const billed = yield* bus
    .subscribe(SessionEvent.UsageRecorded)
    .pipe(Stream.runHead, Effect.forkScoped({ startImmediately: true }))
  yield* compaction.precompute(Effect.succeed(first), SessionCompaction.estimatePrompt(first))
  yield* Fiber.join(billed)
  expect(wire.calls).toHaveLength(1)
  const second = loaded(summary, session, messages)
  const result = yield* compaction.compact({
    reason: "auto",
    context: second,
    estimate: SessionCompaction.estimatePrompt(second),
  })
  expect(result).toEqual({ status: "completed" })
  expect(wire.calls).toHaveLength(1)
})

/** Upstream skips precompute for native checkpoints: no request, and nothing stored beyond the seeded conversation. */
const nativePrecompute = Effect.gen(function* () {
  const wire = yield* Wire
  const messages = conversation(trigger, 150_000)
  const session = yield* seed(messages)
  const compaction = yield* SessionCompaction.Service
  yield* compaction.transform((editor) => editor.configure({ background: true }))
  const context = loaded(trigger, session, messages)
  yield* compaction.precompute(Effect.succeed(context), SessionCompaction.estimatePrompt(context))
  expect(wire.calls).toHaveLength(0)
})

const summaries = {
  "summary-manual": manual(summary, written("## Objective\n- manual summary")),
  "summary-auto": automatic(summary, "auto", written("## Objective\n- auto summary")),
  "summary-overflow": automatic(summary, "overflow", written("## Objective\n- overflow summary")),
  "summary-precompute": precomputed,
}
const natives = {
  "native-trigger-manual": manual(trigger, completed("1")),
  "native-trigger-auto": automatic(trigger, "auto", completed("1")),
  "native-trigger-overflow": automatic(trigger, "overflow", completed("1")),
  "native-endpoint-manual": manual(endpoint, replacement("1")),
  "native-precompute-skipped": nativePrecompute,
}
const stock = { ...summaries, ...natives }
/** With a broken plugin: every summary trigger plus one native path, which share the compaction gate. */
const broken = { ...summaries, "native-trigger-manual": natives["native-trigger-manual"] }

for (const [name, selected, answer] of [
  ["trigger", trigger, completed("qat")],
  ["endpoint", endpoint, replacement("qat")],
] as const)
  plain.effect(`Q-AT actual native ${name} request excludes the note and retains ordinary synthetic input`, () =>
    Effect.gen(function* () {
      const session = yield* seed(conversation(selected, 1_500))
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      const wire = yield* Wire
      const compaction = yield* SessionCompaction.Service
      yield* bus.publish(SessionEvent.Synthetic, { sessionID, text: "QAT native ordinary control" })
      yield* bus.publish(SessionEvent.Synthetic, {
        sessionID,
        text: "QAT native note sentinel",
        description: "QAT native title sentinel",
        metadata: { acf: { userOnly: true } },
      })
      const messages = yield* store.context(sessionID)
      const inputID = messageID(100)
      wire.replies.push(answer)
      yield* bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID })
      expect(
        yield* compaction.compact({ reason: "manual", context: loaded(selected, session, messages), inputID }),
      ).toEqual({ status: "completed" })
      expect(wire.calls).toHaveLength(1)
      expect(wire.calls[0]!.body.includes("QAT native ordinary control")).toBe(true)
      expect(wire.calls[0]!.body.includes("QAT native note sentinel")).toBe(false)
      expect(wire.calls[0]!.body.includes("QAT native title sentinel")).toBe(false)
    }),
  )

for (const [name, run] of Object.entries(stock))
  plain.effect(`lean/${name}`, () =>
    Effect.gen(function* () {
      yield* run
      verify(`lean/${name}`, yield* snapshot)
    }),
  )

// ---- unrelated plugin states ----

/** A configured absolute path that does not exist: the scan keeps it and loading it fails. */
const missing = "/nonexistent/unrelated-plugin-directory"
/** A configured path that is a file: the scan drops it. */
const dropped = import.meta.path
/** A package spec whose install never finishes: activation stays pending. */
const installing = "unrelated-package-pending-install"

type State = "none" | "failed" | "dropped" | "pending"
const states: Record<State, { readonly plugins: string[]; readonly hang: boolean }> = {
  none: { plugins: [], hang: false },
  failed: { plugins: [missing], hang: false },
  dropped: { plugins: [dropped], hang: false },
  pending: { plugins: [installing], hang: true },
}

type Standing = {
  readonly configured: string[]
  readonly scanned: string[]
  readonly listed: string[]
  readonly installing: boolean
}

/** What the plugin system did with the configured plugin: the state under test must really exist. */
const standing = Effect.gen(function* () {
  const plugins = yield* Plugin.Service
  const source = yield* ConfigPluginSource.Service
  const config = yield* Config.Service
  const gate = yield* Pending
  const listed = (yield* plugins.list()).filter((item) => item.source.type !== "builtin")
  const observed: Standing = {
    configured: (yield* config.entries()).flatMap((entry) =>
      entry.type === "document"
        ? (entry.info.plugins ?? []).map((plugin) => (typeof plugin === "string" ? plugin : plugin.package))
        : [],
    ),
    scanned: (yield* Effect.scoped(source.operations())).map((operation) => operation.target),
    listed: listed.map((item) => item.state.status),
    installing: yield* Deferred.isDone(gate.entered),
  }
  return observed
})
const expectation: Record<State, Standing> = {
  none: { configured: [], scanned: [], listed: [], installing: false },
  failed: { configured: [missing], scanned: [missing], listed: ["failed"], installing: false },
  dropped: { configured: [dropped], scanned: [], listed: [], installing: false },
  pending: { configured: [installing], scanned: [installing], listed: [], installing: true },
}

for (const state of ["none", "failed", "dropped", "pending"] as const) {
  const sandbox = testEffect(
    plugged(
      [new Document({ type: "document", info: new Info({ plugins: states[state].plugins }) })],
      states[state].hang,
    ),
  )
  for (const [name, run] of Object.entries(broken))
    sandbox.effect(`plugins/${state}/${name}`, () =>
      Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        const gate = yield* Pending
        // A pending install never settles activation, so wait for the install to start instead.
        yield* state === "pending" ? Deferred.await(gate.entered) : plugins.awaitActivation
        expect(yield* standing).toEqual(expectation[state])
        yield* run
        verify(`plugins/${name}`, yield* snapshot, state === "none")
      }),
    )
}

// ---- controls: the comparison above must reject deliberate differences ----

const alter = (observed: Observed, change: (call: Call) => Call): Observed => ({
  ...observed,
  requests: observed.requests.map((call, index) => (index === 0 ? change(call) : call)),
})
const flip = (value: string) => {
  const at = Math.floor(value.length / 2)
  return `${value.slice(0, at)}${value[at] === "~" ? "!" : "~"}${value.slice(at + 1)}`
}
const reverse = (row: Row): Row => Object.fromEntries(Object.entries(row).reverse())
const against = (key: string, observed: Observed) => difference(baseline[key], observed, key)
/** One part (`requests` or `tables`) of a recorded entry. */
const part = (key: string, name: keyof Observed) => {
  const entry = baseline[key]
  return isRecord(entry) ? entry[name] : undefined
}

plain.effect("controls: the comparison accepts the genuine observation and rejects each structural difference", () =>
  Effect.gen(function* () {
    yield* stock["summary-manual"]
    const genuine = yield* snapshot
    const key = "lean/summary-manual"
    expect(against(key, genuine)).toBeUndefined()
    // One byte inside the request body.
    const flipped = alter(genuine, (call) => ({ ...call, body: flip(call.body) }))
    expect(against(key, flipped)).toMatch(/^lean\/summary-manual\.requests\[0\]\.body: text differs at index \d+/)
    // A header added to, and one removed from, the request.
    const added = alter(genuine, (call) => ({ ...call, headers: { ...call.headers, extra: "1" } }))
    expect(against(key, added)).toMatch(/\.requests\[0\]\.headers: expected keys/)
    const removed = alter(genuine, (call) => ({
      ...call,
      headers: Object.fromEntries(Object.entries(call.headers).slice(1)),
    }))
    expect(against(key, removed)).toMatch(/\.requests\[0\]\.headers: expected keys/)
    // A missing and a repeated request.
    expect(against(key, { ...genuine, requests: [] })).toMatch(/\.requests: expected 1 items, actual 0/)
    const repeated = { ...genuine, requests: [...genuine.requests, ...genuine.requests] }
    expect(against(key, repeated)).toMatch(/\.requests: expected 1 items, actual 2/)
    // Same values in another key order, and one changed stored value.
    const stored = genuine.tables.session_message
    const reordered = { ...genuine, tables: { ...genuine.tables, session_message: stored.map(reverse) } }
    expect(against(key, reordered)).toMatch(/\.tables\.session_message\[0\]: expected keys/)
    const shifted = stored.map((row) => ({ ...row, seq: Number(row.seq) + 1 }))
    const changed = { ...genuine, tables: { ...genuine.tables, session_message: shifted } }
    expect(against(key, changed)).toMatch(/\.tables\.session_message\[0\]\.seq: expected 1, actual 2/)
    // A table the build should not have written, and a context row in particular.
    const extra = { ...genuine, tables: { ...genuine.tables, _acf_context_session: [{ session_id: sessionID }] } }
    expect(against(key, extra)).toMatch(/\.tables: expected keys/)
    expect(contexts(extra)).toEqual(["_acf_context_session"])
    expect(contexts(genuine)).toEqual([])
  }),
)

plain.effect("controls: a different summary text is a stored-row difference, not a request difference", () =>
  Effect.gen(function* () {
    yield* manual(summary, written("## Objective\n- a different summary"))
    const varied = yield* snapshot
    expect(against("lean/summary-manual", varied)).toMatch(/^lean\/summary-manual\.tables\./)
    expect(difference(part("lean/summary-manual", "requests"), varied.requests, "requests")).toBeUndefined()
  }),
)

plain.effect("controls: a different measured prompt size reaches the request bytes", () =>
  Effect.gen(function* () {
    yield* automatic(summary, "auto", written("## Objective\n- auto summary"), { measured: 175_000 })
    expect(against("lean/summary-auto", yield* snapshot)).toMatch(
      /^lean\/summary-auto\.requests\[0\]\.body: text differs/,
    )
  }),
)

plain.effect("controls: a different compaction setting is a request difference", () =>
  Effect.gen(function* () {
    yield* automatic(summary, "auto", written("## Objective\n- auto summary"), { auto: false })
    expect(against("lean/summary-auto", yield* snapshot)).toMatch(
      /^lean\/summary-auto\.requests: expected 1 items, actual 0/,
    )
  }),
)

plain.effect("controls: a different native checkpoint is a stored-row difference, not a request difference", () =>
  Effect.gen(function* () {
    yield* manual(trigger, completed("2"))
    const varied = yield* snapshot
    expect(against("lean/native-trigger-manual", varied)).toMatch(/^lean\/native-trigger-manual\.tables\./)
    expect(difference(part("lean/native-trigger-manual", "requests"), varied.requests, "requests")).toBeUndefined()
  }),
)

test("the recorded baseline holds exactly the scenarios this file runs", () => {
  const keys = [
    ...Object.keys(stock).map((name) => `lean/${name}`),
    ...Object.keys(broken).map((name) => `plugins/${name}`),
  ]
  expect(Object.keys(baseline).sort()).toEqual(keys.sort())
})
