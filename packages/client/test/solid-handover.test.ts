import { expect } from "bun:test"
import { Effect, Schema, Stream } from "effect"
import { createRoot } from "solid-js"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { AcfContextFigure } from "@opencode/schema/acf-context-figure"
import { Session } from "@opencode/schema/session"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { EventFeed } from "../../server/src/event-feed"
import { ContextHandover } from "../../core/src/acf/context/handover"
import { ContextIdentity } from "../../core/src/acf/context/identity"
import { SessionHistory } from "../../core/src/session/history"
import { ContextFixture } from "../../core/test/acf/context/fixture"
import { convert } from "../../core/test/acf/context/a1"
import { testEffect } from "../../core/test/lib/effect"
import { createData, type CreateDataInput } from "../src/solid"
import { OpenCode, type OpenCodeEvent } from "../src/promise"

const it = testEffect(ContextFixture.layer)
const until = async (check: () => boolean) => {
  for (const _ of Array.from({ length: 200 })) {
    if (check()) return true
    await Bun.sleep(5)
  }
  return false
}

const setup = Effect.fn(function* (
  delay?: {
    readonly started: () => void
    readonly resume: Promise<void>
    readonly paged?: boolean
    readonly older?: { readonly started: () => void; readonly resume: Promise<void> }
  },
  pending?: {
    readonly started: () => void
    readonly resume: Promise<void>
    readonly figure: AcfContextFigure.Value
  },
) {
  const f = yield* ContextFixture.seed()
  const listeners = new Set<Parameters<CreateDataInput["event"]["listen"]>[0]>()
  const frames: OpenCodeEvent[] = []
  const signals: Array<typeof SessionEvent.ContextHandedOver.Type> = []
  yield* f.bus.listen((event) =>
    Effect.sync(() => {
      if (event.type === SessionEvent.ContextHandedOver.type)
        signals.push(event as typeof SessionEvent.ContextHandedOver.Type)
    }),
  )
  // Exercise the actual public filter and SSE encoder, not a test-created invalidation event.
  const feed = yield* EventFeed.make(f.bus.listen)
  // v2.4.3: `subscribe` returns the subscription with its IDs; its frames are `events`.
  const stream = (yield* feed.subscribe()).events
  yield* Stream.runForEach(stream, (frame) =>
    Effect.sync(() => {
      const event = JSON.parse(frame.slice("data: ".length).trim()) as OpenCodeEvent
      frames.push(event)
      listeners.forEach((listener) => listener({ name: event.type, details: event }))
    }),
  ).pipe(Effect.forkChild)
  const reads = { messages: 0, sessions: 0 }
  const fetcher = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    const pathname = url.pathname
    if (pathname === `/api/session/${f.id}`) {
      const count = ++reads.sessions
      const info = await Effect.runPromise(f.raw.get(f.id))
      if (!info) throw new Error("Missing native session")
      if (count === 2 && pending) {
        // A valid session-info snapshot captured before handover can still carry the owner meter.
        const snapshot = { ...Schema.encodeSync(Session.Info)(info), acfContextFigure: pending.figure }
        pending.started()
        await pending.resume
        return Response.json({ data: snapshot })
      }
      return Response.json({ data: Schema.encodeSync(Session.Info)(info) })
    }
    if (pathname === `/api/session/${f.id}/message`) {
      const count = ++reads.messages
      const rows = await Effect.runPromise(f.raw.messagesWithRefs({ sessionID: f.id, order: "desc" }))
      const encode = Schema.encodeSync(SessionMessage.MediaInfo)
      // An old cursor stays before the original tail, even while a fresh newest-page read is in flight.
      if (delay?.paged && url.searchParams.has("cursor")) {
        delay.older?.started()
        if (delay.older) await delay.older.resume
        return Response.json({
          data: rows.filter((row) => row.id === SessionMessage.ID.fromEvent(f.first.id)).map((row) => encode(row)),
          cursor: {},
        })
      }
      if (count === 2 && delay) {
        delay.started()
        await delay.resume
      }
      return Response.json({
        data: (delay?.paged ? rows.slice(0, 1) : rows).map((row) => encode(row)),
        cursor: delay?.paged ? { next: "older" } : {},
      })
    }
    throw new Error(`Unexpected request: ${request.url}`)
  }
  const api = OpenCode.make({
    baseUrl: "http://127.0.0.1",
    fetch: Object.assign(fetcher, { preconnect: () => {} }),
  })
  const app = createRoot((dispose) => ({
    dispose,
    data: createData({
      api: () => api,
      directory: "C:/cp097",
      event: {
        on: () => () => {},
        listen(handler) {
          listeners.add(handler)
          return () => listeners.delete(handler)
        },
      },
    }),
  }))
  yield* Effect.addFinalizer(() => Effect.sync(app.dispose))
  // The only test-issued transcript synchronization is this initial, pre-handover open.
  yield* Effect.promise(() => app.data.session.message.sync(f.id))
  expect(reads.messages).toBe(1)
  return { ...f, app, reads, frames, signals }
})
type Host = Effect.Success<ReturnType<typeof setup>>
const figure: AcfContextFigure.Value = { figure: 400, limit: 1000, status: "active" }
const observe = Effect.fn(function* (f: Host) {
  yield* f.bus.publish(AcfContextFigure.Updated, { sessionID: f.id, ...figure })
  expect(yield* Effect.promise(() => until(() => f.app.data.session.get(f.id)?.acfContextFigure?.figure === 400))).toBe(
    true,
  )
})

