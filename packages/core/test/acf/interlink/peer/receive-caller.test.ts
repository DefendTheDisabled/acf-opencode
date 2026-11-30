// ACF: CP-ocp-113 slice 4 (K 3.3, 3.5, 3.7, 5.3; CP-ocp-113 2.5, 4 item 12). The caller's side of `receive`: a
// return, a notice or the holder's citing message about one of this service's own outbox items, merged into the
// item's view in one transaction under the fence, then admitted to its caller by the merge's mode. The party check,
// a start's session bound once (R1 LOW-8), a message's notice touching no task (R3 S42), the caller deleted, an
// earlier lifetime, and K-T-SITES' window case. Synthetic IDs in N's shapes only.
import { expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import type { Item, OriginDecision } from "@opencode/core/acf/interlink/network/contract"
import { InterlinkPeerTables } from "@opencode/core/acf/interlink/peer/tables"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { withDir } from "../harness"
import { fixtures } from "../network/contract.fixtures"
import { located } from "./harness"
import { A, CALLER, CONTEXT, decision, holder, member, offer, receiptOf, rowOf, setup } from "./receive.fixtures"

const Out = InterlinkPeerTables.OutboxTable
type DB = Parameters<typeof InterlinkSql.exists>[0]
type Settlement = Pick<Extract<Item, { kind: "return" | "notice" | "message" }>, "kind" | "payload">

/** The remote session holding this service's task at A's peer. */
const REMOTE = CALLER

/** An outbox item this service sent to A, accepted there; `local` is its caller here. */
const sent = (
  db: DB,
  input: {
    local: string
    kind?: "task" | "start" | "message"
    peerSession?: string | null
    epoch?: number
    state?: string
  },
) =>
  Effect.gen(function* () {
    const id = SessionMessage.ID.create()
    const at = Date.now()
    yield* db
      .insert(Out)
      .values({
        id,
        schema_version: InterlinkSql.SCHEMA_VERSION,
        kind: input.kind ?? "task",
        context: CONTEXT,
        epoch: input.epoch ?? 1,
        peer_service: A,
        peer_host: fixtures.fHost,
        peer_session: input.peerSession === undefined ? REMOTE : input.peerSession,
        local_session: input.local as never,
        delivery: "accepted",
        attempts: 1,
        expires_at: at + 3_600_000,
        admission: "accepted",
        task_state: (input.kind ?? "task") === "message" ? null : ((input.state ?? "open") as never),
        time_created: at,
      })
      .run()
      .pipe(Effect.orDie)
    return id
  })

const outRow = (db: DB, id: string) =>
  db
    .select()
    .from(Out)
    .where(eq(Out.id, id as never))
    .get()
    .pipe(Effect.orDie)

/** B's accepted receipt for `id`, as its settlements carry it (K 5.2). */
const origin = (id: string, kind: "task" | "start" | "message" = "task"): OriginDecision => {
  const { taskState, ...facts } = fixtures.fInput
  const result =
    kind === "message"
      ? { ...facts, kind: "message-input" as const }
      : { ...facts, taskState, kind: kind === "start" ? ("start-input" as const) : ("task-input" as const) }
  return { itemID: id, kind, digest: fixtures.fHash, decision: { type: "accepted", result } }
}

const returned = (task: string, text = "done", kind: "task" | "start" = "task"): Settlement => ({
  kind: "return",
  payload: {
    taskID: task,
    text,
    reportedAt: new Date().toISOString(),
    sourceState: { state: "open" },
    originDecision: origin(task, kind),
  },
})

const closed = (task: string): Settlement => ({
  kind: "notice",
  payload: {
    type: "task-closed",
    targetItemID: task,
    reportedAt: new Date().toISOString(),
    originDecision: origin(task),
    state: { state: "stopped", closedAt: new Date().toISOString() },
    sourceState: { state: "open" },
  },
})

/** A settlement from A's holder session `from`, to this service's caller `to`. */
const settle = (body: Settlement, to: string, from = REMOTE) => offer(body, { to, from, resources: [] })

const inbox = (sessionID: string) => Session.Service.use((sessions) => sessions.inbox(sessionID as never))

located.live(
  "a return closes the caller's open task, set accepted and returned, and wakes it; a replay answers it unchanged; a stranger's return is not a party's",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { base, receivePart } = yield* setup()
        const local = yield* holder(dir)
        const task = yield* sent(base.db, { local: local.id })
        const { item, frozen, attempt } = settle(returned(task), local.id)
        const first = yield* receivePart.receive(member, attempt, frozen)
        expect(decision(first)).toMatchObject({
          type: "accepted",
          result: { kind: "return-recorded", itemID: item.id, targetItemID: task },
        })
        expect(yield* outRow(base.db, task)).toMatchObject({
          task_state: "returned",
          admission: "accepted",
          return_id: item.id,
        })
        expect((yield* outRow(base.db, task))?.closed_seen_at).not.toBeNull()
        const row = yield* rowOf(base.db, item.id)
        expect(row).toMatchObject({ kind: "return", task, sender_session: null, recipient_session: local.id })
        expect(row?.payload?.wake ?? true).toBe(true)
        expect((yield* inbox(local.id)).filter((entry) => entry.id === item.id)).toHaveLength(1)
        // A replay: the stored decision; no second row or admission.
        expect(yield* receivePart.receive(member, attempt, frozen)).toEqual(first)
        expect((yield* inbox(local.id)).filter((entry) => entry.id === item.id)).toHaveLength(1)
        // Another session at A did not hold this task.
        const stranger = settle(returned(task, "mine"), local.id, "ses_000000000000FixtureOther01")
        const refused = decision(yield* receivePart.receive(member, stranger.attempt, stranger.frozen))
        expect(refused).toMatchObject({ type: "refused", decidedBy: { serviceID: fixtures.fB } })
        expect((yield* receiptOf(base.db, stranger.item.id))?.decision).toBe("refused")
        expect(yield* rowOf(base.db, stranger.item.id)).toBeUndefined()
      }),
    ),
)

