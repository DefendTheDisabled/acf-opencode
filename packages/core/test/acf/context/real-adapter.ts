export * as RealContextAdapter from "./real-adapter.js"

import { asc, eq } from "drizzle-orm"
import { Effect } from "effect"
import type { CommitInput, ImportCommitInput, SeqInterval, StoredRow } from "@opencode/plugin/effect/acf-context"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextCommitTable, ContextRecordTable, ContextSessionTable } from "@opencode/core/acf/context/sql"
import { EventSequenceTable } from "@opencode/core/event/sql"
import { present } from "@opencode/core/acf/context/present"
import { SessionMessageTable, SessionPartTable } from "@opencode/core/session/sql"
import { ContextFixture } from "./fixture.js"
import { SESSION, equal, fixtureRows, match, summarize, template } from "./suite.js"
import fixtures from "./fixtures.json" with { type: "json" }
import audit from "./audit-fixtures.json" with { type: "json" }
import consumer from "./consumer-fixtures.json" with { type: "json" }
import reaudit from "./reaudit-fixtures.json" with { type: "json" }

/** Only M1a's fixture-driving boundaries, not a fabricated ContextDomain or complete Harness. */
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
export const contracts = sources.flatMap((source) => source.cases.filter((item) => item.slice === "M1a"))
const caller = "c0-fixture-plugin"
type Seed = Effect.Success<ReturnType<typeof ContextFixture.seed>>

/** Every message and every seq comes from SQLite/native SessionStore, never the fixture's expected-value list. */
export const rows = Effect.fn(function* (host: Seed) {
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
    "native raw reader/key order",
  )
  return messages.map((message, index) => ({ seq: keys[index]!.seq, message }))
})

/** This is also the seeding instrument used by the schema-valid wrong-part control. */
export const fidelity = Effect.fn(function* (host: Seed, expected: readonly StoredRow[]) {
  equal(
    yield* rows(host),
    [...expected].sort((a, b) => a.seq - b.seq),
    "native seed fidelity",
  )
})

export const create = Effect.fn(function* (input: readonly StoredRow[], enroll = true) {
  const host = yield* ContextFixture.seed(SESSION)
  // The shared helper creates two useful unit-test rows. They are NOT part of a C0 case's population.
  yield* host.db.delete(SessionMessageTable).where(eq(SessionMessageTable.session_id, host.id)).run()
  yield* ContextFixture.rows(host.id, input)
  yield* fidelity(host, input)
  yield* host.owners.register(caller, ContextFixture.registration({ labels: template }))
  if (enroll) {
    const enrolled = yield* host.owners.enroll(host.input)
    equal(enrolled?.owner, "icm", "native owner enrollment")
    equal(enrolled, yield* host.store.session(host.id), "authoritative enrollment readback")
  }
  const invalidations: { readonly sessionID: typeof host.id; readonly reason: string }[] = []
  const commits = yield* ContextCommit.make((sessionID, reason) =>
    Effect.sync(() => {
      invalidations.push({ sessionID, reason })
    }),
  ).pipe(Effect.provideService(ContextOwners.Service, host.owners))
  return { ...host, commits, invalidations }
})
export type Host = Effect.Success<ReturnType<typeof create>>

/** Test-only metadata witness, NOT production ContextDomain.view, population, ordinal or body-reader acceptance. */
export const view = Effect.fn(function* (host: Host, bodies = false) {
  const state = yield* host.store.session(host.id)
  return {
    revision: state?.revision ?? 0,
    owner: state?.owner,
    released: state?.releasedSeq !== undefined,
    state: state?.state,
    template: state?.template ?? null,
    rows: (yield* rows(host)).map((row) => ({ id: row.message.id, type: row.message.type, seq: row.seq })),
    records: yield* host.store.records(host.id, { bodies }),
    commits: yield* host.store.commits(host.id),
  }
})

/** Stronger than the frozen before/after view: includes actual persisted hashes/envelopes, parts and seq allocation. */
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
    commits: yield* host.db
      .select()
      .from(ContextCommitTable)
      .where(eq(ContextCommitTable.session_id, host.id))
      .orderBy(asc(ContextCommitTable.revision))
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
    invalidations: [...host.invalidations],
  }
})

/** Test witness only: frozen pure present over ACTUAL DB readback. No M1b loader/converter is supplied here. */
export const presentation = Effect.fn(function* (host: Host, population?: SeqInterval) {
  const state = yield* host.store.session(host.id)
  return present(yield* rows(host), yield* host.store.entries(host.id), { population, template: state?.template })
})

