import { describe, expect, spyOn } from "bun:test"
import { mkdir, rm } from "node:fs/promises"
import path from "node:path"
import { and, asc, eq, sql } from "drizzle-orm"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Schema, Stream } from "effect"
import type { Event } from "@opencode/schema/event"
import { Workspace } from "@opencode/schema/workspace"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { ContextLifecycle } from "../../../src/acf/context/lifecycle"
import { ContextOwners } from "../../../src/acf/context/owners"
import { ContextStore } from "../../../src/acf/context/store"
import { Bus } from "../../../src/bus"
import { Database } from "../../../src/database/database"
import { AppNodeBuilder } from "../../../src/effect/app-node-builder"
import { EventTable } from "../../../src/event/sql"
import { Location } from "../../../src/location"
import { Project } from "../../../src/project"
import { AbsolutePath } from "../../../src/schema"
import { Session } from "../../../src/session"
import { SessionEvent } from "../../../src/session/event"
import { SessionExecution } from "../../../src/session/execution"
import { SessionRestart } from "../../../src/session/execution/restart"
import { SessionInbox } from "../../../src/session/inbox"
import { SessionMessage } from "../../../src/session/message"
import { SessionProjector } from "../../../src/session/projector"
import { SessionInboxTable, SessionMessageTable, SessionTable } from "../../../src/session/sql"
import { SessionStore } from "../../../src/session/store"
import { location } from "../../fixture/location"
import { offlineModels } from "../../fixture/models"
import { tmpdirScoped } from "../../fixture/tmpdir"
import { it } from "../../lib/effect"
import { globalProjectNode } from "../../lib/project"
import { ContextFixture } from "../context/fixture"

const writer = { pluginID: "fixture.notice", source: "builtin:fixture.notice" }
const Done = Bus.ephemeral({ type: "test.notice.withdraw.done", schema: {} })
const timeout = { timeout: 20_000 }
const bounded = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.timeout("5 seconds"))

type Cancelled = typeof SessionEvent.InboxCancelled.Type
type DB = Database.Interface["db"]

interface Controls {
  readonly beforeCancel?: (data: Cancelled["data"]) => Effect.Effect<void>
  readonly afterCancel?: (event: Event.Payload) => Effect.Effect<void>
  // `Bus.publish` is generic in the failure of its `commit` option, so the wrapped call's cause is not `Cause<never>`.
  readonly failedCancel?: (cause: Cause.Cause<unknown>) => Effect.Effect<void>
  readonly afterLiveLookup?: (id: Session.ID) => Effect.Effect<void>
}

interface Options {
  readonly file?: string
  readonly run?: boolean
  readonly controls?: Controls
}

// Wrap only the boundary of the existing publication; leave its lock, projectors, DB and streams intact.
const observedBus = (controls?: Controls) => {
  const configured = Bus.configured({ persist: true })
  if (!controls?.beforeCancel && !controls?.afterCancel && !controls?.failedCancel) return configured
  return configured.mapLayer((layer) =>
    Layer.effect(
      Bus.Service,
      Effect.gen(function* () {
        const real = yield* Bus.Service
        const publish: Bus.Interface["publish"] = (definition, data, options) => {
          const publish = real.publish(definition, data, options)
          if (definition.type !== SessionEvent.InboxCancelled.type) return publish
          return Effect.suspend(() =>
            controls?.beforeCancel
              ? controls.beforeCancel(Schema.decodeUnknownSync(SessionEvent.InboxCancelled.data)(data))
              : Effect.void,
          ).pipe(
            Effect.andThen(publish),
            Effect.tap((event) => controls?.afterCancel?.(event) ?? Effect.void),
            Effect.tapCause((cause) => controls?.failedCancel?.(cause) ?? Effect.void),
          )
        }
        return Bus.Service.of({ ...real, publish })
      }),
    ).pipe(Layer.provide(layer)),
  )
}

const observedStore = (afterLiveLookup: NonNullable<Controls["afterLiveLookup"]>) =>
  SessionStore.node.mapLayer((layer) =>
    Layer.effect(
      SessionStore.Service,
      Effect.gen(function* () {
        const real = yield* SessionStore.Service
        return SessionStore.Service.of({
          ...real,
          get: (id) => real.get(id).pipe(Effect.tap((row) => (row ? afterLiveLookup(row.id) : Effect.void))),
        })
      }),
    ).pipe(Layer.provide(layer)),
  )

const boot = Effect.fn(function* (root: string, options: Options = {}) {
  const data = path.join(root, "data")
  const cache = path.join(root, "cache")
  const context = yield* Layer.build(
    AppNodeBuilder.build(
      LayerNode.group([
        Database.node,
        Bus.node,
        SessionProjector.node,
        SessionStore.node,
        Session.node,
        SessionExecution.node,
        SessionRestart.node,
        ContextStore.node,
      ]),
      [
        Global.node.replace(
          Global.layerWith({
            home: root,
            data,
            cache,
            config: path.join(root, "config"),
            state: path.join(root, "state"),
            tmp: path.join(root, "tmp"),
            systemTmp: path.join(root, "system-temp"),
            bin: path.join(cache, "bin"),
            log: path.join(data, "log"),
            repos: path.join(data, "repos"),
          }),
        ),
        Database.node.replace(Database.configured({ path: options.file ?? ":memory:" })),
        Bus.node.replace(observedBus(options.controls)),
        Project.node.replace(globalProjectNode),
        offlineModels,
        ...(options.run ? [] : [SessionExecution.node.replace(SessionExecution.noopLayer)]),
        ...(options.controls?.afterLiveLookup
          ? [SessionStore.node.replace(observedStore(options.controls.afterLiveLookup))]
          : []),
      ],
    ),
  )
  return {
    root,
    db: Context.get(context, Database.Service).db,
    bus: Context.get(context, Bus.Service),
    sessions: Context.get(context, Session.Service),
    store: Context.get(context, SessionStore.Service),
    execution: Context.get(context, SessionExecution.Service),
    restart: Context.get(context, SessionRestart.Service),
    contextStore: Context.get(context, ContextStore.Service),
  }
})

