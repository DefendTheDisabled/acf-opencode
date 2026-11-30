export * as SessionInbox from "./inbox.js"

import { and, asc, eq, or } from "drizzle-orm"
import { Array, Context, DateTime, Effect, Layer, Schema } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import {
  Compaction,
  CompactionPayload,
  Delivery,
  Info,
  Item,
  MediaInfo,
  MediaUser,
  MediaUserPayload,
  Move,
  MovePayload,
  Synthetic,
  SyntheticPayload,
  User,
  UserPayload,
} from "@opencode/schema/session-inbox"
import { Database } from "../database/database.js"
import { Bus } from "../bus.js"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import { SessionEvent } from "./event.js"
import { SessionBlob } from "./blob.js"
import { SessionMessage } from "./message.js"
import { SessionSchema } from "./schema.js"
import { SessionStored } from "./stored.js"
import { SessionInboxTable, SessionMessageTable } from "./sql.js"
import { SessionHistory } from "./history.js"
import { SessionNotice } from "./notice.js"

type DatabaseService = Database.Interface["db"]

export {
  Compaction,
  CompactionPayload,
  Delivery,
  Info,
  Item,
  MediaInfo,
  MediaUser,
  MediaUserPayload,
  Move,
  MovePayload,
  Synthetic,
  SyntheticPayload,
  User,
  UserPayload,
}

/**
 * Which pending input `promote` may consume: "steer" promotes steers only (a step
 * boundary mid-work), while "input" also allows one queued input when no steers are
 * waiting (the idle boundary, where the Session picks up fresh work).
 */
export type Promotable = "input" | "steer"

/**
 * How far past steers a boundary may reach into the queue: "steer" takes steers only, "control"
 * also takes a control at the queue head while queued prompts stay parked, and "input" also takes
 * a queued prompt there.
 */
export type Reach = Promotable | "control"

const decodeUser = Schema.decodeUnknownSync(UserPayload)
const decodeMediaUser = Schema.decodeUnknownSync(MediaUserPayload)
const decodeStoredUser = Schema.decodeUnknownSync(SessionStored.UserPayload)
const encodeStoredUser = Schema.encodeSync(SessionStored.UserPayload)
const decodeSynthetic = Schema.decodeUnknownSync(SyntheticPayload)
const encodeSynthetic = Schema.encodeSync(SyntheticPayload)
const decodeCompaction = Schema.decodeUnknownSync(CompactionPayload)
const encodeCompaction = Schema.encodeSync(CompactionPayload)
const decodeMove = Schema.decodeUnknownSync(MovePayload)
const encodeMove = Schema.encodeSync(MovePayload)
type PendingRef = { readonly id: SessionMessage.ID; readonly sessionID: SessionSchema.ID }

// ACF: promotion, notice withdrawal, revert, and Interlink admission must share the same gate.
const locks = KeyedMutex.makeUnsafe<SessionSchema.ID>()
export const serialized = <A, E, R>(sessionID: SessionSchema.ID, effect: Effect.Effect<A, E, R>) =>
  locks.withLock(sessionID)(effect)

export class LifecycleConflict extends Schema.TaggedError<LifecycleConflict>()("SessionInbox.LifecycleConflict", {
  id: SessionMessage.ID,
}) {}

function matches<Type extends Item["type"]>(
  stored: Info,
  request: PendingRef & { readonly type: Type },
): stored is Extract<Info, { readonly type: Type }> {
  return stored.sessionID === request.sessionID && stored.type === request.type
}

const fromRow = (row: typeof SessionInboxTable.$inferSelect): Info => {
  const base = {
    id: row.id,
    sessionID: row.session_id,
    time: { created: DateTime.makeUnsafe(row.time_created) },
  }
  if (row.type === "compaction")
    return Compaction.make({
      ...base,
      type: "compaction",
      payload: decodeCompaction(row.payload),
      delivery: row.delivery,
    })
  if (row.type === "move")
    return Move.make({ ...base, type: "move", payload: decodeMove(row.payload), delivery: row.delivery })
  if (row.type === "user")
    return User.make({
      ...base,
      type: "user",
      payload: decodeUser(row.payload),
      delivery: row.delivery,
    })
  if (row.type === "synthetic")
    return Synthetic.make({
      ...base,
      type: "synthetic",
      payload: decodeSynthetic(row.payload),
      delivery: row.delivery,
    })
  throw new LifecycleConflict({ id: base.id })
}

