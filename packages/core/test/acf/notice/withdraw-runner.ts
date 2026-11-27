// CP-ocp-124 §7.1 items 1–5 and 14 on the real runner: a plugin withdraws its own waiting stored notice.
// session-runner.test.ts registers these tests on its own fixture (scripted TestLLM, echo tool and its barrier, retry
// hooks, persistent Bus). This module is not a test file and defines nothing until it is called. Writers are passed
// directly to the Session service; activation binding is tested elsewhere.
import { describe, expect } from "bun:test"
import path from "node:path"
import { asc, eq, sql } from "drizzle-orm"
import { Deferred, Effect, Fiber, Stream } from "effect"
import type { AIError, LLMRequest } from "@opencode/ai/effect"
import { LLMEvent } from "@opencode/ai/effect"
import { AnthropicMessages } from "@opencode/ai/protocols"
import { TestLLM, compileRequest } from "@opencode/ai/testing"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import type { Bus } from "@opencode/core/bus"
import type { Database } from "@opencode/core/database/database"
import { EventSequenceTable, EventTable } from "@opencode/core/event/sql"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import type { Session } from "@opencode/core/session"
import { SessionContext } from "@opencode/core/session/context"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionNotice } from "@opencode/core/session/notice"
import type { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionInboxTable, SessionMessageTable, SessionPartTable } from "@opencode/core/session/sql"
import { ContextFixture } from "../context/fixture"
import { template } from "../context/suite"
// Types only: the caller passes its fixture in, so nothing loads session-runner.test.ts from here.
import type { RunScenario, Scenario } from "../../session-runner.test"

/** The parts of session-runner.test.ts's fixture these tests use. */
export interface WithdrawFixture {
  readonly scenario: RunScenario
  readonly sessionID: Session.ID
  readonly requestText: (request: LLMRequest) => string
  readonly userTexts: (request: LLMRequest) => ReadonlyArray<string>
  readonly incompleteStream: () => AIError
  readonly providerUnavailable: () => AIError
  readonly continuationRejected: (recovery: "retry-full") => AIError
}

// ---------------------------------------------------------------------------------------------------------------
// Notices, writers and what each test reads back
// ---------------------------------------------------------------------------------------------------------------

type DB = Database.Interface["db"]
/** Above the watchdog, so a lock that never frees fails with the watchdog's message, not the runner's timeout. */
const TIMEOUT_MS = 30_000
const PRODUCER = "fixture.notice"
const A = { pluginID: "fixture.notice", source: "/plugins/fixture-notice" }
const B = { pluginID: "fixture.other", source: "/plugins/fixture-other" }
const marker = (key: string) => ({ stored_notice: { producer: PRODUCER, key, kind: "event" as const } })

/** A real-time bound; the TestClock does not advance on its own, so a lock that never frees would otherwise hang. */
const WATCHDOG_MS = 8_000
const realSleep = (ms: number) =>
  Effect.callback<void>((resume) => {
    const timer = setTimeout(() => resume(Effect.void), ms)
    return Effect.sync(() => clearTimeout(timer))
  })
const watchdog = <A, E, R>(label: string, effect: Effect.Effect<A, E, R>) =>
  Effect.raceFirst(
    effect,
    realSleep(WATCHDOG_MS).pipe(
      Effect.andThen(Effect.die(new Error(`CP124 ${label}: no result within ${WATCHDOG_MS} ms`))),
    ),
  )
/** Real time for other fibers to run, so a check that one is still waiting is not vacuous. */
const settle = realSleep(40).pipe(Effect.andThen(Effect.yieldNow))

const inboxRow = (db: DB, id: SessionMessage.ID) =>
  db.select().from(SessionInboxTable).where(eq(SessionInboxTable.id, id)).get().pipe(Effect.orDie)
const messageRow = (db: DB, id: SessionMessage.ID) =>
  db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, id)).get().pipe(Effect.orDie)
/** The stored row exactly as written: its message row and any part rows. */
const storedState = (db: DB, id: SessionMessage.ID) =>
  Effect.all({
    message: messageRow(db, id),
    parts: db.select().from(SessionPartTable).where(eq(SessionPartTable.message_id, id)).all().pipe(Effect.orDie),
  })
/** The writer record (CP-ocp-124 §3.1); the table exists once a recognized writer has admitted a notice. */
const writerRows = (db: DB, id: SessionMessage.ID) =>
  db
    .all<{
      plugin_id: string
      source: string
    }>(sql`SELECT plugin_id, source FROM _acf_notice_writer WHERE inbox_id = ${id}`)
    .pipe(Effect.orDie)

const noticeKey = (item: SessionInbox.Item) =>
  item.type === "synthetic" ? SessionNotice.marker(item.payload.metadata)?.key : undefined