const handover = Effect.fn(function* (f: Host, check = Effect.succeed(true)) {
  const before = yield* SessionHistory.loadPresentedEntries(f.db, f.id, "local")
  return yield* ContextHandover.handover(f.id, {
    owner: "icm",
    revision: before.presentation?.revision ?? 0,
    newestSeq: before.presentation?.watermark ?? f.second.durable.seq,
    check,
  })
})

it.live(
  "an open shared-client transcript receives the real handover unit through the public feed without reopening",
  () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const originals = f.app.data.session.message.list(f.id).map((row) => row.id)
      yield* f.bus.publish(AcfContextEvent.Enrolled, { sessionID: f.id, owner: "icm", api: 1, template: null })
      expect(yield* handover(f)).toBe("handed-over")
      const boundary = (yield* f.store.session(f.id))!.handoverID!
      expect(f.signals).toHaveLength(1)
      expect(f.signals[0]!.data).toEqual({ sessionID: f.id })
      expect("durable" in f.signals[0]!).toBe(false)
      expect(
        yield* Effect.promise(() => until(() => f.app.data.session.message.get(f.id, boundary) !== undefined)),
      ).toBe(true)
      const rows = f.app.data.session.message.list(f.id)
      expect(rows.map((row) => row.id)).toEqual(
        (yield* f.raw.messagesWithRefs({ sessionID: f.id, order: "asc" })).map((row) => row.id),
      )
      expect(rows.find((row) => row.id === boundary)).toMatchObject({
        type: "compaction",
        status: "completed",
        metadata: { acf: { handover: { owner: "icm" } } },
      })
      expect(
        rows.flatMap((row) =>
          typeof row.metadata?.acf === "object" && row.metadata.acf !== null
            ? [(row.metadata.acf as { copyOf?: string }).copyOf].filter(Boolean)
            : [],
        ),
      ).toEqual(originals)
      expect(f.reads.messages).toBe(2)
      expect(f.frames.map((event) => event.type)).toEqual([SessionEvent.ContextHandedOver.type])
      // Normal live work follows on the same cached transcript; it neither loses nor duplicates the unit.
      const next = SessionMessage.ID.make("msg_after_handover")
      yield* f.bus.publish(SessionEvent.Step.Started, {
        sessionID: f.id,
        assistantMessageID: next,
        agent: ContextFixture.agent,
        model: ContextFixture.model,
        started: 100,
      })
      expect(yield* Effect.promise(() => until(() => f.app.data.session.message.get(f.id, next) !== undefined))).toBe(
        true,
      )
      expect(f.app.data.session.message.list(f.id).filter((row) => row.id === boundary)).toHaveLength(1)
      expect(f.reads.messages).toBe(2)
    }),
)