export const find = Effect.fn("SessionInbox.find")(function* (db: DatabaseService, id: SessionMessage.ID) {
  const row = yield* db.select().from(SessionInboxTable).where(eq(SessionInboxTable.id, id)).get().pipe(Effect.orDie)
  if (row === undefined) return undefined
  const [hydrated] = yield* SessionBlob.hydrateInbox(db, [row])
  return hydrated && fromRow(hydrated)
})

const promotedFromMessage = Effect.fn("SessionInbox.promotedFromMessage")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  id: SessionMessage.ID,
  delivery: Delivery,
) {
  const row = yield* db
    .select()
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.id, id))
    .get()
    .pipe(Effect.orDie)
  if (row === undefined) return undefined
  if (row.session_id !== sessionID || (row.type !== "user" && row.type !== "synthetic"))
    return yield* new LifecycleConflict({ id })
  const [message] = yield* SessionHistory.decodeMessageRows(db, [row]).pipe(Effect.orDie)
  if (!message) return undefined
  const base = { id, sessionID, time: { created: message.time.created }, delivery }
  if (message.type === "user")
    return User.make({
      ...base,
      type: "user",
      payload: UserPayload.make({
        text: message.text,
        files: message.files,
        agents: message.agents,
        skills: message.skills,
        metadata: message.metadata,
      }),
    })
  if (message.type === "synthetic")
    return Synthetic.make({
      ...base,
      type: "synthetic",
      payload: SyntheticPayload.make({
        text: message.text,
        description: message.description,
        metadata: message.metadata,
      }),
    })
})

export type Interface = Effect.Success<ReturnType<typeof make>>

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionInbox") {}

