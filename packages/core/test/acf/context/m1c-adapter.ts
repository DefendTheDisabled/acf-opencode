export * as M1cAdapter from "./m1c-adapter.js"

import { and, asc, eq, sql } from "drizzle-orm"
import { Effect, Exit, Option, Schema, Scope } from "effect"
import type {
  Boundary,
  CommitInput,
  ImportCommitInput,
  FloorOutcome,
  FloorResult,
  LifecycleEvent,
  PreRenderFacts,
  PreparedInput,
  Reading,
  SeqInterval,
  StoredRow,
  Target,
  ViewOptions,
} from "@opencode/plugin/effect/acf-context"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { Event } from "@opencode/schema/event"
import type { Model } from "@opencode/schema/model"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { Money } from "@opencode/schema/money"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextContent } from "@opencode/core/acf/context/content"
import { ContextHooks } from "@opencode/core/acf/context/hooks"
import { ContextFloor } from "@opencode/core/acf/context/floor"
import { ContextPrepare } from "@opencode/core/acf/context/prepare"
import { ContextLifecycle } from "@opencode/core/acf/context/lifecycle"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextView } from "@opencode/core/acf/context/view"
import { ContextOrdinals } from "@opencode/core/acf/context/ordinals"
import { ContextRecords } from "@opencode/core/acf/context/records"
import { ContextRelease } from "@opencode/core/acf/context/release"
import {
  ContextLabelTable,
  ContextReadingTable,
  ContextRecordTable,
  ContextSessionTable,
} from "@opencode/core/acf/context/sql"
import { ordinals, plan } from "@opencode/core/acf/context/labels"
import { present } from "@opencode/core/acf/context/present"
import { goals, keepOnly, validate } from "@opencode/core/acf/context/validate"
import { EventSequenceTable } from "@opencode/core/event/sql"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionInboxTable, SessionMessageTable, SessionPartTable } from "@opencode/core/session/sql"
import { ContextFixture } from "./fixture.js"
import type { ForkInput } from "./fork.js"
import { equal, facts, fixtureRows, match, SESSION, summarize, template, type WaitingEntry } from "./suite.js"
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
export const caller = "c0-m1c-plugin"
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

const services = Effect.fn(function* (seed: Seed) {
  const owners = yield* ContextOwners.make()
  const events: LifecycleEvent[] = []
  const calls: string[] = []
  const failures = new Set<Session.ID>()
  const floor = { result: {} as FloorResult }
  const prepared: PreparedInput[] = []
  const notices: PreRenderFacts["notices"][] = []
  const hooks = yield* ContextHooks.make().pipe(Effect.provideService(ContextOwners.Service, owners))
  const registration = yield* owners.register(
    caller,
    ContextFixture.registration({
      labels: template,
      hooks: {
        ...ContextFixture.hooks,
        preRender: (facts) =>
          Effect.sync(() => {
            calls.push("preRender")
            notices.push(facts.notices)
          }),
        floor: () => Effect.succeed(floor.result),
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
    }),
  )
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
  }
})

export const create = Effect.fn(function* (input: readonly StoredRow[], enroll = true) {
  const seed = yield* ContextFixture.seed(SESSION)
  yield* seed.db.delete(SessionMessageTable).where(eq(SessionMessageTable.session_id, seed.id)).run()
  yield* ContextFixture.rows(seed.id, input)
  yield* fidelity(seed, input)
  const scope = yield* Scope.make()
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
  const host = yield* services(seed).pipe(Effect.provideService(Scope.Scope, scope))
  if (enroll) equal((yield* host.owners.enroll(host.input))?.owner, "icm", "native enrollment")
  return { ...host, scope }
})
export type Host = Effect.Success<ReturnType<typeof create>>

