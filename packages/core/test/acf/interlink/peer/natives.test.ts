// ACF: CP-ocp-113 slice 3. The native seams at B (C23, C16, C10; K 2.4a, 2.8.3, 2.8.5): the admission guard at both
// sites, `ownInput` at `withdrawIn`'s pending branch, `finishCancel` and `settleFirst`, the finisher guard, the shared
// cancel entry, and the withdrawal finisher's report. D cases, on native's real parts; each peer case has a native or
// own-input control. K-FI-NH4 (o), (r4), (q4), (s4), (z), (y3b), (y3f), (y3g), (y5); K-FI-C16a-c; K-FI-7M1; K-T-C10;
// the co-owner's check 10 (NH4's matching entry from the real cut, for a task and a message).
import { describe, expect } from "bun:test"
import { and, eq } from "drizzle-orm"
import { Effect, Exit } from "effect"
import type { InterlinkBase } from "@opencode/core/acf/interlink/base"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Session } from "@opencode/core/session"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionStore } from "@opencode/core/session/store"
import {
  CONTEXT,
  PEER,
  id,
  inboxEntry,
  nativeInput,
  notices,
  parts,
  peerMetadata,
  peerRow,
  promote,
  routes,
  rowOf,
  sampled,
  scope,
  session,
  valid,
  validityDouble,
  InterlinkPeerScope,
  InterlinkPeerTables,
  InterlinkSql,
} from "./harness"

const RELATIONSHIP_ENDED = InterlinkPeerScope.RELATIONSHIP_ENDED