export const make = Effect.fn("SessionInbox.make")(function* () {
  const database = yield* Database.Service
  const db = database.db
  const bus = yield* Bus.Service
  const publishMutation = <A, E, R>(input: PendingRef, effect: Effect.Effect<A, E, R>) =>
    serialized(input.sessionID, effect).pipe(
      Effect.asVoid,
      // Bus projectors abort their transaction through the defect channel.
      Effect.catchDefect((defect) => (defect instanceof LifecycleConflict ? Effect.fail(defect) : Effect.die(defect))),
    )

  /** First admission wins for matching Session and type, without preparing a new payload. */
  const reconcile = Effect.fn("SessionInbox.reconcile")(function* <Type extends Item["type"]>(request: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly type: Type
    readonly delivery: Delivery
  }) {
    const existing =
      (yield* find(db, request.id)) ?? (yield* promotedFromMessage(db, request.sessionID, request.id, request.delivery))
    if (existing === undefined) return undefined
    if (existing.type === "compaction" || !matches(existing, request))
      return yield* new LifecycleConflict({ id: request.id })
    return existing
  })

  const admit = Effect.fn("SessionInbox.admit")(function* <Type extends Item["type"]>(request: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly item: Item & { readonly type: Type }
    readonly commit?: Bus.PublishOptions["commit"]
  }) {
    const existing = yield* reconcile({ ...request, type: request.item.type, delivery: request.item.delivery })
    if (existing !== undefined) return existing
    const admitted = yield* bus
      .publish(
        SessionEvent.InboxEnqueued,
        { inboxID: request.id, sessionID: request.sessionID, item: request.item },
        request.commit === undefined ? undefined : { commit: request.commit },
      )
      .pipe(
        Effect.map((event) =>
          Info.make({
            id: request.id,
            sessionID: request.sessionID,
            time: { created: DateTime.makeUnsafe(event.created) },
            ...request.item,
          }),
        ),
        Effect.catchDefect((defect) =>
          defect instanceof LifecycleConflict
            ? find(db, request.id).pipe(
                Effect.flatMap((stored) => (stored === undefined ? Effect.fail(defect) : Effect.succeed(stored))),
              )
            : Effect.die(defect),
        ),
      )
    if (!matches(admitted, { ...request, type: request.item.type }))
      return yield* new LifecycleConflict({ id: request.id })
    return admitted
  })

  const admitCompactionUnlocked = Effect.fn("SessionInbox.admitCompactionUnlocked")(function* (input: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly delivery: Delivery
  }) {
    const exact = yield* find(db, input.id)
    if (exact) {
      if (exact.type === "compaction" && exact.sessionID === input.sessionID) return exact
      return yield* new LifecycleConflict({ id: input.id })
    }
    if (yield* promotedFromMessage(db, input.sessionID, input.id, input.delivery))
      return yield* new LifecycleConflict({ id: input.id })
    const pending = (yield* list(db, input.sessionID)).find((item) => item.type === "compaction")
    if (pending) return pending
    return yield* admit({
      id: input.id,
      sessionID: input.sessionID,
      item: { type: "compaction", payload: {}, delivery: input.delivery },
    })
  })
  const admitCompaction = (input: Parameters<typeof admitCompactionUnlocked>[0]) =>
    serialized(input.sessionID, admitCompactionUnlocked(input))

  const cancel = Effect.fn("SessionInbox.cancel")((input: PendingRef) =>
    publishMutation(
      input,
      bus.publish(SessionEvent.InboxCancelled, {
        sessionID: input.sessionID,
        inboxID: input.id,
      }),
    ),
  )

  const steer = Effect.fn("SessionInbox.steer")((input: PendingRef) =>
    publishMutation(
      input,
      bus.publish(SessionEvent.InboxDeliveryChanged, {
        sessionID: input.sessionID,
        inboxID: input.id,
        delivery: "steer",
      }),
    ),
  )

  const queue = Effect.fn("SessionInbox.queue")((input: PendingRef) =>
    publishMutation(
      input,
      Effect.gen(function* () {
        // ACF (CP-ocp-060): a stored notice is never a turn and cannot take the queued slot a prompt is owed.
        const pending = yield* find(db, input.id)
        if (pending !== undefined && pending.sessionID === input.sessionID && SessionNotice.pending(pending))
          return yield* new LifecycleConflict({ id: input.id })
        return yield* bus.publish(SessionEvent.InboxDeliveryChanged, {
          sessionID: input.sessionID,
          inboxID: input.id,
          delivery: "queue",
        })
      }),
    ),
  )

  return {
    list: (sessionID: SessionSchema.ID) => list(db, sessionID),
    serialized,
    promote: (sessionID: SessionSchema.ID, scope: Promotable) => promote(db, bus, sessionID, scope),
    reconcile,
    admit,
    admitCompaction,
    admitCompactionUnlocked,
    cancel,
    steer,
    queue,
  }
})

export const layer = Layer.effect(Service, make())

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node, Bus.node] })

export const projectAdmitted = Effect.fn("SessionInbox.projectAdmitted")(function* (
  db: DatabaseService,
  request: {
    readonly enqueuedSeq: number
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly item: Item
    readonly timeCreated: number
  },
) {
  const message = yield* db
    .select({ id: SessionMessageTable.id })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.id, request.id))
    .get()
    .pipe(Effect.orDie)
  if (message !== undefined) return yield* Effect.die(new LifecycleConflict({ id: request.id }))
  const payload =
    request.item.type === "user"
      ? encodeStoredUser(yield* SessionBlob.externalizePayload(db, request.item.payload))
      : request.item.type === "synthetic"
        ? encodeSynthetic(request.item.payload)
        : request.item.type === "compaction"
          ? encodeCompaction(request.item.payload)
          : encodeMove(request.item.payload)
  const stored = yield* db
    .insert(SessionInboxTable)
    .values({
      id: request.id,
      session_id: request.sessionID,
      type: request.item.type,
      payload,
      delivery: request.item.delivery,
      enqueued_seq: request.enqueuedSeq,
      time_created: request.timeCreated,
    })
    .onConflictDoNothing()
    .returning({ id: SessionInboxTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!stored) return yield* Effect.die(new LifecycleConflict({ id: request.id }))
  yield* SessionBlob.recordRefs(
    db,
    { sessionID: request.sessionID, messageID: request.id, seq: request.enqueuedSeq },
    payload,
  )
})

