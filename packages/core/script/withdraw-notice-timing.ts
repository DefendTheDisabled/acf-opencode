// Author: Associate-Opus 2026-11-27T05:09:21-06:00
// CP-ocp-124 section 7.3: in-process timing of a plugin's notice withdrawal against a one-row context mask.
// A manual instrument, never part of a test suite. Measured runs only under a host-queue timing claim, named with
// --claim. --verify drives every path, witness and gate at small sizes and reports no timing statistics.
//
// Native seams only. Withdrawal: Session.withdrawNotice -> NoticeWithdraw.withdraw (span opens just before the inbox
// lock is requested) -> NoticeWithdraw.locked (opens after acquisition, closes after the mutation and its
// notification). Mask: ctx.context.commit -> ContextStore.session (first read inside the commit lock) ->
// ContextCommit.prepare -> Committed -> cache-hold invalidation. Each call runs under its own uniquely named sample
// span, and every decomposition checks the exact parent chain back to that span. The busy hold is the real manual
// compaction ownership check under the inbox lock, against a context owner whose owns callback sleeps; a unique model
// variant per sample defeats the owns answer cache, and the callback's own timestamps show it ran for that sample.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { eq, sql } from "drizzle-orm"
import { DateTime, Deferred, Duration, Effect, Exit, Fiber, Layer, Option, References, Schema, Tracer } from "effect"
import type { Scope } from "effect"
import type { CommitInput, CommitResult, ContextDomain } from "@opencode/plugin/effect/acf-context"
import type { SessionDomain } from "@opencode/plugin/effect/session"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { Agent as AgentSchema } from "@opencode/schema/agent"
import { Document, Info } from "@opencode/schema/config"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { ContextStore } from "@opencode/core/acf/context/store"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { Model as ModelService } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { Session } from "@opencode/core/session"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionInboxTable, SessionMessageTable, SessionPartTable } from "@opencode/core/session/sql"
import { Snapshot } from "@opencode/core/snapshot"
import { McpTool } from "@opencode/core/tool/mcp"
import { ToolOutput } from "@opencode/core/tool-output"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { handlerLayer } from "../../ai/test/lib/http"
import { frames, model, outputs } from "../test/fixture/cache-hold"
import { makePluginRunnerTestLayer } from "../test/plugin/fixture"

// ---------------------------------------------------------------------------------------------------------------
// Arguments and guards
// ---------------------------------------------------------------------------------------------------------------

const flag = (name: string) => Bun.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
const numbers = (name: string, fallback: readonly number[]) =>
  flag(name)
    ?.split(",")
    .map((value) => Number(value)) ?? fallback
const verify = Bun.argv.includes("--verify")
// --root names an existing, disposable run root outside this repository. The run writes its database files under
// root/db and one receipt, created exclusively, so an existing receipt or database is never replaced.
const root = flag("root")
if (!root || !path.isAbsolute(root) || !existsSync(root) || !statSync(root).isDirectory())
  throw new Error("Pass --root=<an existing, absolute run-root folder>")
const inside = path.relative(realpathSync(path.resolve(import.meta.dir, "../../..")), realpathSync(root))
if (inside !== ".." && !inside.startsWith(`..${path.sep}`) && !path.isAbsolute(inside))
  throw new Error("--root must be outside this repository")
const claim = flag("claim")
if (!verify && !claim) throw new Error("A measured run needs --claim=<the host-queue timing claim it runs under>")
const receipt = path.join(root, verify ? "withdraw-notice-verify.json" : "withdraw-notice-timing.json")
if (existsSync(receipt)) throw new Error(`${receipt} exists; use a fresh run root`)
const dbRoot = path.join(root, "db")
mkdirSync(dbRoot, { recursive: false })

const config = {
  sizes: numbers("sizes", verify ? [200] : [1_000, 5_000, 20_000]),
  samples: Number(flag("samples") ?? (verify ? 6 : 200)),
  extra: Number(flag("extra") ?? (verify ? 6 : 60)),
  controls: Number(flag("controls") ?? (verify ? 4 : 40)),
  calibration: Number(flag("calibration") ?? (verify ? 12 : 30)),
  planted: numbers("planted", [0, 20, 40]),
  hold: Number(flag("hold") ?? 40),
  offset: Number(flag("offset") ?? 0),
  admissions: Number(flag("admissions") ?? 2),
  deliveries: Number(flag("deliveries") ?? 1),
  loaders: Number(flag("loaders") ?? 1),
  // Run real background loads, but let the waiter reach the planted hold rather than starving it on the JS thread.
  loadGap: Number(flag("load-gap") ?? 30),
  growth: Number(flag("growth") ?? 0.1),
  reps: Number(flag("reps") ?? (verify ? 1 : 3)),
  seed: Number(flag("seed") ?? 124),
}
assert.ok(config.hold > 5 && config.offset < config.hold, "--offset must leave the planted hold running at launch")

// Fake provider only; no networking reaches beyond this process.
globalThis.fetch = Object.assign(() => Promise.reject(new Error("Networking is forbidden in the CP-124 timing run")), {
  preconnect: fetch.preconnect,
})

// ---------------------------------------------------------------------------------------------------------------
// One clock for every timestamp: process.hrtime, read by the tracer at span creation and end, by callers and by
// listeners. Effect's own span times are kept by NativeSpan but not used.
// ---------------------------------------------------------------------------------------------------------------

const origin = process.hrtime.bigint()
const now = () => Number(process.hrtime.bigint() - origin) / 1e6
const PREFIX = "CP124Timing.sample."
const SAMPLED = new Set([
  "Session.withdrawNotice",
  "NoticeWithdraw.withdraw",
  "NoticeWithdraw.locked",
  "Session.synthetic",
  "ContextStore.session",
  "ContextCommit.prepare",
  "Session.get",
])
const HOLDER = new Set(["SessionInbox.nextPromotable", "SessionContext.select", "ContextOwnership.resolve"])

class Recorded extends Tracer.NativeSpan {
  readonly startMs = now()
  endMs: number | undefined = undefined
  override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
    this.endMs = now()
    super.end(endTime, exit)
  }
}
type Op = "withdraw" | "mask" | "admit"
interface Bucket {
  readonly op: Op
  readonly signal: Deferred.Deferred<void>
  readonly spans: Recorded[]
  sample?: Recorded
}
const buckets = new Map<number, Bucket>()
const bySample = new Map<Tracer.AnySpan, Bucket>()
const holder: Recorded[] = []
const parentOf = (span: Tracer.AnySpan | undefined) =>
  span?._tag === "Span" ? Option.getOrUndefined(span.parent) : undefined
const owning = (span: Tracer.AnySpan | undefined, depth = 0): Bucket | undefined =>
  span === undefined || depth > 24 ? undefined : (bySample.get(span) ?? owning(parentOf(span), depth + 1))

const tracer = Tracer.make({
  span(options) {
    const sample = options.name.startsWith(PREFIX)
    if (!sample && !SAMPLED.has(options.name) && !HOLDER.has(options.name)) return new Tracer.NativeSpan(options)
    const span = new Recorded(options)
    if (sample) {
      const bucket = buckets.get(Number(options.name.slice(PREFIX.length)))
      if (!bucket) return span
      bucket.sample = span
      bySample.set(span, bucket)
      // A mask or admission has no lock-request span: its concurrent load starts with the call itself.
      if (bucket.op !== "withdraw") Deferred.doneUnsafe(bucket.signal, Exit.void)
      return span
    }
    const parent = parentOf(span)
    if (HOLDER.has(options.name) && parent?._tag === "Span" && parent.name === "SessionRunner.advanceToStep")
      holder.push(span)
    const bucket = owning(parent)
    if (!bucket) return span
    bucket.spans.push(span)
    // The withdrawal is now waiting for (or holding) the inbox lock: release the same-session load behind it.
    if (options.name === "NoticeWithdraw.withdraw") Deferred.doneUnsafe(bucket.signal, Exit.void)
    return span
  },
})

