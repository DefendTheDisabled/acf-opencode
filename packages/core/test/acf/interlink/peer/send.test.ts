// ACF: CP-ocp-113 slice 5 (b) (K 3.1, 3.3, 3.5, 3.6 at A, 2.8.4, 7.1, 7.2). The tool's remote paths and their
// counting: a re-executed call (L-076), the caller's and the holder's citations, the pair charge through native
// `counted` (R-M8), the per-turn count with the outbox, a start's pair bound late, the carried reset, the deletion
// dispositions, and what the tool reads before the sender's switch. N's `deliver` is a scripted double. One
// discriminating pair per condition, with mutants where it is subtle (the lead's test discipline). Synthetic IDs only.
import { expect } from "bun:test"
import { and, eq } from "drizzle-orm"
import { Effect, Exit } from "effect"
import { readFileSync } from "node:fs"
import path from "node:path"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import type { SenderRef, SessionID } from "@opencode/core/acf/interlink/contract"
import type { FinalDecision, Item, TransportObservation } from "@opencode/core/acf/interlink/network/contract"
import type { InterlinkPeerDispatch } from "@opencode/core/acf/interlink/peer/dispatch"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import {
  CONTEXT,
  HOST,
  InterlinkPeerTables,
  PEER,
  id,
  nativeInput,
  outbox,
  parts,
  peerRow,
  promote,
  receipt,
  rowOf,
  routes,
  sampled,
  scope,
  session,
  valid,
  validityDouble,
} from "./harness"

const Out = InterlinkPeerTables.OutboxTable
const HOLDER = "ses_000000000000FixtureHold002" as SessionID
const REMOTE = `${PEER}/${HOLDER}` as SessionID
const identity = { agentID: "principal" } as unknown as AcfAgentIdentity.Info

/** N's `deliver` as a script, every frozen item recorded. */
const script = (answer: (item: Item) => TransportObservation) => {
  const items: Item[] = []
  const deliver = ((_context, _target, frozen) =>
    Effect.sync(() => {
      items.push(frozen.item)
      return answer(frozen.item)
    })) as NonNullable<Parameters<typeof parts>[1]>["deliver"]
  return { deliver, items }
}

const decided = (decision: FinalDecision): TransportObservation => ({ type: "decided", decision })
const accepted = (result: Record<string, unknown> = {}) =>
  decided({
    type: "accepted",
    result: {
      kind: "message-input",
      sessionID: HOLDER,
      started: false,
      inputState: "admitted",
      activity: null,
      observedAt: new Date().toISOString(),
      ...result,
    } as never,
  })
const notSent: TransportObservation = { type: "notSent", cause: "transport", observation: "no road (fixture)" }
const refused = decided({
  type: "refused",
  reason: "Not here (fixture).",
  decidedBy: { serviceID: PEER, component: "interlink" },
  revisit: "Ask its owner (fixture).",
} as never)

const setup = (answer: (item: Item) => TransportObservation, validity = validityDouble(() => valid).read) =>
  Effect.gen(function* () {
    const network = script(answer)
    const made = yield* parts("linked", { validity, deliver: network.deliver })
    return { ...made, items: network.items }
  })
type Made = Effect.Success<ReturnType<typeof setup>>

let calls = 0
const sender = (sessionID: SessionID, message = SessionMessage.ID.create()): SenderRef => ({
  sessionID,
  messageID: message,
  callID: `call_send_${++calls}`,
  identity,
})

/** A's own outbox task to HOLDER, written through the dispatch, then marked as B accepted it. */
const sentTask = (made: Made, caller: SessionID, kind: "task" | "start" = "task") =>
  Effect.gen(function* () {
    const written = yield* made.dispatch.enqueue({
      kind,
      caller,
      call: { message: SessionMessage.ID.create(), call: `call_task_${++calls}` },
      service: PEER as never,
      host: HOST as never,
      context: CONTEXT as never,
      ...(kind === "task" ? { session: HOLDER } : {}),
      body:
        kind === "task"
          ? { kind: "task", payload: { text: "please do it", delivery: "queue" } }
          : {
              kind: "start",
              payload: { targetProject: { kind: "name", value: "project-fixture" }, agentID: "principal", text: "go" },
            },
      attestation: { sessionID: caller, projectID: "project-fixture", scope: "authorship" },
      identity,
      resources: ["principal"],
    } as InterlinkPeerDispatch.Intent)
    expect(written.type).toBe("written")
    return (written as { row: InterlinkPeerDispatch.OutRow }).row
  })

