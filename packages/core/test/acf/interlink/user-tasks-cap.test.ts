// CP-ocp-121 U2: the per-turn cap User Tasks share (tests 2, 3, and 18's cold cap and rollback) and the status views
// (C11, C12), through the real graph. The witnessed schedules hold a send at the service's test seams, which production
// never sets. Every case has a confusable control.
import path from "path"
import { beforeEach, describe, expect } from "bun:test"
import { Database as Native } from "bun:sqlite"
import { sql } from "drizzle-orm"
import { Deferred, Effect, Fiber, Stream } from "effect"
import { AcfUserTasks } from "@opencode/schema/acf-user-tasks"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Session } from "@opencode/core/session"
import { it } from "../../lib/effect"
import { call, enabled, execution, graphAt, idle, location, party, step, text, withDir, withSettings } from "./harness"
import { config, nativeTable, on, rows, tableExists, userTask } from "./user-tasks-harness"

/** What the seams saw, and which call they hold or fail. Reset before each test. */
const witness = {
  counts: [] as { callID: string; count: number }[],
  countHold: undefined as string | undefined,
  commitHold: undefined as string | undefined,
  fail: undefined as string | undefined,
  reached: Deferred.makeUnsafe<void>(),
  hold: Deferred.makeUnsafe<void>(),
}

beforeEach(() => {
  execution.running.clear()
  execution.stopping.clear()
  execution.wakes.length = 0
  execution.interrupts.length = 0
  witness.counts.length = 0
  witness.countHold = undefined
  witness.commitHold = undefined
  witness.fail = undefined
  witness.reached = Deferred.makeUnsafe<void>()
  witness.hold = Deferred.makeUnsafe<void>()
})

/** Tells the test the send has reached the seam, then waits there until the test releases it. */
const held = Effect.gen(function* () {
  yield* Deferred.succeed(witness.reached, undefined)
  yield* Deferred.await(witness.hold)
})

const hooked = withSettings({
  userTaskHooks: {
    counted: (input) =>
      Effect.gen(function* () {
        witness.counts.push({ callID: input.callID, count: input.count })
        if (input.callID === witness.fail) return yield* Effect.die(new Error("forced failure after ensure"))
        if (input.callID === witness.countHold) yield* held
      }),
    committed: (input) => (input.callID === witness.commitHold ? held : Effect.void),
  },
})

const capped = (limit: number) => config({ interlink: { ...on, per_turn: limit } })
const idOf = (result: { readonly metadata?: Record<string, unknown> }) =>
  (result.metadata as { user_task: { id: string } }).user_task.id
const accepted = (result: Parameters<typeof text>[0]) => expect(text(result)).toStartWith("Accepted User Task ")