describe("the admission guard in admitInGate (site 1)", () => {
  routes.live("a peer row admits on a valid scope with a fresh sample: one entry, with K's origin", () =>
    Effect.gen(function* () {
      const { base, rowPart } = yield* parts("classified")
      const holder = yield* session
      yield* scope(base)
      yield* sampled(base)
      yield* peerRow(base, { id: "msg_fixture_admit", kind: "message", recipient: holder })
      const after = yield* rowPart.admitUnder(holder, id("msg_fixture_admit"))
      expect(after?.admitted).toBe("admitted")
      const entry = yield* inboxEntry("msg_fixture_admit")
      expect((entry?.payload as { metadata?: unknown }).metadata).toEqual(peerMetadata("message", undefined))
    }),
  )

  routes.live("no fresh sample of the lifetime: it waits, and asks the worker to reread the scope", () =>
    Effect.gen(function* () {
      const { base, rowPart } = yield* parts("classified")
      const holder = yield* session
      yield* scope(base)
      yield* peerRow(base, { id: "msg_fixture_unsampled", kind: "message", recipient: holder })
      const after = yield* rowPart.admitUnder(holder, id("msg_fixture_unsampled"))
      expect(after?.admitted).toBe("pending")
      expect(yield* inboxEntry("msg_fixture_unsampled")).toBeUndefined()
      expect(base.peer.rereads.has(InterlinkPeerScope.scopeKey(PEER, CONTEXT))).toBe(true)
    }),
  )

  routes.live("below `classified` it waits, even with its own entry stored", () =>
    Effect.gen(function* () {
      const { base, rowPart } = yield* parts("stored")
      const holder = yield* session
      yield* scope(base)
      yield* sampled(base)
      yield* peerRow(base, { id: "msg_fixture_early", kind: "message", recipient: holder })
      const after = yield* rowPart.admitUnder(holder, id("msg_fixture_early"))
      expect(after?.admitted).toBe("pending")
    }),
  )

  routes.live("(s4) an ended scope: a message is withdrawn 'relationship ended', a task waits for the sweep", () =>
    Effect.gen(function* () {
      const { base, rowPart } = yield* parts("classified")
      const holder = yield* session
      yield* scope(base, { state: "ended", end_cause: "other" })
      yield* peerRow(base, { id: "msg_fixture_ended_message", kind: "message", recipient: holder })
      yield* peerRow(base, { id: "msg_fixture_ended_task", kind: "task", recipient: holder })
      const message = yield* rowPart.admitUnder(holder, id("msg_fixture_ended_message"))
      expect(message?.admitted).toBe("withdrawn")
      expect(message?.admitted_reason).toBe(RELATIONSHIP_ENDED)
      expect(message?.payload).toBeNull()
      const task = yield* rowPart.admitUnder(holder, id("msg_fixture_ended_task"))
      expect(task?.admitted).toBe("pending")
      expect(yield* inboxEntry("msg_fixture_ended_task")).toBeUndefined()
    }),
  )

  routes.live("(o) its own entry already stored (a crash after the enqueue): settled from it, no second entry", () =>
    Effect.gen(function* () {
      const { base, rowPart } = yield* parts("classified")
      const holder = yield* session
      // Ended, so a fresh admission would be refused: only "the admission began" can settle it.
      yield* scope(base, { state: "ended", end_cause: "other" })
      yield* peerRow(base, { id: "msg_fixture_began", kind: "message", recipient: holder })
      yield* nativeInput(holder, "msg_fixture_began", "synthetic", peerMetadata("message", undefined))
      const after = yield* rowPart.admitUnder(holder, id("msg_fixture_began"))
      expect(after?.admitted).toBe("admitted")
      expect(after?.enqueued_seq).not.toBeNull()
    }),
  )

  routes.live("(z) a native input of the same session and type under its ID: a conflict, left untouched", () =>
    Effect.gen(function* () {
      const { base, rowPart } = yield* parts("classified")
      const holder = yield* session
      yield* scope(base)
      yield* sampled(base)
      yield* peerRow(base, { id: "msg_fixture_mixed", kind: "message", recipient: holder })
      yield* nativeInput(holder, "msg_fixture_mixed", "synthetic")
      const after = yield* rowPart.admitUnder(holder, id("msg_fixture_mixed"))
      expect(after?.admitted).toBe("undeliverable")
      expect(after?.admitted_reason).toBe("conflicting input")
      const entry = yield* inboxEntry("msg_fixture_mixed")
      expect((entry?.payload as { metadata?: unknown }).metadata).toEqual({ source: "native-fixture" })
    }),
  )

  routes.live("(z) another service's origin under its ID is a conflict too", () =>
    Effect.gen(function* () {
      const { base, rowPart } = yield* parts("classified")
      const holder = yield* session
      yield* scope(base)
      yield* sampled(base)
      yield* peerRow(base, { id: "msg_fixture_foreign", kind: "message", recipient: holder })
      yield* nativeInput(
        holder,
        "msg_fixture_foreign",
        "synthetic",
        peerMetadata("message", undefined, "service-fixture-c"),
      )
      const after = yield* rowPart.admitUnder(holder, id("msg_fixture_foreign"))
      expect(after?.admitted).toBe("undeliverable")
    }),
  )

  routes.live("(q4) a native input of another type under its ID: native's conflict", () =>
    Effect.gen(function* () {
      const { base, rowPart } = yield* parts("classified")
      const holder = yield* session
      yield* scope(base)
      yield* sampled(base)
      yield* peerRow(base, { id: "msg_fixture_other_type", kind: "task", recipient: holder })
      yield* nativeInput(holder, "msg_fixture_other_type", "user")
      const after = yield* rowPart.admitUnder(holder, id("msg_fixture_other_type"))
      expect(after?.admitted).toBe("undeliverable")
      expect(after?.state).toBe("closed")
    }),
  )

  routes.live("the native cut `il.admit.after-enqueue` sits between the enqueue and the settle", () =>
    Effect.gen(function* () {
      const seen: string[] = []
      const ref: { base?: InterlinkBase.Part } = {}
      const { base, rowPart } = yield* parts("classified", {
        cut: (name) =>
          Effect.gen(function* () {
            if (name !== "il.admit.after-enqueue" || ref.base === undefined) return
            const current = yield* rowOf(ref.base, "msg_fixture_cut")
            const entry = yield* SessionInbox.find(ref.base.db, id("msg_fixture_cut"))
            seen.push(`${current?.admitted}:${entry === undefined ? "none" : "entry"}`)
          }),
      })
      ref.base = base
      const holder = yield* session
      yield* scope(base)
      yield* sampled(base)
      yield* peerRow(base, { id: "msg_fixture_cut", kind: "message", recipient: holder })
      yield* rowPart.admitUnder(holder, id("msg_fixture_cut"))
      expect(seen).toEqual(["pending:entry"])
    }),
  )
})