const set = (made: Made, rowID: string, values: Partial<typeof Out.$inferInsert>) =>
  made.base.db
    .update(Out)
    .set(values)
    .where(eq(Out.id, rowID as never))
    .run()
    .pipe(Effect.orDie)
const read = (made: Made, rowID: string) => made.dispatch.outRow(rowID).pipe(Effect.map((row) => row!))
const keyed = (made: Made, task: string, key: string) =>
  made.base.db
    .select()
    .from(Out)
    .where(and(eq(Out.task, task as never), eq(Out.notice_key, key)))
    .all()
    .pipe(Effect.orDie)

routes.live(
  "K-T-L076 pair, with K 7.2's carried reset: a re-executed citing call finds its row and sends nothing; a new call writes one; the reset rides the first item only",
  () =>
    Effect.gen(function* () {
      const caller = yield* session
      const made = yield* setup(() => accepted())
      const task = yield* sentTask(made, caller)
      yield* set(made, task.id, { delivery: "accepted", admission: "accepted" })
      const party = (yield* made.tool.party(caller, task.id as never))!
      expect([party.side, party.recipient, party.resources]).toEqual(["caller", REMOTE, ["principal"]])
      made.base.peer.resets.set(caller, 1_000)
      const first = sender(caller)
      const sent = yield* made.tool.cite(first, party, { prompt: "and also" })
      expect(sent.repeated).toBe(false)
      expect(sent.text).toContain("Delivered message")
      // Re-executed: the same call triple.
      const again = yield* made.tool.cite(first, party, { prompt: "and also" })
      expect([again.id, again.repeated]).toEqual([sent.id, true])
      expect(
        (yield* made.tool.byCall({ sessionID: caller, messageID: first.messageID, callID: first.callID }))?.id,
      ).toBe(sent.id)
      expect(made.items.filter((item) => item.kind === "message")).toHaveLength(1)
      // Confusable: a new call is a new item, and the reset is not carried twice.
      const other = yield* made.tool.cite(sender(caller), party, { prompt: "one more" })
      expect(other.id).not.toBe(sent.id)
      const messages = made.items.filter((item) => item.kind === "message")
      expect(messages.map((item) => (item as { pairReset?: string }).pairReset !== undefined)).toEqual([true, false])
      expect((yield* outbox(made.base)).filter((row) => row.kind === "message")).toHaveLength(2)
    }),
)

routes.live(
  "R-M8 pair through native `counted`: an inline refusal refunds the remote pair's slot; a `notSent` keeps it, the item owed",
  () =>
    Effect.gen(function* () {
      const caller = yield* session
      const answers: TransportObservation[] = [refused, notSent]
      const made = yield* setup(() => answers.shift()!)
      const task = yield* sentTask(made, caller)
      yield* set(made, task.id, { delivery: "accepted", admission: "accepted" })
      const party = (yield* made.tool.party(caller, task.id as never))!
      const counted = (prompt: string) =>
        made.gatePart.gates(
          { sender: caller, recipient: party.recipient!, first: prompt },
          () => Effect.void,
          () => made.tool.cite(sender(caller), party, { prompt }),
          (value) => ({ id: value.id, kind: "message", recipient: REMOTE, state: "pending", repeated: value.repeated }),
        )
      const first = yield* Effect.exit(counted("refused one"))
      expect(Exit.isFailure(first)).toBe(true)
      expect(made.gatePart.limits.count(caller, REMOTE)).toBe(0)
      const second = yield* counted("kept one")
      expect(second.text).toContain("Not delivered yet")
      expect(made.gatePart.limits.count(caller, REMOTE)).toBe(1)
      expect((yield* read(made, second.id)).delivery).toBe("owed")
    }),
)

