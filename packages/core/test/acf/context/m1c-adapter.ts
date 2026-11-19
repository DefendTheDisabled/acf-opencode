export * as M1cAdapter from "./m1c-adapter.js"

import { spyOn } from "bun:test"
import { and, asc, eq, sql } from "drizzle-orm"
import { Effect, Exit, Fiber, Option, Schema, Scope } from "effect"
import { TestClock } from "effect/testing"
import { HOOK_BUDGETS, userOnly } from "@opencode/plugin/effect/acf-context"
import type {
  Boundary,
  CommitInput,
  ImportCommitInput,
  FloorOutcome,
  FloorInput,
  FloorResult,
  LifecycleEvent,
  PreRenderFacts,
  PreparedInput,
  Reading,
  SeqInterval,
  StoredRow,
  ViewOptions,
} from "@opencode/plugin/effect/acf-context"
import { Event } from "@opencode/schema/event"
import type { Model } from "@opencode/schema/model"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { Money } from "@opencode/schema/money"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextBinding } from "@opencode/core/acf/context/binding"
import { ContextContent } from "@opencode/core/acf/context/content"
import { ContextHooks } from "@opencode/core/acf/context/hooks"
import { ContextPrepare } from "@opencode/core/acf/context/prepare"
import { ContextLifecycle } from "@opencode/core/acf/context/lifecycle"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextOwnership } from "@opencode/core/acf/context/ownership"
import { ContextHandover } from "@opencode/core/acf/context/handover"
import { ContextView } from "@opencode/core/acf/context/view"
import { ContextOrdinals } from "@opencode/core/acf/context/ordinals"
import { ContextRelease } from "@opencode/core/acf/context/release"
import { ContextReadingTable, ContextRecordTable, ContextSessionTable } from "@opencode/core/acf/context/tables"
import { ordinals, plan } from "@opencode/core/acf/context/labels"
import { present } from "@opencode/core/acf/context/present"
import { keepOnly } from "@opencode/core/acf/context/validate"
import { EventSequenceTable } from "@opencode/core/event/sql"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionInboxTable, SessionMessageTable, SessionPartTable } from "@opencode/core/session/sql"
import { ContextFixture } from "./fixture.js"
import type { ForkInput } from "./fork.js"
import {
  equal,
  facts,
  fixtureRows,
  match,
  SESSION,
  summarize,
  template,
  type RegistrationInput,
  type WaitingEntry,
} from "./suite.js"
import { handovers, type HandoverInput } from "./handover.js"
import { drain } from "../../lib/clock.js"
import { convert, render } from "./a1.js"
import fixtures from "./fixtures.json" with { type: "json" }
import audit from "./audit-fixtures.json" with { type: "json" }
import consumer from "./consumer-fixtures.json" with { type: "json" }
import reaudit from "./reaudit-fixtures.json" with { type: "json" }

export interface Step {
  readonly op: string
  readonly id?: string
  readonly ids?: readonly string[]
  readonly input?: unknown
  readonly base?: number
  readonly caller?: string
  readonly expect?: unknown
  readonly expectCodes?: readonly string[]
  readonly bodies?: boolean
  readonly population?: SeqInterval
  readonly boundary?: unknown
  readonly presented?: boolean
  readonly unchanged?: boolean
  readonly since?: number
  readonly notices?: unknown
  readonly waiting?: readonly { readonly id: string; readonly type: string; readonly enqueuedSeq: number }[]
  readonly expectError?: unknown
  readonly mode?: string
}
export interface Contract {
  readonly name: string
  readonly slice: string
  readonly rows: readonly string[]
  readonly enroll?: boolean
  readonly steps: readonly Step[]
}
export const sources: readonly { readonly file: string; readonly cases: readonly Contract[] }[] = [
  { file: "fixtures.json", cases: fixtures.cases },
  { file: "audit-fixtures.json", cases: audit.cases },
  { file: "consumer-fixtures.json", cases: consumer.cases },
  { file: "reaudit-fixtures.json", cases: reaudit.cases },
]
export const contracts = sources.flatMap((source) =>
  source.cases.filter((item) => item.slice === "M1c").map((item) => ({ ...item, file: source.file })),
)
export const caller = "icm"
type Seed = Effect.Success<ReturnType<typeof ContextFixture.seed>>

/** Both the source of lifecycle inputs and the seeding instrument: native split-part raw read plus SQL seqs. */
export const rows = Effect.fn(function* (host: Pick<Seed, "db" | "raw" | "id">) {
  const keys = yield* host.db
    .select({ id: SessionMessageTable.id, seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, host.id))
    .orderBy(asc(SessionMessageTable.seq))
    .all()
  const messages = yield* host.raw.messages({ sessionID: host.id, order: "asc" })
  equal(
    messages.map((message) => message.id),
    keys.map((key) => key.id),
    "native raw/key order",
  )
  return messages.map((message, index) => ({ seq: keys[index]!.seq, message }))
})
export const fidelity = Effect.fn(function* (host: Pick<Seed, "db" | "raw" | "id">, expected: readonly StoredRow[]) {
  equal(
    yield* rows(host),
    [...expected].sort((a, b) => a.seq - b.seq),
    "native seed fidelity",
  )
})

const services = Effect.fn(function* (seed: Seed, clock: { now: number }) {
  const database = yield* Database.Service
  const scope = yield* Scope.Scope
  const owners = yield* ContextOwners.make()
  const events: LifecycleEvent[] = []
  const calls: string[] = []
  const failures = new Set<Session.ID>()
  const floor = { result: {} as FloorResult, trigger: false, inputs: [] as FloorInput[], during: Effect.void }
  const prepared: PreparedInput[] = []
  const notices: PreRenderFacts["notices"][] = []
  const hooks = yield* ContextHooks.make().pipe(Effect.provideService(ContextOwners.Service, owners))
  const input = ContextFixture.registration({
    labels: template,
    hooks: {
      ...ContextFixture.hooks,
      preRender: (facts) =>
        Effect.sync(() => {
          calls.push("preRender")
          notices.push(facts.notices)
        }),
      floor: (input) =>
        Effect.gen(function* () {
          floor.inputs.push(input)
          yield* floor.during
          return floor.result
        }),
      project: () => Effect.succeed({ figure: 100, overTrigger: floor.trigger }),
      prepared: (facts) =>
        Effect.sync(() => {
          prepared.push(facts)
        }),
      lifecycle: (event) =>
        Effect.gen(function* () {
          calls.push(event.type)
          events.push(event)
          if (failures.delete(event.sessionID)) yield* Effect.die(new Error("fixture's first callback fails"))
        }),
    },
  })
  const registration = yield* owners.register(caller, input)
  const script = { owns: undefined as RegistrationInput["owns"] }
  const configure = (settings: RegistrationInput) => {
    const calls = { owns: 0 }
    return owners
      .register(settings.caller ?? caller, {
        ...input,
        owner: settings.owner ?? caller,
        api: settings.api ?? input.api,
        requires: settings.requires,
        owns: () =>
          Effect.suspend(() => {
            if (settings.owns === "throw") return Effect.die(new Error("scripted owns"))
            if (settings.owns === "timeout") return Effect.never
            if (settings.owns === "overrun-false")
              return Effect.sync(() => {
                if (calls.owns++ > 0) return true
                clock.now += HOOK_BUDGETS.owns + 1
                return false
              })
            return Effect.succeed(settings.owns ?? true)
          }),
      })
      .pipe(
        Scope.provide(scope),
        Effect.tap(() =>
          Effect.sync(() => {
            script.owns = settings.owns
          }),
        ),
      )
  }
  const invalidations: { readonly sessionID: Session.ID; readonly reason: string }[] = []
  const commits = yield* ContextCommit.make((sessionID, reason) =>
    Effect.sync(() => {
      invalidations.push({ sessionID, reason })
    }),
  ).pipe(Effect.provideService(ContextOwners.Service, owners))
  const release = yield* ContextRelease.make().pipe(
    Effect.provideService(ContextOwners.Service, owners),
    Effect.provideService(ContextHooks.Service, hooks),
  )
  const preparation = yield* ContextPrepare.make(commits, { get: () => undefined, set: () => Effect.void }).pipe(
    Effect.provideService(ContextOwners.Service, owners),
    Effect.provideService(ContextHooks.Service, hooks),
  )
  const ownership = ContextOwnership.make({
    db: seed.db,
    store: seed.store,
    owners,
    // The portable explicit handover driver supplies a deliberate decline; no invented installation evidence.
    inventory: () => ({ complete: false, requested: new Set<string>(), loaded: new Set<string>() }),
    handover: (sessionID, input) =>
      ContextHandover.handover(sessionID, input).pipe(
        Effect.provideService(Database.Service, database),
        Effect.provideService(Bus.Service, seed.bus),
      ),
  })
  const domain = ContextBinding.make({
    owners,
    commits,
    shared: {
      view: (sessionID, options) => ContextView.view(seed.db, sessionID, options),
      bodies: (sessionID, ids, options) => ContextView.bodies(seed.db, sessionID, ids, options),
      readings: release.readings,
    },
  })(caller, scope)
  return {
    ...seed,
    owners,
    hooks,
    commits,
    release,
    registration,
    events,
    calls,
    failures,
    invalidations,
    floor,
    prepared,
    notices,
    preparation,
    ownership,
    configure,
    domain,
    clock,
    script,
  }
})