it.live("a withdrawn handover publishes no public signal and does not reread an open transcript", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* f.bus.publish(AcfContextEvent.Enrolled, { sessionID: f.id, owner: "icm", api: 1, template: null })
    yield* observe(f)
    expect(yield* handover(f, Effect.succeed(false))).toBe("stale")
    expect(f.signals).toHaveLength(0)
    expect((yield* f.store.session(f.id))!.handoverID).toBeUndefined()
    expect(f.reads.messages).toBe(1)
    expect(f.app.data.session.get(f.id)?.acfContextFigure).toEqual(figure)
  }),
)

it.live("a handover reread cannot erase a native step that arrives while its response is in flight", () =>
  Effect.gen(function* () {
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    yield* Effect.addFinalizer(() => Effect.sync(() => resume.resolve()))
    const f = yield* setup({ started: () => started.resolve(), resume: resume.promise })
    yield* f.bus.publish(AcfContextEvent.Enrolled, { sessionID: f.id, owner: "icm", api: 1, template: null })
    expect(yield* handover(f)).toBe("handed-over")
    const boundary = (yield* f.store.session(f.id))!.handoverID!
    // The HTTP snapshot contains the unit, but not the assistant that will arrive through the live feed.
    yield* Effect.promise(() => started.promise)
    const next = SessionMessage.ID.make("msg_racing_handover")
    yield* f.bus.publish(SessionEvent.Step.Started, {
      sessionID: f.id,
      assistantMessageID: next,
      agent: ContextFixture.agent,
      model: ContextFixture.model,
      started: 100,
    })
    expect(yield* Effect.promise(() => until(() => f.app.data.session.message.get(f.id, next) !== undefined))).toBe(
      true,
    )
    resume.resolve()
    expect(yield* Effect.promise(() => until(() => f.app.data.session.message.get(f.id, boundary) !== undefined))).toBe(
      true,
    )
    expect(f.app.data.session.message.get(f.id, next)).toBeDefined()
    expect(f.app.data.session.message.list(f.id).map((row) => row.id)).toEqual(
      (yield* f.raw.messagesWithRefs({ sessionID: f.id, order: "asc" })).map((row) => row.id),
    )
    expect(f.reads.messages).toBe(2)
  }),
)

it.live("no owner changes neither the native send bytes nor the public feed or open transcript", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const before = yield* SessionHistory.loadPresentedEntries(f.db, f.id, "local")
    const wire = (rows: typeof before.entries) =>
      JSON.stringify(
        convert({
          rows,
          labels: [],
          items: ContextIdentity.items(rows.map((row) => row.message)),
          model: ContextFixture.model,
        }).messages,
      )
    const bytes = wire(before.entries)
    expect(before.presentation).toBeUndefined()
    expect(yield* handover(f)).toBe("stale")
    const after = yield* SessionHistory.loadPresentedEntries(f.db, f.id, "local")
    expect(wire(after.entries)).toBe(bytes)
    expect(f.signals).toHaveLength(0)
    expect(f.reads.messages).toBe(1)
    expect(after.presentation).toBeUndefined()
  }),
)

it.live("a handover reread does not mistake history backfilled before its old tail for a new live row", () =>
  Effect.gen(function* () {
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    yield* Effect.addFinalizer(() => Effect.sync(() => resume.resolve()))
    const f = yield* setup({ started: () => started.resolve(), resume: resume.promise, paged: true })
    expect(f.app.data.session.message.list(f.id).map((row) => row.id)).toEqual([
      SessionMessage.ID.fromEvent(f.second.id),
    ])
    yield* f.bus.publish(AcfContextEvent.Enrolled, { sessionID: f.id, owner: "icm", api: 1, template: null })
    expect(yield* handover(f)).toBe("handed-over")
    yield* Effect.promise(() => started.promise)
    yield* Effect.promise(() => f.app.data.session.message.loadMore(f.id))
    expect(f.app.data.session.message.list(f.id).map((row) => row.id)).toEqual([
      SessionMessage.ID.fromEvent(f.first.id),
      SessionMessage.ID.fromEvent(f.second.id),
    ])
    const newest = (yield* f.raw.messagesWithRefs({ sessionID: f.id, order: "desc", limit: 1 }))[0]!
    resume.resolve()
    expect(
      yield* Effect.promise(() => until(() => f.app.data.session.message.get(f.id, newest.id) !== undefined)),
    ).toBe(true)
    expect(f.app.data.session.message.list(f.id).map((row) => row.id)).toEqual([newest.id])
    expect(f.reads.messages).toBe(3)
  }),
)