routes.live("K 7.1 pair: the sender's turn counts its outbox items, except one B refused", () =>
  Effect.gen(function* () {
    const caller = yield* session
    const made = yield* setup(() => notSent)
    // The item's issuing message is in the caller's transcript, after its last idle marker (none).
    const message = id("msg_fixture_turn_message")
    yield* nativeInput(caller, message, "synthetic", { source: "fixture" })
    yield* promote(caller)
    const before = (yield* made.gatePart.turnOf(caller)).count
    const task = yield* sentTask(made, caller)
    yield* set(made, task.id, { local_message: message })
    expect((yield* made.gatePart.turnOf(caller)).count).toBe(before + 1)
    yield* set(made, task.id, { delivery: "refused" })
    expect((yield* made.gatePart.turnOf(caller)).count).toBe(before)
  }),
)

routes.live(
  "K-FI-NH9 pair (A's side): a start's pair is bound once by the decision that names its session; not for a deleted caller",
  () =>
    Effect.gen(function* () {
      const startAccepted = () =>
        accepted({ kind: "start-input", sessionID: HOLDER, taskState: { state: "open" } }) as TransportObservation
      const bound = yield* Effect.gen(function* () {
        const caller = yield* session
        const made = yield* setup(startAccepted)
        const start = yield* sentTask(made, caller, "start")
        expect(made.gatePart.limits.count(caller, REMOTE)).toBe(0)
        yield* made.dispatch.sendNow(start)
        expect((yield* read(made, start.id)).peer_session).toBe(HOLDER)
        // A second evidence naming the same session binds nothing more (the merge's once-guard).
        yield* set(made, start.id, { in_flight: 9, in_flight_at: 1 })
        yield* made.dispatch.observe(start.id, 9, startAccepted())
        return made.gatePart.limits.count(caller, REMOTE)
      })
      expect(bound).toBe(1)
      // The caller is deleted after the claim, while the attempt is out: the decision binds no pair for it.
      const deleted = yield* Effect.gen(function* () {
        const caller = yield* session
        const sessions = yield* Session.Service
        const made = yield* parts("linked", {
          validity: validityDouble(() => valid).read,
          deliver: () => sessions.remove(caller).pipe(Effect.orDie, Effect.as(startAccepted())),
        })
        const start = yield* sentTask(made as Made, caller, "start")
        yield* made.dispatch.sendNow(start)
        expect((yield* read(made as Made, start.id)).peer_session).toBe(HOLDER)
        return made.gatePart.limits.count(caller, REMOTE)
      })
      expect(deleted).toBe(0)
    }),
)

routes.live(
  "the holder's citation and K-FI-S47/S48 pair: a return after Stop or a no-tool close is delivered under `return` after its close report; a return first leaves the Stop nothing to report; a closed task's return becomes a counted citation",
  () =>
    Effect.gen(function* () {
      const made = yield* setup(() => accepted())
      const holder = yield* session
      yield* scope(made.base)
      yield* sampled(made.base)
      const answer = (task: string) =>
        made.sendPart.answer({ task: id(task), sender: sender(holder), prompt: "the answer (fixture)" })
      const close = (task: string, state: InterlinkSql.TaskState, reason?: string) =>
        made.base.atomically(
          made.rowPart.closeTasks(
            { state, ...(reason === undefined ? {} : { reason }), time_closed: 9 },
            eq(InterlinkSql.InterlinkTable.id, id(task)),
          ),
        )
      for (const [task, state, reason] of [
        ["msg_fixture_s47", "stopped", undefined],
        ["msg_fixture_s48", "closed", "no return tool"],
      ] as const) {
        yield* peerRow(made.base, { id: task, kind: "task", recipient: holder, admitted: "read" })
        yield* receipt(made.base, { id: task, kind: "task", decision: "accepted", sessionID: holder })
        yield* close(task, state, reason)
        const written = yield* answer(task)
        expect(written?.kind).toBe("return")
        expect((yield* rowOf(made.base, task))?.state).toBe("returned")
        const rows = (yield* outbox(made.base)).filter((row) => row.task === task)
        // The close report first, then the return, each under its own key (K 2.3 keys).
        expect(rows.map((row) => row.notice_key)).toEqual(["close", "return"])
      }
      // Pair side: returned first, then a Stop: nothing left open, nothing to report.
      yield* peerRow(made.base, { id: "msg_fixture_first", kind: "task", recipient: holder, admitted: "read" })
      yield* receipt(made.base, { id: "msg_fixture_first", kind: "task", decision: "accepted", sessionID: holder })
      yield* answer("msg_fixture_first")
      yield* close("msg_fixture_first", "stopped")
      expect(yield* keyed(made, "msg_fixture_first", "close")).toHaveLength(0)
      // Closed (cancelled): not closable, so the holder's message cites it, with its origin decision.
      yield* peerRow(made.base, {
        id: "msg_fixture_cancelled",
        kind: "task",
        recipient: holder,
        admitted: "read",
        state: "cancelled",
      })
      yield* receipt(made.base, { id: "msg_fixture_cancelled", kind: "task", decision: "accepted", sessionID: holder })
      expect(yield* answer("msg_fixture_cancelled")).toBeUndefined()
      const party = (yield* made.tool.party(holder, id("msg_fixture_cancelled")))!
      expect(party.side).toBe("holder")
      const citing = sender(holder)
      const cited = yield* made.tool.cite(citing, party, { prompt: "the answer, as a message" })
      const row = yield* read(made, cited.id)
      expect([row.kind, row.notice_key, row.local_message, row.local_call]).toEqual([
        "message",
        `message:${cited.id}`,
        citing.messageID,
        citing.callID,
      ])
      expect(row.expires_at - row.time_created).toBe(made.base.settings.peer.ordinaryPeriodMs)
      const item = made.items.find((value) => value.id === cited.id) as Extract<Item, { kind: "message" }>
      expect(item.payload.type).toBe("holder-citation")
      expect((item.payload as { originDecision: { itemID: string } }).originDecision.itemID).toBe(
        "msg_fixture_cancelled",
      )
    }),
)