type Fixture = Effect.Success<ReturnType<typeof boot>>

const fixture = Effect.fn(function* (options?: Options) {
  const tmp = yield* tmpdirScoped("opencode-notice-withdraw-")
  return yield* boot(tmp.path, options)
})

const folder = Effect.fn(function* (root: string, name: string, workspaceID?: Location.Ref["workspaceID"]) {
  const directory = AbsolutePath.make(path.join(root, name))
  yield* Effect.promise(() => mkdir(directory))
  return Location.Ref.make({ directory, workspaceID })
})

const create = (f: Fixture) =>
  folder(f.root, "project").pipe(Effect.flatMap((ref) => f.sessions.create({ location: ref, title: "Notice fixture" })))

const admit = (f: Fixture, sessionID: Session.ID, key: string, id?: SessionMessage.ID) =>
  f.sessions.synthetic(
    { sessionID, id, text: key, metadata: { stored_notice: { producer: "fixture.notice", key, kind: "event" } } },
    writer,
  )

const withdraw = (f: Fixture, receipt: { sessionID: Session.ID; id: SessionMessage.ID }, key: string) =>
  f.sessions.withdrawNotice({ sessionID: receipt.sessionID, noticeID: receipt.id, key }, writer)

const pending = (db: DB, id: SessionMessage.ID) =>
  db.select().from(SessionInboxTable).where(eq(SessionInboxTable.id, id)).get().pipe(Effect.orDie)

const stored = (db: DB, id: SessionMessage.ID) =>
  db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, id)).get().pipe(Effect.orDie)

const sessionRow = (db: DB, id: Session.ID) =>
  db.select({ id: SessionTable.id }).from(SessionTable).where(eq(SessionTable.id, id)).get().pipe(Effect.orDie)

const ownership = (db: DB, id: SessionMessage.ID) =>
  db
    .get<{
      inbox_id: string
      plugin_id: string
      source: string
    }>(sql`SELECT inbox_id, plugin_id, source FROM _acf_notice_writer WHERE inbox_id = ${id}`)
    .pipe(Effect.orDie)

const owns = (id: SessionMessage.ID) => ({ inbox_id: id, plugin_id: writer.pluginID, source: writer.source })

it.live("CP124 a second database in the same process independently initializes on first owned admission", () =>
  Effect.gen(function* () {
    const a = yield* fixture()
    const b = yield* fixture()
    const first = yield* create(a)
    const second = yield* create(b)
    const schema = (db: DB) => db.get(sql`SELECT name FROM sqlite_master WHERE name = '_acf_notice_writer'`)
    expect(yield* schema(a.db)).toBeUndefined()
    expect(yield* schema(b.db)).toBeUndefined()
    const receipt = yield* admit(a, first.id, "first-database")
    expect(yield* schema(b.db)).toBeUndefined()
    expect(yield* ownership(a.db, receipt.id)).toEqual(owns(receipt.id))
    const other = yield* admit(b, second.id, "second-database")
    expect(yield* ownership(b.db, other.id)).toEqual(owns(other.id))
    expect(yield* ownership(a.db, other.id)).toBeUndefined()
    expect(yield* ownership(b.db, receipt.id)).toBeUndefined()
    expect(yield* withdraw(b, other, "second-database")).toEqual({ status: "withdrawn" })
    expect(yield* ownership(a.db, receipt.id)).toEqual(owns(receipt.id))
  }),
)

// This fixture also runs with the same source on pre-withdrawal Core. It deliberately uses no new API.
it.live("CP124 pre-existing writer records cascade through ordinary cancellation and delivery", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-notice-cascade-")
    const file = path.join(tmp.path, "fixture.db")
    const { kept, removed, ref } = yield* Effect.gen(function* () {
      const old = yield* boot(tmp.path, { file })
      const session = yield* create(old)
      const admitUnowned = (key: string) =>
        old.sessions.synthetic({
          sessionID: session.id,
          text: key,
          metadata: { stored_notice: { producer: "fixture.notice", key, kind: "event" } },
        })
      const kept = yield* admitUnowned("will promote")
      const removed = yield* admitUnowned("will cancel")
      yield* old.db.run(sql`CREATE TABLE _acf_notice_writer (
        inbox_id TEXT PRIMARY KEY REFERENCES session_inbox(id) ON DELETE CASCADE,
        plugin_id TEXT NOT NULL, source TEXT NOT NULL
      )`)
      for (const receipt of [kept, removed])
        yield* old.db.run(
          sql`INSERT INTO _acf_notice_writer VALUES (${receipt.id}, ${writer.pluginID}, ${writer.source})`,
        )
      return { kept, removed, ref: session.location }
    }).pipe(Effect.scoped)
    const reopened = yield* boot(tmp.path, { file })
    expect((yield* reopened.sessions.get(kept.sessionID)).location).toEqual(ref)
    for (const receipt of [kept, removed]) expect(yield* ownership(reopened.db, receipt.id)).toEqual(owns(receipt.id))
    yield* reopened.sessions.cancelInbox({ sessionID: removed.sessionID, inboxID: removed.id })
    yield* SessionInbox.promoteNotices(reopened.db, reopened.bus, kept.sessionID)
    expect(yield* stored(reopened.db, kept.id)).toMatchObject({ id: kept.id })
    expect(yield* stored(reopened.db, removed.id)).toBeUndefined()
    for (const receipt of [kept, removed]) {
      expect(yield* pending(reopened.db, receipt.id)).toBeUndefined()
      expect(yield* ownership(reopened.db, receipt.id)).toBeUndefined()
    }
  }),
)