/** Hold the publisher of one inbox event inside its call, after its transaction commits and before it returns. */
const hold = (
  bus: Bus.Interface,
  definition: typeof SessionEvent.InboxDelivered | typeof SessionEvent.InboxCancelled,
  id: SessionMessage.ID,
) =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>()
    const released = yield* Deferred.make<void>()
    // Inline listeners run inside the publisher's call, and both delivery and cancellation publish inside the
    // session's inbox lock, so the held operation keeps that lock until release.
    const unlisten = yield* bus.listen((event) =>
      event.type === definition.type && (event.data as { readonly inboxID?: unknown }).inboxID === id
        ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(released)))
        : Effect.void,
    )
    yield* Effect.addFinalizer(() => Deferred.succeed(released, undefined).pipe(Effect.andThen(unlisten)))
    return {
      reached: watchdog("held publication", Deferred.await(reached)),
      release: Deferred.succeed(released, undefined).pipe(Effect.asVoid),
    }
  })

/** The two native delivery points: the step boundary, and between attempts of a running step. */
type Entry = "boundary" | "attempt"

/** Deterministic jitter for the seeded repeats (mulberry32). */
const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let value = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
  return ((value ^ (value >>> 14)) >>> 0) / 4294967296
}
const jitter = (count: number) =>
  Effect.forEach(
    Array.from({ length: count }, (_, index) => index),
    () => Effect.yieldNow,
    { discard: true },
  )

