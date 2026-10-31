import { describe, expect } from "bun:test"
import { and, asc, eq, sql } from "drizzle-orm"
import { Effect, Exit, Layer, Schema } from "effect"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { EventTable } from "@opencode/core/event/sql"
import { Instructions } from "@opencode/core/instructions/index"
import { InstructionBuiltIns } from "@opencode/core/instructions/builtins"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { InstructionState } from "@opencode/core/session/instruction-state"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionUsage } from "@opencode/core/session/usage"
import {
  InstructionBlobTable,
  InstructionStateTable,
  SessionMessageTable,
  SessionTable,
} from "@opencode/core/session/sql"
import { Model } from "@opencode/schema/model"
import { Money } from "@opencode/schema/money"
import { Provider } from "@opencode/schema/provider"
import { testEffect } from "./lib/effect"

// CP-ocp-094: instruction refresh (T-cases) and the date lines (D-cases), on the instruction state, its projection and
// the history readers. Plugin API: test/plugin/session-rebaseline.test.ts; runner paths: session-runner.test.ts.
const layer = AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionProjector.node]), [
  Bus.node.replace(Bus.configured({ persist: true })),
])
const it = testEffect(layer)

const at = (day: number) => new Date(2026, 9, day, 12).getTime()
const day = (n: number) => new Date(at(n)).toDateString()
const agentsKey = Instructions.Key.make("test/agents")
const dateKey = InstructionBuiltIns.dateKey
type World = { today: string; agents: string }
const sources = (world: World): Instructions.List => [
  ...Instructions.make({
    key: dateKey,
    codec: Schema.toCodecJson(Schema.String),
    read: Effect.sync(() => world.today),
    render: { initial: InstructionBuiltIns.started, changed: (_previous, date) => InstructionBuiltIns.dated(date) },
  }),
  ...Instructions.make({
    key: agentsKey,
    codec: Schema.toCodecJson(Schema.String),
    read: Effect.sync(() => world.agents),
    render: { initial: (value) => `AGENTS ${value}`, changed: (_previous, value) => `AGENTS now ${value}` },
  }),
]

const setup = (id: SessionSchema.ID, created: number, fork?: SessionSchema.ID) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({
        id,
        project_id: Project.ID.global,
        slug: id,
        directory: "/project",
        title: "Instruction refresh test",
        version: "test",
        time_created: created,
        time_updated: created,
        ...(fork ? { fork_session_id: fork } : {}),
      })
      .run()
      .pipe(Effect.orDie)
    const bus = yield* Bus.Service
    const world: World = { today: day(26), agents: "A1" }
    return {
      db,
      bus,
      world,
      prepare: InstructionState.prepare(db, bus, sources(world), id),
      refresh: InstructionState.refresh(db, bus, id),
      front: InstructionState.initial(db, id, sources(world)),
      rows: Effect.map(
        db
          .select()
          .from(SessionMessageTable)
          .where(eq(SessionMessageTable.session_id, id))
          .orderBy(asc(SessionMessageTable.seq))
          .all()
          .pipe(Effect.orDie),
        (rows) =>
          rows.map((row) => {
            const data = row.data as { text?: string; metadata?: Record<string, unknown> }
            return { id: row.id, seq: row.seq, type: row.type, text: data.text, metadata: data.metadata ?? {} }
          }),
      ),
      events: (type: string) =>
        db
          .select()
          .from(EventTable)
          .where(and(eq(EventTable.aggregate_id, id), eq(EventTable.type, type)))
          .all()
          .pipe(
            Effect.orDie,
            Effect.map((rows) => rows.length),
          ),
    }
  })

type Row = { readonly id: string; readonly text?: string; readonly metadata?: Record<string, unknown> }
const instruction = (rows: ReadonlyArray<Row>) => rows.filter((row) => row.metadata?.notice === "instructions")
const marked = (row: Row) => row.metadata?.instructionsRebaselined !== undefined
const texts = (rows: ReadonlyArray<Row>) => rows.map((row) => row.text)