const counter = { sample: 0 }
const open = (op: Op) => {
  const id = ++counter.sample
  const bucket: Bucket = { op, signal: Deferred.makeUnsafe<void>(), spans: [] }
  buckets.set(id, bucket)
  return { id, bucket, name: `${PREFIX}${id}` }
}
const close = (id: number) => {
  const bucket = buckets.get(id)
  buckets.delete(id)
  if (bucket?.sample) bySample.delete(bucket.sample)
}
const children = (bucket: Bucket, parent: Tracer.AnySpan | undefined, name: string) =>
  parent === undefined
    ? []
    : bucket.spans
        .filter((span) => span.name === name && parentOf(span) === parent)
        .toSorted((a, b) => a.startMs - b.startMs)

/** The withdrawal's exact chain: sample -> Session.withdrawNotice -> NoticeWithdraw.withdraw -> NoticeWithdraw.locked. */
const withdrawal = (bucket: Bucket) => {
  const sample = bucket.sample
  const service = children(bucket, sample, "Session.withdrawNotice")
  const outer = children(bucket, service[0], "NoticeWithdraw.withdraw")
  const inner = children(bucket, outer[0], "NoticeWithdraw.locked")
  if (!sample || service.length !== 1 || outer.length !== 1 || inner.length !== 1) return undefined
  if ([sample, service[0], outer[0], inner[0]].some((span) => span!.endMs === undefined)) return undefined
  return {
    t0: sample.startMs,
    t1: sample.endMs!,
    w0: outer[0]!.startMs,
    w1: outer[0]!.endMs!,
    l0: inner[0]!.startMs,
    l1: inner[0]!.endMs!,
  }
}
/** The mask's chain: sample -> first ContextStore.session (inside the commit lock) -> ContextCommit.prepare. */
const masking = (bucket: Bucket) => {
  const sample = bucket.sample
  const reads = children(bucket, sample, "ContextStore.session")
  const prepare = children(bucket, sample, "ContextCommit.prepare")
  if (!sample || sample.endMs === undefined || reads.length === 0 || prepare.length !== 1) return undefined
  if (reads[0]!.startMs > prepare[0]!.startMs || prepare[0]!.endMs === undefined) return undefined
  // CacheHoldInvalidation reads the session (Session.get) before invalidating; the last such read after prepare.
  const invalidation = children(bucket, sample, "Session.get").filter((span) => span.startMs >= prepare[0]!.endMs!)
  return {
    t0: sample.startMs,
    t1: sample.endMs,
    c0: reads[0]!.startMs,
    p0: prepare[0]!.startMs,
    p1: prepare[0]!.endMs,
    invalidation: invalidation.at(-1)?.startMs,
  }
}
/** A first-use admission: sample -> Session.synthetic. */
const admission = (bucket: Bucket) => {
  const sample = bucket.sample
  const service = children(bucket, sample, "Session.synthetic")
  if (!sample || sample.endMs === undefined || service.length !== 1 || service[0]!.endMs === undefined) return undefined
  return { t0: sample.startMs, t1: sample.endMs, s0: service[0]!.startMs, s1: service[0]!.endMs }
}
/** The in-lock gap from inbox scan to session selection includes any activation-readiness wait. */
const readiness = (call: { readonly start: number; readonly end: number }) => {
  const resolve = holder
    .filter((span) => span.name === "ContextOwnership.resolve" && span.startMs <= call.start)
    .filter((span) => (span.endMs ?? Number.POSITIVE_INFINITY) >= call.end)
    .at(-1)
  const parent = parentOf(resolve)
  const select = holder
    .filter((span) => span.name === "SessionContext.select" && parentOf(span) === parent && resolve !== undefined)
    .filter((span) => (span.endMs ?? Number.POSITIVE_INFINITY) <= resolve!.startMs)
    .at(-1)
  const scan = holder
    .filter((span) => span.name === "SessionInbox.nextPromotable" && parentOf(span) === parent && select !== undefined)
    .filter((span) => (span.endMs ?? Number.POSITIVE_INFINITY) <= select!.startMs)
    .at(-1)
  if (!resolve || !select || !scan) return undefined
  return { readiness: select.startMs - scan.endMs!, preOwns: call.start - scan.endMs! }
}

// ---------------------------------------------------------------------------------------------------------------
// Statistics and small helpers
// ---------------------------------------------------------------------------------------------------------------

const round = (value: number) => Math.round(value * 1e4) / 1e4
const summary = (values: readonly number[]) => {
  const sorted = values.filter((value) => Number.isFinite(value)).toSorted((a, b) => a - b)
  if (sorted.length === 0) return { n: 0 }
  // Nearest rank, using the original sample count for every percentile.
  const rank = (p: number) => round(sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!)
  const center = sorted[Math.floor((sorted.length - 1) / 2)]!
  const deviation = sorted.map((value) => Math.abs(value - center)).toSorted((a, b) => a - b)
  return {
    n: sorted.length,
    min: round(sorted[0]!),
    p50: rank(0.5),
    p95: rank(0.95),
    p99: rank(0.99),
    mad: round(deviation[Math.floor((deviation.length - 1) / 2)]!),
    max: round(sorted.at(-1)!),
    mean: round(sorted.reduce((total, value) => total + value, 0) / sorted.length),
  }
}
const median = (values: readonly number[]) => {
  const sorted = values.filter((value) => Number.isFinite(value)).toSorted((a, b) => a - b)
  return sorted.length === 0 ? Number.NaN : sorted[Math.floor((sorted.length - 1) / 2)]!
}
const range = (count: number) => Array.from({ length: count }, (_, index) => index)
const random = (() => {
  const state = { value: config.seed >>> 0 }
  return () => {
    state.value = (state.value + 0x6d2b79f5) >>> 0
    const mixed = Math.imul(state.value ^ (state.value >>> 15), 1 | state.value)
    const next = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296
  }
})()

interface Sample {
  readonly op: "withdraw" | "mask"
  readonly kind: "measured" | "control" | "calibration" | "first-use"
  readonly status: string
  readonly valid: boolean
  readonly reasons: readonly string[]
  readonly rows?: number
  readonly planted?: number
  readonly metrics: Readonly<Record<string, number | undefined>>
}
const gates: Array<{ readonly name: string; readonly pass: boolean; readonly detail: unknown }> = []
const gate = (name: string, pass: boolean, detail: unknown) => {
  gates.push({ name, pass, detail })
  return pass
}

// ---------------------------------------------------------------------------------------------------------------
// The owner callback: plugin code, not a Core hook. A planned call is identified by the model variant the runner
// resolved for it; its start signals the sample driver and its own timestamps witness the planted hold.
// ---------------------------------------------------------------------------------------------------------------

interface Plan {
  readonly delay: number
  readonly started: Deferred.Deferred<void>
  readonly calls: Array<{ readonly start: number; readonly end: number }>
}
const plans = new Map<string, Plan>()
const owns = (_session: unknown, _agent: unknown, ref: Model.Ref) =>
  Effect.gen(function* () {
    const start = now()
    const plan = ref.variant === undefined ? undefined : plans.get(ref.variant)
    if (plan) Deferred.doneUnsafe(plan.started, Exit.void)
    if (plan && plan.delay > 0) yield* Effect.sleep(Duration.millis(plan.delay))
    plan?.calls.push({ start, end: now() })
    return true
  })