export const create = Effect.fn(function* (input: readonly StoredRow[], enroll = true, clock = { now: 0 }) {
  const seed = yield* ContextFixture.seed(SESSION)
  yield* seed.db.delete(SessionMessageTable).where(eq(SessionMessageTable.session_id, seed.id)).run()
  yield* ContextFixture.rows(seed.id, input)
  yield* fidelity(seed, input)
  const scope = yield* Scope.make()
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
  const host = yield* services(seed, clock).pipe(Effect.provideService(Scope.Scope, scope))
  if (enroll) equal((yield* host.owners.enroll(host.input))?.owner, "icm", "native enrollment")
  return { ...host, scope, aliases: new Map<string, string>() }
})
export type Host = Effect.Success<ReturnType<typeof create>>

/** `drive.complete(id)`: settle the existing assistant through its real terminal event, never a new row. */
export const complete = Effect.fn(function* (host: Host, id: SessionMessage.ID) {
  const before = yield* rows(host)
  const row = before.find((row) => row.message.id === id)
  if (row?.message.type !== "assistant") throw new Error("Native completion requires an assistant")
  if (
    row.message.content.some(
      (part) => part.type === "tool" && part.state.status !== "completed" && part.state.status !== "error",
    )
  )
    throw new Error("Native completion cannot finish outstanding tools")
  yield* host.bus.publish(SessionEvent.Step.Ended, {
    sessionID: host.id,
    assistantMessageID: id,
    finish: "stop",
    cost: row.message.cost ?? Money.USD.make(0),
    tokens: row.message.tokens ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  })
  const after = yield* rows(host)
  equal(
    after.map((row) => [row.seq, row.message.id]),
    before.map((row) => [row.seq, row.message.id]),
    "native completion preserves row identity and seq",
  )
  const updated = after.find((row) => row.message.id === id)?.message
  if (updated?.type !== "assistant") throw new Error("Native terminal event lost its assistant")
  equal(updated.time.completed !== undefined, true, "native terminal event completes assistant")
  equal(updated.content, row.message.content, "native completion preserves assistant content")
})

/** C0 names generated copies by durable seq; native Core names them by unit index. Translate identity ONLY,
 * after reading the real rows. Contents, ordering, seqs, revisions, marks and retirement stamps stay exact.
 */
export const symbolic = (host: Pick<Host, "aliases">, value: unknown): unknown => {
  if (typeof value === "string") return host.aliases.get(value) ?? value
  if (Array.isArray(value)) return value.map((item) => symbolic(host, item))
  if (value !== null && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, symbolic(host, item)]))
  return value
}
const nativeID = (host: Host, value: string) =>
  SessionMessage.ID.make([...host.aliases].find(([, symbol]) => symbol === value)?.[0] ?? value)

/** Actual ownership resolution + actual handover publisher/projector. The only mocked producer is the event ID.
 * The movable invocation clock is separate from the durable sequence, and the async deadline uses TestClock.
 */
export const resolve = Effect.fn(function* (host: Host, input: HandoverInput = {}) {
  const before = yield* host.store.session(host.id)
  const sequence = yield* host.db
    .select()
    .from(EventSequenceTable)
    .where(eq(EventSequenceTable.aggregate_id, host.id))
    .get()
  const eventID = Event.ID.make(input.eventID ?? `evt_handover_${(sequence?.seq ?? -1) + 1}`)
  const spy = spyOn(Event.ID, "create").mockReturnValueOnce(eventID)
  const action = host.ownership.resolve({ ...host.input, resumed: input.resuming })
  const mode = yield* (
    host.script.owns === "timeout"
      ? Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(action, { startImmediately: true })
          yield* drain
          yield* TestClock.adjust(HOOK_BUDGETS.owns + 1)
          return yield* Fiber.join(fiber)
        })
      : action
  ).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())))
  const after = yield* host.store.session(host.id)
  const created = after?.handoverID !== undefined && before?.handoverID === undefined
  if (!created) return { mode, enrolled: after?.enrolledSeq !== before?.enrolledSeq, handover: undefined }
  const raw = yield* rows(host)
  const boundary = raw.find((row) => row.message.id === after.handoverID)
  if (!boundary) throw new Error("Native handover pointer has no stored boundary")
  const copies = raw.filter((row) => row.seq > boundary.seq)
  for (const row of copies) {
    equal(
      typeof (row.message.metadata?.acf as { copyOf?: unknown } | undefined)?.copyOf,
      "string",
      "native handover copy mark",
    )
    host.aliases.set(row.message.id, `${boundary.message.id}_${row.seq}`)
  }
  equal(new Set(host.aliases.values()).size, host.aliases.size, "generated copy symbols are one-to-one")
  return {
    mode,
    enrolled: false,
    handover: { boundary: { id: boundary.message.id, seq: boundary.seq }, copies: copies.map((row) => row.message.id) },
  }
})

/** Portable host stimulus means deliberate handover. Supply a temporary genuine decline to the production
 * resolver (including its resumed gate), then restore the registration, not any database snapshot.
 */
export const handover = Effect.fn(function* (host: Host, input: HandoverInput = {}) {
  const previous = host.owners.current()
  if (!previous) throw new Error("Explicit native handover driver requires a registered owner")
  yield* host.owners
    .register(caller, { ...previous.input, owns: () => Effect.succeed(false) })
    .pipe(Scope.provide(host.scope))
  const result = yield* resolve(host, input).pipe(
    Effect.ensuring(
      host.owners
        .register(caller, previous.input, previous.source)
        .pipe(Scope.provide(host.scope), Effect.orDie, Effect.asVoid),
    ),
  )
  return result.handover
})