/** Pure ordinal/keep witnesses over native readback, NOT M1b's facade or load acceptance. */
export const view = Effect.fn(function* (host: Host, bodies = false) {
  const state = yield* host.store.session(host.id)
  const raw = yield* rows(host)
  const numbered = ordinals(raw, yield* host.store.labels(host.id))
  const kept = keepOnly(raw)
  return {
    revision: state?.revision ?? 0,
    owner: state?.owner,
    released: state?.releasedSeq !== undefined,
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

/**
 * TEST-ONLY historical import ARRANGEMENT. M3 is absent and ContextCommit refuses imports.
 * Validate the identical JSON against actual native rows, resolve metadata with Core, and publish the existing
 * internal storage event (not an import service). ACF projector writes its ordinary envelopes/foreign keys.
 */
export const seedImport = Effect.fn(function* (host: Host, input: ImportCommitInput, dryRun = false) {
  const raw = yield* rows(host)
  const before = yield* snapshot(host)
  const result = validate(input, {
    rows: raw,
    entries: yield* host.store.entries(host.id),
    owner: "icm",
    newest: raw.at(-1)?.seq ?? -1,
    bound: raw.findLast((row) => row.message.type !== "assistant" || row.message.time.completed !== undefined),
    goals: goals(raw),
    commits: (yield* host.store.commits(host.id)).length,
  })
  if (result.rejected.length) {
    equal(yield* snapshot(host), before, "rejected test import has no durable side effects")
    return { ok: false as const, rejected: result.rejected }
  }
  if (input.dryRun) {
    if (!dryRun) throw new Error("M1c import arrangement must not impersonate M3 dry-run")
    // Assembly's import cases exercise the real validator and snapshot equality, NOT the unbuilt M3 API.
    return { ok: true as const, revision: before.view.revision, normalized: result.normalized, closure: result.closure }
  }
  if (!(yield* host.store.session(host.id))?.owner) yield* host.owners.enroll(host.input)
  const state = (yield* host.store.session(host.id))!
  const stored = yield* host.db
    .select()
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, host.id))
    .all()
  const decoded = new Map(
    (yield* SessionHistory.withParts(host.db, stored)).map((row) => [row.id, ContextContent.decode(row)]),
  )
  const resolved = ContextRecords.resolve(result.records, raw).map((record) => {
    const body = result.records.find((entry) => entry.record.id === record.id)!.record
    const targets: readonly Target[] =
      body.kind === "replace" || body.kind === "dropItem"
        ? [body.target]
        : record.targets.map((messageID) => ({ messageID }))
    return {
      ...record,
      contentHash: targets.map((target) => {
        const hash = ContextContent.hash(decoded.get(target.messageID)!, target)
        if (hash === undefined) throw new Error("Missing native import target hash")
        return { target, hash }
      }),
    }
  })
  const author = raw.find((row) => row.message.id === input.author.anchor)
  if (!author) throw new Error("Missing native outer import anchor")
  const event = yield* host.bus.publish(AcfContextEvent.Committed, {
    sessionID: host.id,
    owner: "icm",
    base: state.revision,
    author: { kind: "import", messageID: author.message.id, seq: author.seq },
    records: resolved,
    ...ContextRecords.retire(input, result),
    supersede: input.supersede ?? [],
    normalized: result.normalized,
    state: input.state,
    labels: input.labels,
    delta: input.delta,
  })
  for (const label of input.labelMap ?? [])
    yield* host.db
      .insert(ContextLabelTable)
      .values({
        session_id: host.id,
        message_id: label.messageID,
        ordinal: label.ordinal,
      })
      .run()
  equal(
    (yield* host.store.records(host.id, { bodies: true })).map((record) => record.record),
    input.records,
    "test-only import exact bodies/order readback",
  )
  equal(
    (yield* host.store.labels(host.id)).toSorted((a, b) => a.ordinal - b.ordinal),
    [...(input.labelMap ?? [])].sort((a, b) => a.ordinal - b.ordinal),
    "test-only import native label-map readback",
  )
  for (const record of yield* host.store.records(host.id, { bodies: true })) {
    const expected = result.records.find((entry) => entry.record.id === record.id)!
    equal(record.entry?.authorMessageID, expected.authorMessageID, "test-only import historical author readback")
    equal(record.entry?.authorSeq, expected.authorSeq, "test-only import historical author seq readback")
  }
  yield* fidelity(host, raw)
  yield* integrity(host)
  return { ok: true as const, revision: event.durable.seq, normalized: result.normalized, closure: result.closure }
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
  const child = { ...host, id: input.sessionID, input: { ...host.input, sessionID: input.sessionID } }
  const selected = raw.filter(
    (row) =>
      row.seq <= input.through &&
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
    {
      type: "fork",
      sessionID: child.id,
      parentID: host.id,
      rows: selected.map((row) => [row.message.id, remap(row.message.id)]),
    },
    "native fork callback fact",
  )
  equal(child.events[0], fact, "actual owner callback receives projected fact")
  if (input.failCallback)
    equal(child.owners.status(yield* child.store.session(child.id)), "failing", "failed native callback")
  return { host: child, watermark }
})

/** Service restart, same native SQLite DB: closes old callbacks, reconstructs services, never copies context tables. */
export const restart = Effect.fn(function* (host: Host) {
  const before = yield* snapshot(host)
  yield* Scope.close(host.scope, Exit.void)
  const scope = yield* Scope.make()
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
  const result = { ...(yield* services(host).pipe(Effect.provideService(Scope.Scope, scope))), scope }
  equal(yield* snapshot(result), before, "service restart uses durable SQLite truth")
  return result
})

/** Async mirror of the frozen suite operations. Unsupported surfaces fail, never fabricated ContextDomain success. */
export const run = Effect.fn(function* (fixture: Contract, options: RunOptions = {}) {
  const all = fixtureRows()
  const state = {
    host: yield* create(
      all.filter((row) => fixture.rows.includes("*") || fixture.rows.includes(row.message.id)),
      fixture.enroll !== false,
    ),
    watermark: undefined as number | undefined,
    retirements: new Map<string, unknown>(),
    floor: undefined as FloorOutcome | undefined,
  }
  const counts = {
    commits: 0,
    imports: 0,
    forks: 0,
    reverts: 0,
    hashChanges: 0,
    restarts: 0,
    assertions: 0,
    labelOnly: 0,
  }
  for (const [index, step] of fixture.steps.entries()) {
    const name = `${fixture.name}/${index}:${step.op}`
    const host = state.host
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
    if (step.op === "release") {
      yield* host.release.release(host.id)
      continue
    }
    if (step.op === "revert") {
      const raw = yield* rows(host)
      const boundary = raw.find((row) => row.seq >= Number(step.boundary))
      if (!boundary) throw new BlockedCase(name, "upstream revert requires an existing boundary message")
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
        to: boundary.message.id,
      })
      const expected = raw.filter((row) => row.seq < Number(step.boundary))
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
      counts.forks++
      continue
    }
    if (step.op === "advanced") {
      equal((yield* host.store.session(host.id))!.revision > state.watermark!, true, name)
      counts.assertions++
      continue
    }
    if (step.op === "events") {
      yield* drain
      match(host.events, step.expect, name)
      counts.assertions++
      continue
    }
    if (step.op === "preRender") {
      if (options.m2a) {
        const current = (yield* host.store.session(host.id))!
        yield* host.preparation.before({
          ...facts(current.revision, host.id),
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
      const failing = host.owners.status(current) === "failing"
      yield* host.hooks.reconcile(current)
      const result = yield* host.hooks.call(current, "preRender", (hooks) =>
        hooks.preRender(facts(current.revision, host.id)),
      )
      equal(Option.isSome(result), true, "actual preRender wrapper succeeds after reconcile")
      if (failing) equal(host.calls.slice(-2), ["reconcile", "preRender"], "reconcile precedes preRender")
      equal(host.owners.status(current), "active", "successful hook recovers actual owner status")
      continue
    }
    if (options.m2a && step.op === "floor") {
      const current = (yield* host.store.session(host.id))!
      const batches = step.input as FloorResult
      host.floor.result = {
        ...(batches.commit ? { commit: { ...batches.commit, base: batches.commit.base ?? current.revision } } : {}),
        ...(batches.fallback
          ? { fallback: { ...batches.fallback, base: batches.fallback.base ?? current.revision } }
          : {}),
      }
      const raw = yield* rows(host)
      const tailSeq = Math.max(...raw.map((row) => row.seq))
      const outcome = yield* ContextFloor.run({
        state: current,
        hooks: host.hooks,
        facts: { mode: "prepare", sessionID: host.id, revision: current.revision, projected: 100, tailSeq },
        commit: (batch) => host.commits.commit(caller, host.id, { ...batch, author: { kind: "preparation" } }, tailSeq),
      })
      state.floor = outcome
      match({ accepted: outcome.accepted === "none" ? 0 : 1, floor: outcome }, step.expect, name)
      continue
    }
    if (step.op === "prepared") {
      if (options.m2a) {
        const boundary = (step.boundary as Boundary) ?? facts().model
        const loaded = yield* SessionHistory.loadPresentedEntries(host.db, host.id, boundary)
        if (!loaded.presentation) throw new Error(`${name}: enrolled load required`)
        const request = { system: [], messages: [], tools: [] } as unknown as PreparedInput["request"]
        yield* host.preparation.observe(
          {
            facts: facts(loaded.presentation.revision, host.id),
            presentation: loaded.presentation,
            assistantMessageID: SessionMessage.ID.make(step.id ?? "msg_next"),
            attempt: 1,
            boundary,
            disabled: true,
            floor: state.floor,
            refresh: Effect.void,
          },
          request,
          new Map(),
        )
        state.floor = undefined
        if (step.expect !== undefined) match(host.prepared.at(-1), step.expect, name)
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
      match(
        yield* host.release.readings(host.id, {}),
        [{ ...input, seq: (yield* rows(host)).find((row) => row.message.id === input.assistantMessageID)!.seq }],
        "native S10/binding join",
      )
      continue
    }
    if (step.op === "readings") {
      match(yield* host.release.readings(host.id, { since: step.since }), step.expect, name)
      counts.assertions++
      continue
    }
    if (step.op === "reenroll") {
      const before = yield* snapshot(host)
      const result = yield* host.release.reenroll(host.id)
      match(result, step.expect, name)
      if (!result.ok) equal(yield* snapshot(host), before, "nonreleased reenroll changes nothing")
      continue
    }
    if (step.op === "enroll") {
      const before = yield* host.store.session(host.id)
      const current = yield* host.owners.enroll(host.input)
      match(
        current?.owner !== undefined && before?.owner === undefined && before?.releasedSeq === undefined,
        step.expect,
        name,
      )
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
        match(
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
          step.ids as readonly SessionMessage.ID[] | undefined,
          step.presented ? { presented: true, boundary: step.boundary as Boundary } : { presented: false },
        )
        match(actual.map(summarize), step.expect, name)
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
        const current = (yield* host.store.session(host.id))!
        const raw = yield* rows(host)
        const actual =
          step.boundary === undefined
            ? render({
                rows: raw,
                records: yield* host.store.entries(host.id),
                template: current.template,
                model: ContextFixture.model,
                ordinals: yield* ContextOrdinals.resolve(
                  host.db,
                  host.id,
                  raw.map((row) => ({ id: row.message.id, seq: row.seq, type: row.message.type })),
                  { intervals: [{ lo: 0, hi: raw.at(-1)?.seq ?? 0 }] },
                ),
                options: step.population ? { population: step.population } : {},
              })
            : yield* Effect.gen(function* () {
                const loaded = yield* SessionHistory.loadPresentedEntries(host.db, host.id, step.boundary as Boundary)
                const facts = loaded.presentation
                if (!facts) throw new Error(`${name}: enrolled load required`)
                return {
                  rows: loaded.entries,
                  labels: facts.labels,
                  ...convert({
                    rows: loaded.entries,
                    labels: facts.labels,
                    model: typeof step.boundary === "object" ? (step.boundary as Model.Ref) : ContextFixture.model,
                    items: facts.items,
                  }),
                }
              })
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
    const result =
      input.author.kind === "import"
        ? yield* seedImport(host, input as ImportCommitInput, options.assembly)
        : yield* host.commits.commit(step.caller ?? caller, host.id, input)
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