/**
 * Consume one pending row at promotion. The row's content feeds the projected
 * message insert inside the same event transaction; the deleted row is what
 * makes the table pending-only.
 */
export const projectDelivered = Effect.fn("SessionInbox.projectDelivered")(function* (
  db: DatabaseService,
  input: PendingRef,
) {
  const deleted = yield* db
    .delete(SessionInboxTable)
    .where(and(eq(SessionInboxTable.id, input.id), eq(SessionInboxTable.session_id, input.sessionID)))
    .returning()
    .get()
    .pipe(Effect.orDie)
  if (!deleted) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  return delivered(deleted)
})

/** A consumed row with its payload as stored, so user file refs reach the message without their blobs. */
export type Delivered =
  | { readonly id: SessionMessage.ID; readonly type: "user"; readonly payload: SessionStored.UserPayload }
  | { readonly id: SessionMessage.ID; readonly type: "synthetic"; readonly payload: SyntheticPayload }
  | { readonly id: SessionMessage.ID; readonly type: "compaction" | "move" }

const delivered = (row: typeof SessionInboxTable.$inferSelect): Delivered => {
  if (row.type === "user") return { id: row.id, type: "user", payload: decodeStoredUser(row.payload) }
  if (row.type === "synthetic") return { id: row.id, type: "synthetic", payload: decodeSynthetic(row.payload) }
  return { id: row.id, type: row.type }
}

export const projectCancelled = Effect.fn("SessionInbox.projectCancelled")(function* (
  db: DatabaseService,
  input: PendingRef,
) {
  const deleted = yield* db
    .delete(SessionInboxTable)
    .where(
      and(
        eq(SessionInboxTable.id, input.id),
        eq(SessionInboxTable.session_id, input.sessionID),
        or(eq(SessionInboxTable.delivery, "queue"), eq(SessionInboxTable.delivery, "steer")),
      ),
    )
    .returning({ id: SessionInboxTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!deleted) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  yield* SessionBlob.releaseMessage(db, input.sessionID, input.id)
})

const projectDelivery = Effect.fn("SessionInbox.projectDelivery")(function* (
  db: DatabaseService,
  input: PendingRef & { readonly from: Delivery; readonly to: Delivery },
) {
  const updated = yield* db
    .update(SessionInboxTable)
    .set({ delivery: input.to })
    .where(
      and(
        eq(SessionInboxTable.id, input.id),
        eq(SessionInboxTable.session_id, input.sessionID),
        eq(SessionInboxTable.delivery, input.from),
      ),
    )
    .returning({ id: SessionInboxTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!updated) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
})

export const projectDeliveryChanged = Effect.fn("SessionInbox.projectDeliveryChanged")(
  (db: DatabaseService, input: PendingRef & { readonly delivery: Delivery }) =>
    projectDelivery(db, {
      ...input,
      from: input.delivery === "steer" ? "queue" : "steer",
      to: input.delivery,
    }),
)

const listRows = (db: DatabaseService, sessionID: SessionSchema.ID) =>
  db
    .select()
    .from(SessionInboxTable)
    .where(eq(SessionInboxTable.session_id, sessionID))
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(Effect.orDie)

export const list = Effect.fn("SessionInbox.list")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  return (yield* SessionBlob.hydrateInbox(db, yield* listRows(db, sessionID))).map(fromRow)
})