// The co-owner's check 10 (C23, C24): NH4's matching entry made by the real enqueue, cut at `il.admit.after-enqueue`,
// never a hand-inserted inbox row; a peer task and a peer message. The second admission runs on an ended scope, where
// a fresh admission is refused (a message withdrawn, a task left for the sweep: (s4) above), so only the row's own
// entry can settle it. The confusable stores a native input of the same session and type under the ID instead.
describe("check 10: an admission cut after its real enqueue settles from its own entry", () => {
  const ended = (base: InterlinkBase.Part) =>
    base.db
      .update(InterlinkPeerTables.ScopeTable)
      .set({ state: "ended", end_cause: "other" })
      .where(
        and(eq(InterlinkPeerTables.ScopeTable.peer_service, PEER), eq(InterlinkPeerTables.ScopeTable.context, CONTEXT)),
      )
      .run()
      .pipe(Effect.orDie)

  const crashed = (kind: "task" | "message", name: string) =>
    Effect.gen(function* () {
      let armed = true
      const { base, rowPart } = yield* parts("classified", {
        cut: (cut) =>
          cut === "il.admit.after-enqueue" && armed
            ? Effect.sync(() => void (armed = false)).pipe(
                Effect.andThen(Effect.die(new Error("fixture crash after the enqueue"))),
              )
            : Effect.void,
      })
      const holder = yield* session
      yield* scope(base)
      yield* sampled(base)
      yield* peerRow(base, { id: name, kind, recipient: holder })
      const first = yield* Effect.exit(rowPart.admitUnder(holder, id(name)))
      // The real enqueue committed the row's own entry; the crash came before Interlink's settle.
      expect(Exit.isFailure(first)).toBe(true)
      expect(armed).toBe(false)
      expect((yield* rowOf(base, name))?.admitted).toBe("pending")
      const entry = yield* inboxEntry(name)
      expect((entry?.payload as { metadata?: unknown }).metadata).toEqual(
        peerMetadata(kind, kind === "task" ? name : undefined),
      )
      yield* ended(base)
      const after = yield* rowPart.admitUnder(holder, id(name))
      const entries = yield* SessionInbox.list(base.db, holder)
      return { after, entry, again: yield* inboxEntry(name), entries }
    })

  for (const kind of ["task", "message"] as const)
    routes.live(`a peer ${kind}: settled from the entry its own enqueue made, no second entry`, () =>
      Effect.gen(function* () {
        const name = `msg_fixture_check10_${kind}`
        const { after, entry, again, entries } = yield* crashed(kind, name)
        expect(after?.admitted).toBe("admitted")
        expect(after?.enqueued_seq).not.toBeNull()
        expect(again).toEqual(entry)
        expect(entries.map((item) => item.id)).toEqual([id(name)])
      }),
    )

  for (const kind of ["task", "message"] as const)
    routes.live(`confusable, a peer ${kind}: a native input of the same type under its ID is a conflict`, () =>
      Effect.gen(function* () {
        const { base, rowPart } = yield* parts("classified")
        const holder = yield* session
        const name = `msg_fixture_check10_native_${kind}`
        yield* scope(base, { state: "ended", end_cause: "other" })
        yield* peerRow(base, { id: name, kind, recipient: holder })
        yield* nativeInput(holder, name, "synthetic")
        const after = yield* rowPart.admitUnder(holder, id(name))
        expect(after?.admitted).toBe("undeliverable")
        expect(after?.admitted_reason).toBe("conflicting input")
        expect(((yield* inboxEntry(name))?.payload as { metadata?: unknown }).metadata).toEqual({
          source: "native-fixture",
        })
      }),
    )
})

describe("the undo site in reconcileIn (site 2)", () => {
  const absent = (state: "valid" | "ended", fresh: boolean) =>
    Effect.gen(function* () {
      const { base, life } = yield* parts("classified")
      const holder = yield* session
      yield* scope(base, state === "ended" ? { state, end_cause: "other" } : { state })
      if (fresh) yield* sampled(base)
      // `admitted`, with no entry in the inbox or the transcript: a revert removed it.
      yield* peerRow(base, {
        id: "msg_fixture_reverted",
        kind: "message",
        recipient: holder,
        admitted: "admitted",
        enqueued_seq: 1,
      })
      yield* life.reconcile(holder)
      return { row: yield* rowOf(base, "msg_fixture_reverted"), entry: yield* inboxEntry("msg_fixture_reverted") }
    })

  routes.live("a valid, freshly sampled scope: native re-admits it", () =>
    Effect.gen(function* () {
      const { row, entry } = yield* absent("valid", true)
      expect(row?.admitted).toBe("admitted")
      expect(entry).toBeDefined()
    }),
  )

  routes.live("an ended scope: withdrawn, never re-admitted", () =>
    Effect.gen(function* () {
      const { row, entry } = yield* absent("ended", false)
      expect(row?.admitted).toBe("withdrawn")
      expect(row?.admitted_reason).toBe(RELATIONSHIP_ENDED)
      expect(entry).toBeUndefined()
    }),
  )

  routes.live("no fresh sample: left `admitted` and absent for the next reconcile", () =>
    Effect.gen(function* () {
      const { row, entry } = yield* absent("valid", false)
      expect(row?.admitted).toBe("admitted")
      expect(entry).toBeUndefined()
    }),
  )
})