/** A stored update as the instruction state writes one: blobs, delta and frozen text (legacy wording allowed). */
const stored = (id: SessionSchema.ID, text: string, values: Record<string, string>) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const blobs = Object.values(values).map((value) => ({ hash: Instructions.hash(value), value }))
    yield* db.insert(InstructionBlobTable).values(blobs).onConflictDoNothing().run().pipe(Effect.orDie)
    yield* (yield* Bus.Service).publish(SessionEvent.InstructionsUpdated, {
      sessionID: id,
      delta: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, Instructions.hash(value)])),
      text,
    })
  })

/** A row written without an event (an import or a fork copy), at a chosen time. */
const insertRow = (id: SessionSchema.ID, created: number, data: Record<string, unknown>) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const last = yield* db
      .select({ seq: sql<number | null>`max(${SessionMessageTable.seq})` })
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.session_id, id))
      .get()
      .pipe(Effect.orDie)
    const seq = (last?.seq ?? -1) + 1
    yield* db
      .insert(SessionMessageTable)
      .values({
        id: SessionMessage.ID.create(),
        session_id: id,
        type: "system",
        seq,
        time_created: created,
        data: { time: { created }, ...data } as never,
      })
      .run()
      .pipe(Effect.orDie)
    yield* Bus.reserveSequence(db, id, seq)
  })

const compact = (id: SessionSchema.ID) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    yield* bus.publish(SessionEvent.Compaction.Started, { sessionID: id, reason: "manual" })
    yield* bus.publish(SessionEvent.Compaction.Ended, {
      sessionID: id,
      reason: "manual",
      model: Model.Ref.make({ id: Model.ID.make("fake"), providerID: Provider.ID.make("fake") }),
      native: {},
      text: "summary",
      cost: Money.USD.zero,
      tokens: SessionUsage.tokens(undefined),
    })
  })