const events = (db: DB, id: Session.ID) =>
  db
    .select()
    .from(EventTable)
    .where(eq(EventTable.aggregate_id, id))
    .orderBy(asc(EventTable.seq))
    .all()
    .pipe(Effect.orDie)

const recordedType = (definition: Event.DurableDefinition) =>
  Bus.versionedType(definition.type, definition.durable.version)
const cancelled = (db: DB, id: Session.ID) =>
  db
    .select()
    .from(EventTable)
    .where(and(eq(EventTable.aggregate_id, id), eq(EventTable.type, recordedType(SessionEvent.InboxCancelled))))
    .orderBy(asc(EventTable.seq))
    .all()
    .pipe(Effect.orDie)

const gone = Effect.fn(function* (f: Fixture, id: SessionMessage.ID) {
  expect(yield* pending(f.db, id)).toBeUndefined()
  expect(yield* stored(f.db, id)).toBeUndefined()
  expect(yield* ownership(f.db, id)).toBeUndefined()
})

const watch = (bus: Bus.Interface, ref?: Location.Ref, seen?: Event.Payload[]) => {
  const read = bus
    .subscribe([
      SessionEvent.InboxCancelled,
      SessionEvent.Deleted,
      SessionEvent.Moved,
      SessionEvent.RevertEvent.Committed,
      Done,
    ])
    .pipe(
      Stream.takeUntil((event) => event.type === Done.type),
      Stream.map((event) => {
        seen?.push(event)
        return event
      }),
      Stream.runCollect,
    )
  return (ref ? read.pipe(Effect.provideService(Location.Service, location(ref))) : read).pipe(
    Effect.forkScoped({ startImmediately: true }),
  )
}

const latch = <A>() =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<A>()
    const released = yield* Deferred.make<void>()
    return {
      enter: (value: A) => Deferred.succeed(entered, value).pipe(Effect.andThen(Deferred.await(released))),
      entered: bounded(Deferred.await(entered)),
      release: Deferred.succeed(released, undefined).pipe(Effect.asVoid),
    }
  })

const lookup = Effect.fn(function* () {
  const read = yield* Deferred.make<Session.ID>()
  const probe: { target?: Session.ID } = {}
  return {
    probe,
    afterLiveLookup: (id: Session.ID) =>
      id === probe.target ? Deferred.succeed(read, id).pipe(Effect.asVoid) : Effect.void,
    read: bounded(Deferred.await(read)),
  }
})

// Pause immediately AFTER the first real inbox SELECT, so a split writer lookup cannot borrow the first read's snapshot.
const observeInboxSelect = (db: DB, afterRead: () => Effect.Effect<void>) => {
  const wrap = <T extends object>(builder: T, inbox = false): T =>
    new Proxy(builder, {
      get(target, key) {
        // oxlint-disable-next-line no-restricted-globals -- Proxy forwarding to a runtime-selected Drizzle operation.
        const method = Reflect.get(target, key, target)
        if (typeof method !== "function") return method
        return (...args: unknown[]) => {
          const result = method.apply(target, args)
          if (key === "get" && inbox && Effect.isEffect(result)) return result.pipe(Effect.tap(afterRead))
          return result && typeof result === "object" && ("from" in result || "get" in result)
            ? wrap(result, key === "from" ? args[0] === SessionInboxTable : inbox)
            : result
        }
      },
    })
  const select = db.select
  return spyOn(db, "select").mockImplementation((...args: unknown[]) =>
    // oxlint-disable-next-line no-restricted-globals -- Forward all overloads without constructing a second query.
    wrap(Reflect.apply(select, db, args)),
  )
}

const promoteWithPrompt = Effect.fn(function* (f: Fixture, id: Session.ID, notices: number) {
  const prompt = yield* f.sessions.prompt({ sessionID: id, text: "Ordinary pending work", resume: false })
  expect(yield* SessionInbox.promotion(f.db, f.bus, id, "input")).toEqual({ counted: 1, notices })
  expect(yield* pending(f.db, prompt.id)).toBeUndefined()
  expect(yield* stored(f.db, prompt.id)).toMatchObject({ id: prompt.id, session_id: id, type: "user" })
})