/** Pure ordinal/keep witnesses over native readback, NOT M1b's facade or load acceptance. */
export const view = Effect.fn(function* (host: Host, bodies = false) {
  const state = yield* host.store.session(host.id)
  const raw = yield* rows(host)
  const numbered = ordinals(raw, yield* host.store.labels(host.id))
  const kept = keepOnly(raw)
  return {
    revision: state?.revision ?? 0,
    owner: state?.owner,
    ...(state?.owner ? { enrolledSeq: state.enrolledSeq } : {}),
    fork: state?.fork,
    state: state?.state,
    template: state?.template ?? null,
    rows: raw.map((row) => ({
      id: row.message.id,
      seq: row.seq,
      type: row.message.type,
      ordinal: numbered.get(row.message.id),
      keepOnly: kept.has(row.message.id),
    })),
    records: yield* host.store.records(host.id, { bodies }),
    commits: yield* host.store.commits(host.id),
  }
})
export const snapshot = Effect.fn(function* (host: Host) {
  return {
    view: yield* view(host, true),
    state: yield* host.db.select().from(ContextSessionTable).where(eq(ContextSessionTable.session_id, host.id)).all(),
    records: yield* host.db
      .select()
      .from(ContextRecordTable)
      .where(eq(ContextRecordTable.session_id, host.id))
      .orderBy(asc(ContextRecordTable.created_seq), asc(ContextRecordTable.ordinal))
      .all(),
    commits: yield* host.store.commits(host.id),
    labels: yield* host.store.labels(host.id),
    readings: yield* host.db
      .select()
      .from(ContextReadingTable)
      .where(eq(ContextReadingTable.session_id, host.id))
      .all(),
    messages: yield* host.db
      .select()
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.session_id, host.id))
      .orderBy(asc(SessionMessageTable.seq))
      .all(),
    parts: yield* host.db
      .select()
      .from(SessionPartTable)
      .where(eq(SessionPartTable.session_id, host.id))
      .orderBy(asc(SessionPartTable.message_id), asc(SessionPartTable.ordinal))
      .all(),
    sequence: yield* host.db
      .select()
      .from(EventSequenceTable)
      .where(eq(EventSequenceTable.aggregate_id, host.id))
      .all(),
  }
})
export const presentation = Effect.fn(function* (host: Host, population?: SeqInterval) {
  const raw = yield* rows(host)
  const state = yield* host.store.session(host.id)
  const shown = present(raw, yield* host.store.entries(host.id), { population, template: state?.template })
  return { rows: shown, labels: plan(shown, ordinals(raw, yield* host.store.labels(host.id)), state?.template ?? null) }
})

/** Check every actual FK author/target against raw rows after arrangement AND lifecycle, including child IDs. */
export const integrity = Effect.fn(function* (host: Host) {
  equal(yield* host.db.all(sql`PRAGMA foreign_keys`), [{ foreign_keys: 1 }], "native foreign keys enabled")
  equal(yield* host.db.all(sql`PRAGMA foreign_key_check`), [], "native foreign keys")
  const raw = new Map((yield* rows(host)).map((row) => [row.message.id, row]))
  for (const commit of yield* host.store.commits(host.id)) {
    equal(raw.get(commit.authorMessageID)?.seq, commit.authorSeq, "native commit author")
  }
  for (const record of yield* host.store.records(host.id, { bodies: true })) {
    if (record.authorMessageID !== undefined)
      equal(raw.get(record.authorMessageID)?.seq, record.authorSeq, `native record ${record.id} author`)
    for (const target of record.targets) equal(raw.has(target), true, `native ${record.id} target ${target}`)
    if (record.record?.kind === "carrier")
      equal(raw.get(record.record.anchor)?.seq, record.anchorSeq, "native carrier anchor")
  }
})

export class BlockedCase extends Error {
  constructor(
    readonly operation: string,
    readonly evidence: string,
  ) {
    super(`${operation}: ${evidence}`)
  }
}

export interface RunOptions {
  /** Test-only canonical stored-row mutation + native guard, NOT upstream user/synthetic edit ingress. */
  readonly internalGuard?: boolean
  /** Join the three native slices; preserve the default M1c driver and its explicit ingress blockers. */
  readonly assembly?: boolean
  /** M2a opts into the real preparation operations; the original M1 inventory remains a baseline witness. */
  readonly m2a?: boolean
  readonly external?: (index: number, operation: string, reason: string) => void
}

/**
 * C0 retire(ids) is an abstract hash-guard stimulus. This opt-in TEST-ONLY projector runs after the native
 * assistant updater (which ignores these rows), in the SAME publishing transaction and with the SAME event.
 * It writes only text on an actual user/synthetic row, decodes storage, and calls the production guard.
 * It computes no retirement/closure and publishes no Retired event. The production observer/hooks do that.
 */
const retireInternal = Effect.fn(function* (host: Host, root: typeof ContextRecordTable.$inferSelect) {
  const raw = yield* rows(host)
  const target = root.content_hash?.find(
    (item) =>
      item.target.callID === undefined &&
      item.target.ordinal === undefined &&
      raw.some(
        (row) =>
          row.message.id === item.target.messageID && (row.message.type === "user" || row.message.type === "synthetic"),
      ),
  )
  if (!target) throw new BlockedCase(`internal retire(${root.id})`, "internal guard supports user/synthetic text only")
  const source = yield* host.db
    .select()
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, host.id), eq(SessionMessageTable.id, target.target.messageID)))
    .get()
  if (!source) throw new Error("Missing native internal-guard target")
  const original = ContextContent.decode(source)
  if (original.type !== "user" && original.type !== "synthetic") throw new Error("Unsupported internal-guard row type")
  const plans = new Map<Event.ID, string>()
  const calls = { count: 0 }
  yield* host.bus.project(SessionEvent.MessageContentUpdated, (event) =>
    Effect.gen(function* () {
      const text = plans.get(event.id)
      if (text === undefined) return
      plans.delete(event.id)
      equal(event.data.sessionID, host.id, "internal writer exact session")
      equal(event.data.messageID, source.id, "internal writer exact target")
      yield* host.db
        .update(SessionMessageTable)
        .set({
          data: sql`json_set(${SessionMessageTable.data}, '$.text', ${text})`,
        })
        .where(and(eq(SessionMessageTable.session_id, host.id), eq(SessionMessageTable.id, source.id)))
        .run()
      const stored = yield* host.db
        .select()
        .from(SessionMessageTable)
        .where(and(eq(SessionMessageTable.session_id, host.id), eq(SessionMessageTable.id, source.id)))
        .get()
      if (!stored) throw new Error("Missing rewritten native row")
      const decoded = ContextContent.decode(stored)
      equal(decoded.type, original.type, "internal writer preserves native row type")
      equal("text" in decoded ? decoded.text : undefined, text, "internal writer canonical stored text")
      calls.count++
      yield* ContextLifecycle.update(host.db, event, decoded, stored.seq)
    }).pipe(Effect.orDie),
  )
  const rewrite = (text: string) =>
    Effect.gen(function* () {
      const id = Event.ID.create()
      plans.set(id, text)
      const event = yield* host.bus
        .publish(
          SessionEvent.MessageContentUpdated,
          {
            sessionID: host.id,
            messageID: source.id,
            content: [],
          },
          { id },
        )
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              plans.delete(id)
            }),
          ),
        )
      equal(plans.size, 0, "internal writer consumes/clears its exact event ID")
      return event
    })
  const before = yield* host.store.records(host.id, { bodies: true })
  const revision = (yield* host.store.session(host.id))!.revision
  const unchanged = yield* rewrite(original.text)
  equal(calls.count, 1, "no-op control reached actual internal writer/guard")
  equal(ContextLifecycle.fact(unchanged), undefined, "internal guard no-op has no retirement fact")
  equal(yield* host.store.records(host.id, { bodies: true }), before, "internal guard no-op preserves records")
  equal((yield* host.store.session(host.id))!.revision, revision, "internal guard no-op preserves revision")
  yield* fidelity(host, raw)
  const changed = yield* rewrite(`${original.text} [internal native hash guard]`)
  equal(calls.count, 2, "changed control reached actual internal writer/guard")
  const fact = ContextLifecycle.fact(changed)
  equal(fact?.type, "retired", "canonical native internal guard produced the retirement fact")
  if (fact?.type !== "retired") throw new Error("Missing internal-guard retirement fact")
  equal(fact.ids.includes(root.id), true, "internal native guard reached requested root")
  equal(
    (yield* host.store.records(host.id)).find((record) => record.id === root.id)?.retired?.reason,
    "content-changed",
    "internal native guard persisted root stamp",
  )
  yield* drain
  const retired = yield* host.store.records(host.id, { bodies: true })
  const restored = yield* rewrite(original.text)
  equal(calls.count, 3, "restore reached actual internal writer/guard")
  equal(ContextLifecycle.fact(restored), undefined, "internal raw restore never revives decisions")
  equal(yield* host.store.records(host.id, { bodies: true }), retired, "internal raw restore keeps permanent stamps")
  yield* fidelity(host, raw)
  // Bus.project has no unregister API. Empty plans make this callback inert until the fixture's Bus closes.
  // A confusable unplanned event with the SAME session/target must not run the writer or guard again.
  const ignored = yield* host.bus.publish(SessionEvent.MessageContentUpdated, {
    sessionID: host.id,
    messageID: source.id,
    content: [{ type: "text", text: "not an editing API" }],
  })
  equal(calls.count, 3, "unplanned event ID cannot activate the internal writer")
  equal(ContextLifecycle.fact(ignored), undefined, "unplanned event cannot create an internal guard fact")
  equal(yield* host.store.records(host.id, { bodies: true }), retired, "unplanned event preserves stamps")
  yield* fidelity(host, raw)
  yield* drain
})