routes.live(
  "K-FI-NH3 pair (o3, p3): a deleted owner's outbox items are disposed of once, an accepted open task and start included; off records nothing; a busy store keeps the owner for the worker",
  () =>
    Effect.gen(function* () {
      const answers = { busy: false }
      const validity = validityDouble(() => (answers.busy ? "busy" : valid))
      const made = yield* setup(() => notSent, validity.read)
      const caller = yield* session
      const owedTask = yield* sentTask(made, caller)
      const acceptedTask = yield* sentTask(made, caller)
      const acceptedStart = yield* sentTask(made, caller, "start")
      const flying = yield* sentTask(made, caller)
      yield* set(made, acceptedTask.id, { delivery: "accepted", admission: "accepted" })
      yield* set(made, acceptedStart.id, { delivery: "accepted", admission: "accepted", peer_session: HOLDER })
      yield* set(made, flying.id, { in_flight: 1, in_flight_at: 1 })
      // Busy: nothing disposed of; the owner is kept for the worker (p3).
      answers.busy = true
      expect(yield* made.dispatch.deletedOwner(caller)).toBe("retained")
      expect(made.base.peer.owners.has(caller)).toBe(true)
      expect(yield* keyed(made, acceptedTask.id, "cancel:owner-gone")).toHaveLength(0)
      answers.busy = false
      for (const _ of [1, 2]) expect(yield* made.dispatch.deletedOwner(caller)).toBe("disposed")
      expect(made.base.peer.owners.has(caller)).toBe(false)
      expect((yield* read(made, owedTask.id)).delivery).toBe("withdrawn")
      expect(yield* keyed(made, acceptedTask.id, "cancel:owner-gone")).toHaveLength(1)
      expect(yield* keyed(made, acceptedStart.id, "cancel:owner-gone")).toHaveLength(1)
      expect((yield* read(made, flying.id)).withdraw).toBe("requested")
      expect(yield* keyed(made, owedTask.id, "cancel:owner-gone")).toHaveLength(0)
      // (o3): K off records nothing; below `classified`, the handoff records the ID.
      made.base.peer.readiness = "off"
      expect(yield* made.dispatch.deletedOwner("ses_fixture_gone_off")).toBe("off")
      made.base.peer.readiness = "stored"
      expect(yield* made.dispatch.deletedOwner("ses_fixture_gone_stored")).toBe("recorded")
      expect([...made.base.peer.owners]).toEqual(["ses_fixture_gone_stored"])
    }),
)