describe("withdrawing a pending notice: durability and interruption", () => {
  it.live(
    "reopens the same database without resurrecting a cancelled receipt or forgetting a survivor's writer",
    () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped("opencode-notice-restart-")
        const file = path.join(tmp.path, "notice.sqlite")
        const first = yield* Effect.gen(function* () {
          const f = yield* boot(tmp.path, { file, run: true })
          const session = yield* create(f)
          const dropped = yield* admit(f, session.id, "acknowledged before restart")
          const survivor = yield* admit(f, session.id, "waiting at restart")
          expect(yield* ownership(f.db, dropped.id)).toEqual(owns(dropped.id))
          expect(yield* ownership(f.db, survivor.id)).toEqual(owns(survivor.id))
          expect(yield* withdraw(f, dropped, "acknowledged before restart")).toEqual({ status: "withdrawn" })
          const ledger = yield* cancelled(f.db, session.id)
          expect(ledger.map((row) => row.data)).toEqual([{ sessionID: session.id, inboxID: dropped.id }])
          expect(yield* f.store.listSuspended()).toEqual([])
          return { sessionID: session.id, dropped, survivor, ledger }
        }).pipe(Effect.scoped)

        // The first scope has already released the SQLite connection and Bus. Recovery uses neither old handle.
        yield* Effect.gen(function* () {
          const f = yield* boot(tmp.path, { file, run: true })
          yield* f.restart.resumeSuspendedSessions
          expect(yield* f.store.listSuspended()).toEqual([])
          yield* gone(f, first.dropped.id)
          expect(yield* f.sessions.inbox(first.sessionID)).toEqual([first.survivor])
          expect(yield* ownership(f.db, first.survivor.id)).toEqual(owns(first.survivor.id))
          expect(yield* cancelled(f.db, first.sessionID)).toEqual(first.ledger)
          expect(yield* withdraw(f, first.survivor, "waiting at restart")).toEqual({ status: "withdrawn" })

          // Exercise the notice promotion path as well as ordinary user work, not an idle no-op drain.
          const peer = yield* admit(f, first.sessionID, "new live notice after boot")
          yield* promoteWithPrompt(f, first.sessionID, 1)
          expect(yield* stored(f.db, peer.id)).toMatchObject({ id: peer.id, type: "synthetic" })
          expect(yield* ownership(f.db, peer.id)).toBeUndefined()
          yield* gone(f, first.dropped.id)
          yield* gone(f, first.survivor.id)
          expect((yield* cancelled(f.db, first.sessionID)).map((row) => row.data)).toEqual([
            { sessionID: first.sessionID, inboxID: first.dropped.id },
            { sessionID: first.sessionID, inboxID: first.survivor.id },
          ])
        }).pipe(Effect.scoped)
      }),
    timeout,
  )

  it.live(
    "rolls back the native inbox delete and writer cascade when a later projector fails before commit",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture()
        const session = yield* create(f)
        const receipt = yield* admit(f, session.id, "precommit failure")
        const before = yield* pending(f.db, receipt.id)
        const ledger = yield* events(f.db, session.id)
        const seq = yield* Bus.latestSequence(f.db, session.id)
        expect(before?.id).toBe(receipt.id)
        expect(yield* ownership(f.db, receipt.id)).toEqual(owns(receipt.id))
        const live = yield* watch(f.bus)
        const fault = new Error("planted failure after native cancellation projection")
        const witnessed: Array<{ inbox: boolean; writer: boolean }> = []
        // SessionProjector has already registered its real handler on this Bus. This projector runs after it.
        yield* f.bus.project(SessionEvent.InboxCancelled, (event) =>
          Effect.gen(function* () {
            if (event.data.inboxID !== receipt.id) return
            witnessed.push({
              inbox: (yield* pending(f.db, receipt.id)) !== undefined,
              writer: (yield* ownership(f.db, receipt.id)) !== undefined,
            })
            return yield* Effect.die(fault)
          }),
        )

        const result = yield* bounded(withdraw(f, receipt, "precommit failure")).pipe(Effect.exit)
        expect(witnessed).toEqual([{ inbox: false, writer: false }])
        expect(Exit.isFailure(result) ? Cause.squash(result.cause) : result).toBe(fault)
        expect(yield* pending(f.db, receipt.id)).toEqual(before)
        expect(yield* ownership(f.db, receipt.id)).toEqual(owns(receipt.id))
        expect(yield* events(f.db, session.id)).toEqual(ledger)
        expect(yield* Bus.latestSequence(f.db, session.id)).toBe(seq)
        const done = yield* f.bus.publish(Done, {})
        expect(yield* bounded(Fiber.join(live))).toEqual([done])

        yield* promoteWithPrompt(f, session.id, 1)
        expect(yield* stored(f.db, receipt.id)).toMatchObject({ id: receipt.id, type: "synthetic" })
        expect(yield* ownership(f.db, receipt.id)).toBeUndefined()
        expect(yield* cancelled(f.db, session.id)).toEqual([])
      }),
    timeout,
  )

  it.live(
    "finishes notifying the real stream after commit even when the Effect caller receives only interruption",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture()
        const session = yield* create(f)
        const receipt = yield* admit(f, session.id, "lost result")
        const seen: Event.Payload[] = []
        const live = yield* watch(f.bus, undefined, seen)
        const hold = yield* latch<Event.Payload>()
        yield* f.bus.listen((event) =>
          event.type === SessionEvent.InboxCancelled.type ? hold.enter(event) : Effect.void,
        )
        const caller = yield* withdraw(f, receipt, "lost result").pipe(Effect.forkScoped({ startImmediately: true }))
        yield* Effect.gen(function* () {
          // Bus.listen runs after the transaction commits and before the live and typed PubSubs.
          const event = yield* hold.entered
          expect(event.type).toBe("session.inbox.cancelled")
          expect(event.data).toEqual({ sessionID: session.id, inboxID: receipt.id })
          yield* gone(f, receipt.id)
          expect((yield* cancelled(f.db, session.id)).map((row) => row.id)).toEqual([event.id])
          yield* Effect.yieldNow
          expect(seen).toEqual([])
          expect(caller.pollUnsafe()).toBeUndefined()
          yield* Effect.sync(() => caller.interruptUnsafe())
          yield* hold.release

          const result = yield* bounded(Fiber.await(caller))
          const done = yield* f.bus.publish(Done, {})
          // A missing outer interruption mask leaves the durable row gone but loses this stream event.
          const received = yield* bounded(Fiber.join(live))
          const summary = (item: { id: string; type: string; data: unknown }) => ({
            id: item.id,
            type: item.type,
            data: item.data,
          })
          expect(received.map(summary)).toEqual([event, done].map(summary))
          expect(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)).toBe(true)
          expect(yield* withdraw(f, receipt, "lost result")).toEqual({ status: "absent" })
          expect((yield* cancelled(f.db, session.id)).map((row) => row.id)).toEqual([event.id])
        }).pipe(Effect.ensuring(hold.release))
      }),
    timeout,
  )

  it.live(
    "interrupts a caller queued behind the native inbox lock without cancelling or wedging that inbox",
    () =>
      Effect.gen(function* () {
        const checked = yield* lookup()
        const f = yield* fixture({ controls: { afterLiveLookup: checked.afterLiveLookup } })
        const session = yield* create(f)
        const receipt = yield* admit(f, session.id, "wait interrupted")
        const before = yield* pending(f.db, receipt.id)
        expect(before?.id).toBe(receipt.id)
        const ledger = yield* events(f.db, session.id)
        const live = yield* watch(f.bus)
        const hold = yield* latch<void>()
        const holder = yield* SessionInbox.serialized(session.id, hold.enter(undefined)).pipe(
          Effect.forkScoped({ startImmediately: true }),
        )
        yield* Effect.gen(function* () {
          yield* hold.entered
          checked.probe.target = session.id
          const waiter = yield* withdraw(f, receipt, "wait interrupted").pipe(
            Effect.forkScoped({ startImmediately: true }),
          )
          expect(yield* checked.read).toBe(session.id)
          yield* Effect.yieldNow
          expect(waiter.pollUnsafe()).toBeUndefined()

          yield* Effect.sync(() => waiter.interruptUnsafe())
          // Await before releasing the holder: masking the lock acquisition would make this time out.
          const result = yield* bounded(Fiber.await(waiter))
          expect(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)).toBe(true)
          expect(holder.pollUnsafe()).toBeUndefined()
          expect(yield* pending(f.db, receipt.id)).toEqual(before)
          expect(yield* ownership(f.db, receipt.id)).toEqual(owns(receipt.id))
          expect(yield* events(f.db, session.id)).toEqual(ledger)

          yield* hold.release
          yield* bounded(Fiber.join(holder))
          const done = yield* f.bus.publish(Done, {})
          expect(yield* bounded(Fiber.join(live))).toEqual([done])
          expect(yield* bounded(withdraw(f, receipt, "wait interrupted"))).toEqual({ status: "withdrawn" })
          expect((yield* cancelled(f.db, session.id)).map((row) => row.data)).toEqual([
            { sessionID: session.id, inboxID: receipt.id },
          ])
        }).pipe(Effect.ensuring(hold.release))
      }),
    timeout,
  )
})