/** Real upstream content rewrite, preceded by a no-op control and followed by restoration of the original body.
 * Restoration does NOT restore permanent retirement. Never publish Retired as the stimulus.
 */
export const retire = Effect.fn(function* (host: Host, ids: readonly string[], options: RunOptions = {}) {
  if (ids.length !== 1) throw new Error("M1c hash driver requires exactly one frozen root")
  const records = yield* host.db
    .select()
    .from(ContextRecordTable)
    .where(eq(ContextRecordTable.session_id, host.id))
    .all()
  const root = records.find((row) => row.id === ids[0])
  if (!root || root.retired_rev !== null) throw new Error("Content stimulus requires a live native root")
  const raw = yield* rows(host)
  const target = root.content_hash?.find((item) =>
    raw.some((row) => row.message.id === item.target.messageID && row.message.type === "assistant"),
  )
  if (!target && options.internalGuard) return yield* retireInternal(host, root)
  if (!target)
    throw new BlockedCase(
      `retire(${ids.join(",")})`,
      `native root ${root.id} targets only ${root.targets.join(",")}; MessageContentUpdated (message-updater.ts:92-95) updates assistants only`,
    )
  const row = raw.find((row) => row.message.id === target.target.messageID)!
  if (row.message.type !== "assistant") throw new Error("Expected actual assistant")
  const original = Schema.encodeSync(SessionMessage.Assistant)(row.message).content
  const before = yield* host.store.records(host.id, { bodies: true })
  const revision = (yield* host.store.session(host.id))!.revision
  const unchanged = yield* host.bus.publish(SessionEvent.MessageContentUpdated, {
    sessionID: host.id,
    messageID: row.message.id,
    content: original,
  })
  equal(ContextLifecycle.fact(unchanged), undefined, "no-op rewrite has no retirement fact")
  equal(yield* host.store.records(host.id, { bodies: true }), before, "hash no-op preserves all records")
  equal((yield* host.store.session(host.id))!.revision, revision, "hash no-op preserves context revision")
  const changed = original.map((item, index) => {
    const selected =
      target.target.callID !== undefined
        ? item.type === "tool" && item.id === target.target.callID
        : target.target.ordinal !== undefined
          ? index === target.target.ordinal
          : index === 0
    if (!selected) return item
    if (item.type === "tool") {
      if (item.state.status === "streaming") throw new Error("Hash stimulus needs a terminal tool")
      return { ...item, state: { ...item.state, input: { changed: "native hash guard" } } }
    }
    return { ...item, text: `${item.text} [native hash guard]` }
  })
  const event = yield* host.bus.publish(SessionEvent.MessageContentUpdated, {
    sessionID: host.id,
    messageID: row.message.id,
    content: changed,
  })
  const fact = ContextLifecycle.fact(event)
  equal(fact?.type, "retired", "upstream update invoked native hash guard")
  if (fact?.type !== "retired") throw new Error("Missing retirement fact")
  equal(fact.ids.includes(root.id), true, "native hash guard reached requested root")
  equal((yield* host.raw.message(row.message.id))?.message.type, "assistant", "native changed row remains decodable")
  equal(
    (yield* host.store.records(host.id)).find((record) => record.id === root.id)?.retired?.reason,
    "content-changed",
    "native hash guard persisted root stamp",
  )
  yield* drain
  const retired = (yield* host.store.records(host.id)).map((record) => ({ id: record.id, retired: record.retired }))
  const restored = yield* host.bus.publish(SessionEvent.MessageContentUpdated, {
    sessionID: host.id,
    messageID: row.message.id,
    content: original,
  })
  equal(ContextLifecycle.fact(restored), undefined, "restoring raw bytes does not revive decisions")
  equal(
    (yield* host.store.records(host.id)).map((record) => ({ id: record.id, retired: record.retired })),
    retired,
    "permanent stamps survive raw restoration",
  )
  yield* fidelity(host, raw)
  yield* drain
})