// ---------------------------------------------------------------------------------------------------------------
// The Core graph: the native runner layer with a fake provider, an owned file database per layer, and one plugin
// activation "icm" from a local path, so Core binds its writer identity exactly as for the daily install.
// ---------------------------------------------------------------------------------------------------------------

interface ProviderState {
  variant?: string
  readonly requests: Array<{ readonly method: string; readonly url: string; readonly bytes: number; readonly holder?: string }>
}
const base = model()
// Initial fixture configuration: all locations see this before their built-in provider discovery starts.
const fixtureConfig = Config.testLayer([
  new Document({
    type: "document",
    info: new Info({
      cache_hold: { enabled: true },
      providers: Object.fromEntries(["lmstudio", "ollama", "vllm"].map((id) => [id, { settings: { baseURL: "" } }])),
    }),
  }),
])
const resolved = (variant?: string) =>
  variant === undefined
    ? base
    : { ...base, ref: Model.Ref.make({ ...base.ref, variant: Model.VariantID.make(variant) }) }
const layerFor = (file: string, provider: ProviderState) =>
  makePluginRunnerTestLayer([
    Database.node.replace(Database.configured({ path: file })),
    Config.node.replace(fixtureConfig),
    LayerNodePlatform.httpClient.replace(
      handlerLayer((input) =>
        Effect.sync(() => {
          const url = new URL(input.request.url)
          provider.requests.push({
            method: input.request.method,
            url: `${url.origin}${url.pathname}`,
            bytes: Buffer.byteLength(input.text),
            holder: provider.variant,
          })
          return input.respond(frames("end_turn", { input_tokens: 123, output_tokens: 1 }), {
            headers: { "content-type": "text/event-stream" },
          })
        }),
      ),
    ),
    Snapshot.node.replace(Snapshot.noopLayer),
    ToolOutput.node.replace(outputs),
    McpTool.node.replace(Layer.mock(McpTool.Service, { flush: Effect.void, flushWithBootGrace: Effect.void })),
    SessionRunnerModel.node.replace(
      Layer.succeed(SessionRunnerModel.Service, {
        select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
        resolve: () => Effect.succeed(resolved(provider.variant)),
      }),
    ),
    ModelService.node.replace(
      Layer.mock(ModelService.Service, { available: () => Effect.succeed([]), get: () => Effect.succeed(undefined) }),
    ),
  ])

interface Events {
  readonly cancelled: Map<string, { readonly at: number; readonly directory: string | undefined }>
  readonly started: Map<string, number>
  readonly committed: Map<string, number[]>
}
const makeHarness = Effect.fnUntraced(function* (provider: ProviderState) {
  const sessions = yield* Session.Service
  const plugins = yield* Plugin.Service
  const location = yield* Location.Service
  const db = (yield* Database.Service).db
  const bus = yield* Bus.Service
  const store = yield* ContextStore.Service
  const holds = yield* CacheHold.Service
  const runner = yield* SessionRunner.Service
  const admission = yield* SessionInbox.make()
  yield* (yield* SessionCompaction.Service).transform((editor) => editor.configure({ auto: false, buffer: "20%" }))
  yield* (yield* Agent.Service).transform((editor) =>
    editor.update(Agent.defaultID, (agent) => {
      agent.mode = "primary"
    }),
  )
  const bound: { session?: SessionDomain; context?: ContextDomain } = {}
  // A local-path source, as ICM's daily install is: Core derives the writer identity from it at activation.
  const source = path.join(location.directory, "cp124-timing-icm")
  mkdirSync(source, { recursive: true })
  yield* plugins.activate([
    {
      id: "icm",
      revision: "1",
      source: { type: "local", path: source },
      effect: (ctx) =>
        Effect.gen(function* () {
          bound.session = ctx.session
          bound.context = ctx.context
          if (!ctx.context) return
          yield* ctx.context.register({
            owner: "icm",
            api: 1,
            owns,
            labels: null,
            hooks: {
              preRender: () => Effect.void,
              project: () => Effect.succeed({ figure: 123, overTrigger: false }),
              floor: () => Effect.succeed({}),
              prepared: () => Effect.void,
              lifecycle: () => Effect.void,
            },
          })
        }).pipe(Effect.orDie),
    },
  ])
  const domain = bound.session
  const context = bound.context
  if (!domain || !context)
    return yield* Effect.die(new Error("The plugin activation exposed no session or context domain"))
  const withdraw = domain.withdrawNotice
  if (typeof withdraw !== "function")
    return yield* Effect.die(new Error("ctx.session.withdrawNotice is absent: this Core does not carry CP-ocp-124"))
  const events: Events = { cancelled: new Map(), started: new Map(), committed: new Map() }
  yield* Effect.acquireRelease(
    bus.listen((event) =>
      Effect.sync(() => {
        const at = now()
        const data = event.data as { readonly sessionID?: string; readonly inboxID?: string; readonly inputID?: string }
        const envelope = event as { readonly location?: { readonly directory?: string } }
        if (event.type === SessionEvent.InboxCancelled.type && data.inboxID)
          events.cancelled.set(data.inboxID, { at, directory: envelope.location?.directory })
        if (event.type === SessionEvent.Compaction.Started.type && data.inputID) events.started.set(data.inputID, at)
        if (event.type === AcfContextEvent.Committed.type && data.sessionID)
          events.committed.set(data.sessionID, [...(events.committed.get(data.sessionID) ?? []), at])
      }),
    ),
    (unsubscribe) => unsubscribe,
  )
  return { sessions, db, bus, store, holds, runner, admission, location, domain, context, withdraw, provider, events }
})
type Harness = Effect.Success<ReturnType<typeof makeHarness>>

const inLayer = <A, E>(label: string, body: (h: Harness) => Effect.Effect<A, E, Scope.Scope>) => {
  const file = path.join(dbRoot, `${label}.db`)
  if (existsSync(file)) throw new Error(`${file} exists`)
  const provider: ProviderState = { requests: [] }
  return Effect.gen(function* () {
    return yield* body(yield* makeHarness(provider))
  }).pipe(
    Effect.scoped,
    Effect.provide(layerFor(file, provider)),
    Effect.provideService(Tracer.Tracer, tracer),
    Effect.provideService(References.MinimumLogLevel, "Error"),
    Effect.runPromiseExit,
  )
}

// ---------------------------------------------------------------------------------------------------------------
// Sessions: created natively, enrolled to the owner and given cache-hold state by one real fake-provider request,
// then seeded with stored rows (fixture seeding, not measured) and one omit record per 50 rows.
// ---------------------------------------------------------------------------------------------------------------