describe("CP-ocp-094 instruction refresh", () => {
  it.live("T1/T3/D1/D3: refresh folds updates into the front, keeps every row, and keeps the start", () =>
    Effect.gen(function* () {
      const id = SessionSchema.ID.make("ses_refresh_t1")
      const s = yield* setup(id, at(20))
      yield* s.prepare
      s.world.agents = "A2"
      yield* s.prepare
      s.world.agents = "A3"
      yield* s.prepare
      yield* s.prepare
      const before = yield* s.rows
      expect(texts(instruction(before))).toEqual([InstructionBuiltIns.dated(day(26)), "AGENTS now A2", "AGENTS now A3"])
      expect(yield* s.refresh).toEqual({ status: "refreshed", retired: 2 })
      const after = yield* s.rows
      expect(after.map((row) => row.id)).toEqual(before.map((row) => row.id))
      expect(instruction(after).map(marked)).toEqual([false, true, true])
      const front = yield* s.front
      const frontText = Instructions.join(front)
      expect(frontText).toContain(InstructionBuiltIns.started(day(20)))
      expect(frontText).toContain("AGENTS A3")
      expect(frontText).not.toContain(day(26))
      expect(yield* s.refresh).toEqual({ status: "unchanged" })
      yield* s.prepare
      expect(yield* s.rows).toHaveLength(after.length)
      s.world.agents = "A4"
      yield* s.prepare
      const runner = yield* SessionHistory.entriesForRunner(s.db, id, sources(s.world), "latest")
      expect(texts(instruction(runner.entries.map((entry) => entry.message)))).toEqual([
        InstructionBuiltIns.dated(day(26)),
        "AGENTS now A4",
      ])
      expect(runner.initial).toEqual(front)
    }),
  )

  it.live("T2/D6: date and legacy mixed rows stay; a legacy mixed date suppresses a new line", () =>
    Effect.gen(function* () {
      const id = SessionSchema.ID.make("ses_refresh_t2")
      const s = yield* setup(id, at(20))
      yield* s.prepare
      yield* stored(id, `Today's date is now: ${day(27)}\r\n\r\nAGENTS now A2`, {
        [dateKey]: day(27),
        [agentsKey]: "A2",
      })
      s.world.today = day(27)
      s.world.agents = "A2"
      const rows = (yield* s.rows).length
      yield* s.prepare
      expect(yield* s.rows).toHaveLength(rows)
      s.world.agents = "A3"
      yield* s.prepare
      expect(texts(instruction(yield* s.rows)).at(-1)).toBe("AGENTS now A3")
      expect(yield* s.refresh).toEqual({ status: "refreshed", retired: 1 })
      expect(instruction(yield* s.rows).map(marked)).toEqual([false, false, true])
      expect(Instructions.join(yield* s.front)).toContain(InstructionBuiltIns.started(day(20)))
    }),
  )

  it.live("T4/T5/D5: nothing to fold writes nothing; a compaction bounds the count, not the marks", () =>
    Effect.gen(function* () {
      const id = SessionSchema.ID.make("ses_refresh_t4")
      const s = yield* setup(id, at(20))
      yield* s.prepare
      expect(yield* s.refresh).toEqual({ status: "unchanged" })
      s.world.agents = "A2"
      yield* s.prepare
      yield* compact(id)
      expect(yield* s.refresh).toEqual({ status: "unchanged" })
      expect(yield* s.events("session.instructions.refreshed.1")).toBe(0)
      expect(instruction(yield* s.rows).map(marked)).toEqual([false, false])
      s.world.agents = "A3"
      yield* s.prepare
      // The compaction hid the earlier date line, so today's line follows it (D5), before the other change.
      expect(texts(instruction(yield* s.rows)).slice(-2)).toEqual([InstructionBuiltIns.dated(day(26)), "AGENTS now A3"])
      expect(yield* s.refresh).toEqual({ status: "refreshed", retired: 1 })
      expect(instruction(yield* s.rows).map(marked)).toEqual([false, true, false, true])
    }),
  )

  it.live("T7: the preview's pending texts are the rows the next preparation stores; both readers agree", () =>
    Effect.gen(function* () {
      const id = SessionSchema.ID.make("ses_refresh_t7")
      const s = yield* setup(id, at(20))
      yield* s.prepare
      s.world.agents = "A2"
      yield* s.prepare
      s.world.today = day(27)
      s.world.agents = "A3"
      const preview = yield* SessionHistory.preview(s.db, id, sources(s.world), "latest")
      expect(preview.instructionUpdates).toEqual([InstructionBuiltIns.dated(day(27)), "AGENTS now A3"])
      const before = (yield* s.rows).length
      yield* s.prepare
      expect(texts((yield* s.rows).slice(before))).toEqual([...preview.instructionUpdates])
      const runner = yield* SessionHistory.entriesForRunner(s.db, id, sources(s.world), "latest")
      expect(runner.initial).toEqual(preview.initial)
      expect(runner.entries.slice(0, preview.messages.length).map((entry) => entry.message.id)).toEqual(
        preview.messages.map((message) => message.id),
      )
      // The preview reads the date the kept rows show: nothing is pending once today's line is stored.
      expect((yield* SessionHistory.preview(s.db, id, sources(s.world), "latest")).instructionUpdates).toEqual([])
    }),
  )

  it.live("T7/T11/D8: without state the preview and the first preparation fold stale updates and add today", () =>
    Effect.gen(function* () {
      const id = SessionSchema.ID.make("ses_refresh_import")
      const s = yield* setup(id, at(20))
      yield* insertRow(id, at(20), { text: "Tool compatibility", metadata: { notice: "legacy-tool" } })
      yield* stored(id, "AGENTS now A0", { [agentsKey]: "A0" })
      // An import writes rows but no instruction state.
      yield* s.db.delete(InstructionStateTable).where(eq(InstructionStateTable.session_id, id)).run().pipe(Effect.orDie)
      const preview = yield* SessionHistory.preview(s.db, id, sources(s.world), "latest")
      expect(texts(instruction(preview.messages))).toEqual([])
      expect(preview.instructionUpdates).toEqual([InstructionBuiltIns.dated(day(26))])
      expect(Instructions.join(preview.initial)).toContain(InstructionBuiltIns.started(day(20)))
      const before = (yield* s.rows).length
      yield* s.prepare
      const rows = yield* s.rows
      expect(texts(rows.slice(before))).toEqual([...preview.instructionUpdates])
      expect(rows[0]!.metadata).toEqual({ notice: "legacy-tool" })
      expect(instruction(rows).map(marked)).toEqual([true, false])
      const runner = yield* SessionHistory.entriesForRunner(s.db, id, sources(s.world), "latest")
      expect(runner.initial).toEqual(preview.initial)
      expect(runner.entries.slice(0, preview.messages.length).map((entry) => entry.message.id)).toEqual(
        preview.messages.map((message) => message.id),
      )
    }),
  )

  it.live("T8: replay into a fresh database reproduces marks and state, including a re-initialisation", () =>
    Effect.gen(function* () {
      const id = SessionSchema.ID.make("ses_refresh_replay")
      const s = yield* setup(id, at(20))
      yield* s.prepare
      s.world.agents = "A2"
      yield* s.prepare
      yield* s.refresh
      s.world.agents = "A3"
      yield* s.prepare
      s.world.agents = "A4"
      yield* s.prepare
      // A revert past the A4 change deletes the state; the next preparation re-initialises and folds A3.
      yield* s.bus.publish(SessionEvent.RevertEvent.Committed, {
        sessionID: id,
        to: instruction(yield* s.rows).at(-1)!.id as never,
      })
      yield* s.prepare
      const rows = yield* s.rows
      expect(instruction(rows).map(marked)).toEqual([false, true, true])
      const state = yield* s.db
        .select()
        .from(InstructionStateTable)
        .where(eq(InstructionStateTable.session_id, id))
        .get()
        .pipe(Effect.orDie)
      const events = yield* s.db
        .select()
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, id))
        .orderBy(asc(EventTable.seq))
        .all()
        .pipe(Effect.orDie)
      const blobs = yield* s.db.select().from(InstructionBlobTable).all().pipe(Effect.orDie)
      const replayed = yield* Effect.gen(function* () {
        const fresh = yield* setup(id, at(20))
        expect(yield* fresh.rows).toEqual([])
        yield* fresh.db.insert(InstructionBlobTable).values(blobs).onConflictDoNothing().run().pipe(Effect.orDie)
        for (const event of events)
          yield* fresh.bus.replay({
            id: event.id,
            created: event.created,
            type: event.type,
            seq: event.seq,
            aggregateID: event.aggregate_id,
            data: event.data,
          })
        return {
          rows: yield* fresh.rows,
          state: yield* fresh.db
            .select()
            .from(InstructionStateTable)
            .where(eq(InstructionStateTable.session_id, id))
            .get()
            .pipe(Effect.orDie),
        }
      }).pipe(Effect.provide(Layer.fresh(layer)))
      expect(replayed.rows.map((row) => [row.id, row.metadata?.instructionsRebaselined])).toEqual(
        rows.map((row) => [row.id, row.metadata?.instructionsRebaselined]),
      )
      const fields = (row: typeof state) =>
        row && {
          epoch: row.epoch_start,
          through: row.through_seq,
          initial: row.initial_values,
          current: row.current_values,
        }
      expect(fields(replayed.state)).toEqual(fields(state))
      expect(fields(state)?.epoch).toBeDefined()
    }),
  )

  it.live("T12/T13: parallel refreshes write one event; a zero count inside the transaction rolls back", () =>
    Effect.gen(function* () {
      const id = SessionSchema.ID.make("ses_refresh_t12")
      const s = yield* setup(id, at(20))
      yield* s.prepare
      s.world.agents = "A2"
      yield* s.prepare
      const results = yield* Effect.all([s.refresh, s.refresh], { concurrency: 2 })
      expect(results.map((result) => result.status).sort()).toEqual(["refreshed", "unchanged"])
      expect(yield* s.events("session.instructions.refreshed.1")).toBe(1)
      s.world.agents = "A3"
      yield* s.prepare
      // Another projector clears this event's marks, so the count taken inside the transaction is zero.
      yield* s.bus.project(SessionEvent.InstructionsRefreshed, (event) =>
        s.db
          .update(SessionMessageTable)
          .set({
            data: sql`json_set(${SessionMessageTable.data}, '$.metadata.instructionsRebaselined.by', 'ses_other')`,
          })
          .where(
            sql`json_extract(${SessionMessageTable.data}, '$.metadata.instructionsRebaselined.seq') = ${event.durable.seq}`,
          )
          .run()
          .pipe(Effect.orDie),
      )
      expect(yield* s.refresh).toEqual({ status: "unchanged" })
      expect(yield* s.events("session.instructions.refreshed.1")).toBe(1)
      expect(instruction(yield* s.rows).map(marked)).toEqual([false, true, false])
    }),
  )
})