describe("withdrawing a pending notice: undo and deletion", () => {
  it.live(
    "keeps staged/cleared undo distinct from committed undo and reports exactly the remaining dropped synthetics",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture()
        const session = yield* create(f)
        const owners = yield* ContextOwners.make().pipe(
          Effect.provideService(Bus.Service, f.bus),
          Effect.provideService(ContextStore.Service, f.contextStore),
        )
        yield* owners.register("icm", ContextFixture.registration())
        expect(
          yield* owners.enroll({
            sessionID: session.id,
            parentID: undefined,
            agent: ContextFixture.agent,
            model: ContextFixture.model,
          }),
        ).toMatchObject({ owner: "icm" })

        // A native stored event supplies the boundary without implicitly promoting the earlier waiting receipt.
        const earlier = yield* admit(f, session.id, "keep before revert boundary")
        const boundary = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: session.id, text: "Undo boundary" })
        const messageID = SessionMessage.ID.fromEvent(boundary.id)
        const removed = yield* admit(f, session.id, "withdraw while staged")
        const dropped = yield* admit(f, session.id, "drop on commit", SessionMessage.ID.make("msg_z_undo_notice"))
        const user = yield* f.sessions.prompt({
          sessionID: session.id,
          text: "Later work",
          delivery: "queue",
          resume: false,
        })
        const control = yield* f.sessions.compact({ sessionID: session.id, delivery: "queue" })
        const core = yield* f.sessions.synthetic({
          id: SessionMessage.ID.make("msg_a_undo_native"),
          sessionID: session.id,
          text: "Other pending synthetic",
          resume: false,
        })
        const request = { sessionID: session.id, messageID, files: false }
        const staged = yield* f.sessions.revert.stage(request)
        expect(staged.messageID).toBe(messageID)
        const initial = [earlier, removed, dropped, user, control, core]
        expect((yield* f.sessions.inbox(session.id)).map((item) => item.id)).toEqual(initial.map((item) => item.id))
        expect(yield* ownership(f.db, removed.id)).toEqual(owns(removed.id))
        expect(yield* ownership(f.db, dropped.id)).toEqual(owns(dropped.id))
        expect(yield* ownership(f.db, core.id)).toBeUndefined()

        expect(yield* withdraw(f, removed, "withdraw while staged")).toEqual({ status: "withdrawn" })
        expect((yield* f.sessions.get(session.id)).revert?.messageID).toBe(messageID)
        yield* f.sessions.revert.clear(session.id)
        expect((yield* f.sessions.get(session.id)).revert).toBeUndefined()
        yield* gone(f, removed.id)
        expect(yield* withdraw(f, removed, "withdraw while staged")).toEqual({ status: "absent" })
        expect((yield* f.sessions.inbox(session.id)).map((item) => item.id)).toEqual(
          [earlier, dropped, user, control, core].map((item) => item.id),
        )

        const live = yield* watch(f.bus)
        yield* f.sessions.revert.stage(request)
        yield* f.sessions.revert.commit(session.id)
        const done = yield* f.bus.publish(Done, {})
        const published = yield* bounded(Fiber.join(live))
        expect(published.map((event) => event.type)).toEqual([SessionEvent.RevertEvent.Committed.type, Done.type])
        expect(published.at(-1)).toEqual(done)
        expect(ContextLifecycle.fact(published[0]!)).toEqual({
          type: "revert",
          sessionID: session.id,
          boundary: boundary.durable.seq,
          deletedAssistantIDs: [],
          droppedSyntheticIDs: [dropped.id, core.id], // enqueue order, not lexical order; user/control are not synthetics
        })
        expect((yield* f.sessions.get(session.id)).revert).toBeUndefined()
        expect(yield* stored(f.db, messageID)).toBeUndefined()
        expect(yield* f.sessions.inbox(session.id)).toEqual([earlier])
        expect(yield* ownership(f.db, earlier.id)).toEqual(owns(earlier.id))
        yield* gone(f, dropped.id)
        expect(yield* withdraw(f, dropped, "drop on commit")).toEqual({ status: "absent" })
        expect((yield* cancelled(f.db, session.id)).map((row) => row.data)).toEqual([
          { sessionID: session.id, inboxID: removed.id },
        ])
      }),
    timeout,
  )

  it.live(
    "returns absent when a live session vanishes before the locked snapshot, but NotFound if it was already gone",
    () =>
      Effect.gen(function* () {
        const checked = yield* lookup()
        const attempts: Cancelled["data"][] = []
        const f = yield* fixture({
          controls: {
            afterLiveLookup: checked.afterLiveLookup,
            beforeCancel: (data) => Effect.sync(() => void attempts.push(data)),
          },
        })
        const session = yield* create(f)
        const receipt = yield* admit(f, session.id, "deleted before snapshot")
        const live = yield* watch(f.bus)
        const hold = yield* latch<void>()
        const holder = yield* SessionInbox.serialized(session.id, hold.enter(undefined)).pipe(
          Effect.forkScoped({ startImmediately: true }),
        )
        yield* Effect.gen(function* () {
          yield* hold.entered
          checked.probe.target = session.id
          const caller = yield* withdraw(f, receipt, "deleted before snapshot").pipe(
            Effect.forkScoped({ startImmediately: true }),
          )
          expect(yield* checked.read).toBe(session.id)
          yield* Effect.yieldNow
          expect(caller.pollUnsafe()).toBeUndefined()
          expect(yield* ownership(f.db, receipt.id)).toEqual(owns(receipt.id))

          yield* bounded(f.sessions.remove(session.id))
          expect(yield* sessionRow(f.db, session.id)).toBeUndefined()
          yield* gone(f, receipt.id)
          expect(caller.pollUnsafe()).toBeUndefined()
          yield* hold.release
          yield* bounded(Fiber.join(holder))
          expect(yield* bounded(Fiber.join(caller))).toEqual({ status: "absent" })
          expect(attempts).toEqual([])
          expect(yield* withdraw(f, receipt, "deleted before snapshot").pipe(Effect.flip)).toEqual(
            new Session.NotFoundError({ sessionID: session.id }),
          )
          yield* f.bus.publish(Done, {})
          expect((yield* bounded(Fiber.join(live))).map((event) => event.type)).toEqual([
            SessionEvent.Deleted.type,
            Done.type,
          ])
        }).pipe(Effect.ensuring(hold.release))
      }),
    timeout,
  )

  it.live(
    "returns absent on the real cancellation projector conflict when native deletion wins after the snapshot",
    () =>
      Effect.gen(function* () {
        const hold = yield* latch<Cancelled["data"]>()
        const failures: unknown[] = []
        const f = yield* fixture({
          controls: {
            beforeCancel: hold.enter,
            failedCancel: (cause) => Effect.sync(() => void failures.push(Cause.squash(cause))),
          },
        })
        const session = yield* create(f)
        const receipt = yield* admit(f, session.id, "deleted after snapshot")
        const live = yield* watch(f.bus)
        const caller = yield* withdraw(f, receipt, "deleted after snapshot").pipe(
          Effect.forkScoped({ startImmediately: true }),
        )
        yield* Effect.gen(function* () {
          // The qualifying snapshot has already caused a cancellation attempt. Pause BEFORE the Bus aggregate lock.
          expect(yield* hold.entered).toEqual({ sessionID: session.id, inboxID: receipt.id })
          expect(yield* ownership(f.db, receipt.id)).toEqual(owns(receipt.id))
          yield* bounded(f.sessions.remove(session.id))
          expect(yield* sessionRow(f.db, session.id)).toBeUndefined()
          yield* gone(f, receipt.id)
          expect(caller.pollUnsafe()).toBeUndefined()

          yield* hold.release
          expect(yield* bounded(Fiber.join(caller))).toEqual({ status: "absent" })
          expect(failures).toHaveLength(1)
          expect(failures[0]).toBeInstanceOf(SessionInbox.LifecycleConflict)
          expect(failures[0]).toMatchObject({ id: receipt.id })
          expect(yield* cancelled(f.db, session.id)).toEqual([])
          yield* f.bus.publish(Done, {})
          expect((yield* bounded(Fiber.join(live))).map((event) => event.type)).toEqual([
            SessionEvent.Deleted.type,
            Done.type,
          ])
        }).pipe(Effect.ensuring(hold.release))
      }),
    timeout,
  )

  it.live(
    "CP124 a delete after the first pending select cannot turn an owned receipt into not-owner",
    () =>
      Effect.gen(function* () {
        const attempts: Cancelled["data"][] = []
        const f = yield* fixture({ controls: { beforeCancel: (data) => Effect.sync(() => void attempts.push(data)) } })
        const session = yield* create(f)
        const receipt = yield* admit(f, session.id, "atomic snapshot")
        expect(yield* ownership(f.db, receipt.id)).toEqual(owns(receipt.id))
        const hold = yield* latch<void>()
        let reads = 0
        const spy = observeInboxSelect(f.db, () => (++reads === 1 ? hold.enter(undefined) : Effect.void))
        yield* Effect.gen(function* () {
          const caller = yield* withdraw(f, receipt, "atomic snapshot").pipe(
            Effect.forkScoped({ startImmediately: true }),
          )
          yield* hold.entered
          expect(reads).toBe(1)
          yield* bounded(f.sessions.remove(session.id))
          expect(yield* sessionRow(f.db, session.id)).toBeUndefined()
          expect(yield* ownership(f.db, receipt.id)).toBeUndefined()
          yield* hold.release
          expect(yield* bounded(Fiber.join(caller))).toEqual({ status: "absent" })
          expect(attempts).toEqual([{ sessionID: session.id, inboxID: receipt.id }])
          expect(yield* cancelled(f.db, session.id)).toEqual([])
        }).pipe(Effect.ensuring(hold.release.pipe(Effect.andThen(Effect.sync(() => spy.mockRestore())))))
      }),
    timeout,
  )

  it.live(
    "keeps the committed withdrawal result when native deletion completes before its caller returns",
    () =>
      Effect.gen(function* () {
        const hold = yield* latch<Event.Payload>()
        const f = yield* fixture({ controls: { afterCancel: hold.enter } })
        const session = yield* create(f)
        const receipt = yield* admit(f, session.id, "cancellation commits first")
        const live = yield* watch(f.bus)
        const caller = yield* withdraw(f, receipt, "cancellation commits first").pipe(
          Effect.forkScoped({ startImmediately: true }),
        )
        yield* Effect.gen(function* () {
          // The real Bus has committed, notified, and released its aggregate lock; only the result is held here.
          const event = yield* hold.entered
          expect(event.data).toEqual({ sessionID: session.id, inboxID: receipt.id })
          expect((yield* cancelled(f.db, session.id)).map((row) => row.id)).toEqual([event.id])
          yield* gone(f, receipt.id)
          expect(yield* sessionRow(f.db, session.id)).toEqual({ id: session.id })
          yield* bounded(f.sessions.remove(session.id))
          expect(yield* sessionRow(f.db, session.id)).toBeUndefined()
          expect(caller.pollUnsafe()).toBeUndefined()
          yield* hold.release
          expect(yield* bounded(Fiber.join(caller))).toEqual({ status: "withdrawn" })

          // Session.remove prunes its durable log, so assert both genuine publications on the volatile stream.
          const done = yield* f.bus.publish(Done, {})
          expect(yield* bounded(Fiber.join(live))).toEqual([
            event,
            expect.objectContaining({ type: SessionEvent.Deleted.type, data: { sessionID: session.id } }),
            done,
          ])
        }).pipe(Effect.ensuring(hold.release))
      }),
    timeout,
  )
})