export const fork = Effect.fn(function* (host: Host, input: ForkInput) {
  const parent = yield* view(host, true)
  const durable = yield* snapshot(host)
  const raw = yield* rows(host)
  const last = raw.findLast((row) => row.seq <= input.through)
  const boundary = last
    ? { type: "through" as const, messageID: last.message.id }
    : raw[0]
      ? { type: "before" as const, messageID: raw[0].message.id }
      : undefined
  if (!boundary)
    throw new BlockedCase("fork", "upstream requires an existing boundary message even for an empty parent")
  if (input.failCallback) host.failures.add(input.sessionID)
  // Clear observation history as fake-adapter does when making a child, not durable/runtime state.
  host.events.length = 0
  const event = yield* host.bus.publish(
    SessionEvent.Forked,
    {
      sessionID: input.sessionID,
      parentID: host.id,
      boundary,
    },
    { id: Event.ID.make(input.eventID) },
  )
  const session = yield* host.raw.get(input.sessionID)
  if (!session) return yield* Effect.die("Native fork did not create its session")
  const child = {
    ...host,
    id: input.sessionID,
    input: { ...host.input, sessionID: input.sessionID, parentID: session.parentID },
  }
  const unit = handovers(raw).find((unit) => last !== undefined && unit.from <= last.seq && last.seq <= unit.to)
  const through = unit?.to ?? input.through
  const selected = raw.filter(
    (row) =>
      row.seq <= through &&
      (row.message.type === "assistant"
        ? row.message.time.completed !== undefined
        : row.message.type === "shell" || row.message.type === "compaction"
          ? row.message.status !== "running"
          : true),
  )
  const remap = (id: SessionMessage.ID) =>
    SessionMessage.ID.make(`${SessionMessage.ID.fromEvent(event.id)}_${raw.find((row) => row.message.id === id)!.seq}`)
  yield* fidelity(
    child,
    selected.map((row) => ({
      seq: row.seq,
      message: {
        ...row.message,
        id: remap(row.message.id),
        ...(row.message.type === "compaction" && typeof row.message.metadata?.keepID === "string"
          ? {
              metadata: { ...row.message.metadata, keepID: remap(SessionMessage.ID.make(row.message.metadata.keepID)) },
            }
          : {}),
      },
    })),
  )
  equal(yield* snapshot(host), durable, "fork leaves parent tables/sequence unchanged")
  const after = yield* view(child, true)
  equal(after.fork, { parent: host.id, through: selected.at(-1)?.seq ?? -1 }, "native fork fact")
  equal(after.state, parent.state, "opaque latest owner state copied verbatim")
  for (const record of after.records) {
    const original = parent.records.find((item) => item.id === record.id)!
    for (const key of ["createdSeq", "anchorSeq", "unit", "authorSeq", "meta", "commitOrdinal"] as const)
      equal(record[key], original[key], `fork copies ${record.id}.${key} verbatim`)
  }
  const watermark = Math.max(
    0,
    ...after.records.map((record) => record.createdSeq),
    ...after.commits.map((commit) => commit.revision),
  )
  equal(after.revision >= watermark, true, "child context watermark")
  yield* integrity(child)
  yield* drain
  const fact = ContextLifecycle.fact(event)
  equal(
    fact,
    durable.state[0]?.handover_id
      ? undefined
      : {
          type: "fork",
          sessionID: child.id,
          parentID: host.id,
          rows: selected.map((row) => [row.message.id, remap(row.message.id)]),
        },
    "native fork callback fact",
  )
  equal(child.events[0], fact, "actual owner callback receives projected fact")
  if (input.failCallback)
    equal(
      child.owners.status(yield* child.store.session(child.id)),
      "active",
      "one failed native callback is transient",
    )
  return { host: child, watermark, reservation: Math.max(watermark, after.enrolledSeq ?? 0) }
})

/** Service restart, same native SQLite DB: closes old callbacks, reconstructs services, never copies context tables. */
export const restart = Effect.fn(function* (host: Host) {
  const before = yield* snapshot(host)
  yield* Scope.close(host.scope, Exit.void)
  const scope = yield* Scope.make()
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
  const result = {
    ...(yield* services(host, host.clock).pipe(Effect.provideService(Scope.Scope, scope))),
    scope,
    aliases: host.aliases,
  }
  equal(yield* snapshot(result), before, "service restart uses durable SQLite truth")
  return result
})