describe("(y5) finishCancel on a peer row reads only its own input", () => {
  const owedCancel = { type: "cancel", text: "Task cancelled (fixture)." } satisfies InterlinkSql.Owed

  routes.live("a replacement waiting in the inbox: untouched; the peer row withdrawn and discharged; no tell", () =>
    Effect.gen(function* () {
      const { base, life } = yield* parts("classified")
      const holder = yield* session
      yield* nativeInput(holder, "msg_fixture_replaced", "synthetic")
      yield* peerRow(base, {
        id: "msg_fixture_replaced",
        kind: "task",
        recipient: holder,
        admitted: "admitted",
        state: "cancelled",
        owed: owedCancel,
      })
      yield* life.reconcile(holder)
      const row = yield* rowOf(base, "msg_fixture_replaced")
      expect(row?.admitted).toBe("withdrawn")
      expect(row?.owed).toBeNull()
      expect(yield* inboxEntry("msg_fixture_replaced")).toBeDefined()
      expect(yield* notices(base, holder)).toEqual([])
    }),
  )

  routes.live("a replacement already in the transcript: untouched; not settled as the peer's; no tell", () =>
    Effect.gen(function* () {
      const { base, life } = yield* parts("classified")
      const holder = yield* session
      yield* nativeInput(holder, "msg_fixture_promoted", "synthetic")
      expect(yield* promote(holder)).toBe(1)
      yield* peerRow(base, {
        id: "msg_fixture_promoted",
        kind: "task",
        recipient: holder,
        admitted: "admitted",
        state: "cancelled",
        owed: owedCancel,
      })
      yield* life.reconcile(holder)
      const row = yield* rowOf(base, "msg_fixture_promoted")
      expect(row?.admitted).toBe("withdrawn")
      expect(row?.read_seq).toBeNull()
      expect(row?.owed).toBeNull()
      expect(yield* notices(base, holder)).toEqual([])
    }),
  )

  routes.live("control: its own input in the inbox is cancelled from it, as native does", () =>
    Effect.gen(function* () {
      const { base, life } = yield* parts("classified")
      const holder = yield* session
      yield* nativeInput(holder, "msg_fixture_own_cancel", "synthetic", peerMetadata("task", "msg_fixture_own_cancel"))
      yield* peerRow(base, {
        id: "msg_fixture_own_cancel",
        kind: "task",
        recipient: holder,
        admitted: "admitted",
        state: "cancelled",
        owed: owedCancel,
      })
      yield* life.reconcile(holder)
      expect(yield* inboxEntry("msg_fixture_own_cancel")).toBeUndefined()
      expect((yield* rowOf(base, "msg_fixture_own_cancel"))?.admitted).toBe("withdrawn")
    }),
  )

  routes.live("a created start's own input, read with its payload cleared: settled and told (C23 AMEND 1)", () =>
    Effect.gen(function* () {
      const { base, life } = yield* parts("classified")
      const holder = yield* session
      // The cancel closed it with `cancel` owed, `cancelInbox` failed, then native promotion read the entry: the row
      // is `read`, its payload gone, and its own `user` first prompt is in the transcript.
      yield* nativeInput(holder, "msg_fixture_read_start", "user", peerMetadata("task", "msg_fixture_read_start"))
      expect(yield* promote(holder)).toBe(1)
      yield* peerRow(base, {
        id: "msg_fixture_read_start",
        kind: "task",
        recipient: holder,
        created: true,
        created_at: 1,
        admitted: "read",
        read_seq: 1,
        payload: null,
        state: "cancelled",
        owed: owedCancel,
      })
      yield* life.reconcile(holder)
      const row = yield* rowOf(base, "msg_fixture_read_start")
      expect(row?.admitted).toBe("read")
      expect(row?.owed).toBeNull()
      const told = yield* notices(base, holder)
      expect(told).toHaveLength(1)
      expect(told[0]?.notice).toBe("cancelled")
      expect(told[0]?.task).toBe(id("msg_fixture_read_start"))
    }),
  )
})