routes.live(
  "K-FI-RK3 pair (A's half): a cancel answered `already closed: stopped` leaves T stopped and returnable; `already closed: cancelled` closes it cancelled",
  () =>
    Effect.gen(function* () {
      const states: string[] = []
      for (const state of ["stopped", "cancelled"] as const) {
        const caller = yield* session
        const made = yield* setup((item) =>
          item.kind === "cancel"
            ? accepted({
                kind: "already-closed",
                state: { state, closedAt: new Date().toISOString() },
                original: null,
              })
            : accepted(),
        )
        const task = yield* sentTask(made, caller)
        yield* set(made, task.id, { delivery: "accepted", admission: "accepted" })
        const answer = yield* made.tool.cancel(caller, task.id as never, "no longer needed")
        expect(answer).toContain(`it was already ${state}`)
        states.push((yield* read(made, task.id)).task_state ?? "open")
      }
      // The returnable side stays open to B's late return (K 5.3); the other is closed for good.
      expect(states).toEqual(["stopped", "cancelled"])
    }),
)

routes.live(
  "K-FI-RK9's 1a side: under exposure `all` a caller's citation of a long-closed task is written at any age",
  () =>
    Effect.gen(function* () {
      const caller = yield* session
      const made = yield* setup(() => accepted())
      const now = Date.now()
      for (const hours of [25, 23]) {
        const task = yield* sentTask(made, caller)
        yield* set(made, task.id, {
          delivery: "accepted",
          admission: "accepted",
          task_state: "returned",
          closed_seen_at: now - hours * 3_600_000,
        })
        const party = (yield* made.tool.party(caller, task.id as never))!
        const cited = yield* made.tool.cite(sender(caller), party, { prompt: `after ${hours} hours` })
        expect((yield* read(made, cited.id)).delivery).toBe("accepted")
      }
    }),
)

routes.live(
  "K-T-SWITCH pair: the tool cancels before it reads the sender's switch, and dispatch never reads a switch; a native send reads it first",
  () =>
    Effect.sync(() => {
      const source = (file: string) =>
        readFileSync(path.join(import.meta.dir, "../../../../src/acf/interlink", file), "utf8")
      const plugin = source("plugin.ts")
      const execute = plugin.slice(plugin.indexOf("const execute = "))
      expect(execute.indexOf(".remoteCancel(")).toBeGreaterThan(0)
      expect(execute.indexOf(".remoteCancel(")).toBeLessThan(execute.indexOf("senderOn(caller)"))
      for (const file of ["peer/dispatch.ts", "peer/tool.ts"])
        expect(source(file)).not.toMatch(/\.on\(|InterlinkConfig/)
      // Confusable: a new counted send reads the switch before it writes.
      expect(execute.indexOf("remoteCite(context")).toBeGreaterThan(0)
      expect(execute.indexOf("senderOn(caller)")).toBeLessThan(execute.indexOf("remoteCite(context"))
    }),
)

routes.live(
  "K-FI-S41: a deleted holder's accepted, unread peer message is reported lost, and the report goes out",
  () =>
    Effect.gen(function* () {
      const made = yield* setup(() => accepted({ kind: "notice-recorded" }))
      const holder = yield* session
      yield* scope(made.base)
      yield* sampled(made.base)
      yield* peerRow(made.base, { id: "msg_fixture_lost", kind: "message", recipient: holder, admitted: "admitted" })
      yield* receipt(made.base, { id: "msg_fixture_lost", kind: "message", decision: "accepted", sessionID: holder })
      yield* made.life.deleted(holder)
      expect((yield* rowOf(made.base, "msg_fixture_lost"))?.owed).toEqual({ type: "report" })
      expect(yield* made.sendPart.outbox.writeReport(id("msg_fixture_lost"))).toBe("written")
      const [report] = yield* keyed(made, "msg_fixture_lost", "close")
      yield* made.dispatch.attempt(PEER, CONTEXT)
      const item = made.items.find((value) => value.id === report.id) as Extract<Item, { kind: "notice" }>
      expect([item.payload.type, (item.payload as { cause?: string }).cause]).toEqual([
        "message-undeliverable",
        "recipient-deleted",
      ])
      expect((yield* read(made, report.id)).delivery).toBe("accepted")
    }),
)