describe("CP-ocp-121 U2: the shared cap", () => {
  // Test 2(a): a User Tasks-only home, no native table and no idle marker yet. M8 (the User Task count only when the
  // native table is ready) counts zero here, so the third passes.
  enabled.live("a User Tasks-only home counts them toward the cap; an idle marker starts a new turn", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const principal = yield* party(yield* location(dir, capped(2)), "principal")
        accepted(yield* userTask(principal, "one"))
        accepted(yield* userTask(principal, "two"))
        expect(text(yield* userTask(principal, "three"))).toBe(InterlinkText.refusal.perTurn(2))
        expect(yield* nativeTable).toBe(false)
        yield* idle(principal.session.id)
        accepted(yield* userTask(principal, "four"))
        expect(yield* rows()).toHaveLength(3)
      }),
    ),
  )

  // Test 2(b): with the native table established, a peer task and a User Task fill a cap of two between them; a third
  // send of either kind is refused. Without the shared count the peer third would pass.
  for (const third of ["user", "peer"] as const)
    enabled.live(`a peer task and a User Task fill a cap of 2; a third ${third} send is refused`, () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, capped(2))
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          expect(
            text(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "work" })),
          ).toStartWith("Accepted task ")
          accepted(yield* userTask(a, "decide"))
          const refused =
            third === "user"
              ? yield* userTask(a, "again")
              : yield* call(a, "interlink", { kind: "message", sessionID: b.session.id, prompt: "more" })
          expect(text(refused)).toBe(InterlinkText.refusal.perTurn(2))
          expect(yield* rows()).toHaveLength(1)
        }),
      ),
    )

  // Test 3: at one below the cap, two parallel calls of one response. A is held between its count and its insert; B
  // cannot begin its transaction until A commits, so B's count sees A's row. M18 (the check and the insert in separate
  // transactions) lets B count while A is held: both are accepted and B's count is recorded during the hold.
  hooked.live("two sends at one below the cap: the second counts the first's row, so exactly one is accepted", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const principal = yield* party(yield* location(dir, capped(2)), "principal")
        const messageID = yield* step(principal.session.id, "principal")
        accepted(yield* userTask(principal, "first", {}, { messageID, id: "call_first" }))
        witness.counts.length = 0
        witness.countHold = "call_A"
        const a = yield* userTask(principal, "A", {}, { messageID, id: "call_A" }).pipe(Effect.forkChild)
        yield* Deferred.await(witness.reached)
        const b = yield* userTask(principal, "B", {}, { messageID, id: "call_B" }).pipe(Effect.forkChild)
        // Give B every chance to count while A is held; with the real code it cannot.
        for (let attempt = 0; attempt < 40 && witness.counts.length < 2; attempt++) yield* Effect.sleep("5 millis")
        expect(witness.counts.map((item) => item.callID)).toEqual(["call_A"])
        yield* Deferred.succeed(witness.hold, undefined)
        accepted(yield* Fiber.join(a))
        expect(text(yield* Fiber.join(b))).toBe(InterlinkText.refusal.perTurn(2))
        expect(witness.counts).toEqual([
          { callID: "call_A", count: 1 },
          { callID: "call_B", count: 2 },
        ])
        expect((yield* rows()).map((row) => row.sender_call)).toEqual(["call_first", "call_A"])
      }),
    ),
  )

  // Test 18, the cold cap (review S7): on a fresh home the first User Task commits and is held before `ready` is
  // published; a second send in the same turn counts the committed row and is refused. M24 (the send's count gated on
  // `ready`) counts zero and accepts it.
  hooked.live("the cold cap: a send counts the first commit before ready is published", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const service = yield* AcfInterlink.Service
        const principal = yield* party(yield* location(dir, capped(1)), "principal")
        const messageID = yield* step(principal.session.id, "principal")
        witness.commitHold = "call_A"
        const a = yield* userTask(principal, "A", {}, { messageID, id: "call_A" }).pipe(Effect.forkChild)
        yield* Deferred.await(witness.reached)
        expect(service.userTasks.ready()).toBe(false)
        expect(yield* rows()).toHaveLength(1)
        expect(text(yield* userTask(principal, "B", {}, { messageID, id: "call_B" }))).toBe(
          InterlinkText.refusal.perTurn(1),
        )
        yield* Deferred.succeed(witness.hold, undefined)
        accepted(yield* Fiber.join(a))
        expect(service.userTasks.ready()).toBe(true)
        expect(yield* rows()).toHaveLength(1)
      }),
    ),
  )

  // Test 18, the rollback: a first insert forced to fail after `ensure` rolls the table back with it. The flag stays
  // false and the status view reads no table; the next send creates it. M22 (the flag set before commit) reports
  // ready with no table.
  hooked.live("a first insert that fails after creating the table rolls back: ready stays false", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const service = yield* AcfInterlink.Service
        const principal = yield* party(yield* location(dir, config()), "principal")
        witness.fail = "call_fail"
        yield* userTask(principal, "fails", {}, { id: "call_fail" }).pipe(Effect.exit)
        expect(witness.counts.map((item) => item.callID)).toEqual(["call_fail"])
        expect(service.userTasks.ready()).toBe(false)
        expect(yield* tableExists("_acf_user_task")).toBe(false)
        const status = text(yield* call(principal, "session_status", {}))
        expect(status).toContain("Open tasks you sent")
        expect(status).not.toContain("Open User Tasks")
        accepted(yield* userTask(principal, "after", {}, { id: "call_after" }))
        expect(service.userTasks.ready()).toBe(true)
        expect(yield* rows()).toHaveLength(1)
      }),
    ),
  )
})