describe("CP-ocp-094 retirement edges", () => {
  it.live("a date change needing no line is stored silently, so the other change stays retirable", () =>
    Effect.gen(function* () {
      const id = SessionSchema.ID.make("ses_refresh_silent")
      const s = yield* setup(id, at(20))
      yield* s.prepare
      // A copied row already shows the 27th, while the stored date state is still the 26th.
      yield* insertRow(id, Date.now(), {
        text: InstructionBuiltIns.dated(day(27)),
        metadata: { notice: "instructions", instructionSources: [dateKey] },
      })
      s.world.today = day(27)
      s.world.agents = "A2"
      yield* s.prepare
      const last = instruction(yield* s.rows).at(-1)!
      expect([last.text, last.metadata?.instructionSources]).toEqual(["AGENTS now A2", [agentsKey]])
      expect(Object.keys((yield* InstructionState.current(s.db, id)) ?? {}).sort()).toEqual([agentsKey, dateKey].sort())
      expect(yield* s.refresh).toEqual({ status: "refreshed", retired: 1 })
    }),
  )

  it.live("a large refresh retires every update in bounded statements", () =>
    Effect.gen(function* () {
      const id = SessionSchema.ID.make("ses_refresh_large")
      const s = yield* setup(id, at(20))
      yield* s.prepare
      for (const index of Array.from({ length: 1200 }, (_, index) => index))
        yield* insertRow(id, Date.now(), {
          text: `AGENTS now copy ${index}`,
          metadata: { notice: "instructions", instructionSources: [agentsKey] },
        })
      expect(yield* s.refresh).toEqual({ status: "refreshed", retired: 1200 })
      expect(texts(instruction(yield* s.rows).filter((row) => !marked(row)))).toEqual([
        InstructionBuiltIns.dated(day(26)),
      ])
    }),
  )
})

