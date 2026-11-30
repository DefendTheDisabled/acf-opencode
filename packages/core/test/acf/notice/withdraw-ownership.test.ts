import { expect } from "bun:test"
import path from "node:path"
import { sql } from "drizzle-orm"
import { Effect, Exit, Layer } from "effect"
import { ContextInventory } from "@opencode/core/acf/context/inventory"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Session } from "@opencode/core/session"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionNotice } from "@opencode/core/session/notice"
import { Event } from "@opencode/schema/event"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import type { SessionDomain } from "@opencode/plugin/effect/session"
import { fromPromise } from "@opencode/plugin/promise/adapter"
import type { SessionDomain as PromiseSessionDomain } from "@opencode/plugin/promise/session"
import { testEffect } from "../../lib/effect"
import { PluginTestLayer } from "../../plugin/fixture"
import { newWorld, probe } from "../../track-e-harness"

const it = testEffect(PluginTestLayer)
const itNative = testEffect(Layer.empty)
const input = (sessionID: Session.ID, key: string, text = `notice: ${key}`) => ({
  sessionID,
  text,
  metadata: { stored_notice: { producer: "shared-producer", key, kind: "context" } },
})
const target = (receipt: { sessionID: Session.ID; id: SessionMessage.ID }, key: string) => ({
  sessionID: receipt.sessionID,
  noticeID: receipt.id,
  key,
})
const method = (domain: SessionDomain) => {
  expect(typeof domain.withdrawNotice).toBe("function")
  return domain.withdrawNotice!
}

