export * as InterlinkGates from "./gates.js"

import { and, eq, inArray, sql } from "drizzle-orm"
import { Cause, Effect, Exit } from "effect"
import { Permission } from "../../permission.js"
import { SessionMessageTable } from "../../session/sql.js"
import { InterlinkLimits } from "./limits.js"
import { InterlinkPeerScope } from "./peer/scope.js"
import { InterlinkPeerTables } from "./peer/tables.js"
import { InterlinkText } from "./text.js"
import { Table, Refused, type SessionID, type Interface } from "./contract.js"
import type { InterlinkBase } from "./base.js"
import type { InterlinkReads } from "./reads.js"

// The §2.13 limits: the per-turn cap and the per-pair count with its reset ask. One of the AcfInterlink service's
// parts (CP-ocp-103); service.ts composes them.

export const make = (base: InterlinkBase.Part, readPart: InterlinkReads.Part) =>
  Effect.gen(function* () {
    const settings = base.settings
    const db = base.db
    const state = base.state
    const now = base.now
    // ---- §2.13 limits -------------------------------------------------------------------------------------------

    const limits = InterlinkLimits.make(settings.pairLimit)

    /**
     * The sender's current native turn (§2.13), in one read: its latest idle marker, and the counted sends (tasks and
     * messages that were not refused) whose issuing assistant row comes after that marker, by transcript position.
     * Before the table exists nothing was ever sent, so only the marker is read.
     */
    const turnOf = (sender: SessionID, options?: { readonly userTable?: boolean }) => {
      const idle = db
        .select({ seq: sql<number>`max(${SessionMessageTable.seq})` })
        .from(SessionMessageTable)
        .where(and(eq(SessionMessageTable.session_id, sender), eq(SessionMessageTable.type, "idle")))
      // CP-ocp-121 C7: User Tasks share the cap, counted after the same marker. A User Task send passes `userTable`
      // from inside its own transaction, which has just created the table, so it counts whatever the flag says.
      const counting = options?.userTable === true || state.userReady
      const users = counting
        ? sql`(SELECT count(*) FROM _acf_user_task ut JOIN session_message um ON um.id = ut.sender_message AND um.session_id = ut.sender_session WHERE ut.sender_session = ${sender} AND um.seq > coalesce((${idle}), -1))`
        : sql`0`
      if (!state.ready && !counting)
        return idle.get().pipe(
          Effect.orDie,
          Effect.map((result) => ({ idle: result?.seq ?? null, count: 0 })),
        )
      if (!state.ready)
        return db.all<{ idle: number | null; count: number }>(sql`SELECT (${idle}) AS idle, ${users} AS count`).pipe(
          Effect.orDie,
          Effect.map((rows) => ({ idle: rows[0]?.idle ?? null, count: rows[0]?.count ?? 0 })),
        )
      return db
        .select({ idle: sql<number | null>`(${idle})`, count: sql<number>`count(*) + ${users}` })
        .from(Table)
        .innerJoin(
          SessionMessageTable,
          and(eq(SessionMessageTable.id, Table.sender_message), eq(SessionMessageTable.session_id, sender)),
        )
        .where(
          and(
            eq(Table.sender_session, sender),
            inArray(Table.kind, ["task", "message"]),
            sql`${Table.admitted} != 'undeliverable'`,
            sql`${SessionMessageTable.seq} > coalesce((${idle}), -1)`,
          ),
        )
        .get()
        .pipe(
          Effect.orDie,
          Effect.flatMap((result) =>
            outboxOf(sender, result?.idle ?? null).pipe(
              Effect.map((sent) => ({ idle: result?.idle ?? null, count: (result?.count ?? 0) + sent })),
            ),
          ),
        )
    }

    /**
     * ACF: CP-ocp-113 (K 7.1): the sender's outbox rows of kinds task, start and message after the same idle marker,
     * matched on `local_message`; a row counts unless it ended `refused`, so one still undecided counts. Read only
     * once K's tables exist.
     */
    const outboxOf = (sender: SessionID, idle: number | null) => {
      if (!InterlinkPeerScope.stored(base.peer.readiness)) return Effect.succeed(0)
      const Out = InterlinkPeerTables.OutboxTable
      return db
        .select({ count: sql<number>`count(*)` })
        .from(Out)
        .innerJoin(
          SessionMessageTable,
          and(eq(SessionMessageTable.id, Out.local_message), eq(SessionMessageTable.session_id, sender)),
        )
        .where(
          and(
            eq(Out.local_session, sender),
            inArray(Out.kind, ["task", "start", "message"]),
            sql`${Out.delivery} != 'refused'`,
            sql`${SessionMessageTable.seq} > coalesce(${idle}, -1)`,
          ),
        )
        .get()
        .pipe(
          Effect.orDie,
          Effect.map((result) => result?.count ?? 0),
        )
    }

    /**
     * How the reset ask ended. An explicit Reject is a decline (a defect, ending the step) or a decline with feedback;
     * a no-reply decline, an interruption or anything else is not a Reject and leaves no latch (GPT M-07).
     */
    const outcome = (exit: Exit.Exit<unknown, unknown>): "allowed" | "rejected" | "other" => {
      if (Exit.isSuccess(exit)) return "allowed"
      const error = Cause.squash(exit.cause)
      if (error instanceof Permission.DeclinedError) return "rejected"
      const tagged = typeof error === "object" && error !== null ? (error as { _tag?: unknown; error?: unknown }) : {}
      if (tagged._tag === "Tool.Error" && tagged.error instanceof Permission.CorrectedError) return "rejected"
      return "other"
    }

    const gates: Interface["counted"] = (input, ask, send, receiptOf) =>
      Effect.gen(function* () {
        const current = yield* turnOf(input.sender)
        const perTurn = input.perTurn ?? settings.perTurn
        const pairLimit = input.pairLimit ?? settings.pairLimit
        if (current.count >= perTurn) return yield* new Refused({ message: InterlinkText.refusal.perTurn(perTurn) })
        const turn = String(current.idle ?? -1)
        const at = yield* now
        const recipient = input.recipient
        if (recipient === undefined) {
          // A send that starts a new session: its pair is new, so the task is that pair's first exchange.
          const value = yield* send(false)
          const sent = receiptOf(value)
          if (
            !sent.repeated &&
            limits.enter({ sender: input.sender, recipient: sent.recipient, turn, at, limit: pairLimit }).type ===
              "pass"
          )
            limits.record(input.sender, sent.recipient, {
              id: sent.id,
              kind: sent.kind,
              from: input.sender,
              at,
              first: input.first,
            })
          return value
        }
        const gate = limits.enter({ sender: input.sender, recipient, turn, at, limit: pairLimit })
        if (gate.type === "rejected")
          return yield* new Refused({ message: InterlinkText.refusal.resetRejected(recipient) })
        if (gate.type === "asking")
          return yield* new Refused({ message: InterlinkText.refusal.resetPending(recipient) })
        // The run whose slot this send holds: the pass's, or the new run an Allow starts.
        const slot = { generation: gate.type === "pass" ? gate.generation : 0 }
        if (gate.type === "ask")
          yield* ask({
            pair: [input.sender, recipient],
            count: gate.count,
            limit: pairLimit,
            since: gate.since,
            sender: input.sender,
            recent: gate.recent,
          }).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                slot.generation =
                  limits.settle({ sender: input.sender, recipient, turn, at, outcome: outcome(exit) }) ?? 0
              }),
            ),
          )
        const value = yield* send(gate.type === "ask").pipe(
          Effect.onError(() => Effect.sync(() => limits.release(input.sender, recipient, slot.generation))),
        )
        const sent = receiptOf(value)
        if (sent.repeated) limits.release(input.sender, recipient, slot.generation)
        else
          limits.record(input.sender, recipient, {
            id: sent.id,
            kind: sent.kind,
            from: input.sender,
            at,
            first: input.first,
          })
        return value
      })

    return {
      limits,
      turnOf,
      outcome,
      gates,
    }
  })

export type Part = Effect.Success<ReturnType<typeof make>>