/** {@link list} for clients that fetch media themselves: files stored in `blob` stay `media:` refs. */
export const listWithRefs = Effect.fn("SessionInbox.listWithRefs")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const kept = yield* SessionBlob.keepInboxRefs(db, yield* listRows(db, sessionID))
  return kept.rows.map((row): MediaInfo => {
    if (row.type !== "user") return fromRow(row)
    const payload = decodeMediaUser(row.payload)
    return MediaUser.make({
      id: row.id,
      sessionID: row.session_id,
      time: { created: DateTime.makeUnsafe(row.time_created) },
      type: "user",
      payload: payload.files ? { ...payload, files: SessionBlob.describe(payload.files, kept.meta) } : payload,
      delivery: row.delivery,
    })
  })
})

export const moveIDs = Effect.fn("SessionInbox.moveIDs")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  return yield* db
    .select({ id: SessionInboxTable.id })
    .from(SessionInboxTable)
    .where(and(eq(SessionInboxTable.session_id, sessionID), eq(SessionInboxTable.type, "move")))
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(Effect.orDie)
})

/** A pending prompt, promoted by id. */
export type Prompt = {
  readonly id: SessionMessage.ID
  readonly type: "user" | "synthetic"
  readonly delivery: Delivery
  /** ACF: a notice rides a real request, but does not earn one (CP-ocp-060). */
  readonly notice?: SessionNotice.Marker
  readonly admissions?: unknown
}

/** A pending control the runner handles itself; only a move's payload is read. */
export type Control =
  | { readonly id: SessionMessage.ID; readonly type: "compaction"; readonly delivery: Delivery }
  | {
      readonly id: SessionMessage.ID
      readonly type: "move"
      readonly delivery: Delivery
      readonly payload: MovePayload
    }

/** What a boundary decides on. */
export type Promotion = Prompt | Control

/**
 * What one boundary does with the pending inbox: handle a control first, promote prompts, or
 * nothing, either because every pending item is parked in the queue or because none is pending.
 */
export type Boundary =
  | { readonly _tag: "Control"; readonly item: Control }
  | { readonly _tag: "Promote"; readonly items: Array.NonEmptyReadonlyArray<Prompt> }
  | { readonly _tag: "Parked" }
  | { readonly _tag: "Empty" }

/**
 * Plans one boundary over the pending items in admission order. Steers go first: a steered
 * compaction ahead of every steered prompt before the first steered move, otherwise the steered
 * prompts up to the first steered control. With no steers, the queue head goes alone, if the
 * reach allows its kind.
 */
export function plan(pending: ReadonlyArray<Promotion>, reach: Reach): Boundary {
  const steers = pending.filter((item) => item.delivery === "steer")
  const prompts = Array.takeWhile(steers, isPrompt)
  const control = steers.find(isControl)
  const hasInput = prompts.some((item) => item.notice === undefined)
  // A move changes the context's Location: never pull compaction across it. Within that boundary,
  // compact before promoting even earlier steers so their text stays verbatim after the checkpoint,
  // not inside its summary.
  if (control && (!hasInput || control.type === "compaction")) return { _tag: "Control", item: control }
  if (hasInput && Array.isReadonlyArrayNonEmpty(prompts)) return { _tag: "Promote", items: prompts }
  // ACF: notices cannot park the queue head or turn an otherwise empty boundary into work.
  const queued = pending.find((item) => item.delivery === "queue" && (!isPrompt(item) || item.notice === undefined))
  if (!queued) return { _tag: "Empty" }
  if (isPrompt(queued))
    return reach === "input" ? { _tag: "Promote", items: Array.append(prompts, queued) } : { _tag: "Parked" }
  return reach === "steer" ? { _tag: "Parked" } : { _tag: "Control", item: queued }
}

const isPrompt = (item: Promotion): item is Prompt => item.type === "user" || item.type === "synthetic"

const isControl = (item: Promotion): item is Control => item.type === "compaction" || item.type === "move"

/** Reads the pending inbox and plans its next boundary. */
export const boundary = Effect.fn("SessionInbox.boundary")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  reach: Reach,
) {
  return plan(yield* pending(db, sessionID), reach)
})