describe("CP-ocp-094 date lines", () => {
  it.live("a session started today gets no date line", () =>
    Effect.gen(function* () {
      const id = SessionSchema.ID.make("ses_dates_today")
      const s = yield* setup(id, at(26))
      yield* s.prepare
      expect(instruction(yield* s.rows)).toEqual([])
      expect(Instructions.join(yield* s.front)).toContain(InstructionBuiltIns.started(day(26)))
    }),
  )

  it.live(
    "D2/D4/D10/D11: one line for an earlier start, a day change before the other change, the clock moved back",
    () =>
      Effect.gen(function* () {
        const id = SessionSchema.ID.make("ses_dates_d2")
        const s = yield* setup(id, at(20))
        const seen: unknown[] = []
        const stop = yield* s.bus.listen((event) =>
          Effect.sync(() => void (event.type === "session.instructions.updated" && seen.push(event.metadata))),
        )
        yield* s.prepare
        yield* stop
        expect(seen).toEqual([{ instructions: { initial: true } }, { instructions: { initial: true } }])
        expect(instruction(yield* s.rows).map((row) => [row.text, row.metadata?.instructionSources])).toEqual([
          [InstructionBuiltIns.dated(day(26)), [dateKey]],
        ])
        expect(instruction(yield* s.rows)[0]!.metadata).not.toHaveProperty("instructions")
        s.world.today = day(27)
        s.world.agents = "A2"
        yield* s.prepare
        expect(
          instruction(yield* s.rows)
            .slice(1)
            .map((row) => [row.text, row.metadata?.instructionSources]),
        ).toEqual([
          [InstructionBuiltIns.dated(day(27)), [dateKey]],
          ["AGENTS now A2", [agentsKey]],
        ])
        s.world.today = day(26)
        yield* s.prepare
        expect(texts(instruction(yield* s.rows)).at(-1)).toBe(InstructionBuiltIns.dated(day(26)))
      }),
  )

  it.live("D9: a failure inside the batch writes nothing; the initial batch seeds the full front", () =>
    Effect.gen(function* () {
      const id = SessionSchema.ID.make("ses_dates_d9")
      const s = yield* setup(id, at(20))
      yield* s.prepare
      const state = yield* InstructionState.current(s.db, id)
      expect(Object.keys(state ?? {}).sort()).toEqual([agentsKey, dateKey].sort())
      yield* s.bus.project(SessionEvent.InstructionsUpdated, (event) =>
        event.data.text?.startsWith("AGENTS now") ? Effect.die(new Error("injected")) : Effect.void,
      )
      const rows = yield* s.rows
      const events = yield* s.events("session.instructions.updated.2")
      s.world.today = day(27)
      s.world.agents = "A2"
      expect(Exit.isFailure(yield* Effect.exit(s.prepare))).toBe(true)
      expect(yield* s.rows).toEqual(rows)
      expect(yield* s.events("session.instructions.updated.2")).toBe(events)
      expect(yield* InstructionState.current(s.db, id)).toEqual(state)
    }),
  )

  it.live("D7: a fork starts at its earliest present source, else at its first copied message", () =>
    Effect.gen(function* () {
      const root = SessionSchema.ID.make("ses_dates_root")
      yield* setup(root, at(24))
      const fork = SessionSchema.ID.make("ses_dates_fork")
      const s = yield* setup(fork, at(27), root)
      yield* insertRow(fork, at(25), {
        text: InstructionBuiltIns.dated(day(25)),
        metadata: { notice: "instructions", instructionSources: [dateKey] },
      })
      expect(yield* InstructionState.start(s.db, fork)).toBe(day(24))
      yield* s.db
        .update(SessionTable)
        .set({ fork_session_id: SessionSchema.ID.make("ses_gone") })
        .where(eq(SessionTable.id, fork))
        .run()
        .pipe(Effect.orDie)
      expect(yield* InstructionState.start(s.db, fork)).toBe(day(25))
    }),
  )

  it.live("D12: date paragraphs separated by any blank-line run are found; ambiguous rows are skipped", () =>
    Effect.sync(() => {
      expect(InstructionState.latestDate([`AGENTS now A2\r\n \r\n\r\nDate is now: ${day(27)}`], day(20))).toBe(day(27))
      expect(InstructionState.latestDate([`Today's date is now: ${day(28)}\n\n\nAGENTS now A2`], day(20))).toBe(day(28))
      expect(
        InstructionState.latestDate(
          [`Date is now: ${day(28)}\n\nToday's date is now: ${day(29)}`, InstructionBuiltIns.dated(day(27))],
          day(20),
        ),
      ).toBe(day(27))
      expect(InstructionState.latestDate([`Notes: Date is now: ${day(28)}`], day(20))).toBe(day(20))
    }),
  )
})