describe("withdrawIn's pending branch on a peer row", () => {
  routes.live("a conflicting input under its ID makes the row undeliverable, untouched itself", () =>
    Effect.gen(function* () {
      const { base, sendPart } = yield* parts("classified")
      const holder = yield* session
      yield* nativeInput(holder, "msg_fixture_pending_conflict", "synthetic")
      yield* peerRow(base, { id: "msg_fixture_pending_conflict", kind: "task", recipient: holder })
      const decided = yield* sendPart.cancelEntry(id("msg_fixture_pending_conflict"), {}, "cancelled (fixture)", true)
      expect(decided.type).toBe("noop")
      const row = yield* rowOf(base, "msg_fixture_pending_conflict")
      expect(row?.admitted).toBe("undeliverable")
      expect(row?.state).toBe("closed")
      expect(yield* inboxEntry("msg_fixture_pending_conflict")).toBeDefined()
    }),
  )

  routes.live("its own entry is settled, then the cancel closes it with its withdrawal owed", () =>
    Effect.gen(function* () {
      const { base, sendPart } = yield* parts("classified")
      const holder = yield* session
      yield* nativeInput(
        holder,
        "msg_fixture_pending_own",
        "synthetic",
        peerMetadata("task", "msg_fixture_pending_own"),
      )
      yield* peerRow(base, { id: "msg_fixture_pending_own", kind: "task", recipient: holder })
      const decided = yield* sendPart.cancelEntry(id("msg_fixture_pending_own"), {}, "cancelled (fixture)", true)
      expect(decided.type).toBe("closed")
      const row = yield* rowOf(base, "msg_fixture_pending_own")
      expect(row?.state).toBe("cancelled")
      expect(row?.reason).toBeNull()
      expect(row?.admitted).toBe("withdrawn")
    }),
  )
})