const ref = Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("test") })
const seedRow = (sessionID: Session.ID, seq: number, index: number, created: DateTime.Utc) => {
  const id = SessionMessage.ID.make(`msg_cp124_${sessionID}_${seq.toString().padStart(8, "0")}`)
  if (index % 2 === 0)
    return SessionMessage.User.make({
      id,
      type: "user",
      text: `question ${seq} ${"input ".repeat(30)}`,
      time: { created },
    })
  return SessionMessage.Assistant.make({
    id,
    type: "assistant",
    agent: AgentSchema.ID.make("build"),
    model: ref,
    finish: "stop",
    content: [
      {
        type: "tool",
        id: `call_${seq}`,
        name: "read",
        state: {
          status: "completed",
          input: { path: `file-${seq}.txt` },
          content: [{ type: "text", text: `result ${seq} ${"payload ".repeat(48)}` }],
        },
        time: { created },
      },
    ],
    time: { created, completed: created },
  })
}
/** The projector's encoding, as test/acf/context/real-fixture inserts it. */
const insert = Effect.fnUntraced(function* (
  h: Harness,
  sessionID: Session.ID,
  seq: number,
  message: SessionMessage.Info,
) {
  const encoded = Schema.encodeSync(SessionMessage.Info)(message)
  const { id: _id, type, ...data } = encoded
  const created = DateTime.toEpochMillis(message.time.created)
  yield* h.db
    .insert(SessionMessageTable)
    .values({
      id: message.id,
      session_id: sessionID,
      type,
      seq,
      time_created: created,
      data: type === "assistant" && "content" in data ? { ...data, content: [] } : data,
    })
    .run()
  if (type === "assistant" && "content" in data)
    for (const [ordinal, item] of data.content.entries())
      yield* h.db
        .insert(SessionPartTable)
        .values({
          message_id: message.id,
          session_id: sessionID,
          ordinal,
          type: item.type,
          call_id: item.type === "tool" ? item.id : null,
          data: item,
          time_created: created,
        })
        .run()
})
const rowCount = (h: Harness, sessionID: Session.ID) =>
  h.db
    .select({ count: sql<number>`count(*)` })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, sessionID))
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((row) => row?.count ?? 0),
    )
const stored = (h: Harness, id: SessionMessage.ID) =>
  h.db
    .select({ seq: SessionMessageTable.seq, session: SessionMessageTable.session_id })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.id, id))
    .get()
    .pipe(Effect.orDie)
const waiting = (h: Harness, id: SessionMessage.ID) =>
  h.db
    .select({ id: SessionInboxTable.id })
    .from(SessionInboxTable)
    .where(eq(SessionInboxTable.id, id))
    .get()
    .pipe(Effect.orDie)