export const registerWithdrawTests = (fixture: WithdrawFixture) => {
  const sessionID = fixture.sessionID
  const requestText = fixture.requestText
  const userTexts = fixture.userTexts
  const incompleteStream = fixture.incompleteStream
  const providerUnavailable = fixture.providerUnavailable
  const continuationRejected = fixture.continuationRejected
  const scenario = (name: string, body: Parameters<RunScenario>[1]) => fixture.scenario(name, body, TIMEOUT_MS)

  const admitOwned = (s: Scenario, text: string, key: string, writer = A) =>
    s.session.synthetic({ sessionID, text, metadata: marker(key) }, writer)
  const withdraw = (s: Scenario, noticeID: SessionMessage.ID, key: string, writer = A) =>
    watchdog("withdrawNotice", s.session.withdrawNotice({ sessionID, noticeID, key }, writer))

  /** This notice's durable inbox events in order, as `enqueued`, `delivered`, `cancelled` (version suffix removed). */
  const inboxEventRows = (db: DB, id: SessionMessage.ID) =>
    db
      .select({ type: EventTable.type, seq: EventTable.seq, data: EventTable.data })
      .from(EventTable)
      .where(eq(EventTable.aggregate_id, sessionID))
      .orderBy(asc(EventTable.seq))
      .all()
      .pipe(
        Effect.orDie,
        Effect.map((rows) =>
          rows
            .filter(
              (row) =>
                row.type.startsWith("session.inbox.") && (row.data as { readonly inboxID?: unknown }).inboxID === id,
            )
            .map((row) => ({ kind: row.type.slice("session.inbox.".length).replace(/\.\d+$/, ""), seq: row.seq })),
        ),
      )
  const inboxEvents = (db: DB, id: SessionMessage.ID) =>
    inboxEventRows(db, id).pipe(Effect.map((rows) => rows.map((row) => row.kind)))
  const lastSeq = (db: DB) =>
    db
      .select({ seq: EventSequenceTable.seq })
      .from(EventSequenceTable)
      .where(eq(EventSequenceTable.aggregate_id, sessionID))
      .get()
      .pipe(
        Effect.orDie,
        Effect.map((row) => row?.seq ?? -1),
      )
  const deliver = (s: Scenario, entry: Entry): Effect.Effect<SessionInbox.Promoted | undefined> =>
    entry === "boundary"
      ? SessionInbox.promotion(s.db, s.bus, sessionID, "steer")
      : SessionInbox.promoteNotices(s.db, s.bus, sessionID).pipe(Effect.as(undefined))

  for (const mode of ["managed", "unmanaged"] as const)
    scenario(`CP124 7.1#15 no-withdrawal ${mode} request, durable payload and stored notice parity`, function* (s) {
      s.currentModel = AnthropicMessages.route.model({ id: "claude-sonnet-4-5", provider: "fake" })
      if (mode === "managed") {
        const owners = yield* ContextOwners.Service
        const context = yield* SessionContext.Service
        yield* owners.register("icm", ContextFixture.registration({ labels: template }))
        const selection = yield* context.select(sessionID)
        const serving = yield* context.serving(selection.session)
        expect(
          yield* owners.enroll({
            sessionID,
            parentID: selection.session.parentID,
            agent: selection.agent.id,
            model: serving.served.ref,
          }),
        ).toMatchObject({ owner: "icm" })
      }
      const key = "pinned"
      const text = "Permanently visible parity fixture"
      const id = SessionMessage.ID.make("msg_cp124_parity_notice")
      const receipt = yield* s.session.synthetic({ sessionID, id, text, metadata: marker(key) }, A)
      expect(receipt.id).toBe(id)
      yield* s.llm.push(TestLLM.text("Pinned first answer", "answer-1"))
      yield* s.llm.push(TestLLM.text("Pinned second answer", "answer-2"))
      yield* s.session.prompt({
        sessionID,
        id: SessionMessage.ID.make("msg_cp124_parity_1"),
        text: "First",
        resume: false,
      })
      yield* s.resume
      yield* s.session.prompt({
        sessionID,
        id: SessionMessage.ID.make("msg_cp124_parity_2"),
        text: "Second",
        resume: false,
      })
      yield* s.resume
      expect(s.requests).toHaveLength(2)
      expect(s.requests.map((request) => requestText(request).includes(text))).toEqual([true, true])
      expect(s.requests.map((request) => requestText(request).includes(template.open))).toEqual(
        Array.from({ length: 2 }, () => mode === "managed"),
      )
      const bodies = yield* Effect.forEach(s.requests, (request) =>
        compileRequest(request).pipe(Effect.map((part) => part.body)),
      )
      const row = yield* storedState(s.db, id)
      expect(row.message).toMatchObject({
        id,
        session_id: sessionID,
        type: "synthetic",
        data: { text, metadata: marker(key) },
      })
      if (!row.message) throw new Error("Missing stored parity fixture")
      // The storage schema fills time_updated from wall time, independently of the runner's TestClock.
      expect(Number.isFinite(row.message.time_updated)).toBe(true)
      const stableRow = { ...row, message: { ...row.message, time_updated: 0 } }
      const enqueue = (yield* s.db
        .select({ data: EventTable.data })
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, sessionID))
        .all()
        .pipe(Effect.orDie))
        .map((row) => row.data)
        .filter((data) => (data as { inboxID?: unknown }).inboxID === id && "item" in (data as object))
      expect(enqueue).toHaveLength(1)
      expect(enqueue[0]).toMatchObject({
        inboxID: id,
        sessionID,
        item: { type: "synthetic", payload: { text, metadata: marker(key) } },
      })
      const digest = (value: unknown) => {
        const bytes = JSON.stringify(value)
        return { bytes: Buffer.byteLength(bytes), sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") }
      }
      const dir = process.env.CP124_PARITY_DIR
      if (dir)
        yield* Effect.promise(() => Bun.write(path.join(dir, `${mode}.json`), JSON.stringify({ bodies, row, enqueue })))
      console.log(
        `CP124 parity ${JSON.stringify({ mode, bodies: bodies.map(digest), row: digest(stableRow), enqueue: digest(enqueue[0]) })}`,
      )
    })

  // -------------------------------------------------------------------------------------------------------------
  // §7.1 items 1–2: withdraw versus delivery at the step boundary and between attempts
  // -------------------------------------------------------------------------------------------------------------

  describe("CP124 7.1#1-2 withdrawal and native delivery", () => {
    scenario(
      "CP124 7.1#1 a notice withdrawn while a tool runs is never stored; the boundary still delivers",
      function* (s) {
        yield* s.admit("Run the tool")
        yield* s.llm.push(TestLLM.toolCall("call-1", "echo", { text: "working" }), TestLLM.text("Done", "done"))
        const tools = yield* s.blockTools()
        const run = yield* s.resume.pipe(Effect.forkChild)
        yield* watchdog("tool start", tools.started)
        // Both are written mid-step, so the next step boundary would deliver both.
        const notice = yield* admitOwned(s, "Withdrawn notice", "one")
        const control = yield* admitOwned(s, "Delivered notice", "two")
        expect(yield* writerRows(s.db, notice.id)).toEqual([{ plugin_id: A.pluginID, source: A.source }])
        expect(yield* withdraw(s, notice.id, "one")).toEqual({ status: "withdrawn" })
        // Committed before the call returned: the row, its record and one cancellation.
        expect(yield* inboxRow(s.db, notice.id)).toBeUndefined()
        expect(yield* writerRows(s.db, notice.id)).toEqual([])
        expect(yield* inboxEvents(s.db, notice.id)).toEqual(["enqueued", "cancelled"])

        yield* tools.release
        yield* watchdog("tool step", Fiber.join(run))
        expect(s.executions).toEqual(["working"])
        expect(s.requests).toHaveLength(2)
        expect(requestText(s.requests[1]!)).toContain("Delivered notice")
        expect(requestText(s.requests[1]!)).not.toContain("Withdrawn notice")
        expect(yield* inboxEvents(s.db, control.id)).toEqual(["enqueued", "delivered"])
        expect(yield* messageRow(s.db, notice.id)).toBeUndefined()

        // Later real work drives delivery again; the withdrawn notice never returns.
        yield* s.llm.push(TestLLM.text("Later", "later"))
        yield* s.runPrompt("Later real input")
        expect(s.requests).toHaveLength(3)
        expect(requestText(s.requests[2]!)).not.toContain("Withdrawn notice")
        expect(yield* messageRow(s.db, notice.id)).toBeUndefined()
        expect(yield* inboxEvents(s.db, notice.id)).toEqual(["enqueued", "cancelled"])
      },
    )

    scenario("CP124 7.1#2a delivered at the step boundary first: delivered, stored row unchanged", function* (s) {
      yield* s.admit("Run the tool")
      yield* s.llm.push(TestLLM.toolCall("call-1", "echo", { text: "working" }), TestLLM.text("Done", "done"))
      const tools = yield* s.blockTools()
      const run = yield* s.resume.pipe(Effect.forkChild)
      yield* watchdog("tool start", tools.started)
      const notice = yield* admitOwned(s, "Boundary notice", "boundary")
      yield* tools.release
      yield* watchdog("tool step", Fiber.join(run))
      expect(requestText(s.requests[1]!)).toContain("Boundary notice")
      expect(yield* inboxRow(s.db, notice.id)).toBeUndefined()
      const before = yield* storedState(s.db, notice.id)
      expect(before.message).toBeDefined()
      const seq = yield* lastSeq(s.db)

      expect(yield* withdraw(s, notice.id, "boundary")).toEqual({ status: "delivered" })
      expect(yield* storedState(s.db, notice.id)).toEqual(before)
      expect(yield* lastSeq(s.db)).toBe(seq)
      expect(yield* inboxEvents(s.db, notice.id)).toEqual(["enqueued", "delivered"])
    })

    // S1r: the guard is decided per retry attempt (runner/llm.ts:448-467). The checkpoint is the retry's own request,
    // held at the model: after the guard, before any later delivery. Notices are written while the first attempt is in
    // flight, after this step's boundary, and no control (compaction or move) is waiting ahead of them.
    const retryCells = [
      {
        name: "2c reused response row, refusing route: still waiting, then withdrawn",
        notices: { default: "refuse" },
        reused: true,
        delivers: false,
      },
      {
        name: "2b fresh response row, refusing route: delivered, then delivered",
        notices: { default: "refuse" },
        reused: false,
        delivers: true,
      },
      {
        name: "2b reused response row, allow route: delivered, then delivered",
        notices: { requestOnly: "allow" },
        reused: true,
        delivers: true,
      },
    ] as const satisfies ReadonlyArray<{
      readonly name: string
      readonly notices: SessionRunnerModel.Resolved["notices"]
      readonly reused: boolean
      readonly delivers: boolean
    }>
    for (const cell of retryCells)
      scenario(`CP124 7.1#${cell.name}`, function* (s) {
        s.notices = cell.notices
        const hooks = yield* PluginHooks.Service
        yield* hooks.register("session", "retry", (event) =>
          Effect.sync(() => {
            event.decision = { retry: true, delay: 0 }
          }),
        )
        yield* s.admit("Start a step whose first attempt fails")
        yield* s.llm.push(
          // A stepStart stores the response row before the failure, so the retry reuses it.
          cell.reused
            ? TestLLM.failAfter(incompleteStream(), LLMEvent.stepStart({ index: 0 }))
            : // Ordinary Retry persists an assistant for its retry status even before output. RecoverFull does not.
              Stream.fail(continuationRejected("retry-full")),
          TestLLM.text("Retried response", "retried"),
        )
        const first = yield* s.llm.gate()
        const run = yield* s.resume.pipe(Effect.forkChild)
        yield* watchdog("first request", first.started)
        const notice = yield* admitOwned(s, "Retry notice", "retry")
        const control = yield* admitOwned(s, "Control notice", "control")
        // A second gate becomes the active one, so releasing the first holds exactly the retry request.
        const retry = yield* s.llm.gate()
        yield* first.release
        yield* watchdog("retry request", retry.started)

        expect(s.requests).toHaveLength(2)
        expect((yield* s.messages).some((message) => message.type === "assistant")).toBe(cell.reused)
        expect((yield* s.inbox).some((item) => item.type === "compaction" || item.type === "move")).toBe(false)
        const retried = requestText(s.requests[1]!)
        expect(retried.includes("Retry notice")).toBe(cell.delivers)
        expect(retried.includes("Control notice")).toBe(cell.delivers)
        expect((yield* inboxRow(s.db, notice.id)) === undefined).toBe(cell.delivers)
        expect((yield* messageRow(s.db, notice.id)) !== undefined).toBe(cell.delivers)
        const before = yield* storedState(s.db, notice.id)

        expect(yield* withdraw(s, notice.id, "retry")).toEqual({ status: cell.delivers ? "delivered" : "withdrawn" })
        if (cell.delivers) {
          expect(yield* storedState(s.db, notice.id)).toEqual(before)
          expect(yield* inboxEvents(s.db, notice.id)).toEqual(["enqueued", "delivered"])
        } else {
          expect(yield* inboxRow(s.db, notice.id)).toBeUndefined()
          expect(yield* writerRows(s.db, notice.id)).toEqual([])
          expect(yield* inboxEvents(s.db, notice.id)).toEqual(["enqueued", "cancelled"])
        }

        yield* retry.release
        yield* watchdog("retried step", Fiber.join(run))
        // The next real input delivers everything still waiting; a withdrawn notice is not among it.
        yield* s.llm.push(TestLLM.text("Next response", "next"))
        yield* s.runPrompt("Next real input")
        expect(s.requests).toHaveLength(3)
        const next = requestText(s.requests[2]!)
        expect(next).toContain("Control notice")
        expect(next.includes("Retry notice")).toBe(cell.delivers)
        expect((yield* messageRow(s.db, notice.id)) !== undefined).toBe(cell.delivers)
        expect(yield* messageRow(s.db, control.id)).toBeDefined()
      })

    scenario(
      "CP124 native C0 retry counterpart: the same response ID defers under refuse and delivers under allow",
      function* (s) {
        s.notices = { default: "refuse" }
        const hooks = yield* PluginHooks.Service
        const seen: Array<{ id: SessionMessage.ID | undefined; policy: string | undefined }> = []
        yield* hooks.register("session", "context", (event) =>
          Effect.sync(() => void seen.push({ id: event.assistantMessageID, policy: event.notices?.requestOnly })),
        )
        yield* hooks.register("session", "retry", (event) =>
          Effect.sync(() => {
            event.decision = { retry: true, delay: 0 }
          }),
        )
        yield* s.admit("Start work with a full-recovery retry and a further transport retry")
        yield* s.llm.push(
          TestLLM.failAfter(continuationRejected("retry-full"), LLMEvent.stepStart({ index: 0 })),
          Stream.fail(providerUnavailable()),
          TestLLM.text("Retried after the policy changed", "retry-policy-change"),
        )
        const first = yield* s.llm.gate()
        const run = yield* s.resume.pipe(Effect.forkChild)
        yield* watchdog("first request", first.started)
        const notice = yield* admitOwned(s, "Same response policy notice", "policy-change")
        const second = yield* s.llm.gate()
        yield* first.release
        yield* watchdog("reused refusing retry", second.started)
        expect(seen[0]?.id).toBeDefined()
        expect(seen.slice(0, 2)).toEqual([
          { id: seen[0]!.id, policy: "refuse" },
          { id: seen[0]!.id, policy: "refuse" },
        ])
        expect(yield* messageRow(s.db, seen[0]!.id!)).toBeDefined()
        expect(yield* inboxRow(s.db, notice.id)).toBeDefined()
        expect(yield* messageRow(s.db, notice.id)).toBeUndefined()
        expect(yield* inboxEvents(s.db, notice.id)).toEqual(["enqueued"])
        expect(requestText(s.requests[1]!)).not.toContain("Same response policy notice")
        s.notices = { requestOnly: "allow" }
        const third = yield* s.llm.gate()
        yield* second.release
        yield* watchdog("same reused response allowing retry", third.started)
        expect(seen).toHaveLength(3)
        expect(seen[2]).toEqual({ id: seen[0]!.id, policy: "allow" })
        expect(yield* inboxRow(s.db, notice.id)).toBeUndefined()
        expect(yield* messageRow(s.db, notice.id)).toBeDefined()
        expect(yield* inboxEvents(s.db, notice.id)).toEqual(["enqueued", "delivered"])
        expect(requestText(s.requests[2]!)).toContain("Same response policy notice")
        expect(yield* withdraw(s, notice.id, "policy-change")).toEqual({ status: "delivered" })
        yield* third.release
        yield* watchdog("retry step settled", Fiber.join(run))
      },
    )
  })

  // -------------------------------------------------------------------------------------------------------------
  // §7.1 item 3: both orders forced around real delivery and cancellation; seeded repeats on top
  // -------------------------------------------------------------------------------------------------------------

  describe("CP124 7.1#3 one serialization per notice", () => {
    for (const entry of ["boundary", "attempt"] as const) {
      scenario(
        `CP124 7.1#3 forced: ${entry} delivery holds the lock first; the withdrawal then reads delivered`,
        function* (s) {
          const notice = yield* admitOwned(s, "Raced notice", "raced")
          const held = yield* hold(s.bus, SessionEvent.InboxDelivered, notice.id)
          const delivery = yield* deliver(s, entry).pipe(Effect.forkChild)
          yield* held.reached
          // Delivery is inside the inbox lock with its transaction committed.
          expect(yield* messageRow(s.db, notice.id)).toBeDefined()
          const done = yield* Deferred.make<void>()
          const withdrawal = yield* withdraw(s, notice.id, "raced").pipe(
            Effect.ensuring(Deferred.succeed(done, undefined)),
            Effect.forkChild,
          )
          yield* settle
          expect(yield* Deferred.isDone(done)).toBe(false)
          yield* held.release

          expect(yield* Fiber.join(delivery)).toEqual(entry === "boundary" ? { counted: 0, notices: 1 } : undefined)
          expect(yield* Fiber.join(withdrawal)).toEqual({ status: "delivered" })
          expect(yield* inboxRow(s.db, notice.id)).toBeUndefined()
          expect(yield* writerRows(s.db, notice.id)).toEqual([])
          expect(yield* s.session.message({ sessionID, messageID: notice.id })).toMatchObject({
            id: notice.id,
            type: "synthetic",
            text: "Raced notice",
            metadata: marker("raced"),
          })
          expect(yield* inboxEvents(s.db, notice.id)).toEqual(["enqueued", "delivered"])
        },
      )

      scenario(
        `CP124 7.1#3 forced: the withdrawal holds the lock first; ${entry} delivery then finds nothing`,
        function* (s) {
          const notice = yield* admitOwned(s, "Raced notice", "raced")
          const held = yield* hold(s.bus, SessionEvent.InboxCancelled, notice.id)
          const withdrawal = yield* withdraw(s, notice.id, "raced").pipe(Effect.forkChild)
          yield* held.reached
          // The cancellation is committed while the withdrawal still holds the lock and has not returned.
          expect(yield* inboxRow(s.db, notice.id)).toBeUndefined()
          expect(yield* writerRows(s.db, notice.id)).toEqual([])
          const done = yield* Deferred.make<void>()
          const delivery = yield* deliver(s, entry).pipe(
            Effect.ensuring(Deferred.succeed(done, undefined)),
            Effect.forkChild,
          )
          yield* settle
          expect(yield* Deferred.isDone(done)).toBe(false)
          yield* held.release

          expect(yield* Fiber.join(withdrawal)).toEqual({ status: "withdrawn" })
          expect(yield* Fiber.join(delivery)).toEqual(entry === "boundary" ? { counted: 0, notices: 0 } : undefined)
          expect(yield* messageRow(s.db, notice.id)).toBeUndefined()
          expect(yield* inboxRow(s.db, notice.id)).toBeUndefined()
          expect(yield* inboxEvents(s.db, notice.id)).toEqual(["enqueued", "cancelled"])
        },
      )
    }

    scenario(
      "CP124 7.1#3 seeded concurrent repeats: every notice ends in exactly one of the two orders",
      function* (s) {
        const random = seeded(0x124)
        const count = 48
        const outcomes = { withdrawn: 0, delivered: 0 }
        for (let index = 0; index < count; index++) {
          const key = `seeded:${index}`
          const notice = yield* admitOwned(s, `Seeded notice ${index}`, key)
          const entry: Entry = index % 2 === 0 ? "boundary" : "attempt"
          const [result] = yield* Effect.all(
            [
              jitter(Math.floor(random() * 16)).pipe(Effect.andThen(withdraw(s, notice.id, key))),
              jitter(Math.floor(random() * 16)).pipe(Effect.andThen(deliver(s, entry))),
            ],
            { concurrency: "unbounded" },
          )
          expect(yield* inboxRow(s.db, notice.id)).toBeUndefined()
          expect(yield* writerRows(s.db, notice.id)).toEqual([])
          const stored = yield* messageRow(s.db, notice.id)
          const events = yield* inboxEvents(s.db, notice.id)
          if (result.status === "withdrawn") {
            expect(stored).toBeUndefined()
            expect(events).toEqual(["enqueued", "cancelled"])
            outcomes.withdrawn++
            continue
          }
          expect(result.status).toBe("delivered")
          expect(stored).toBeDefined()
          expect(events).toEqual(["enqueued", "delivered"])
          outcomes.delivered++
        }
        console.log(
          `CP124 7.1#3 seeded split: withdrawn=${outcomes.withdrawn} delivered=${outcomes.delivered} of ${count}`,
        )
        expect(outcomes.withdrawn + outcomes.delivered).toBe(count)
        // The seed is fixed, so this split is reproducible; both orders must occur for the repeats to mean anything.
        expect(outcomes.withdrawn).toBeGreaterThan(0)
        expect(outcomes.delivered).toBeGreaterThan(0)
      },
    )
  })

  // -------------------------------------------------------------------------------------------------------------
  // §7.1 item 4: a steered prompt's attached copy of the same key, enqueued before a separate marked steer
  // -------------------------------------------------------------------------------------------------------------

  describe("CP124 7.1#4 attached-key duplicate", () => {
    for (const winner of ["delivery", "withdrawal"] as const)
      scenario(`CP124 7.1#4 ${winner} first: the attached copy is stored under its own ID`, function* (s) {
        const hooks = yield* PluginHooks.Service
        yield* hooks.register("session", "prompt", (event) =>
          Effect.sync(() => {
            if (event.prompt.text === "Prompt with attached copy")
              event.notices.push({
                text: "Attached copy",
                stored_notice: { producer: PRODUCER, key: "same", kind: "event" },
              })
          }),
        )
        // Steered, not queued: a queued prompt would let the steer deliver first and change the case.
        const prompt = yield* s.session.prompt({
          sessionID,
          text: "Prompt with attached copy",
          delivery: "steer",
          resume: false,
        })
        // The attachment lives inside the prompt's payload, so this separate marked steer is admitted as new.
        const duplicate = yield* admitOwned(s, "Separate copy", "same")
        expect(duplicate.id).not.toBe(prompt.id)
        expect((yield* s.inbox).map((item) => [item.id, item.type, item.delivery])).toEqual([
          [prompt.id, "user", "steer"],
          [duplicate.id, "synthetic", "steer"],
        ])
        if (winner === "withdrawal") expect(yield* withdraw(s, duplicate.id, "same")).toEqual({ status: "withdrawn" })

        yield* s.llm.push(TestLLM.stop())
        yield* s.resume
        expect(userTexts(s.requests[0])).toEqual(["Attached copy", "Prompt with attached copy"])
        const stored = (yield* s.messages).filter(SessionNotice.is)
        expect(stored).toHaveLength(1)
        expect(stored[0]).toMatchObject({
          type: "synthetic",
          text: "Attached copy",
          metadata: { stored_notice: { producer: PRODUCER, key: "same" } },
        })
        expect(stored[0]!.id).not.toBe(duplicate.id)
        expect(yield* messageRow(s.db, duplicate.id)).toBeUndefined()
        expect(yield* inboxRow(s.db, duplicate.id)).toBeUndefined()
        expect(yield* writerRows(s.db, duplicate.id)).toEqual([])
        // One cancellation either way; its position against the prompt's delivery shows which side won.
        const cancelled = yield* inboxEventRows(s.db, duplicate.id)
        const promptDelivered = (yield* inboxEventRows(s.db, prompt.id)).find((row) => row.kind === "delivered")
        expect(cancelled.map((row) => row.kind)).toEqual(["enqueued", "cancelled"])
        expect(promptDelivered).toBeDefined()
        expect(cancelled[1]!.seq < promptDelivered!.seq).toBe(winner === "withdrawal")

        if (winner === "delivery") {
          // Delivery cancelled the duplicate because its key was already stored: the receipt names no notice now.
          const seq = yield* lastSeq(s.db)
          expect(yield* withdraw(s, duplicate.id, "same")).toEqual({ status: "absent" })
          expect(yield* lastSeq(s.db)).toBe(seq)
          expect(yield* inboxEvents(s.db, duplicate.id)).toEqual(["enqueued", "cancelled"])
        }
      })
  })

  // -------------------------------------------------------------------------------------------------------------
  // §7.1 item 5: repeated calls and same-key retries
  // -------------------------------------------------------------------------------------------------------------

  describe("CP124 7.1#5 repeated calls and retries", () => {
    scenario("CP124 7.1#5 after withdrawn, repeated calls are absent and write no event", function* (s) {
      const notice = yield* admitOwned(s, "Once", "once")
      expect(yield* withdraw(s, notice.id, "once")).toEqual({ status: "withdrawn" })
      const seq = yield* lastSeq(s.db)
      for (const _ of [1, 2]) expect(yield* withdraw(s, notice.id, "once")).toEqual({ status: "absent" })
      expect(yield* lastSeq(s.db)).toBe(seq)
      expect(yield* inboxEvents(s.db, notice.id)).toEqual(["enqueued", "cancelled"])
    })

    scenario("CP124 7.1#5 after delivered, repeated calls stay delivered and write no event", function* (s) {
      const notice = yield* admitOwned(s, "Delivered with the prompt", "kept")
      yield* s.llm.push(TestLLM.stop())
      yield* s.runPrompt("Real input")
      expect(userTexts(s.requests[0])).toEqual(["Delivered with the prompt", "Real input"])
      const before = yield* storedState(s.db, notice.id)
      expect(before.message).toBeDefined()
      const seq = yield* lastSeq(s.db)
      for (const _ of [1, 2, 3]) expect(yield* withdraw(s, notice.id, "kept")).toEqual({ status: "delivered" })
      expect(yield* storedState(s.db, notice.id)).toEqual(before)
      expect(yield* lastSeq(s.db)).toBe(seq)
      expect(yield* inboxEvents(s.db, notice.id)).toEqual(["enqueued", "delivered"])
    })

    scenario("CP124 7.1#5 same-key synthetic retries return the first copy and keep its writer", function* (s) {
      const first = yield* admitOwned(s, "First text", "retry")
      const again = yield* admitOwned(s, "Retried text", "retry")
      const other = yield* admitOwned(s, "Other plugin's text", "retry", B)
      for (const receipt of [again, other]) {
        expect(receipt.id).toBe(first.id)
        expect(receipt.payload.text).toBe("First text")
      }
      expect(yield* writerRows(s.db, first.id)).toEqual([{ plugin_id: A.pluginID, source: A.source }])
      expect(yield* inboxEvents(s.db, first.id)).toEqual(["enqueued"])
      // The other plugin's retry made it neither owner nor co-owner.
      expect(yield* withdraw(s, first.id, "retry", B)).toEqual({ status: "not-owner" })
      expect(yield* inboxRow(s.db, first.id)).toBeDefined()
      expect(yield* inboxEvents(s.db, first.id)).toEqual(["enqueued"])
      expect(yield* withdraw(s, first.id, "retry")).toEqual({ status: "withdrawn" })
    })
  })

  // -------------------------------------------------------------------------------------------------------------
  // §7.1 item 14: supported call contexts (§2.4) complete
  // -------------------------------------------------------------------------------------------------------------

  describe("CP124 7.1#14 supported call contexts", () => {
    // Generous for one lock wait, one indexed read and one event transaction; the actual figure is printed.
    const BOUND_MS = 2_000
    const contexts = {
      tool: "a tool's execute",
      context: "the context hook",
      prepared: "a context owner's prepared hook",
      subscriber: "an event subscriber",
    } as const
    for (const [where, label] of Object.entries(contexts) as Array<[keyof typeof contexts, string]>)
      scenario(`CP124 7.1#14 a withdrawal from ${label} completes within ${BOUND_MS} ms`, function* (s) {
        const calls = new Array<{ readonly status: string; readonly ms: number }>()
        const target: { notice?: SessionMessage.ID; control?: SessionMessage.ID } = {}
        // Written during the first step; without a withdrawal both would be delivered at the next step boundary.
        const writeBoth = Effect.gen(function* () {
          const notice = yield* admitOwned(s, "Context notice", "ctx")
          const control = yield* admitOwned(s, "Control notice", "ctx-control")
          target.notice = notice.id
          target.control = control.id
          return notice.id
        })
        const timedWithdraw = (id: SessionMessage.ID) =>
          Effect.suspend(() => {
            const started = performance.now()
            return withdraw(s, id, "ctx").pipe(
              Effect.tap((result) =>
                Effect.sync(() => calls.push({ status: result.status, ms: performance.now() - started })),
              ),
            )
          }).pipe(Effect.orDie, Effect.asVoid)
        let pending = true
        const once = (effect: Effect.Effect<void>) =>
          Effect.suspend(() => {
            if (!pending) return Effect.void
            pending = false
            return effect
          })
        const writeThenWithdraw = writeBoth.pipe(Effect.flatMap(timedWithdraw), Effect.orDie)

        if (where === "tool") s.awaitToolBarrier = Effect.suspend(() => timedWithdraw(target.notice!))
        if (where === "context") {
          const hooks = yield* PluginHooks.Service
          yield* hooks.register("session", "context", () => once(writeThenWithdraw))
        }
        let prepared = 0
        if (where === "prepared") {
          const owners = yield* ContextOwners.Service
          const context = yield* SessionContext.Service
          yield* owners.register(
            "icm",
            ContextFixture.registration({
              hooks: {
                ...ContextFixture.hooks,
                prepared: () => Effect.sync(() => void prepared++).pipe(Effect.andThen(once(writeThenWithdraw))),
              },
            }),
          )
          const selection = yield* context.select(sessionID)
          const serving = yield* context.serving(selection.session)
          const enrolled = yield* owners.enroll({
            sessionID,
            parentID: selection.session.parentID,
            agent: selection.agent.id,
            model: serving.served.ref,
          })
          expect(enrolled?.owner).toBe("icm")
        }
        const subscribed = yield* Deferred.make<void>()
        if (where === "subscriber")
          // The plugin event API is this stream (plugin/host.ts event.subscribe), consumed on the plugin's own fiber.
          yield* s.bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === sessionID && noticeKey(event.data.item) === "ctx"),
            Stream.take(1),
            Stream.runForEach((event) =>
              timedWithdraw(event.data.inboxID).pipe(Effect.andThen(Deferred.succeed(subscribed, undefined))),
            ),
            Effect.forkScoped({ startImmediately: true }),
          )

        yield* s.admit("Use the tool")
        yield* s.llm.push(TestLLM.toolCall("call-ctx", "echo", { text: "context" }), TestLLM.text("Done", "done"))
        const gate = yield* s.llm.gate()
        const run = yield* s.resume.pipe(Effect.forkChild)
        yield* watchdog("first request", gate.started)
        if (where === "tool" || where === "subscriber") yield* writeBoth
        if (where === "subscriber") yield* watchdog("subscriber withdrawal", Deferred.await(subscribed))
        yield* gate.release
        yield* watchdog(`${where} run`, Fiber.join(run))

        if (where === "prepared") expect(prepared).toBeGreaterThan(0)
        expect(calls).toHaveLength(1)
        console.log(`CP124 7.1#14 ${where}: ${calls[0]?.status} in ${calls[0]?.ms.toFixed(2)} ms`)
        expect(calls[0]!.status).toBe("withdrawn")
        expect(calls[0]!.ms).toBeLessThan(BOUND_MS)
        expect(s.executions).toEqual(["context"])
        expect(s.requests).toHaveLength(2)
        const second = requestText(s.requests[1]!)
        expect(second).toContain("Control notice")
        expect(second).not.toContain("Context notice")
        expect(yield* inboxRow(s.db, target.notice!)).toBeUndefined()
        expect(yield* messageRow(s.db, target.notice!)).toBeUndefined()
        expect(yield* inboxEvents(s.db, target.notice!)).toEqual(["enqueued", "cancelled"])
        expect(yield* messageRow(s.db, target.control!)).toBeDefined()
      })
  })
}