/** ACF: callers deciding whether to wake a session need actual work, not a stored notice. */
export const nextPromotable = Effect.fn("SessionInbox.nextPromotable")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  promotable: Promotable,
) {
  const next = yield* boundary(db, sessionID, promotable)
  if (next._tag === "Control") return next.item
  if (next._tag === "Promote") return next.items.find((item) => item.notice === undefined)
})

/** Which pending rows count: "input" means any item in either delivery mode. */
export type Scope = "input" | Delivery

export const has = Effect.fn("SessionInbox.has")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  scope: Scope,
) {
  const row = yield* db
    .select({ id: SessionInboxTable.id })
    .from(SessionInboxTable)
    .where(
      and(
        eq(SessionInboxTable.session_id, sessionID),
        scope === "input"
          ? or(eq(SessionInboxTable.delivery, "steer"), eq(SessionInboxTable.delivery, "queue"))
          : eq(SessionInboxTable.delivery, scope),
      ),
    )
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return row !== undefined
})

/**
 * ACF (CP-ocp-060): only real prompts are counted. Keep one stored copy per notice key under the inbox lock.
 * A prompt and its admission notices are written in one transaction, notices first.
 */
const publish = Effect.fn("SessionInbox.publish")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  items: ReadonlyArray<Prompt>,
) {
  const results = yield* Effect.forEach(items, (item) =>
    Effect.gen(function* () {
      const notice = item.notice
      if (notice !== undefined && (yield* SessionNotice.stored(db, sessionID, notice))) {
        yield* bus.publish(SessionEvent.InboxCancelled, { sessionID, inboxID: item.id }).pipe(
          // Already gone (a revert can delete waiting rows): nothing to cancel.
          Effect.catchDefect((defect) => (defect instanceof LifecycleConflict ? Effect.void : Effect.die(defect))),
        )
        return { counted: 0, notices: 1 }
      }
      const attached = item.type === "user" ? yield* admissionNotices(db, sessionID, item.admissions) : []
      const delivered: Bus.PublishInput = [SessionEvent.InboxDelivered, { sessionID, inboxID: item.id }]
      const events = attached.map(
        (item): Bus.PublishInput => [
          SessionEvent.Synthetic,
          { sessionID, text: item.text, metadata: { [SessionNotice.KEY]: item.stored_notice } },
        ],
      )
      yield* bus.publishAll(Array.append(events, delivered)).pipe(
        // Already promoted: the whole unit was committed together, so its notices are stored too.
        Effect.catchDefect((defect) =>
          defect instanceof LifecycleConflict
            ? promotedFromMessage(db, sessionID, item.id, item.delivery).pipe(
                Effect.flatMap((stored) => (stored !== undefined ? Effect.void : Effect.die(defect))),
                Effect.orDie,
              )
            : Effect.die(defect),
        ),
      )
      return notice === undefined ? { counted: 1, notices: 0 } : { counted: 0, notices: 1 }
    }),
  )
  return sum(results)
})

/** What one promotion delivered: rows that count as new input, and stored notices handled. */
export interface Promoted {
  readonly counted: number
  readonly notices: number
}

const sum = (results: ReadonlyArray<Promoted>): Promoted => ({
  counted: results.reduce((total, item) => total + item.counted, 0),
  notices: results.reduce((total, item) => total + item.notices, 0),
})

/** A prompt's attached notices still to store: valid, not already stored, first copy of a key within the prompt. */
const admissionNotices = Effect.fn("SessionInbox.admissionNotices")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  entries: unknown,
) {
  const seen = new Set<string>()
  const kept: SessionNotice.Admission[] = []
  for (const item of SessionNotice.admissions(entries).valid) {
    const identity = SessionNotice.identity(item.stored_notice)
    if (seen.has(identity)) continue
    seen.add(identity)
    if (yield* SessionNotice.stored(db, sessionID, item.stored_notice)) continue
    kept.push(item)
  }
  return kept
})