describe("CP-ocp-121 U3: the send's write and cancellation (test 16, review R5)", () => {
  // An interrupt inside the transaction's body: the helper masks BEGIN, COMMIT and ROLLBACK but runs the body with the
  // caller's interruptibility (`database/drizzle/effect-sqlite/session.ts:148-157`), so the body ends and the
  // transaction rolls back: no task and no event, and the next send works. (An interrupt arriving during COMMIT is
  // deferred past it; the send's exit finalizer then reads the row, finds it committed, sets readiness and publishes.
  // No seam holds a send at COMMIT, so that branch rests on the helper's source: audit A1's CONFIRM mutant survives.)
  hooked.live("an interrupt inside the send's transaction rolls it back: no task, no event; the next send works", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const service = yield* AcfInterlink.Service
        const principal = yield* party(yield* location(dir, config()), "principal")
        const changed: string[] = []
        yield* (yield* Bus.Service).subscribe(AcfUserTasks.Changed).pipe(
          Stream.runForEach((event) => Effect.sync(() => changed.push(event.data.sessionID))),
          Effect.forkScoped({ startImmediately: true }),
        )
        witness.countHold = "call_A"
        const a = yield* userTask(principal, "A", {}, { id: "call_A" }).pipe(Effect.forkChild)
        yield* Deferred.await(witness.reached)
        yield* Fiber.interrupt(a)
        expect(yield* rows()).toEqual([])
        expect(service.userTasks.ready()).toBe(false)
        yield* Effect.sleep("20 millis")
        expect(changed).toEqual([])
        accepted(yield* userTask(principal, "B", {}, { id: "call_B" }))
        expect((yield* rows()).map((row) => row.sender_call)).toEqual(["call_B"])
      }),
    ),
  )

  // Interrupt while waiting for the lock: another connection holds the database's write lock; the send waits for it
  // and is interrupted. The wait stays cancellable, so the interrupt completes before the lock is released, and no task
  // or event exists after it is. M23 (the write in an outer uninterruptible region) waits out the lock and creates the
  // task.
  it.live("an interrupt while the send waits for the write lock ends it promptly; no task, no event", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const file = path.join(dir, "db.sqlite")
        const project = path.join(dir, "project")
        yield* Effect.promise(() => Bun.write(path.join(project, ".keep"), ""))
        yield* Effect.gen(function* () {
          const principal = yield* party(yield* location(project, config()), "principal")
          const changed: string[] = []
          yield* (yield* Bus.Service).subscribe(AcfUserTasks.Changed).pipe(
            Stream.runForEach((event) => Effect.sync(() => changed.push(event.data.sessionID))),
            Effect.forkScoped({ startImmediately: true }),
          )
          const messageID = yield* step(principal.session.id, "principal")
          const other = new Native(file)
          other.run("BEGIN IMMEDIATE")
          const send = yield* userTask(principal, "waits", {}, { messageID, id: "call_wait" }).pipe(Effect.forkChild)
          yield* Effect.sleep("150 millis")
          const stopping = yield* Fiber.interrupt(send).pipe(Effect.forkChild)
          // The interrupt finishes while the lock is still held.
          const prompt = yield* Fiber.join(stopping).pipe(Effect.timeoutOption("1 second"))
          other.run("ROLLBACK")
          other.close()
          expect(prompt._tag).toBe("Some")
          yield* Fiber.join(stopping)
          yield* Effect.sleep("50 millis")
          expect(yield* rows()).toEqual([])
          expect(changed).toEqual([])
        }).pipe(Effect.scoped, Effect.provide(graphAt(file)))
      }),
    ),
  )
})