located.live(
  "R1 LOW-8: a start whose answer never arrived binds its session from the first accepted settlement; another session is then not a party",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { base, receivePart } = yield* setup()
        const local = yield* holder(dir)
        const start = yield* sent(base.db, { local: local.id, kind: "start", peerSession: null })
        const first = settle(returned(start, "done", "start"), local.id, "ses_000000000000FixtureNewOne1")
        expect(decision(yield* receivePart.receive(member, first.attempt, first.frozen))?.type).toBe("accepted")
        expect((yield* outRow(base.db, start))?.peer_session).toBe("ses_000000000000FixtureNewOne1")
        const other = settle(closed(start), local.id, "ses_000000000000FixtureOther01")
        expect(decision(yield* receivePart.receive(member, other.attempt, other.frozen))?.type).toBe("refused")
        // Control: a plain task's session is never bound from a settlement.
        const task = yield* sent(base.db, { local: local.id, peerSession: null })
        const unbound = settle(returned(task), local.id)
        expect(decision(yield* receivePart.receive(member, unbound.attempt, unbound.frozen))?.type).toBe("refused")
      }),
    ),
)

located.live(
  "K 5.3: a close notice closes an open task and wakes; a return after that close is admitted passively, labelled with the close",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { base, receivePart } = yield* setup()
        const local = yield* holder(dir)
        const task = yield* sent(base.db, { local: local.id })
        const notice = settle(closed(task), local.id)
        expect(decision(yield* receivePart.receive(member, notice.attempt, notice.frozen))).toMatchObject({
          type: "accepted",
          result: { kind: "notice-recorded", targetItemID: task },
        })
        expect(yield* outRow(base.db, task)).toMatchObject({ task_state: "stopped", admission: "accepted" })
        expect(yield* rowOf(base.db, notice.item.id)).toMatchObject({ kind: "notice", notice: "stopped" })
        expect((yield* rowOf(base.db, notice.item.id))?.payload?.wake).toBe(true)
        // A stopped task may still return (native allows it): admitted by the wake rule, the view returned.
        const late = settle(returned(task), local.id)
        expect(decision(yield* receivePart.receive(member, late.attempt, late.frozen))?.type).toBe("accepted")
        expect((yield* outRow(base.db, task))?.task_state).toBe("returned")
        // A task A closed for its own reasons: the return is kept, passive, and says so.
        const own = yield* sent(base.db, { local: local.id, state: "cancelled" })
        const after = settle(returned(own), local.id)
        expect(decision(yield* receivePart.receive(member, after.attempt, after.frozen))?.type).toBe("accepted")
        const row = yield* rowOf(base.db, after.item.id)
        expect(row?.payload?.wake).toBe(false)
        expect(row?.payload?.text.split("\n")[0]).toContain("arrived after the task was closed: cancelled")
        expect((yield* outRow(base.db, own))?.task_state).toBe("cancelled")
      }),
    ),
)