// ACF: the cursor string alone does not distinguish a page for the old window from the replacement window.
it.live("a late page for the old window cannot publish after the handover, even with the same cursor", () =>
  Effect.gen(function* () {
    const reread = Promise.withResolvers<void>()
    const replace = Promise.withResolvers<void>()
    const oldPage = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        replace.resolve()
        release.resolve()
      }),
    )
    const f = yield* setup({
      started: reread.resolve,
      resume: replace.promise,
      paged: true,
      older: { started: oldPage.resolve, resume: release.promise },
    })
    yield* f.bus.publish(AcfContextEvent.Enrolled, { sessionID: f.id, owner: "icm", api: 1, template: null })
    expect(yield* handover(f)).toBe("handed-over")
    yield* Effect.promise(() => reread.promise)
    let publications = 0
    const load = f.app.data.session.message.loadMore(f.id, { beforePublish: () => publications++ })
    yield* Effect.promise(() => oldPage.promise)
    const newest = (yield* f.raw.messagesWithRefs({ sessionID: f.id, order: "desc", limit: 1 }))[0]!
    replace.resolve()
    expect(yield* Effect.promise(() => until(() => !!f.app.data.session.message.get(f.id, newest.id)))).toBe(true)
    release.resolve()
    yield* Effect.promise(() => load)
    expect(f.app.data.session.message.list(f.id).map((row) => row.id)).toEqual([newest.id])
    expect(publications).toBe(0)
    expect(f.reads.messages).toBe(3)
  }),
)

it.live("handover retires an open client's owner figure without another session-info read", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* f.bus.publish(AcfContextEvent.Enrolled, { sessionID: f.id, owner: "icm", api: 1, template: null })
    yield* observe(f)
    expect(yield* handover(f)).toBe("handed-over")
    const boundary = (yield* f.store.session(f.id))!.handoverID!
    expect(yield* Effect.promise(() => until(() => f.app.data.session.message.get(f.id, boundary) !== undefined))).toBe(
      true,
    )
    expect(f.app.data.session.get(f.id)?.acfContextFigure).toBeUndefined()
    expect(f.reads.sessions).toBe(1)
    expect(f.reads.messages).toBe(2)
    // The unit remains historical after a real same-owner return; it must not suppress a new valid figure.
    yield* f.bus.publish(AcfContextEvent.Enrolled, { sessionID: f.id, owner: "icm", api: 1, template: null })
    expect((yield* f.store.session(f.id))!.handoverID).toBeUndefined()
    yield* observe(f)
    expect(f.app.data.session.get(f.id)?.acfContextFigure).toEqual(figure)
  }),
)

it.live("a pre-handover session-info response cannot restore the retired owner figure", () =>
  Effect.gen(function* () {
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    yield* Effect.addFinalizer(() => Effect.sync(() => resume.resolve()))
    const f = yield* setup(undefined, { started: () => started.resolve(), resume: resume.promise, figure })
    yield* f.bus.publish(AcfContextEvent.Enrolled, { sessionID: f.id, owner: "icm", api: 1, template: null })
    yield* observe(f)
    f.app.data.session.invalidate(f.id)
    const read = f.app.data.session.sync(f.id)
    yield* Effect.promise(() => started.promise)
    expect(yield* handover(f)).toBe("handed-over")
    expect(yield* Effect.promise(() => until(() => f.app.data.session.get(f.id)?.acfContextFigure === undefined))).toBe(
      true,
    )
    resume.resolve()
    yield* Effect.promise(() => read)
    const boundary = (yield* f.store.session(f.id))!.handoverID!
    expect(yield* Effect.promise(() => until(() => f.app.data.session.message.get(f.id, boundary) !== undefined))).toBe(
      true,
    )
    expect(f.app.data.session.get(f.id)?.acfContextFigure).toBeUndefined()
    expect(f.reads.sessions).toBe(2)
    expect(f.reads.messages).toBe(2)
  }),
)