const writerTable = (h: Harness) =>
  h.db.get<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE name = '_acf_notice_writer'`).pipe(Effect.orDie)
const notice = (sessionID: Session.ID, key: string) => ({
  sessionID,
  text: `cp124 timing notice ${key}`,
  metadata: { stored_notice: { producer: "icm", key, kind: "context" } },
})

const enroll = (h: Harness, sessionID: Session.ID, attempt = 0): Effect.Effect<void> =>
  Effect.gen(function* () {
    yield* h.sessions.prompt({ sessionID, text: "enroll", resume: false }).pipe(Effect.orDie)
    yield* h.runner.drain({ sessionID }).pipe(Effect.orDie)
    const state = yield* h.store.session(sessionID)
    if (state?.owner === "icm" && h.holds.epoch(sessionID) !== undefined) return
    if (attempt >= 2)
      return yield* Effect.die(
        new Error(
          `Session not enrolled with cache-hold state (owner ${state?.owner}, epoch ${h.holds.epoch(sessionID)})`,
        ),
      )
    yield* Effect.sleep(Duration.millis(200))
    return yield* enroll(h, sessionID, attempt + 1)
  })

const prepareSession = Effect.fnUntraced(function* (h: Harness, size: number, label: string) {
  const session = yield* h.sessions.create({
    title: `cp124 timing ${label}`,
    location: Location.Ref.make({ directory: h.location.directory, workspaceID: h.location.workspaceID }),
  })
  yield* enroll(h, session.id)
  const latest = yield* Bus.latestSequence(h.db, session.id)
  const created = DateTime.makeUnsafe(Date.now())
  for (const index of range(size))
    yield* insert(h, session.id, latest + 1 + index, seedRow(session.id, latest + 1 + index, index, created))
  yield* Bus.reserveSequence(h.db, session.id, latest + size)
  const state = yield* h.store.session(session.id)
  const records = range(Math.floor(size / 50)).map((block) => ({
    id: `seed-${label}-${block}`,
    kind: "omit" as const,
    intervals: [{ lo: latest + 1 + block * 50, hi: latest + 1 + block * 50 + 39 }],
  }))
  if (records.length > 0) {
    const result = yield* h.context.commit(session.id, {
      base: state?.revision ?? 0,
      author: { kind: "preparation" },
      records,
    })
    if (!result.ok) return yield* Effect.die(new Error(`Seed records refused: ${JSON.stringify(result)}`))
  }
  return { id: session.id, directory: h.location.directory, size, label }
})
type Target = Effect.Success<ReturnType<typeof prepareSession>>

// ---------------------------------------------------------------------------------------------------------------
// Samples
// ---------------------------------------------------------------------------------------------------------------

interface Load {
  readonly intervals: Array<{ readonly start: number; end?: number }>
  readonly bursts: Array<{ readonly kind: "admit" | "deliver"; readonly start: number; readonly end: number }>
}
const inFlight = (intervals: Load["intervals"], from: number, to: number) =>
  intervals.filter((item) => item.start <= to && (item.end ?? Number.POSITIVE_INFINITY) >= from).length
const timed = (load: Load, kind: "admit" | "deliver", effect: Effect.Effect<unknown, unknown>) =>
  Effect.gen(function* () {
    const start = now()
    yield* effect.pipe(Effect.orDie)
    load.bursts.push({ kind, start, end: now() })
  })

// Competing delivery runs the real projector under the same lock, but acts on another receipt. The native race
// tests cover both outcomes on the sampled receipt; this grid measures the successful withdrawal workload.
const deliverNeighbor = (h: Harness, sessionID: Session.ID, inboxID: SessionMessage.ID) =>
  SessionInbox.serialized(sessionID, h.bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID }))
const admitNeighbors = (h: Harness, sessionID: Session.ID, tag: string, count: number) =>
  Effect.forEach(range(count), (index) =>
    h.domain.synthetic(notice(sessionID, `neighbor-${tag}-${index}`)).pipe(Effect.orDie),
  )
const measuredCall = <A>(op: Op, call: Effect.Effect<A, unknown>) => {
  const sample = open(op)
  return {
    sample,
    run: call.pipe(Effect.withSpan(sample.name), Effect.exit, Effect.timeoutOption(Duration.seconds(20))),
  }
}
type Outcome<A> = Option.Option<Exit.Exit<A, unknown>>
const value = <A>(outcome: Outcome<A>) =>
  Option.isSome(outcome) && Exit.isSuccess(outcome.value) ? outcome.value.value : undefined
const failure = <A>(outcome: Outcome<A>) =>
  Option.isNone(outcome) ? "timeout" : Exit.isFailure(outcome.value) ? "error" : undefined

/** A busy holder: admit a real manual-compaction control and run the native drain in the fixture's Location. */
interface Hold {
  readonly tag: string
  readonly plan: Plan
  readonly inputID: string
  readonly started: boolean
  readonly done: Effect.Effect<void>
}
const startHold = Effect.fnUntraced(function* (h: Harness, sessionID: Session.ID, tag: string, delay: number) {
  const plan: Plan = { delay, started: Deferred.makeUnsafe<void>(), calls: [] }
  plans.set(tag, plan)
  h.provider.variant = tag
  // Reuse the fixture's activated Location and model resolver. SessionExecution's wake may resolve another one.
  const control = yield* h.admission
    .admitCompaction({ sessionID, id: SessionMessage.ID.create(), delivery: "queue" })
    .pipe(Effect.orDie)
  const run = yield* h.runner.drain({ sessionID }).pipe(Effect.orDie, Effect.forkScoped)
  const started = yield* Deferred.await(plan.started).pipe(Effect.timeoutOption(Duration.seconds(5)))
  return {
    tag,
    plan,
    inputID: control.id,
    started: Option.isSome(started),
    done: Fiber.join(run).pipe(Effect.asVoid),
  } satisfies Hold
})
const endHold = Effect.fnUntraced(function* (h: Harness, hold: Hold | undefined) {
  if (!hold) return
  yield* hold.done.pipe(Effect.timeout(Duration.seconds(20)), Effect.orDie)
  plans.delete(hold.tag)
  h.provider.variant = undefined
})

interface Run {
  readonly kind: Sample["kind"]
  readonly hold?: { readonly delay: number; readonly offset: number }
  readonly load?: Load & { readonly admissions: number; readonly deliveries: number }
}
const withdrawSample = Effect.fnUntraced(function* (h: Harness, target: Target, tag: string, run: Run) {
  const reasons: string[] = []
  const key = `t-${tag}`
  const receipt = yield* h.domain.synthetic(notice(target.id, key)).pipe(Effect.orDie)
  const neighbors = yield* admitNeighbors(h, target.id, tag, run.load?.deliveries ?? 0)
  const hold = run.hold ? yield* startHold(h, target.id, tag, run.hold.delay) : undefined
  if (hold && !hold.started) reasons.push("holder-not-started")
  if (hold?.started && run.hold!.offset > 0) yield* Effect.sleep(Duration.millis(run.hold!.offset))
  const call = measuredCall("withdraw", h.withdraw({ sessionID: target.id, noticeID: receipt.id, key }))
  const fiber = yield* call.run.pipe(Effect.forkScoped)
  const fibers = run.load
    ? yield* Effect.gen(function* () {
        // The same-session admissions and deliveries enter once the withdrawal is at the lock.
        yield* Deferred.await(call.sample.bucket.signal).pipe(Effect.timeoutOption(Duration.seconds(20)))
        const load = run.load!
        return yield* Effect.forEach(
          [
            ...range(load.admissions).map((index) =>
              timed(load, "admit", h.domain.synthetic(notice(target.id, `l-${tag}-${index}`))),
            ),
            ...neighbors.map((row) => timed(load, "deliver", deliverNeighbor(h, target.id, row.id))),
          ],
          (effect) => effect.pipe(Effect.forkScoped),
        )
      })
    : []
  const outcome = yield* Fiber.join(fiber)
  for (const item of fibers) yield* Fiber.join(item)
  yield* endHold(h, hold)
  const status = value(outcome)?.status ?? failure(outcome) ?? "unknown"
  const times = withdrawal(call.sample.bucket)
  close(call.sample.id)
  if (!times) reasons.push("association")
  if (status !== "withdrawn") reasons.push(`status:${status}`)
  const metrics: Record<string, number | undefined> = {}
  if (times) {
    Object.assign(metrics, {
      preflight: times.w0 - times.t0,
      lockWait: times.l0 - times.w0,
      locked: times.l1 - times.l0,
      release: times.w1 - times.l1,
      postAcquire: times.t1 - times.l0,
      total: times.t1 - times.t0,
    })
    if (status === "withdrawn") {
      const event = h.events.cancelled.get(receipt.id)
      // The notification is inside the inner span, and its envelope routes to the session's Location.
      if (!event || event.at < times.l0 || event.at > times.l1) reasons.push("notification-outside-locked")
      if (event && event.directory !== target.directory) reasons.push("notification-location")
      if ((yield* waiting(h, receipt.id)) !== undefined || (yield* stored(h, receipt.id)) !== undefined)
        reasons.push("withdrawn-row-remains")
    }
  }
  h.events.cancelled.delete(receipt.id)
  if (hold && times) {
    const call0 = hold.plan.calls[0]
    const released = h.events.started.get(hold.inputID)
    h.events.started.delete(hold.inputID)
    if (hold.plan.calls.length !== 1) reasons.push(`owns-calls:${hold.plan.calls.length}`)
    if (!call0) reasons.push("owns-not-run")
    if (call0) {
      Object.assign(metrics, {
        ownsDuration: call0.end - call0.start,
        plantedOverlap: call0.end - times.w0,
        residualAfterHold: times.l0 - call0.end,
        holderTail: released === undefined ? undefined : released - call0.end,
        ...readiness(call0),
      })
      // C1r: this sample's own owns call began before the wait and its locked section ended before acquisition.
      if (run.hold!.delay > 0 && !(call0.start < times.w0 && times.w0 < call0.end && call0.end <= times.l0))
        reasons.push("hold-not-overlapping")
      if (run.hold!.delay > 0 && (released === undefined || released > times.l0 || released < call0.end))
        reasons.push("holder-section-not-before-acquisition")
    }
  }
  if (run.load && times) {
    metrics.loadsInFlight = inFlight(run.load.intervals, times.w0, times.l0)
    metrics.burstsAhead = run.load.bursts.filter((item) => item.end <= times.l0).length
    metrics.burstsInFlight = run.load.bursts.filter((item) => item.start <= times.l0 && item.end >= times.w0).length
    run.load.bursts.length = 0
  }
  return {
    op: "withdraw",
    kind: run.kind,
    status,
    valid: reasons.length === 0,
    reasons,
    rows: yield* rowCount(h, target.id),
    planted: run.hold?.delay,
    metrics: { ...metrics, offset: run.hold?.offset },
  } satisfies Sample
})

const maskSample = Effect.fnUntraced(function* (h: Harness, target: Target, tag: string, run: Run, negative = false) {
  const reasons: string[] = []
  const key = `m-${tag}`
  const receipt = yield* h.domain.synthetic(notice(target.id, key)).pipe(Effect.orDie)
  yield* SessionInbox.promoteNotices(h.db, h.bus, target.id)
  const row = yield* stored(h, receipt.id)
  if (!row) return yield* Effect.die(new Error("The mask target was not delivered"))
  const neighbors = yield* admitNeighbors(h, target.id, tag, run.load?.deliveries ?? 0)
  const state = yield* h.store.session(target.id)
  const input: CommitInput = negative
    ? { base: state?.revision ?? 0, author: { kind: "preparation" }, records: [], state: { version: 1, blob: { tag } } }
    : {
        base: state?.revision ?? 0,
        author: { kind: "preparation" },
        records: [{ id: `mask-${tag}`, kind: "omit", intervals: [{ lo: row.seq, hi: row.seq }] }],
      }
  const hold = run.hold ? yield* startHold(h, target.id, tag, run.hold.delay) : undefined
  if (hold && !hold.started) reasons.push("holder-not-started")
  if (hold?.started && run.hold!.offset > 0) yield* Effect.sleep(Duration.millis(run.hold!.offset))
  const epoch = h.holds.epoch(target.id)
  h.events.committed.delete(target.id)
  const call = measuredCall("mask", h.context.commit(target.id, input))
  const fiber = yield* call.run.pipe(Effect.forkScoped)
  const fibers = run.load
    ? yield* Effect.gen(function* () {
        yield* Deferred.await(call.sample.bucket.signal).pipe(Effect.timeoutOption(Duration.seconds(20)))
        const load = run.load!
        return yield* Effect.forEach(
          [
            ...range(load.admissions).map((index) =>
              timed(load, "admit", h.domain.synthetic(notice(target.id, `l-${tag}-${index}`))),
            ),
            ...neighbors.map((row) => timed(load, "deliver", deliverNeighbor(h, target.id, row.id))),
          ],
          (effect) => effect.pipe(Effect.forkScoped),
        )
      })
    : []
  const outcome = yield* Fiber.join(fiber)
  const after = h.holds.epoch(target.id)
  for (const item of fibers) yield* Fiber.join(item)
  yield* endHold(h, hold)
  const result: CommitResult | undefined = value(outcome)
  const status = result
    ? result.ok
      ? "ok"
      : `rejected:${JSON.stringify(result.rejected)}`
    : (failure(outcome) ?? "unknown")
  const times = masking(call.sample.bucket)
  close(call.sample.id)
  if (status !== "ok") reasons.push(`status:${status}`)
  if (!times) reasons.push("association")
  const delta = epoch === undefined || after === undefined ? undefined : after - epoch
  // Idle: exactly one invalidation for an omit, none for a state-only commit. Busy: a concurrent compaction's own
  // invalidation may add more, so at least one.
  if (negative && delta !== 0) reasons.push(`epoch:${delta}`)
  if (!negative && (delta === undefined || delta < 1 || (!run.hold && delta !== 1))) reasons.push(`epoch:${delta}`)
  const committed = h.events.committed.get(target.id) ?? []
  const metrics: Record<string, number | undefined> = { epochDelta: delta }
  if (times) {
    Object.assign(metrics, {
      lockWait: times.c0 - times.t0,
      prepare: times.p1 - times.p0,
      postAcquire: times.t1 - times.c0,
      total: times.t1 - times.t0,
      invalidationToReturn: times.invalidation === undefined ? undefined : times.t1 - times.invalidation,
    })
    if (!committed.some((at) => at >= times.c0 && at <= times.t1)) reasons.push("committed-outside-call")
    if (!negative && times.invalidation === undefined) reasons.push("invalidation-not-observed")
  }
  if (hold && times) {
    const call0 = hold.plan.calls[0]
    h.events.started.delete(hold.inputID)
    if (call0) Object.assign(metrics, { ownsDuration: call0.end - call0.start, plantedOverlap: call0.end - times.t0 })
  }
  if (run.load && times) {
    metrics.loadsInFlight = inFlight(run.load.intervals, times.t0, times.t1)
    metrics.burstsInFlight = run.load.bursts.filter((item) => item.start <= times.t1 && item.end >= times.t0).length
    run.load.bursts.length = 0
  }
  return {
    op: "mask",
    kind: negative ? "control" : run.kind,
    status,
    valid: reasons.length === 0,
    reasons,
    rows: yield* rowCount(h, target.id),
    planted: run.hold?.delay,
    metrics: { ...metrics, offset: run.hold?.offset, records: (yield* ContextStore.entries(h.db, target.id)).length },
  } satisfies Sample
})

// ---------------------------------------------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------------------------------------------

const METRICS = [
  "preflight",
  "lockWait",
  "locked",
  "release",
  "prepare",
  "postAcquire",
  "total",
  "invalidationToReturn",
  "ownsDuration",
  "plantedOverlap",
  "residualAfterHold",
  "holderTail",
  "readiness",
  "preOwns",
  "loadsInFlight",
  "burstsAhead",
  "burstsInFlight",
  "epochDelta",
  "rows",
] as const
const report = (samples: readonly Sample[]) => {
  const valid = samples.filter((sample) => sample.valid)
  const reasons = new Map<string, number>()
  for (const sample of samples) for (const reason of sample.reasons) reasons.set(reason, (reasons.get(reason) ?? 0) + 1)
  const statuses = new Map<string, number>()
  for (const sample of samples) statuses.set(sample.status, (statuses.get(sample.status) ?? 0) + 1)
  const column = (name: (typeof METRICS)[number]) =>
    valid
      .map((sample) => (name === "rows" ? sample.rows : sample.metrics[name]))
      .filter((item): item is number => item !== undefined)
  return {
    attempted: samples.length,
    valid: valid.length,
    statuses: Object.fromEntries(statuses),
    invalid: Object.fromEntries(reasons),
    ...(verify
      ? { timings: "not reported in verify mode" }
      : {
          stats: Object.fromEntries(
            METRICS.map((name) => [name, summary(column(name))] as const).filter(([, stat]) => stat.n > 0),
          ),
          samples: valid.map((sample) => ({
            ...Object.fromEntries(
              Object.entries(sample.metrics).map(
                ([key, item]) => [key, item === undefined ? undefined : round(item)] as const,
              ),
            ),
            rows: sample.rows,
          })),
        }),
  }
}
const byPlanted = (samples: readonly Sample[]) =>
  Object.fromEntries(
    config.planted.map(
      (delay) => [String(delay), report(samples.filter((sample) => sample.planted === delay))] as const,
    ),
  )
const budget = (samples: readonly Sample[], limit: number) =>
  samples.filter((sample) => sample.valid && (sample.metrics.total ?? 0) > limit).length

// ---------------------------------------------------------------------------------------------------------------
// Phases
// ---------------------------------------------------------------------------------------------------------------

/** Clock resolution, recording overhead and the platform timer behind the planted delay. */
const clock = Effect.gen(function* () {
  const deltas = range(20_000)
    .map(() => process.hrtime.bigint())
    .map((value, index, all) => (index === 0 ? 0 : Number(value - all[index - 1]!)))
    .filter((delta) => delta > 0)
  const spans: number[] = []
  for (const _ of range(500)) {
    const sample = open("admit")
    yield* Effect.void.pipe(Effect.withSpan(sample.name))
    const span = sample.bucket.sample
    if (span?.endMs !== undefined) spans.push(span.endMs - span.startMs)
    close(sample.id)
  }
  const sleeps = (millis: number) =>
    Effect.forEach(range(verify ? 5 : 40), () =>
      Effect.gen(function* () {
        const start = now()
        yield* Effect.sleep(Duration.millis(millis))
        return now() - start
      }),
    )
  return {
    hrtimeResolutionNs: Math.min(...deltas),
    emptySampleSpanMs: summary(spans),
    sleep20Ms: summary(yield* sleeps(20)),
    sleep40Ms: summary(yield* sleeps(config.hold)),
  }
}).pipe(Effect.provideService(Tracer.Tracer, tracer), Effect.runPromise)

/** Planted-delay calibration: one session, no other load, launch at the owns start; the planted delay varies. */
const calibrate = () =>
  inLayer("calibration", (h) =>
    Effect.gen(function* () {
      const target = yield* prepareSession(h, verify ? 200 : 1_000, "calibration")
      const order = range(config.calibration).flatMap(() => config.planted)
      const samples: Sample[] = []
      for (const [index, delay] of order.entries())
        samples.push(
          yield* withdrawSample(h, target, `cal-${index}`, { kind: "calibration", hold: { delay, offset: 0 } }),
        )
      return samples
    }),
  )

/** First use: the table appears on first owned admission, or inside a withdrawal on a database without it. */
const firstAdmission = (rep: number) =>
  inLayer(`first-admission-${rep}`, (h) =>
    Effect.gen(function* () {
      const session = yield* h.sessions.create({
        title: "cp124 first admission",
        location: Location.Ref.make({ directory: h.location.directory, workspaceID: h.location.workspaceID }),
      })
      const before = (yield* writerTable(h)) !== undefined
      const admit = (key: string) =>
        Effect.gen(function* () {
          const call = measuredCall("admit", h.domain.synthetic(notice(session.id, key)))
          const outcome = yield* call.run
          const times = admission(call.sample.bucket)
          close(call.sample.id)
          return {
            id: value(outcome)?.id,
            ...(times ? { total: times.t1 - times.t0, service: times.s1 - times.s0 } : { association: false }),
          }
        })
      const first = yield* admit("first")
      const after = (yield* writerTable(h)) !== undefined
      const second = yield* admit("second")
      // The first owned withdrawal on a ready table: a fresh notice, admitted and withdrawn by this activation.
      const withdrawn = yield* withdrawSample(
        h,
        { id: session.id, directory: h.location.directory, size: 0, label: "first" },
        `first-${rep}`,
        { kind: "first-use" },
      )
      return { tableBefore: before, tableAfterFirst: after, first, second, firstOwnedWithdrawal: withdrawn }
    }),
  )
const firstWithdrawal = (rep: number) =>
  inLayer(`first-withdrawal-${rep}`, (h) =>
    Effect.gen(function* () {
      const session = yield* h.sessions.create({
        title: "cp124 first withdrawal",
        location: Location.Ref.make({ directory: h.location.directory, workspaceID: h.location.workspaceID }),
      })
      const probe = (key: string) =>
        Effect.gen(function* () {
          // An unowned notice (no writer), as admitted over HTTP or by a host without this CP: no admission has
          // created the table, so the withdrawal's own ensure creates it, and the result is not-owner.
          const unowned = yield* h.sessions.synthetic(notice(session.id, key)).pipe(Effect.orDie)
          const before = (yield* writerTable(h)) !== undefined
          const call = measuredCall("withdraw", h.withdraw({ sessionID: session.id, noticeID: unowned.id, key }))
          const outcome = yield* call.run
          const times = withdrawal(call.sample.bucket)
          close(call.sample.id)
          return {
            tableBefore: before,
            tableAfter: (yield* writerTable(h)) !== undefined,
            status: value(outcome)?.status ?? failure(outcome),
            ...(times
              ? {
                  preflight: times.w0 - times.t0,
                  lockWait: times.l0 - times.w0,
                  locked: times.l1 - times.l0,
                  total: times.t1 - times.t0,
                }
              : { association: false }),
          }
        })
      return { first: yield* probe("first"), second: yield* probe("second") }
    }),
  )

/** One measured layer: withdrawals and masks alternate on the same sessions under one condition. */
const measure = (size: number, condition: "idle" | "busy") =>
  inLayer(`${condition}-${size}`, (h) =>
    Effect.gen(function* () {
      const busy = condition === "busy"
      const slots = config.samples + 1 + config.extra
      const perWithdraw = busy ? config.admissions + 1 : 0
      const perMask = busy ? config.admissions + 2 : 1
      const growth = slots * (perWithdraw + perMask) + (busy ? config.controls * perWithdraw : 0)
      const count = Math.min(16, Math.max(1, Math.ceil(growth / (config.growth * size))))
      const targets: Target[] = []
      for (const index of range(count)) targets.push(yield* prepareSession(h, size, `${condition}-${size}-${index}`))
      const others: Target[] = []
      if (busy)
        for (const index of range(config.loaders)) others.push(yield* prepareSession(h, size, `load-${size}-${index}`))
      const requests = h.provider.requests.length
      const load: Load = { intervals: [], bursts: [] }
      const running = { on: true, loads: 0, loading: 0, from: now(), to: 0 }
      // Presented loads of other sessions keep the process busy for the whole sampling window.
      for (const other of others)
        yield* Effect.gen(function* () {
          while (running.on) {
            const interval: { readonly start: number; end?: number } = { start: now() }
            load.intervals.push(interval)
            yield* SessionHistory.loadPresentedEntries(h.db, other.id, "latest").pipe(Effect.ignore)
            interval.end = now()
            running.loads++
            running.loading += interval.end - interval.start
            if (load.intervals.length > 4_096) load.intervals.splice(0, 2_048)
            yield* config.loadGap > 0 ? Effect.sleep(Duration.millis(config.loadGap)) : Effect.yieldNow
          }
        }).pipe(Effect.forkScoped)
      const negatives: Sample[] = []
      if (!busy)
        for (const index of range(3))
          negatives.push(yield* maskSample(h, targets[0]!, `neg-${size}-${index}`, { kind: "control" }, true))
      // Busy: the no-delay witness runs the same schedule, interleaved at seeded positions among the withdrawals.
      const controlAt = new Set(
        busy
          ? range(config.samples + config.controls)
              .map((index) => ({ index, key: random() }))
              .toSorted((a, b) => a.key - b.key)
              .slice(0, config.controls)
              .map((item) => item.index)
          : [],
      )
      const samples: Sample[] = []
      const firsts: Sample[] = []
      const state = { slot: 0, withdraw: 0, mask: 0, control: 0, attempts: 0, masked: targets[0]! }
      const limit = 2 * slots + config.controls
      while (
        state.attempts < limit &&
        (state.withdraw < config.samples || state.mask < config.samples || (busy && state.control < config.controls))
      ) {
        const index = state.attempts++
        // Each withdrawal and the mask after it share a session; pairs rotate across the sessions.
        const target = targets[Math.floor(index / 2) % targets.length]!
        const tag = `${condition}-${size}-${index}`
        const withdrawTurn = index % 2 === 0
        // Seeded control positions; once measured withdrawals are complete, any still-missing controls follow.
        const control =
          busy &&
          withdrawTurn &&
          state.control < config.controls &&
          (controlAt.has(state.slot) || state.withdraw >= config.samples)
        if (withdrawTurn) state.slot++
        const hold = busy
          ? { delay: control ? 0 : config.hold, offset: Math.floor(random() * (config.offset + 1)) }
          : undefined
        const run: Run = {
          kind: control ? "control" : "measured",
          hold,
          load: busy ? { ...load, admissions: config.admissions, deliveries: config.deliveries } : undefined,
        }
        if (withdrawTurn && (control ? state.control >= config.controls : state.withdraw >= config.samples)) continue
        if (!withdrawTurn && state.mask >= config.samples) continue
        const sample = withdrawTurn
          ? yield* withdrawSample(h, target, tag, run)
          : yield* maskSample(h, target, tag, run)
        if (sample.valid && !control && !firsts.some((item) => item.op === sample.op)) {
          firsts.push(sample)
          continue
        }
        samples.push(sample)
        if (sample.valid && control) state.control++
        if (sample.valid && !control && sample.op === "withdraw") state.withdraw++
        if (sample.valid && sample.op === "mask") {
          state.mask++
          state.masked = target
        }
        if (holder.length > 2_048) holder.splice(0, holder.length - 256)
      }
      running.on = false
      running.to = now()
      // One presentation check: masked notices are absent from the presented load but present in the raw one.
      const masked = state.masked
      const raw = yield* SessionHistory.load(h.db, masked.id, "latest")
      const presented = new Set(
        (yield* SessionHistory.loadPresentedEntries(h.db, masked.id, "latest")).entries.map(
          (entry) => entry.message.id,
        ),
      )
      const omitted = raw.filter((row) => row.type === "synthetic" && !presented.has(row.id)).length
      const cell = `${condition}-${size}`
      const withdrawals = samples.filter((sample) => sample.op === "withdraw" && sample.kind === "measured")
      const masks = samples.filter((sample) => sample.op === "mask" && sample.kind === "measured")
      const controls = samples.filter((sample) => sample.kind === "control")
      const rows = yield* Effect.forEach(targets, (target) => rowCount(h, target.id))
      gate(
        `${cell}.withdraw.n`,
        withdrawals.filter((sample) => sample.valid).length >= config.samples,
        report(withdrawals).invalid,
      )
      gate(`${cell}.mask.n`, masks.filter((sample) => sample.valid).length >= config.samples, report(masks).invalid)
      gate(
        `${cell}.association`,
        samples.every((sample) => !sample.reasons.includes("association")),
        samples.filter((sample) => sample.reasons.includes("association")).length,
      )
      const unexpectedRequests = h.provider.requests.slice(requests)
      gate(`${cell}.provider-quiet`, unexpectedRequests.length === 0, unexpectedRequests)
      gate(`${cell}.presentation`, omitted > 0, { omittedSyntheticRows: omitted })
      if (!busy)
        gate(
          `${cell}.mask-negative`,
          negatives.every((sample) => sample.valid),
          negatives.map((sample) => sample.reasons),
        )
      if (busy) {
        const measured = withdrawals.filter((sample) => sample.valid)
        const witness = controls.filter((sample) => sample.valid)
        const overlap = (list: readonly Sample[]) =>
          median(list.map((sample) => sample.metrics.plantedOverlap ?? Number.NaN))
        const wait = (list: readonly Sample[]) => median(list.map((sample) => sample.metrics.lockWait ?? Number.NaN))
        gate(`${cell}.control.n`, witness.length >= config.controls, report(controls).invalid)
        gate(
          `${cell}.control-opposite`,
          // Positive rows already prove their own overlap. The contrasting cell also needs a distinct center:
          // launch offsets consume part of the 40 ms hold before the withdrawal begins waiting.
          overlap(witness) <= 1 &&
            overlap(measured) > 0 &&
            wait(measured) - wait(witness) >= Math.max(1, (config.hold - config.offset) / 2),
          {
            medianPlantedOverlap: { measured: round(overlap(measured)), control: round(overlap(witness)) },
            medianLockWait: { measured: round(wait(measured)), control: round(wait(witness)) },
          },
        )
      }
      return {
        size,
        condition,
        sessions: targets.length,
        seededRows: size,
        rowsAtEnd: { min: Math.min(...rows), max: Math.max(...rows) },
        // Loads completed, their mean duration, and the share of the sampling window a loader was mid-load.
        presentedLoads: busy
          ? {
              count: running.loads,
              meanMs: running.loads ? round(running.loading / running.loads) : undefined,
              duty: round(running.loading / Math.max(1, (running.to - running.from) * others.length)),
            }
          : undefined,
        firsts: firsts.map((sample) => ({ op: sample.op, metrics: sample.metrics })),
        withdraw: report(withdrawals),
        mask: { ...report(masks), overPreRenderBudget50ms: verify ? undefined : budget(masks, 50) },
        ...(busy ? { control: report(controls) } : { maskNegative: report(negatives) }),
      }
    }),
  )

// ---------------------------------------------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------------------------------------------

const started = new Date().toISOString()
const failures: Array<{ readonly phase: string; readonly cause: string }> = []
const settle = async <A>(phase: string, exit: Promise<Exit.Exit<A, unknown>>) => {
  const result = await exit
  if (Exit.isSuccess(result)) return result.value
  failures.push({ phase, cause: String(result.cause) })
  return undefined
}

const clockReport = await clock
const calibration = await settle("calibration", calibrate())
if (calibration) {
  const by = (delay: number) => calibration.filter((sample) => sample.planted === delay && sample.valid)
  const lowest = Math.min(...config.planted)
  const highest = Math.max(...config.planted)
  const slope = (delay: number) => {
    const wait =
      median(by(delay).map((sample) => sample.metrics.lockWait ?? Number.NaN)) -
      median(by(lowest).map((sample) => sample.metrics.lockWait ?? Number.NaN))
    const held =
      median(by(delay).map((sample) => sample.metrics.ownsDuration ?? Number.NaN)) -
      median(by(lowest).map((sample) => sample.metrics.ownsDuration ?? Number.NaN))
    return wait / held
  }
  const residual = (delay: number) => median(by(delay).map((sample) => sample.metrics.residualAfterHold ?? Number.NaN))
  gate(
    "calibration.n",
    config.planted.every((delay) => by(delay).length >= Math.ceil(0.9 * config.calibration)),
    byPlanted(calibration),
  )
  // Opposite results on the same schedule: no planted hold overlaps the wait at the lowest delay; at the others it
  // must (each such sample is already invalid unless its own owns call overlapped its wait).
  const quiet = by(lowest).filter((sample) => (sample.metrics.plantedOverlap ?? 0) <= 1).length
  gate("calibration.no-delay-witness", quiet >= Math.ceil(0.9 * by(lowest).length), {
    quiet,
    of: by(lowest).length,
    medianPlantedOverlap: round(median(by(lowest).map((sample) => sample.metrics.plantedOverlap ?? Number.NaN))),
  })
  for (const delay of config.planted.filter((item) => item !== lowest))
    gate(`calibration.slope-${delay}`, slope(delay) >= 0.75 && slope(delay) <= 1.25, { slope: round(slope(delay)) })
  gate("calibration.residual-independent", Math.abs(residual(highest) - residual(lowest)) <= 5, {
    medianResidualAfterHold: Object.fromEntries(
      config.planted.map((delay) => [String(delay), round(residual(delay))] as const),
    ),
  })
}
const firstUses = []
// One layer at a time: nothing else runs in the process while a first use is sampled.
for (const rep of range(config.reps))
  firstUses.push({
    rep,
    admission: await settle(`first-admission-${rep}`, firstAdmission(rep)),
    withdrawal: await settle(`first-withdrawal-${rep}`, firstWithdrawal(rep)),
  })
gate(
  "first-use.table",
  firstUses.every(
    (item) =>
      item.admission?.tableBefore === false &&
      item.admission.tableAfterFirst === true &&
      item.withdrawal?.first.tableBefore === false &&
      item.withdrawal.first.tableAfter === true &&
      item.withdrawal.first.status === "not-owner",
  ),
  "the first owned admission, or else the first withdrawal, creates the writer table",
)
const cells = []
for (const size of config.sizes)
  for (const condition of ["idle", "busy"] as const)
    cells.push(await settle(`${condition}-${size}`, measure(size, condition)))
gate("phases", failures.length === 0, failures)

writeFileSync(
  receipt,
  JSON.stringify(
    {
      instrument: "packages/core/script/withdraw-notice-timing.ts",
      mode: verify ? "verify" : "measured",
      claim: claim ?? null,
      started,
      ended: new Date().toISOString(),
      bun: Bun.version,
      platform: {
        os: process.platform,
        release: os.release(),
        cpus: os.cpus().length,
        cpu: os.cpus()[0]?.model,
        memory: os.totalmem(),
      },
      config,
      clock: verify ? { hrtimeResolutionNs: clockReport.hrtimeResolutionNs } : clockReport,
      calibration: calibration && { byPlantedDelay: byPlanted(calibration) },
      firstUse: firstUses,
      cells,
      gates,
      pass: gates.every((item) => item.pass),
      rss: process.memoryUsage().rss,
      limits:
        "In-process, Effect plugin form, fake provider, owned file databases. Withdrawal: preflight = call to NoticeWithdraw.withdraw start (decode, session read); lockWait = withdraw start to NoticeWithdraw.locked start (semaphore wait and wake-up scheduling); locked = snapshot read, writer check, InboxCancelled commit and inline notification (durable-aggregate lock wait included); release = locked end to withdraw end. Mask: lockWait = call to the first in-lock ContextStore.session (commit lock, plus negligible call glue); postAcquire = through validation, Committed, invalidation and return. Busy = the manual-compaction ownership check holding the inbox lock with a sleeping owns, same-session admissions and deliveries released at the measured operation's lock request, and presented loads of other sessions. Promise-adapter fiber hop, real providers, HTTP clients and other plugins are not measured.",
    },
    null,
    2,
  ),
  { flag: "wx" },
)
console.log(
  JSON.stringify({
    receipt,
    pass: gates.every((item) => item.pass),
    failed: gates.filter((item) => !item.pass).map((item) => item.name),
  }),
)
process.exitCode = gates.every((item) => item.pass) ? 0 : 1