describe("withdrawing a pending notice after moving sessions", () => {
  for (const fallback of [false, true]) {
    it.live(
      `preserves waiting and stored receipts and routes cancellation after ${fallback ? "unavailable-source recovery" : "the runner handoff"}`,
      () =>
        Effect.gen(function* () {
          // Only fallback parks the first move control deliberately; its second move uses the real fallback/projectors.
          const f = yield* fixture({ run: !fallback })
          const source = yield* folder(f.root, "source", Workspace.ID.create())
          const destination = yield* folder(f.root, "destination", Workspace.ID.create())
          const session = yield* f.sessions.create({ location: source, title: "Notice move fixture" })
          const delivered = yield* admit(f, session.id, "delivered before moving")
          yield* promoteWithPrompt(f, session.id, 1)
          const transcript = yield* stored(f.db, delivered.id)
          expect(transcript).toMatchObject({ id: delivered.id, type: "synthetic" })
          expect(yield* ownership(f.db, delivered.id)).toBeUndefined()
          const waiting = yield* admit(f, session.id, "still waiting at the move")
          const row = yield* pending(f.db, waiting.id)
          expect(row?.id).toBe(waiting.id)
          expect(yield* ownership(f.db, waiting.id)).toEqual(owns(waiting.id))

          const move = { sessionID: session.id, directory: destination.directory, workspaceID: destination.workspaceID }
          const old = fallback
            ? yield* Effect.gen(function* () {
                yield* f.sessions.move({ ...move, delivery: "queue" })
                expect((yield* f.sessions.get(session.id)).location).toEqual(source)
                const queue = yield* f.sessions.inbox(session.id)
                expect(queue).toEqual([waiting, expect.objectContaining({ type: "move", delivery: "queue" })])
                yield* Effect.promise(() => rm(source.directory, { recursive: true }))
                return queue[1]!.id
              })
            : undefined
          const seq = yield* Bus.latestSequence(f.db, session.id)
          const former = yield* watch(f.bus, source)
          const current = yield* watch(f.bus, destination)
          const sameDirectoryWrongWorkspace = yield* watch(f.bus, {
            directory: destination.directory,
            workspaceID: source.workspaceID,
          })
          const all = yield* watch(f.bus)

          yield* bounded(f.sessions.move(move))
          yield* bounded(f.execution.awaitIdle(session.id))
          expect((yield* f.sessions.get(session.id)).location).toEqual(destination)
          expect(yield* f.sessions.inbox(session.id)).toEqual([waiting])
          expect(yield* pending(f.db, waiting.id)).toEqual(row)
          expect(yield* stored(f.db, waiting.id)).toBeUndefined()
          expect(yield* ownership(f.db, waiting.id)).toEqual(owns(waiting.id))

          const tail = (yield* events(f.db, session.id)).filter((event) => event.seq > seq)
          const types = new Set(
            [SessionEvent.InboxDelivered, SessionEvent.InboxCancelled, SessionEvent.Moved].map(recordedType),
          )
          const handled = tail.filter((event) => types.has(event.type))
          const enqueue = tail.filter((event) => event.type === recordedType(SessionEvent.InboxEnqueued))
          expect(enqueue).toHaveLength(fallback ? 0 : 1)
          if (!fallback) expect(enqueue[0]?.data.item).toMatchObject({ type: "move", delivery: "steer" })
          const control = old ?? enqueue[0]?.data.inboxID
          expect(control).toBeDefined()
          expect(handled.map((event) => event.type)).toEqual([
            recordedType(fallback ? SessionEvent.InboxCancelled : SessionEvent.InboxDelivered),
            recordedType(SessionEvent.Moved),
          ])
          expect(handled[0]?.data).toEqual({ sessionID: session.id, inboxID: control })

          // Deliberately carry the *old* ambient Location. A global/event-routing fallback isn't an explicit envelope.
          const fromFormer = Effect.provideService(Location.Service, location(source))
          expect(yield* withdraw(f, delivered, "delivered before moving").pipe(fromFormer)).toEqual({
            status: "delivered",
          })
          expect(yield* stored(f.db, delivered.id)).toEqual(transcript)
          expect(yield* withdraw(f, waiting, "still waiting at the move").pipe(fromFormer)).toEqual({
            status: "withdrawn",
          })
          yield* gone(f, waiting.id)
          const done = yield* f.bus.publish(Done, {})
          const published = yield* bounded(Fiber.join(all))
          const moved = published.find((event) => event.type === SessionEvent.Moved.type)
          const cancellation = published.find(
            (event) => event.type === SessionEvent.InboxCancelled.type && event.data.inboxID === waiting.id,
          )
          if (!moved || !cancellation) throw new Error("Missing native move or withdrawal publication")
          expect(cancellation).toMatchObject({
            type: "session.inbox.cancelled",
            location: destination,
            durable: { aggregateID: session.id },
            data: { sessionID: session.id, inboxID: waiting.id },
          })
          const staleCancellation = fallback
            ? [
                expect.objectContaining({
                  type: SessionEvent.InboxCancelled.type,
                  data: { sessionID: session.id, inboxID: old },
                }),
              ]
            : []
          expect(published).toEqual([...staleCancellation, moved, cancellation, done])
          expect(yield* bounded(Fiber.join(former))).toEqual([...staleCancellation, moved, done])
          expect(yield* bounded(Fiber.join(current))).toEqual([moved, cancellation, done])
          expect(yield* bounded(Fiber.join(sameDirectoryWrongWorkspace))).toEqual([done])
          expect((yield* cancelled(f.db, session.id)).map((record) => record.data.inboxID)).toEqual(
            fallback ? [old, waiting.id] : [waiting.id],
          )
        }),
      timeout,
    )
  }
})