const noticesBeforeControl = (rows: ReadonlyArray<Promotion>) => {
  const steers = rows.filter((item) => item.delivery === "steer")
  const control = steers.find(isControl)
  // A steered compaction comes before all steers on its side of the move boundary.
  if (control?.type === "compaction") return []
  return Array.takeWhile(steers, isPrompt).filter((item) => item.notice !== undefined)
}

/** Replans delivery under the caller's inbox lock. A notice-only batch still counts as zero input. */
export const promoteUnlocked = Effect.fn("SessionInbox.promoteUnlocked")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  scope: Promotable,
) {
  const rows = yield* pending(db, sessionID)
  const next = plan(rows, scope)
  if (next._tag === "Control") return undefined
  if (next._tag !== "Promote") return yield* publish(db, bus, sessionID, noticesBeforeControl(rows))
  const promoted = yield* publish(db, bus, sessionID, next.items)
  if (next.items.at(-1)?.delivery !== "queue") return promoted
  // Admission does not always take the inbox lock: steers arriving while the queued prompt was
  // published join it at this boundary, but do not cross a control.
  const arrived = yield* pending(db, sessionID)
  const joined = plan(arrived, "steer")
  return sum([
    promoted,
    yield* publish(db, bus, sessionID, joined._tag === "Promote" ? joined.items : noticesBeforeControl(arrived)),
  ])
})

/**
 * Delivers, between attempts of one running step, every waiting steered notice that comes before the first waiting
 * control (CP-ocp-060 §3.4). Waiting real input is not delivered: it stays for the step boundary.
 */
export const promoteNotices = Effect.fn("SessionInbox.promoteNotices")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
) {
  yield* serialized(
    sessionID,
    Effect.gen(function* () {
      const notices = noticesBeforeControl(yield* pending(db, sessionID))
      if (notices.length > 0) yield* publish(db, bus, sessionID, notices)
    }),
  )
})

/**
 * Promotes pending input into visible messages and returns what it delivered (stored notices never count as new
 * input, CP-ocp-060), or undefined when the runner must first handle a pending control.
 * Steered compaction takes priority over pending prompts, without crossing a move.
 * Only the "input" scope may fall through to one queued input.
 */
export const promotion = Effect.fn("SessionInbox.promotion")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  scope: Promotable,
) {
  return yield* serialized(sessionID, promoteUnlocked(db, bus, sessionID, scope))
})

/** The promoted count of `promotion`: delivered rows that count as new input. */
export const promote = (db: DatabaseService, bus: Bus.Interface, sessionID: SessionSchema.ID, scope: Promotable) =>
  promotion(db, bus, sessionID, scope).pipe(Effect.map((result) => result?.counted))

const pending = (db: DatabaseService, sessionID: SessionSchema.ID) =>
  db
    .select({
      id: SessionInboxTable.id,
      type: SessionInboxTable.type,
      delivery: SessionInboxTable.delivery,
      payload: SessionInboxTable.payload,
    })
    .from(SessionInboxTable)
    .where(eq(SessionInboxTable.session_id, sessionID))
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(Effect.orDie, Effect.map(Array.map(toPromotion)))

const toPromotion = (
  row: Pick<typeof SessionInboxTable.$inferSelect, "id" | "type" | "delivery" | "payload">,
): Promotion => {
  if (row.type === "move") return { id: row.id, type: "move", delivery: row.delivery, payload: decodeMove(row.payload) }
  if (row.type === "compaction") return { id: row.id, type: "compaction", delivery: row.delivery }
  // ACF: only a synthetic can be a notice; a user's payload may still contain unhydrated media refs.
  return row.type === "synthetic"
    ? {
        id: row.id,
        type: row.type,
        delivery: row.delivery,
        notice: SessionNotice.marker(decodeSynthetic(row.payload).metadata),
      }
    : {
        id: row.id,
        type: row.type,
        delivery: row.delivery,
        admissions: "metadata" in row.payload ? row.payload.metadata?.[SessionNotice.ADMISSION_KEY] : undefined,
      }
}