located.live("R3 S42: a message's notice records its cause on the message and touches no task", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const { base, receivePart } = yield* setup()
      const local = yield* holder(dir)
      const task = yield* sent(base.db, { local: local.id })
      const message = yield* sent(base.db, { local: local.id, kind: "message" })
      const lost = settle(
        {
          kind: "notice",
          payload: {
            type: "message-undeliverable",
            targetItemID: message,
            reportedAt: new Date().toISOString(),
            originDecision: origin(message, "message"),
            cause: "recipient-deleted",
          },
        },
        local.id,
      )
      expect(decision(yield* receivePart.receive(member, lost.attempt, lost.frozen))?.type).toBe("accepted")
      expect((yield* outRow(base.db, message))?.task_reason).toBe("was lost: its recipient was deleted")
      expect(yield* outRow(base.db, task)).toMatchObject({ task_state: "open", admission: "accepted" })
      expect((yield* rowOf(base.db, lost.item.id))?.payload?.text).toContain(`Message ${message}`)
    }),
  ),
)

located.live(
  "refused with a receipt, nothing admitted: the caller session deleted here (K 3.5 step 2); an earlier lifetime of the relationship",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { base, receivePart } = yield* setup()
        const local = yield* holder(dir)
        const gone = yield* sent(base.db, { local: "ses_000000000000FixtureGone001" })
        const orphan = settle(returned(gone), local.id)
        const refused = decision(yield* receivePart.receive(member, orphan.attempt, orphan.frozen)) as {
          type: string
          reason: string
        }
        expect(refused.type).toBe("refused")
        expect(refused.reason).toContain("was deleted on")
        expect((yield* receiptOf(base.db, orphan.item.id))?.decision).toBe("refused")
        const older = yield* sent(base.db, { local: local.id, epoch: 2 })
        const stale = settle(returned(older), local.id)
        const answer = decision(yield* receivePart.receive(member, stale.attempt, stale.frozen)) as { reason: string }
        expect(answer.reason).toContain("earlier relationship")
        expect(yield* rowOf(base.db, stale.item.id)).toBeUndefined()
        expect((yield* outRow(base.db, older))?.task_state).toBe("open")
      }),
    ),
)

located.live(
  "K 3.3: the holder's citing message is an input here, through the guard, accepted with its facts and counted once",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { base, receivePart, gatePart } = yield* setup()
        const local = yield* holder(dir)
        const task = yield* sent(base.db, { local: local.id })
        const { item, frozen, attempt } = settle(
          {
            kind: "message",
            payload: {
              type: "holder-citation",
              taskID: task,
              text: "a question about it",
              delivery: "queue",
              sourceState: { state: "open" },
              originDecision: origin(task),
            },
          },
          local.id,
        )
        expect(decision(yield* receivePart.receive(member, attempt, frozen))).toMatchObject({
          type: "accepted",
          result: { kind: "message-input" },
        })
        expect(yield* rowOf(base.db, item.id)).toMatchObject({
          kind: "message",
          task,
          sender_session: null,
          recipient_session: local.id,
          admitted: "admitted",
        })
        expect(gatePart.limits.count(local.id, `${A}/${REMOTE}` as never)).toBe(1)
        expect((yield* outRow(base.db, task))?.task_state).toBe("open")
        yield* receivePart.receive(member, attempt, frozen)
        expect(gatePart.limits.count(local.id, `${A}/${REMOTE}` as never)).toBe(1)
      }),
    ),
)

// The window (`il/window.ts:52-56`) takes a held task's other side only from the view's `caller` or `callerIdentity`.
// Both are absent on a peer row, so no local session is named; slice 7's peer list (C28) shows the remote party.
located.live("K-T-SITES (window's input): a peer task held here names no local party as its other side", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const { receivePart, readPart } = yield* setup()
      const target = yield* holder(dir)
      const { item, frozen, attempt } = offer(
        { kind: "task", payload: { text: "do it", delivery: "queue" } },
        {
          to: target.id,
        },
      )
      expect(decision(yield* receivePart.receive(member, attempt, frozen))?.type).toBe("accepted")
      const view = yield* readPart.open(target.id as never)
      const shown = view.held.items.find((entry) => entry.id === item.id)
      expect(shown?.recipient).toBe(target.id)
      expect(shown?.caller).toBeUndefined()
      expect(shown?.callerIdentity).toBeUndefined()
    }),
  ),
)