describe("settleFirst on a marked start reads its own `user` input", () => {
  const start = (value: { id: string; recipient: Session.ID; state?: InterlinkSql.TaskState }) => ({
    id: value.id,
    kind: "task" as const,
    recipient: value.recipient,
    created: true,
    created_at: 1,
    state: value.state ?? "open",
    payload: {
      type: "user" as const,
      text: "first prompt (fixture)",
      metadata: peerMetadata("task", value.id),
      delivery: "queue" as const,
      wake: true,
    },
  })

  routes.live("(y3f) open, with a conflicting same-ID `user` input: undeliverable, the input untouched", () =>
    Effect.gen(function* () {
      const { base, sendPart } = yield* parts("classified")
      const holder = yield* session
      yield* nativeInput(holder, "msg_fixture_start_conflict", "user")
      yield* peerRow(base, start({ id: "msg_fixture_start_conflict", recipient: holder }))
      const collect = new Set<Session.ID>()
      yield* sendPart.settleFirst(holder, id("msg_fixture_start_conflict"), collect)
      const row = yield* rowOf(base, "msg_fixture_start_conflict")
      expect(row?.admitted).toBe("undeliverable")
      expect(row?.admitted_reason).toBe("conflicting input")
      expect(row?.enqueued_seq).toBeNull()
      expect(yield* inboxEntry("msg_fixture_start_conflict")).toBeDefined()
      // A conflict is never woken for (CP-ocp-113 10.3; the co-owner's C23 AMEND 2).
      expect([...collect]).toEqual([])
    }),
  )

  routes.live("open, its own input in the inbox: settled and woken, exactly as a native start (C23 AMEND 2)", () =>
    Effect.gen(function* () {
      const { base, sendPart } = yield* parts("classified")
      const holder = yield* session
      yield* nativeInput(holder, "msg_fixture_open_own", "user", peerMetadata("task", "msg_fixture_open_own"))
      yield* peerRow(base, start({ id: "msg_fixture_open_own", recipient: holder }))
      const collect = new Set<Session.ID>()
      yield* sendPart.settleFirst(holder, id("msg_fixture_open_own"), collect)
      expect((yield* rowOf(base, "msg_fixture_open_own"))?.admitted).toBe("admitted")
      expect([...collect]).toEqual([holder])

      // The native control: the same open start, its input in the inbox, wakes the same way.
      const native = yield* session
      const caller = yield* session
      yield* nativeInput(native, "msg_fixture_open_native", "user")
      yield* base.db
        .insert(InterlinkSql.InterlinkTable)
        .values({
          id: id("msg_fixture_open_native"),
          schema_version: 1,
          kind: "task",
          sender_session: caller,
          sender_message: id("msg_fixture_open_native_sender"),
          sender_call: "call_fixture_open",
          recipient_session: native,
          created: true,
          created_at: 1,
          payload: start({ id: "msg_fixture_open_native", recipient: native }).payload,
          admitted: "pending",
          state: "open",
          followups: 0,
          time_created: 1,
        })
        .run()
        .pipe(Effect.orDie)
      const nativeCollect = new Set<Session.ID>()
      yield* sendPart.settleFirst(native, id("msg_fixture_open_native"), nativeCollect)
      expect((yield* rowOf(base, "msg_fixture_open_native"))?.admitted).toBe("admitted")
      expect([...nativeCollect]).toEqual([native])
    }),
  )

  routes.live("(y3g) stopped, with a conflicting same-ID `user` input: withdrawn, the input untouched", () =>
    Effect.gen(function* () {
      const { base, sendPart } = yield* parts("classified")
      const holder = yield* session
      yield* nativeInput(holder, "msg_fixture_stopped_conflict", "user")
      yield* peerRow(base, start({ id: "msg_fixture_stopped_conflict", recipient: holder, state: "stopped" }))
      yield* sendPart.settleFirst(holder, id("msg_fixture_stopped_conflict"))
      const row = yield* rowOf(base, "msg_fixture_stopped_conflict")
      expect(row?.admitted).toBe("withdrawn")
      expect(row?.enqueued_seq).toBeNull()
      expect(yield* inboxEntry("msg_fixture_stopped_conflict")).toBeDefined()
    }),
  )

  routes.live("(y3b) stopped, its own input in the inbox: settled from it, a qualified witness", () =>
    Effect.gen(function* () {
      const { base, sendPart } = yield* parts("classified")
      const holder = yield* session
      yield* nativeInput(holder, "msg_fixture_stopped_own", "user", peerMetadata("task", "msg_fixture_stopped_own"))
      yield* peerRow(base, start({ id: "msg_fixture_stopped_own", recipient: holder, state: "stopped" }))
      yield* sendPart.settleFirst(holder, id("msg_fixture_stopped_own"))
      const row = yield* rowOf(base, "msg_fixture_stopped_own")
      expect(row?.admitted).toBe("admitted")
      expect(row?.enqueued_seq).not.toBeNull()
    }),
  )

  routes.live("(y3i) control: a native start with the same conflict settles by bare presence, as before", () =>
    Effect.gen(function* () {
      const { base, sendPart } = yield* parts("classified")
      const holder = yield* session
      const caller = yield* session
      yield* nativeInput(holder, "msg_fixture_native_start", "user")
      yield* base.db
        .insert(InterlinkSql.InterlinkTable)
        .values({
          id: id("msg_fixture_native_start"),
          schema_version: 1,
          kind: "task",
          sender_session: caller,
          sender_message: id("msg_fixture_native_sender"),
          sender_call: "call_fixture",
          recipient_session: holder,
          created: true,
          created_at: 1,
          payload: start({ id: "msg_fixture_native_start", recipient: holder }).payload,
          admitted: "pending",
          state: "stopped",
          followups: 0,
          time_created: 1,
        })
        .run()
        .pipe(Effect.orDie)
      yield* sendPart.settleFirst(holder, id("msg_fixture_native_start"))
      const row = yield* rowOf(base, "msg_fixture_native_start")
      expect(row?.admitted).toBe("admitted")
    }),
  )
})