/** Cross-check durable authors/anchors/targets against native raw keys, not fake clocks or fixture caches. */
const accepted = Effect.fn(function* (host: Host, input: CommitInput | ImportCommitInput, revision: number) {
  equal((yield* host.store.session(host.id))?.revision, revision, "accepted revision is durable")
  const commit = (yield* host.store.commits(host.id)).at(-1)
  if (!commit) throw new Error("Accepted commit missing from native store")
  equal(commit.revision, revision, "accepted commit row revision")
  equal(commit.authorKind, input.author.kind, "accepted author kind")
  const source = new Map((yield* rows(host)).map((row) => [row.message.id, row]))
  const author = source.get(commit.authorMessageID)
  if (!author) throw new Error("Accepted author missing from raw native rows")
  equal(commit.authorSeq, author.seq, "accepted author seq is native")
  const records = (yield* host.store.records(host.id, { bodies: true })).filter(
    (record) => record.commitRev === revision,
  )
  equal(
    records.map((record) => record.record),
    input.records,
    "accepted bodies/order exactly as submitted",
  )
  for (const record of records) {
    equal(record.createdSeq, revision, "record created seq is native commit seq")
    if (record.authorMessageID !== undefined) {
      equal(record.authorMessageID, author.message.id, "record author is native commit author")
      equal(record.authorSeq, author.seq, "record author seq is native")
    }
    for (const target of record.targets) equal(source.has(target), true, `native target ${target} exists`)
    const body = record.record!
    if (body.kind === "replace" || body.kind === "dropItem")
      equal(record.targets, [body.target.messageID], "single-row target is submitted native ID")
    if (body.kind === "carrier") {
      equal(record.targets, [body.anchor], "carrier anchor is submitted native ID")
      equal(record.anchorSeq, source.get(body.anchor)?.seq, "carrier anchor seq is native")
    }
  }
})

/**
 * Async counterpart of suite.runContracts' M1a operations. JSON inputs, equal/match, expected array order and
 * code-set comparisons are retained; every rejection also gets a full durable snapshot comparison.
 * Async append/present await real DB Effects instead of fake synchronous boundaries.
 * Unsupported operations fail explicitly. A frozen bind is observed, never injected into Core's author selection.
 */
export const run = Effect.fn(function* (fixture: Contract) {
  const all = fixtureRows()
  const expected = all.filter((row) => fixture.rows.includes("*") || fixture.rows.includes(row.message.id))
  const host = yield* create(expected, fixture.enroll !== false)
  const bound: { requested?: string; actual?: string; seq?: number } = {}
  const counts = { commits: 0, rejected: 0, views: 0, presentations: 0, appends: 0, binds: 0 }
  for (const [index, step] of fixture.steps.entries()) {
    const name = `${fixture.name}/${index}:${step.op}`
    if (step.op === "bind") {
      // C0's fake has a force-bound hook. Native Core has no such hook: it binds the newest non-in-flight row.
      // Record its real answer, do not edit the fixture rows. The next commit still executes on the real service.
      const current = yield* host.store.session(host.id)
      const prepared = yield* ContextCommit.prepare(host.db, host.id, current!.owner!, {
        base: current!.revision,
        author: { kind: "operator" },
        records: [],
      })
      bound.requested = step.id
      bound.actual = prepared.author?.message.id
      bound.seq = prepared.author?.seq
      counts.binds++
      continue
    }
    if (step.op === "append") {
      const row = all.find((row) => row.message.id === step.id)
      if (!row) throw new Error(`${name}: unknown fixture row`)
      yield* ContextFixture.rows(host.id, [row])
      expected.push(row) // Expected seed population only; never a source of commit or readback facts.
      yield* fidelity(host, expected)
      counts.appends++
      continue
    }
    if (step.op === "invalidations") {
      match(host.invalidations.length, step.expect, name)
      continue
    }
    if (step.op === "view") {
      if (step.presented || step.boundary !== undefined) throw new Error(`${name}: M1b presented view is not supplied`)
      const actual = yield* view(host, step.bodies)
      match(
        step.ids ? { ...actual, records: actual.records.filter((record) => step.ids!.includes(record.id)) } : actual,
        step.expect,
        name,
      )
      counts.views++
      continue
    }
    if (step.op === "present") {
      if (step.boundary !== undefined) throw new Error(`${name}: M1b boundary loading is not supplied`)
      const actual = yield* presentation(host, step.population)
      match(
        {
          rows: actual
            .filter((row) => !step.ids || step.ids.includes(row.message.id))
            .map((row) => summarize(row.message)),
        },
        step.expect,
        name,
      )
      counts.presentations++
      continue
    }
    if (step.op !== "commit") throw new Error(`${name}: unsupported M1a fixture operation`)
    // Mirror frozen suite.ts:378, including its implicit bodies:true witness before every commit.
    const before = yield* view(host, true)
    const durable = yield* snapshot(host)
    const input = {
      ...(step.input as CommitInput | ImportCommitInput),
      base: step.base ?? before.revision,
    }
    const result = yield* host.commits.commit(step.caller ?? caller, host.id, input)
    counts.commits++
    if (!result.ok) counts.rejected++
    if (result.ok) yield* accepted(host, input, result.revision)
    // All rejections, even those asserted only with expect, must leave actual durable tables/raw rows unchanged.
    if (!result.ok || step.unchanged) {
      equal(yield* view(host, true), before, `${name}: rejection/dry-run view side effects`)
      equal(yield* snapshot(host), durable, `${name}: rejection/dry-run durable side effects`)
    }
    if (step.expectCodes) {
      if (result.ok)
        throw new Error(
          `${name}: accepted invalid commit${
            bound.requested === undefined
              ? ""
              : `; frozen bind requests ${bound.requested}, native Core binds ${bound.actual}@${bound.seq}; no author override was fabricated`
          }`,
        )
      equal([...new Set(result.rejected.map((item) => item.code))].sort(), [...step.expectCodes].sort(), name)
    }
    if (step.expect !== undefined) match(result, step.expect, name)
    if (bound.requested !== undefined)
      equal(bound.actual, bound.requested, `${name}: frozen force-bound hook is not a native Core seam`)
  }
  yield* fidelity(host, expected)
  return { name: fixture.name, ...counts }
})