describe("CP-ocp-121 U2: session_status", () => {
  // C11: the own view's section, after "Open tasks you sent" and before the subagent work; omitted with none, and for
  // another session. A closed task is not listed. An archived session's header says the tasks are hidden.
  enabled.live("the own view lists open User Tasks; none, no section; archived, the header says hidden", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const principal = yield* party(where, "principal")
        const quiet = yield* party(where, "principal")
        expect(text(yield* call(principal, "session_status", {}))).not.toContain("Open User Tasks")
        const first = idOf(yield* userTask(principal, "Approve the merge order"))
        const second = idOf(
          yield* userTask(principal, "The full explanation of the choice.", { description: 'Pick "the"\n name' }),
        )
        const closed = idOf(yield* userTask(principal, "closed one"))
        expect(text(yield* call(principal, "interlink", { cancel: closed }))).toBe(
          InterlinkText.receipt.userClosed(closed),
        )
        const view = text(yield* call(principal, "session_status", {}))
        expect(view).toContain("Open User Tasks you sent: 2; oldest opened ")
        expect(view).toContain(`- ${first} · "Approve the merge order" · opened `)
        expect(view).toContain(`- ${second} · ${JSON.stringify('Pick "the" name')} · opened `)
        expect(view).not.toContain(closed)
        expect(view).not.toContain("hidden from the user's lists")
        const sent = view.indexOf("Open tasks you sent")
        const users = view.indexOf("Open User Tasks you sent")
        expect(sent).toBeGreaterThanOrEqual(0)
        expect(users).toBeGreaterThan(sent)
        expect(view.indexOf("Running subagent work")).toBeGreaterThan(users)
        expect(text(yield* call(quiet, "session_status", {}))).not.toContain("Open User Tasks")

        yield* Session.Service.use((sessions) => sessions.archive(principal.session.id))
        expect(text(yield* call(principal, "session_status", {}))).toContain(
          "Open User Tasks you sent: 2; oldest opened 0s ago; hidden from the user's lists while this session is archived",
        )
      }),
    ),
  )

  // C12: task mode for a User Task ID, for its sender only. Open, closed, archived (hidden), unarchived and gone (its
  // message removed) each read as §4.5 shows; another session gets `not visible`.
  enabled.live("task mode reads a User Task for its sender only: open, closed, archived, gone", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const principal = yield* party(where, "principal")
        const other = yield* party(where, "principal")
        const read = (id: string, from = principal) =>
          call(from, "session_status", { mode: "task", task: id }).pipe(Effect.map(text))

        const first = idOf(yield* userTask(principal, "Approve the merge order"))
        const opened = yield* read(first)
        expect(opened).toStartWith(`User Task ${first}: open\nOpened 0s ago\nSubject:\nApprove the merge order`)
        expect(yield* read(first, other)).toBe(
          `User Task ${first}: not visible; only the session that sent it may read it.`,
        )
        yield* call(principal, "interlink", { cancel: first })
        expect(yield* read(first)).toStartWith(`User Task ${first}: closed\nOpened 0s ago · closed 0s ago`)

        const second = idOf(yield* userTask(principal, "Pick the name"))
        yield* Session.Service.use((sessions) => sessions.archive(principal.session.id))
        expect(yield* read(second)).toStartWith(
          `User Task ${second}: open (its session is archived: hidden from the user's lists until it is unarchived)\n`,
        )
        yield* Session.Service.use((sessions) => sessions.unarchive(principal.session.id))
        expect(yield* read(second)).toStartWith(`User Task ${second}: open\n`)

        const pointed = yield* step(principal.session.id, "principal")
        const third = idOf(yield* userTask(principal, "Third", {}, { messageID: pointed }))
        const db = (yield* Database.Service).db
        yield* db.run(sql`DELETE FROM session_message WHERE id = ${pointed}`).pipe(Effect.orDie)
        expect(yield* read(third)).toStartWith(`User Task ${third}: ended (its message or session no longer exists)\n`)
      }),
    ),
  )
})