describe("the finisher guard in finishOnce (C16)", () => {
  /** An uncreated peer start, open and pending, whose session does not exist yet. */
  const uncreated = (
    holder: Session.ID,
    value: { id: string; state?: InterlinkSql.TaskState; location: Location.Ref },
  ) => ({
    id: value.id,
    kind: "task" as const,
    recipient: `ses_fixture_${value.id.slice(12)}` as Session.ID,
    created: true,
    state: value.state ?? "open",
    payload: {
      type: "user" as const,
      text: "first prompt (fixture)",
      metadata: peerMetadata("task", value.id),
      delivery: "queue" as const,
      wake: true,
      create: { location: value.location, agent: "principal", model: Model.Ref.parse("test/parent") },
    },
    holder,
  })

  const directory = Effect.gen(function* () {
    const store = yield* SessionStore.Service
    const holder = yield* session
    return { holder, location: (yield* store.get(holder))!.location }
  })

  routes.live("(C16b) an ended scope: the open row is closed first; nothing is created or prompted", () =>
    Effect.gen(function* () {
      const { base, sendPart } = yield* parts("classified")
      const { holder, location } = yield* directory
      yield* scope(base, { state: "ended", end_cause: "other" })
      const value = uncreated(holder, { id: "msg_fixture_guard_ended", location })
      yield* peerRow(base, value)
      const after = yield* sendPart.finishFirst((yield* sendPart.outbox.peerRow(id(value.id)))! as never)
      expect(after?.state).toBe("cancelled")
      expect(after?.reason).toBe(RELATIONSHIP_ENDED)
      expect(after?.admitted).toBe("withdrawn")
      const store = yield* SessionStore.Service
      expect(yield* store.get(value.recipient)).toBeUndefined()
    }),
  )

  routes.live("(C16a) a held scope: nothing prepared; the row stays pending", () =>
    Effect.gen(function* () {
      const { base, sendPart } = yield* parts("classified")
      const { holder, location } = yield* directory
      yield* scope(base, { state: "held" })
      yield* sampled(base)
      const value = uncreated(holder, { id: "msg_fixture_guard_held", location })
      yield* peerRow(base, value)
      const after = yield* sendPart.finishFirst((yield* sendPart.outbox.peerRow(id(value.id)))! as never)
      expect(after?.admitted).toBe("pending")
      expect(after?.state).toBe("open")
      const store = yield* SessionStore.Service
      expect(yield* store.get(value.recipient)).toBeUndefined()
    }),
  )

  routes.live("a valid scope with no N read, or a busy one: nothing prepared; a busy one asks for a reread", () =>
    Effect.gen(function* () {
      const busy = validityDouble(() => "busy")
      const { base, sendPart } = yield* parts("classified", { validity: busy.read })
      const { holder, location } = yield* directory
      yield* scope(base)
      yield* sampled(base)
      const value = uncreated(holder, { id: "msg_fixture_guard_busy", location })
      yield* peerRow(base, value)
      const after = yield* sendPart.finishFirst((yield* sendPart.outbox.peerRow(id(value.id)))! as never)
      expect(after?.admitted).toBe("pending")
      expect(busy.calls.reads).toBe(1)
      expect(base.peer.rereads.has(InterlinkPeerScope.scopeKey(PEER, CONTEXT))).toBe(true)
    }),
  )

  routes.live("a valid scope authorized under N's snapshot: prepared, the snapshot released after the commit", () =>
    Effect.gen(function* () {
      const read = validityDouble(() => valid)
      const { base, sendPart } = yield* parts("classified", { validity: read.read })
      const { holder, location } = yield* directory
      yield* scope(base)
      const value = uncreated(holder, { id: "msg_fixture_guard_valid", location })
      yield* peerRow(base, value)
      const after = yield* sendPart.finishFirst((yield* sendPart.outbox.peerRow(id(value.id)))! as never)
      expect(read.calls).toEqual({ reads: 1, released: 1 })
      const store = yield* SessionStore.Service
      expect(yield* store.get(value.recipient)).toBeDefined()
      expect(after?.admitted).toBe("admitted")
    }),
  )

  for (const state of ["valid", "held", "ended"] as const)
    routes.live(`(7M1) a closed row's pending input settles natively, scope ${state}; nothing is created`, () =>
      Effect.gen(function* () {
        const { base, sendPart } = yield* parts("classified")
        const { holder, location } = yield* directory
        yield* scope(base, state === "ended" ? { state, end_cause: "other" } : { state })
        const value = uncreated(holder, { id: `msg_fixture_guard_closed_${state}`, state: "stopped", location })
        yield* peerRow(base, value)
        const after = yield* sendPart.finishFirst((yield* sendPart.outbox.peerRow(id(value.id)))! as never)
        expect(after?.state).toBe("stopped")
        expect(after?.admitted).toBe("withdrawn")
        const store = yield* SessionStore.Service
        expect(yield* store.get(value.recipient)).toBeUndefined()
      }),
    )

  routes.live("below `classified`: an open row waits", () =>
    Effect.gen(function* () {
      const { base, sendPart } = yield* parts("stored", { validity: validityDouble(() => valid).read })
      const { holder, location } = yield* directory
      yield* scope(base)
      const value = uncreated(holder, { id: "msg_fixture_guard_early", location })
      yield* peerRow(base, value)
      const after = yield* sendPart.finishFirst((yield* sendPart.outbox.peerRow(id(value.id)))! as never)
      expect(after?.admitted).toBe("pending")
    }),
  )
})