const table = (db: Database.Interface["db"]) =>
  db.get<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE name = '_acf_notice_writer'`)
const owner = Effect.fnUntraced(function* (db: Database.Interface["db"], id: SessionMessage.ID) {
  if (!(yield* table(db))) return undefined
  return yield* db.get<{ plugin_id: string; source: string }>(
    sql`SELECT plugin_id, source FROM _acf_notice_writer WHERE inbox_id = ${id}`,
  )
})

const fixture = Effect.fnUntraced(function* () {
  const plugins = yield* Plugin.Service
  const sessions = yield* Session.Service
  const location = yield* Location.Service
  const db = (yield* Database.Service).db
  const bus = yield* Bus.Service
  const session = yield* sessions.create({ location })
  const activate = Effect.fnUntraced(function* (id: string, source: Plugin.Source, revision = "1") {
    const ref: { domain?: SessionDomain } = {}
    yield* plugins.activate([
      { id, revision, source, effect: (ctx) => Effect.sync(() => void (ref.domain = ctx.session)) },
    ])
    expect(ref.domain).toBeDefined()
    return ref.domain!
  })
  const pathA = path.join(location.directory, "writer-a")
  const pathB = path.join(location.directory, "writer-b")
  const local = { type: "local" as const, path: pathA }
  const normalized = ContextInventory.source(local)
  if (normalized === undefined) throw new Error("Fixture has no normalized local path")
  const promote = () => SessionInbox.promoteNotices(db, bus, session.id)
  const cancellations: SessionMessage.ID[] = []
  yield* Effect.acquireRelease(
    bus.listen((event) =>
      Effect.sync(() => {
        if (event.type !== SessionEvent.InboxCancelled.type) return
        const cancelled = event as Event.Payload<typeof SessionEvent.InboxCancelled>
        if (cancelled.data.sessionID === session.id) cancellations.push(cancelled.data.inboxID)
      }),
    ),
    (unsubscribe) => unsubscribe,
  )
  return { activate, bus, cancellations, db, local, normalized, pathA, pathB, plugins, promote, session, sessions }
})

it.live(
  "CP124 retains the first writer across same-key retries, other IDs and paths; same source reload can withdraw",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture()
      const a = yield* f.activate("owner", f.local)
      const first = yield* a.synthetic(input(f.session.id, "first")).pipe(Effect.orDie)
      const own = yield* owner(f.db, first.id)
      expect(own).toEqual({ plugin_id: "owner", source: f.normalized })
      const b = yield* f.activate("peer", f.local)
      const retry = yield* b.synthetic(input(f.session.id, "first", "replacement")).pipe(Effect.orDie)
      expect(retry).toEqual(first)
      expect(yield* method(b)(target(retry, "first"))).toEqual({ status: "not-owner" })
      expect(yield* owner(f.db, first.id)).toEqual(own)
      const foreignPath = yield* f.activate("owner", { type: "local", path: f.pathB }, "2")
      expect(yield* method(foreignPath)(target(first, "first"))).toEqual({ status: "not-owner" })
      expect(yield* f.sessions.inbox(f.session.id)).toEqual([first])
      expect(f.cancellations).toEqual([])
      yield* f.promote()
      expect((yield* f.sessions.message({ sessionID: f.session.id, messageID: first.id }))?.id).toBe(first.id)
      expect(yield* owner(f.db, first.id)).toBeUndefined()
      expect(yield* method(foreignPath)(target(first, "first"))).toEqual({ status: "delivered" })

      const original = yield* f.activate("owner", f.local, "3")
      const waiting = yield* original.synthetic(input(f.session.id, "reload")).pipe(Effect.orDie)
      const reloaded = yield* f.activate("owner", { type: "package", target: f.pathA }, "4")
      expect(yield* method(reloaded)(target(waiting, "reload"))).toEqual({ status: "withdrawn" })
      expect(f.cancellations).toEqual([waiting.id])
      expect(yield* owner(f.db, waiting.id)).toBeUndefined()
    }),
)

it.live("CP124 distinguishes direct registry versions/tags from a package alias with the same inventory label", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    const version = { type: "package" as const, target: "fixture-writer@1.2.0" }
    const alias = { type: "package" as const, target: "fixture-writer@npm:fixture-other" }
    expect(ContextInventory.source(version)).toBe("fixture-writer")
    expect(ContextInventory.source(alias)).toBe(ContextInventory.source(version))
    const a = yield* f.activate("owner", version)
    const first = yield* a.synthetic(input(f.session.id, "direct")).pipe(Effect.orDie)
    expect(yield* owner(f.db, first.id)).toEqual({ plugin_id: "owner", source: "fixture-writer" })
    const b = yield* f.activate("owner", alias, "2")
    expect(yield* method(b)(target(first, "direct"))).toEqual({ status: "not-owner" })
    const other = yield* b.synthetic(input(f.session.id, "alias")).pipe(Effect.orDie)
    expect(yield* owner(f.db, other.id)).toBeUndefined()
    expect(yield* method(b)(target(other, "alias"))).toEqual({ status: "not-owner" })
    expect(f.cancellations).toEqual([])
    const c = yield* f.activate("owner", { type: "package", target: "fixture-writer@beta" }, "3")
    expect(yield* method(c)(target(first, "direct"))).toEqual({ status: "withdrawn" })
    yield* f.promote()
    expect(yield* method(c)(target(other, "alias"))).toEqual({ status: "delivered" })
    expect(f.cancellations).toEqual([first.id])
  }),
)

it.live("CP124 an SDK-tagged activation and Core base callers admit but do not own waiting notices", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    const base = yield* PluginHost.make(f.plugins, "test")
    expect(typeof base.session.withdrawNotice).toBe("undefined")
    const sent = input(f.session.id, "core")
    const injected = { ...sent, writer: { pluginID: "physical", source: f.pathA } }
    // A JavaScript caller can pass extra request fields and an extra positional argument.
    const invoke: (entry: typeof injected, extra: typeof injected.writer) => ReturnType<SessionDomain["synthetic"]> =
      base.session.synthetic
    const core = yield* invoke(injected, injected.writer)
    expect(yield* table(f.db)).toBeUndefined()
    const sdk = yield* f.activate("sdk-fixture", { type: "sdk" })
    const sdkNotice = yield* sdk.synthetic(input(f.session.id, "sdk")).pipe(Effect.orDie)
    expect(yield* table(f.db)).toBeUndefined()
    expect(yield* f.sessions.inbox(f.session.id)).toEqual([core, sdkNotice])
    expect(yield* method(sdk)(target(sdkNotice, "sdk"))).toEqual({ status: "not-owner" })
    const a = yield* f.activate("physical", f.local)
    expect(yield* method(a)(target(core, "core"))).toEqual({ status: "not-owner" })
    expect(yield* owner(f.db, core.id)).toBeUndefined()
    expect(yield* owner(f.db, sdkNotice.id)).toBeUndefined()
    expect(f.cancellations).toEqual([])
    yield* f.promote()
    expect(yield* method(a)(target(core, "core"))).toEqual({ status: "delivered" })
    expect(yield* method(a)(target(sdkNotice, "sdk"))).toEqual({ status: "delivered" })
  }),
)

it.live("CP124 rejects a wrong key, cross-session receipt, or plain synthetic without publishing cancellation", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    const a = yield* f.activate("owner", f.local)
    const app = method(a)
    const first = yield* a.synthetic(input(f.session.id, "intact")).pipe(Effect.orDie)
    const plain = yield* a.synthetic({ sessionID: f.session.id, text: "plain", resume: false }).pipe(Effect.orDie)
    const another = yield* f.sessions.create({ location: f.session.location })
    expect(yield* app(target(first, "wrong"))).toEqual({ status: "absent" })
    expect(yield* app({ ...target(first, "intact"), sessionID: another.id })).toEqual({ status: "absent" })
    expect(yield* app(target(plain, "intact"))).toEqual({ status: "absent" })
    expect(yield* owner(f.db, plain.id)).toBeUndefined()
    const invalid = yield* app(target(first, "")).pipe(Effect.exit)
    expect(Exit.isFailure(invalid)).toBe(true)
    const missing = yield* app({ ...target(first, "intact"), sessionID: Session.ID.make("ses_missing") }).pipe(
      Effect.flip,
    )
    expect(missing).toHaveProperty("_tag", "Session.NotFoundError")
    expect(yield* f.sessions.inbox(f.session.id)).toEqual([first, plain])
    expect(f.cancellations).toEqual([])
    expect(yield* app(target(first, "intact"))).toEqual({ status: "withdrawn" })
  }),
)

itNative.live("CP124 a native passive subagent result remains waiting and unowned", () =>
  probe("withdraw-unowned-native", (trace) =>
    Effect.gen(function* () {
      const w = yield* newWorld({ trace, steps: {} })
      const child = yield* w.rt.sessions.create({ parentID: w.root.id, title: "child" })
      const recovery = {
        kind: "subagent" as const,
        parentSessionID: w.root.id,
        childSessionID: child.id,
        agent: "reviewer",
        description: "native producer",
      }
      yield* w.rt.jobs.start({
        id: child.id,
        type: "subagent",
        recovery,
        background: true,
        run: Effect.succeed("completed child"),
      })
      yield* w.rt.jobs.wait({ id: child.id })
      const info = yield* w.rt.jobs.background(child.id)
      if (!info) return yield* Effect.die(new Error("Expected settled background job"))
      yield* w.rt.jobs.mark({ id: child.id, generation: info.generation }, { evidence: true })
      yield* w.rt.subagents.deliver({ ...info, recovery })
      const pending = (yield* w.rt.sessions.inbox(w.root.id)).find((item) => item.id === info.notificationID)
      if (pending?.type !== "synthetic") return yield* Effect.die(new Error("Expected a real pending subagent notice"))
      const marker = SessionNotice.marker(pending.payload.metadata)
      expect(marker).toEqual({ producer: "subagent", key: pending.id, kind: "event" })
      expect(yield* w.rt.sessions.message({ sessionID: w.root.id, messageID: pending.id })).toBeUndefined()
      expect(yield* table(w.rt.database.db)).toBeUndefined()
      const writer = { pluginID: "subagent", source: "fixture-writer" }
      expect(yield* w.rt.sessions.withdrawNotice(target(pending, pending.id), writer)).toEqual({ status: "not-owner" })
      expect(yield* w.rt.sessions.inbox(w.root.id)).toEqual([pending])
      yield* SessionInbox.promoteNotices(w.rt.database.db, w.rt.bus, w.root.id)
      expect(yield* w.rt.sessions.withdrawNotice(target(pending, pending.id), writer)).toEqual({ status: "delivered" })
      expect(yield* owner(w.rt.database.db, pending.id)).toBeUndefined()
    }),
  ),
)

it.live("CP124 uses the Promise plugin's real synthetic receipt and rejects an empty key before withdrawal", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    const api: { session?: PromiseSessionDomain } = {}
    yield* f.plugins.activate([
      {
        ...fromPromise({
          id: "promise-notice",
          setup: (ctx) => void (api.session = ctx.session),
        }),
        revision: "1",
        source: f.local,
      },
    ])
    const session = api.session!
    expect(typeof session.withdrawNotice).toBe("function")
    const receipt = yield* Effect.promise(() => session.synthetic(input(f.session.id, "promise")))
    expect(receipt).toMatchObject({
      type: "synthetic",
      delivery: "steer",
      sessionID: f.session.id,
      time: { created: expect.any(Number) },
      payload: { text: "notice: promise", metadata: input(f.session.id, "promise").metadata },
    })
    expect(yield* owner(f.db, SessionMessage.ID.make(receipt.id))).toEqual({
      plugin_id: "promise-notice",
      source: f.normalized,
    })
    const rejected = yield* Effect.promise(() =>
      session.withdrawNotice!({ sessionID: f.session.id, noticeID: receipt.id, key: "" }).then(
        () => false,
        () => true,
      ),
    )
    expect(rejected).toBe(true)
    expect(f.cancellations).toEqual([])
    expect(
      yield* Effect.promise(() =>
        session.withdrawNotice!({ sessionID: f.session.id, noticeID: receipt.id, key: "promise" }),
      ),
    ).toEqual({ status: "withdrawn" })
    expect(f.cancellations).toEqual([SessionMessage.ID.make(receipt.id)])
  }),
)

it.live("CP124 rolls back a new owned admission and its durable sequence when the writer insert fails", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    const a = yield* f.activate("owner", f.local)
    const witness = yield* a.synthetic(input(f.session.id, "owned")).pipe(Effect.orDie)
    expect(yield* owner(f.db, witness.id)).toEqual({ plugin_id: "owner", source: f.normalized })
    const failID = SessionMessage.ID.make("msg_writer_insert_fault")
    const frontier = () =>
      f.db.get<{ seq: number }>(sql`SELECT seq FROM event_sequence WHERE aggregate_id = ${f.session.id}`)
    const enqueues: string[] = []
    yield* Effect.acquireRelease(
      f.bus.listen((event) =>
        Effect.sync(() => {
          if (event.type === SessionEvent.InboxEnqueued.type)
            enqueues.push((event as Event.Payload<typeof SessionEvent.InboxEnqueued>).data.inboxID)
        }),
      ),
      (unsubscribe) => unsubscribe,
    )
    yield* f.db.run(sql`CREATE TRIGGER fail_notice_writer BEFORE INSERT ON _acf_notice_writer
      WHEN NEW.inbox_id = 'msg_writer_insert_fault' BEGIN SELECT RAISE(ABORT, 'writer insert fixture'); END`)
    const before = yield* frontier()
    const failed = yield* a.synthetic({ ...input(f.session.id, "fault"), id: failID }).pipe(Effect.exit)
    expect(Exit.isFailure(failed)).toBe(true)
    expect(yield* frontier()).toEqual(before)
    expect(yield* f.sessions.inbox(f.session.id)).toEqual([witness])
    expect(yield* owner(f.db, failID)).toBeUndefined()
    expect(enqueues).toEqual([])
    yield* f.db.run("DROP TRIGGER fail_notice_writer")
    expect((yield* a.synthetic({ ...input(f.session.id, "fault"), id: failID }).pipe(Effect.orDie)).id).toBe(failID)
    expect(yield* owner(f.db, failID)).toEqual(yield* owner(f.db, witness.id))
    expect((yield* frontier())?.seq).toBeGreaterThan(before?.seq ?? 0)
    expect(enqueues).toEqual([failID])
  }),
)