/** Async mirror of the frozen suite operations. Unsupported surfaces fail, never fabricated ContextDomain success. */
export const run = Effect.fn(function* (fixture: Contract, options: RunOptions = {}) {
  const all = fixtureRows()
  const clock = { now: 0 }
  yield* Effect.acquireRelease(
    Effect.sync(() => spyOn(performance, "now").mockImplementation(() => clock.now)),
    (spy) => Effect.sync(() => spy.mockRestore()),
  )
  const state = {
    host: yield* create(
      all.filter((row) => fixture.rows.includes("*") || fixture.rows.includes(row.message.id)),
      fixture.enroll !== false,
      clock,
    ),
    watermark: undefined as number | undefined,
    reservation: undefined as number | undefined,
    enrollment: undefined as number | undefined,
    retirements: new Map<string, unknown>(),
    floor: undefined as FloorOutcome | undefined,
  }
  // Failure cleanup only: it must not make an assertion pass or leak this process-global window to another test.
  yield* Effect.addFinalizer(() => Effect.sync(() => ContextCommit.closeFloor(state.host.id)))
  const counts = {
    commits: 0,
    imports: 0,
    forks: 0,
    reverts: 0,
    hashChanges: 0,
    restarts: 0,
    assertions: 0,
    labelOnly: 0,
    steps: 0,
  }
  for (const [index, step] of fixture.steps.entries()) {
    const name = `${fixture.name}/${index}:${step.op}`
    const host = state.host
    counts.steps++
    const check = (actual: unknown, expected: unknown, context = name) =>
      match(symbolic(host, actual), expected, context)
    if (step.op === "api") {
      check(host.domain.api, step.expect)
      continue
    }
    if (step.op === "configure") {
      const result = yield* host.configure(step.input as RegistrationInput).pipe(Effect.exit)
      if (step.expectError === undefined) {
        if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause)
        continue
      }
      equal(Exit.isFailure(result), true, `${name}: expected registration refusal`)
      if (Exit.isFailure(result)) {
        equal(result.cause.reasons.length, 1, `${name}: exactly one registration error`)
        const reason = result.cause.reasons[0]!
        if (reason._tag !== "Fail") throw new Error(`${name}: registration defect instead of typed refusal`)
        check(reason.error, step.expectError)
      }
      continue
    }
    if (step.op === "status") {
      check(yield* host.release.status(host.id), step.expect)
      continue
    }
    if (step.op === "handover") {
      const result = yield* handover(host, step.input as HandoverInput | undefined)
      if (step.expect !== undefined) check(result, step.expect)
      continue
    }
    if (step.op === "return") {
      const before = yield* host.store.session(host.id)
      yield* resolve(host)
      const after = yield* host.store.session(host.id)
      check(before?.handoverID !== undefined && after?.handoverID === undefined, step.expect)
      continue
    }
    if (options.assembly && !options.m2a && step.op === "floor") {
      options.external?.(index, step.op, "M1 baseline witness excludes M2a floor call passage")
      continue
    }
    if (options.assembly && step.op === "bind") {
      const current = (yield* host.store.session(host.id))!
      const prepared = yield* ContextCommit.prepare(host.db, host.id, current.owner!, {
        base: current.revision,
        author: { kind: "operator" },
        records: [],
      })
      equal(prepared.author?.message.id, step.id, `${name}: native R-C4 binding`)
      continue
    }
    if (options.assembly && step.op === "invalidations") {
      match(host.invalidations.length, step.expect, name)
      continue
    }
    if (step.op === "append") {
      const row = all.find((row) => row.message.id === step.id)
      if (!row) throw new Error(`${name}: missing fixture row`)
      const before = yield* rows(host)
      yield* ContextFixture.rows(host.id, [row])
      yield* fidelity(host, [...before, row])
      continue
    }
    if (step.op === "restart") {
      state.host = yield* restart(host)
      counts.restarts++
      continue
    }
    if (step.op === "reopen") {
      const row = (yield* rows(host)).find((row) => row.message.id === step.id)
      if (row?.message.type !== "assistant") throw new Error(`${name}: missing assistant`)
      // v0.22 hashes content, not the envelope. Exercise the real reused-step producer and M1c's live guard.
      const records = yield* host.store.records(host.id, { bodies: true })
      const revision = (yield* host.store.session(host.id))!.revision
      const event = yield* host.bus.publish(SessionEvent.Step.Started, {
        sessionID: host.id,
        assistantMessageID: row.message.id,
        agent: ContextFixture.agent,
        model: ContextFixture.model,
        started: 1000,
      })
      const updated = (yield* host.raw.message(row.message.id))?.message
      if (updated?.type !== "assistant") throw new Error("Expected reopened native assistant")
      equal(updated.time.completed, undefined, "native reopen clears completed")
      equal(updated.content, row.message.content, "native reopen preserves model-visible content")
      equal(ContextLifecycle.fact(event), undefined, "envelope-only reopen does not retire records")
      equal(yield* host.store.records(host.id, { bodies: true }), records, "native reopen preserves records")
      equal((yield* host.store.session(host.id))!.revision, revision, "native reopen preserves context revision")
      continue
    }
    if (step.op === "complete") {
      yield* complete(host, nativeID(host, step.id!))
      continue
    }
    if (step.op === "revert") {
      const raw = yield* rows(host)
      const unit = handovers(raw).find((unit) => unit.from <= Number(step.boundary) && Number(step.boundary) <= unit.to)
      const cut = unit?.from ?? Number(step.boundary)
      const boundary = raw.find((row) => row.seq >= cut)
      const requested = raw.find((row) => row.seq >= Number(step.boundary))
      if (!boundary || !requested) throw new BlockedCase(name, "upstream revert requires an existing boundary message")
      const waiting = (step.waiting ?? []).map((entry): WaitingEntry => {
        if (!["user", "synthetic", "compaction", "move"].includes(entry.type))
          throw new Error(`Unknown waiting fixture type: ${entry.type}`)
        return {
          id: SessionMessage.ID.make(entry.id),
          type: entry.type as WaitingEntry["type"],
          enqueuedSeq: entry.enqueuedSeq,
        }
      })
      if (waiting.length > 0)
        yield* host.db
          .insert(SessionInboxTable)
          .values(
            waiting.map((entry) => ({
              id: entry.id,
              session_id: host.id,
              type: entry.type,
              delivery: "queue" as const,
              enqueued_seq: entry.enqueuedSeq,
              payload:
                entry.type === "move"
                  ? { location: { directory: AbsolutePath.make("C:/cp097") }, projectID: Project.ID.global }
                  : entry.type === "compaction"
                    ? {}
                    : { text: "waiting fixture" },
            })),
          )
          .run()
          .pipe(Effect.orDie)
      const event = yield* host.bus.publish(SessionEvent.RevertEvent.Committed, {
        sessionID: host.id,
        // The native projector, not this oracle, must normalize an inside-unit target to its boundary.
        to: requested.message.id,
      })
      const expected = raw.filter((row) => row.seq < cut)
      yield* fidelity(host, expected)
      equal(
        ContextLifecycle.fact(event),
        {
          type: "revert",
          sessionID: host.id,
          boundary: boundary.seq,
          deletedAssistantIDs: raw
            .filter((row) => row.seq >= boundary.seq && row.message.type === "assistant")
            .map((row) => row.message.id),
          droppedSyntheticIDs: waiting
            .filter((entry) => entry.type === "synthetic" && entry.enqueuedSeq >= boundary.seq)
            .toSorted((a, b) => a.enqueuedSeq - b.enqueuedSeq)
            .map((entry) => entry.id),
        },
        "native revert pre-delete facts",
      )
      yield* integrity(host)
      yield* drain
      counts.reverts++
      continue
    }
    if (step.op === "retire") {
      yield* retire(host, step.ids ?? [], options)
      counts.hashChanges++
      continue
    }
    if (step.op === "retirement") {
      const stamp = (yield* host.store.records(host.id)).find((record) => record.id === step.id)?.retired
      equal(stamp !== undefined, true, `${name}: existing retirement required`)
      if (step.unchanged) equal(stamp, state.retirements.get(step.id!), `${name}: retained stamp`)
      if (!step.unchanged) state.retirements.set(step.id!, stamp)
      counts.assertions++
      continue
    }
    if (step.op === "fork") {
      const result = yield* fork(host, step.input as ForkInput)
      state.host = result.host
      state.watermark = result.watermark
      state.reservation = result.reservation
      counts.forks++
      continue
    }
    if (step.op === "advanced") {
      if (state.watermark === undefined) throw new Error(`${name}: capture a fork watermark first`)
      equal(
        (yield* host.store.session(host.id))!.revision > (state.reservation ?? state.watermark),
        true,
        `${name}: child revision advances past the inherited context/enrollment reservation`,
      )
      counts.assertions++
      continue
    }
    if (step.op === "events") {
      yield* drain
      check(host.events, step.expect)
      counts.assertions++
      continue
    }
    if (step.op === "preRender") {
      if (options.m2a) {
        yield* resolve(host)
        const current = yield* host.store.session(host.id)
        yield* host.preparation.before({
          ...facts(current?.revision ?? 0, host.id),
          ...(step.notices ? { notices: step.notices as PreRenderFacts["notices"] } : {}),
        })
        if (step.expect !== undefined) match(host.notices.at(-1), step.expect, `${name}: owner-observed policy`)
        continue
      }
      if (options.assembly) {
        options.external?.(index, step.op, "M2a preRender call passage; M1c's direct reconcile/wrapper is exercised")
        if (fixture.slice !== "M1c") continue
      }
      const current = (yield* host.store.session(host.id))!
      const before = host.calls.length
      yield* host.hooks.reconcile(current)
      const reconciled = host.calls.length !== before
      const result = yield* host.hooks.call(current, "preRender", (hooks) =>
        hooks.preRender(facts(current.revision, host.id)),
      )
      equal(Option.isSome(result), true, "actual preRender wrapper succeeds after reconcile")
      if (reconciled) equal(host.calls.slice(-2), ["reconcile", "preRender"], "reconcile precedes preRender")
      equal(host.owners.status(current), "active", "successful hook recovers actual owner status")
      continue
    }
    if (options.m2a && step.op === "floor") {
      equal(
        step.mode === undefined || step.mode === "prepare" || step.mode === "late",
        true,
        `${name}: known floor mode`,
      )
      const current = (yield* host.store.session(host.id))!
      const batches = step.input as FloorResult
      host.floor.result = {
        ...(batches.commit ? { commit: { ...batches.commit, base: batches.commit.base ?? current.revision } } : {}),
        ...(batches.fallback
          ? { fallback: { ...batches.fallback, base: batches.fallback.base ?? current.revision } }
          : {}),
      }
      const raw = yield* rows(host)
      const expected = raw.findLast(
        (row) =>
          !userOnly(row.message) && (row.message.type !== "assistant" || row.message.time.completed !== undefined),
      )?.seq
      const previousInputs = host.floor.inputs.length
      const loaded = yield* SessionHistory.loadPresentedEntries(host.db, host.id, "local")
      if (!loaded.presentation) throw new Error(`${name}: enrolled floor load required`)
      equal(loaded.presentation.tailSeq, expected, `${name}: Core saved eligible tail from the raw pre-load history`)
      const input: ContextPrepare.Attempt = {
        facts: facts(loaded.presentation.revision, host.id),
        presentation: loaded.presentation,
        assistantMessageID: SessionMessage.ID.make("msg_next"),
        attempt: 1,
        boundary: "local",
        projected: 100,
        refresh: Effect.void,
      }
      const request = { system: [], messages: [], tools: [] } as unknown as PreparedInput["request"]
      const previous = host.prepared.length
      host.floor.trigger = true
      const outcome = yield* (
        step.mode === "late"
          ? host.preparation.late(input, { message: "fixture provider overflow" })
          : host.preparation
              .observe(input, request, new Map())
              .pipe(Effect.map((result) => result.rerender ?? host.prepared[previous]?.floor))
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            host.floor.trigger = false
          }),
        ),
      )
      if (!outcome) throw new Error(`${name}: actual floor hook was not called`)
      equal(host.floor.inputs.length, previousInputs + 1, `${name}: actual floor input received`)
      equal(host.floor.inputs.at(-1)!.tailSeq, expected, `${name}: actual Core FloorInput.tailSeq`)
      state.floor = outcome
      check({ accepted: outcome.accepted === "none" ? 0 : 1, floor: outcome }, step.expect)
      continue
    }
    if (step.op === "prepared") {
      if (options.m2a) {
        const previous = host.prepared.length
        yield* Effect.gen(function* () {
          const boundary = (step.boundary as Boundary) ?? facts().model
          const loaded = yield* SessionHistory.loadPresentedEntries(host.db, host.id, boundary)
          // Mirror the runner's native-mode early return, still covered by the WHOLE-body ensuring.
          if (!loaded.presentation) return
          const request = { system: [], messages: [], tools: [] } as unknown as PreparedInput["request"]
          yield* host.preparation.observe(
            {
              facts: facts(loaded.presentation.revision, host.id),
              presentation: loaded.presentation,
              assistantMessageID: nativeID(host, step.id ?? "msg_next"),
              attempt: 1,
              boundary,
              disabled: true,
              floor: state.floor,
              refresh: Effect.void,
            },
            request,
            new Map(),
          )
        }).pipe(Effect.ensuring(Effect.sync(() => ContextCommit.closeFloor(host.id))))
        state.floor = undefined
        if (step.expect !== undefined) check(host.prepared[previous], step.expect)
        continue
      }
      if (options.assembly) {
        options.external?.(
          index,
          step.op,
          "M2a prepared hook/binding write; M1b population facts are exercised where specified",
        )
        if (step.boundary !== undefined) {
          const boundary = step.boundary as Boundary
          const loaded = yield* SessionHistory.loadPresentedEntries(host.db, host.id, boundary)
          if (!loaded.presentation) throw new Error(`${name}: enrolled load required`)
          match(
            { population: loaded.presentation.population, intervals: loaded.presentation.intervals, boundary },
            step.expect,
            name,
          )
        }
        if (step.id === undefined) continue
      }
      // M2a is absent: arrange ONLY the native prepared binding, not a successful prepared hook/request.
      const current = (yield* host.store.session(host.id))!
      yield* host.db
        .insert(ContextReadingTable)
        .values({
          session_id: host.id,
          assistant_message_id: SessionMessage.ID.make(step.id!),
          revision: current.revision,
          attempt: 1,
        })
        .onConflictDoUpdate({
          target: [ContextReadingTable.session_id, ContextReadingTable.assistant_message_id],
          set: { revision: current.revision, attempt: 1 },
        })
        .run()
      continue
    }
    if (step.op === "reading") {
      if (options.assembly && !options.m2a)
        options.external?.(
          index,
          step.op,
          "M2a reading writer is absent; native usage is seeded for the real read/fork/revert proof",
        )
      // S10 is stored on the real assistant envelope; the actual reading service joins it with the binding.
      const input = step.input as Pick<Reading, "assistantMessageID" | "tokens">
      if (options.m2a)
        yield* host.bus.publish(SessionEvent.Step.Ended, {
          sessionID: host.id,
          assistantMessageID: input.assistantMessageID,
          finish: "stop",
          cost: Money.USD.make(0),
          tokens: input.tokens,
        })
      if (!options.m2a)
        yield* host.db
          .update(SessionMessageTable)
          .set({ data: sql`json_set(${SessionMessageTable.data}, '$.tokens', json(${JSON.stringify(input.tokens)}))` })
          .where(and(eq(SessionMessageTable.session_id, host.id), eq(SessionMessageTable.id, input.assistantMessageID)))
          .run()
      equal((yield* host.raw.message(input.assistantMessageID))?.message.type, "assistant", "native S10 row")
      // Witness this write without assuming it is the session's only usage reading.
      match(
        (yield* host.release.readings(host.id, {})).filter(
          (reading) => reading.assistantMessageID === input.assistantMessageID,
        ),
        [{ ...input, seq: (yield* rows(host)).find((row) => row.message.id === input.assistantMessageID)!.seq }],
        "native S10/binding join",
      )
      continue
    }
    if (step.op === "readings") {
      check(yield* host.release.readings(host.id, { since: step.since }), step.expect)
      counts.assertions++
      continue
    }
    // Q-AK is a pure assertion over public native readback; it adds no domain/driver API or reading filter.
    if (step.op === "enrollment") {
      const input = step.input as {
        readonly phase: "absent" | "current" | "same" | "newer"
        readonly before?: readonly string[]
        readonly after?: readonly string[]
        readonly forked?: readonly string[]
      }
      equal(["absent", "current", "same", "newer"].includes(input.phase), true, `${name}: known phase`)
      const raw = yield* ContextView.view(host.db, host.id, { presented: false })
      const shown = yield* ContextView.view(host.db, host.id, { presented: true, boundary: "local" })
      for (const view of [raw, shown])
        equal(Object.hasOwn(view, "enrolledSeq"), Object.hasOwn(view, "owner"), `${name}: exact field presence`)
      equal(raw.owner, shown.owner, `${name}: raw/presented owner`)
      equal(raw.enrolledSeq, shown.enrolledSeq, `${name}: raw/presented enrollment`)
      if (input.phase === "absent") {
        equal(Object.hasOwn(raw, "owner"), false, `${name}: no owner or enrollment field`)
        counts.assertions++
        continue
      }
      equal(raw.owner !== undefined, true, `${name}: enrolled owner`)
      const seq = raw.enrolledSeq!
      equal(Number.isInteger(seq) && seq >= 0, true, `${name}: durable enrollment seq`)
      if (input.phase === "current") equal(seq, raw.revision, `${name}: same enrollment event durable seq`)
      if (input.phase === "same") equal(seq, state.enrollment, `${name}: retained enrollment seq`)
      if (input.phase === "newer") {
        equal(state.enrollment !== undefined, true, `${name}: previous enrollment required`)
        equal(seq > state.enrollment!, true, `${name}: next enrollment advances`)
      }
      const readings = yield* host.release.readings(host.id, {})
      for (const [ids, after] of [
        [input.before, false],
        [input.after, true],
      ] as const)
        for (const id of ids ?? []) {
          const reading = readings.find((reading) => reading.assistantMessageID === nativeID(host, id))
          equal(reading !== undefined, true, `${name}: reading remains available for ${id}`)
          equal(reading!.seq > seq, after, `${name}: reading enrollment membership ${id}`)
          if (after && raw.fork && !input.forked?.includes(id))
            equal(reading!.seq > raw.fork.through, true, `${name}: new child reading beyond fork cut`)
        }
      for (const id of input.forked ?? []) {
        const reading = readings.find((reading) => reading.assistantMessageID === nativeID(host, id))
        equal(raw.fork !== undefined && reading !== undefined, true, `${name}: fork reading exists`)
        equal(reading!.seq > seq, true, `${name}: copied reading passes enrollment test`)
        equal(reading!.seq <= raw.fork!.through, true, `${name}: copied reading still excluded by fork.through`)
      }
      state.enrollment = seq
      counts.assertions++
      continue
    }
    if (step.op === "enroll") {
      check((yield* resolve(host)).enrolled, step.expect)
      continue
    }
    if (step.op === "view") {
      if (options.assembly) {
        const actual = yield* ContextView.view(host.db, host.id, {
          presented: step.presented ?? false,
          boundary: step.boundary,
          bodies: step.bodies,
          since: step.since,
        } as ViewOptions)
        check(
          step.ids ? { ...actual, records: actual.records.filter((record) => step.ids!.includes(record.id)) } : actual,
          step.expect,
          name,
        )
        counts.assertions++
        continue
      }
      if (step.presented) throw new Error(`${name}: M1b presented facade not supplied`)
      const actual = yield* view(host, step.bodies)
      const population = step.boundary === undefined ? {} : yield* keptPopulation(host, step.boundary as Boundary)
      match(
        step.ids
          ? { ...actual, ...population, records: actual.records.filter((record) => step.ids!.includes(record.id)) }
          : { ...actual, ...population },
        step.expect,
        name,
      )
      counts.assertions++
      continue
    }
    if (step.op === "bodies") {
      if (options.assembly) {
        const actual = yield* ContextView.bodies(
          host.db,
          host.id,
          step.ids?.map((id) => nativeID(host, id)),
          step.presented ? { presented: true, boundary: step.boundary as Boundary } : { presented: false },
        )
        check(actual.map(summarize), step.expect)
        counts.assertions++
        continue
      }
      if (step.presented) throw new Error(`${name}: M1b presented bodies not supplied`)
      match(
        (yield* rows(host))
          .filter((row) => !step.ids || step.ids.includes(row.message.id))
          .map((row) => summarize(row.message)),
        step.expect,
        name,
      )
      counts.assertions++
      continue
    }
    if (step.op === "present") {
      if (options.assembly) {
        const current = yield* host.store.session(host.id)
        const raw = yield* rows(host)
        const native = current?.handoverID !== undefined
        const loaded = native ? yield* SessionHistory.loadPresentedEntries(host.db, host.id, "local") : undefined
        const visible = loaded ? new Set(loaded.entries.map((row) => row.message.id)) : undefined
        const selected = visible ? raw.filter((row) => visible.has(row.message.id)) : raw
        if (loaded)
          equal(
            selected.map((row) => row.message.id),
            loaded.entries.map((row) => row.message.id),
            `${name}: native handover window uses stored rows`,
          )
        const actual =
          step.boundary === undefined
            ? render({
                rows: selected,
                records: native ? [] : yield* host.store.entries(host.id),
                template: native ? null : (current?.template ?? null),
                model: ContextFixture.model,
                ordinals: yield* ContextOrdinals.resolve(
                  host.db,
                  host.id,
                  selected.map((row) => ({
                    id: row.message.id,
                    seq: row.seq,
                    type: row.message.type,
                    ...(userOnly(row.message) ? { userOnly: true as const } : {}),
                  })),
                  { intervals: [{ lo: 0, hi: raw.at(-1)?.seq ?? 0 }] },
                ),
                options: step.population ? { population: step.population } : {},
              })
            : yield* Effect.gen(function* () {
                const loaded = yield* SessionHistory.loadPresentedEntries(host.db, host.id, step.boundary as Boundary)
                const facts = loaded.presentation
                return {
                  rows: loaded.entries,
                  labels: facts?.labels ?? [],
                  ...convert({
                    rows: loaded.entries,
                    labels: facts?.labels ?? [],
                    model: typeof step.boundary === "object" ? (step.boundary as Model.Ref) : ContextFixture.model,
                    items: facts?.items ?? new Map(),
                  }),
                }
              })
        check(
          {
            rows: actual.rows
              .filter((row) => !step.ids || step.ids.includes(String(symbolic(host, row.message.id))))
              .map((row) => summarize(row.message)),
            labels: actual.labels.filter(
              (label) => !step.ids || step.ids.includes(String(symbolic(host, label.messageID))),
            ),
          },
          step.expect,
          name,
        )
        // Q-AD is a converted-message promise, not merely a retained row and label plan.
        for (const row of actual.rows) {
          if (row.message.type !== "assistant" || row.message.content.length !== 0) continue
          const original = raw.find((stored) => stored.message.id === row.message.id)?.message
          if (original?.type !== "assistant" || original.content.length === 0) continue
          const label = actual.labels.find((label) => label.messageID === row.message.id)
          const messages = actual.messages.filter((message) => message.id === row.message.id)
          if (!label) {
            equal(messages, [], `${name}: unlabeled emptied row has no placeholder`)
            continue
          }
          equal(messages.length, 1, `${name}: drop-emptied row reaches result.messages`)
          const message = messages[0]!
          equal(message.role, "assistant", `${name}: label-only turn is assistant`)
          equal(message.content, [{ type: "text", text: label.text }], `${name}: converted label-only content`)
          counts.labelOnly++
        }
        if (fixture.name === "drop-emptied-row")
          equal(
            actual.messages.map((message) => message.id),
            ["msg_error", "msg_tail"],
            `${name}: label-only turn keeps row order; the terminal empty assistant is omitted`,
          )
        for (const [message, source] of actual.sources) {
          equal(actual.messages.includes(message), true, `${name}: current converter source`)
          if (source.row.startsWith("ctx_")) equal(source, { row: source.row }, `${name}: carrier has no stored item`)
        }
        counts.assertions++
        continue
      }
      if (step.boundary !== undefined) throw new Error(`${name}: M1b named-boundary presentation not supplied`)
      const actual = yield* presentation(host, step.population)
      match(
        {
          rows: actual.rows
            .filter((row) => !step.ids || step.ids.includes(row.message.id))
            .map((row) => summarize(row.message)),
          labels: actual.labels.filter((label) => !step.ids || step.ids.includes(label.messageID)),
        },
        step.expect,
        name,
      )
      counts.assertions++
      continue
    }
    if (step.op !== "commit") throw new Error(`${name}: unsupported M1c operation`)
    const before = yield* snapshot(host)
    const current = yield* view(host, true)
    const input = { ...(step.input as CommitInput | ImportCommitInput), base: step.base ?? current.revision }
    const result = yield* host.commits.commit(step.caller ?? caller, host.id, input)
    counts.commits++
    if (input.author.kind === "import") counts.imports++
    if (!result.ok || step.unchanged) equal(yield* snapshot(host), before, `${name}: rejected/dry-run durable equality`)
    if (step.expectCodes) {
      if (result.ok) throw new Error(`${name}: accepted invalid commit`)
      equal([...new Set(result.rejected.map((item) => item.code))].sort(), [...step.expectCodes].sort(), name)
    }
    if (step.expect !== undefined) match(result, step.expect, name)
    yield* integrity(host)
  }
  return { name: fixture.name, ...counts }
})

/** Only the kept-summary fork fixture asks for a population. Use upstream raw load to witness keepID resolution.
 * No copied selector or invented general facade: other boundary classes fail explicitly.
 */
const keptPopulation = Effect.fn(function* (host: Host, boundary: Boundary) {
  if (boundary !== "latest") throw new Error("Only the native kept-summary fork witness is supplied")
  const loaded = yield* SessionHistory.load(host.db, host.id, boundary)
  const raw = yield* rows(host)
  const checkpoint = loaded[0]
  if (checkpoint?.type !== "compaction" || checkpoint.status !== "completed")
    throw new Error("Expected native loaded checkpoint")
  const start = raw.find((row) => row.message.id === checkpoint.id)!.seq
  const kept = raw.find((row) => row.message.id === checkpoint.metadata?.keepID)
  if (!kept || typeof checkpoint.metadata?.recent !== "string" || !checkpoint.metadata.recent.length)
    throw new Error("Native history did not resolve the copied keepID")
  return { population: { boundary: start, kept: { from: kept.seq, to: start }, skipped: [] } }
})