describe("K-T-C10 (narrowed): the shared entry finishes an already-owed first task", () => {
  routes.live("a local first task whose cancel was already owed is finished; one this entry closes is not", () =>
    Effect.gen(function* () {
      const { base, sendPart } = yield* parts("off")
      const caller = yield* session
      const insert = (value: string, state: InterlinkSql.TaskState, owed: InterlinkSql.Owed | null) =>
        base.db
          .insert(InterlinkSql.InterlinkTable)
          .values({
            id: id(value),
            schema_version: 1,
            kind: "task",
            sender_session: caller,
            sender_message: id(`${value}_sender`),
            sender_call: value,
            recipient_session: `ses_fixture_${value.slice(12)}` as Session.ID,
            created: true,
            payload: {
              type: "user",
              text: "first prompt",
              metadata: {},
              delivery: "queue",
              wake: true,
              create: { location: Location.Ref.make({ directory: "/nowhere" as never }), agent: "principal" },
            },
            admitted: "pending",
            state,
            owed,
            followups: 0,
            time_created: 1,
          })
          .run()
          .pipe(Effect.orDie)
      yield* insert("msg_fixture_c10_owed", "cancelled", { type: "cancel", text: "cancelled (fixture)" })
      yield* insert("msg_fixture_c10_new", "open", null)
      yield* sendPart.cancelEntry(id("msg_fixture_c10_owed"), { reason: "caller deleted" }, "deleted (fixture)", false)
      yield* sendPart.cancelEntry(id("msg_fixture_c10_new"), { reason: "caller deleted" }, "deleted (fixture)", false)
      const owed = yield* rowOf(base, "msg_fixture_c10_owed")
      expect(owed?.admitted).toBe("withdrawn")
      expect(owed?.owed).toBeNull()
      const fresh = yield* rowOf(base, "msg_fixture_c10_new")
      expect(fresh?.state).toBe("cancelled")
      expect(fresh?.owed).toEqual({ type: "cancel", text: "deleted (fixture)" })
      expect(fresh?.admitted).toBe("pending")
    }),
  )
})

describe("the withdrawal finisher turns a peer row's debt into its report (C22, the slice-3 condition)", () => {
  for (const readiness of ["stored", "storing"] as const) {
    routes.live(`K ${readiness}`, () =>
      Effect.gen(function* () {
        const { base, life } = yield* parts(readiness)
        const holder = yield* session
        yield* peerRow(base, {
          id: "msg_fixture_withdrawn",
          kind: "task",
          recipient: holder,
          admitted: "withdrawn",
          state: "cancelled",
          reason: InterlinkPeerScope.WITHDRAWN_BY_USER,
          owed: { type: "withdrawal", seq: 0 },
        })
        const committed: (string | null)[] = []
        const real = base.peer.latch
        base.peer.latch = {
          ...real,
          bump: () => {
            committed.push("bump")
            real.bump()
          },
        }
        yield* life.withdrawn(id("msg_fixture_withdrawn"))
        const row = yield* rowOf(base, "msg_fixture_withdrawn")
        if (readiness === "stored") {
          expect(row?.owed).toEqual({ type: "report" })
          expect(committed).toEqual(["bump"])
        } else {
          expect(row?.owed).toBeNull()
          expect(committed).toEqual([])
        }
        expect(row?.ends).toBeDefined()
      }),
    )
  }
})

// The native read the guard keys on: a NULL sender, a task or a message. Returns and notices are never guarded.
describe("the one shared marker predicate", () => {
  routes.live("a peer return or notice row is not a peer input", () =>
    Effect.sync(() => {
      expect(InterlinkPeerScope.peerInput({ kind: "return", sender_session: null })).toBe(false)
      expect(InterlinkPeerScope.peerInput({ kind: "notice", sender_session: null })).toBe(false)
      expect(InterlinkPeerScope.peerInput({ kind: "task", sender_session: "ses_fixture" })).toBe(false)
      expect(InterlinkPeerScope.peerInput({ kind: "message", sender_session: null })).toBe(true)
      expect(InterlinkText.notice.relationshipEnded("msg_fixture")).toContain("relationship")
    }),
  )
})
