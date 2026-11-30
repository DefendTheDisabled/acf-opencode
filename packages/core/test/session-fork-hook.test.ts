// CP-ocp-074 Part B, S11: the awaited fork hook and its copied-row map.
// Author: Assistant-Sonnet 2026-10-25. Authored against the S11 work in progress; not typechecked or run.
// Integrated as packages/core/test/session-fork-hook.test.ts; parent builder owns execution and verification.
//
// Real: Session.fork, the database and projectors, Bus.publish's commit callback, PluginHooks registration order and
// dispatch, Instance.provide over a LocationServiceMap, and fiber interruption.
// Stand-in: each Location's Plugin service. Its awaitActivation registers the test's callbacks the first time it runs
// (what plugins do while a Location activates) and can be held at a gate, so "fork waited for activation" is observable.
// The LayerMap keeps no idle entries: a fork boots the parent's graph to read the native media setting, then the
// child's graph for activation and hooks. probe.builds counts both; registration and callbacks still happen once.
// Tests in one file run serially, so a single module-level probe, replaced by begin(), is enough.

import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Logger, Scope } from "effect"
import type { SessionFork } from "@opencode/plugin/effect/session"
import { Document, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { Money } from "@opencode/schema/money"
import { Shell } from "@opencode/schema/shell"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Flag } from "@opencode/core/flag"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { EventTable } from "@opencode/core/event/sql"
import { FileSystem } from "@opencode/core/filesystem"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import type { LocationServices } from "@opencode/core/location-services"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { ForkNoticePlugin } from "@opencode/core/plugin/fork-notice"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionBlob } from "@opencode/core/session/blob"
import { SessionProjector } from "@opencode/core/session/projector"
import {
  BlobRefTable,
  BlobTable,
  SessionMessageTable,
  SessionPartTable,
  SessionTable,
} from "@opencode/core/session/sql"
import { SessionStored } from "@opencode/core/session/stored"
import { SessionStore } from "@opencode/core/session/store"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"
import { globalProjectNode } from "./lib/project"

type Pair = readonly [SessionMessage.ID, SessionMessage.ID]
type LocationLayer = Layer.Layer<LocationServices, FileSystem.DirectoryNotFoundError>

/** One run of a fork callback: what it was given, where it ran, and what the child held at that moment. */
interface Call {
  readonly name: string
  readonly directory: string
  readonly parentID: Session.ID
  readonly sessionID: Session.ID
  /** A copy of the receipt taken when the callback ran. */
  readonly rows: ReadonlyArray<Pair>
  /** The array the host handed over, kept to prove later changes to the parent cannot reach it. */
  readonly live: ReadonlyArray<Pair>
  /** The child's stored messages while the callback ran. */
  readonly transcript: ReadonlyArray<SessionMessage.ID>
}

interface Gate {
  readonly entered: Deferred.Deferred<void>
  readonly release: Deferred.Deferred<void>
}

interface Probe {
  /** Directories of the Location graphs booted, in order. */
  builds: string[]
  /** Directories where the plugin stand-in registered its callbacks (a graph's first activation). */
  registrations: string[]
  /** Directories whose activation completed. */
  activations: string[]
  calls: Call[]
  /** Coarse ordering evidence: activations, callbacks and the fork's return. */
  trail: string[]
  /** Directories whose Location graph fails to boot. */
  unroutable: Set<string>
  /** Directories whose activation dies. */
  unactivatable: Set<string>
  /** Each Location supplies its own config, shadowing the caller's media setting in either direction. */
  media: Set<string>
  /** What the Location's plugins register when it activates. */
  plugin: (ref: Location.Ref, hooks: PluginHooks.Interface) => Effect.Effect<void, never, Scope.Scope>
  /** Holds every activation until released. */
  gate: Gate | undefined
}

const fresh = (): Probe => ({
  builds: [],
  registrations: [],
  activations: [],
  calls: [],
  trail: [],
  unroutable: new Set<string>(),
  unactivatable: new Set<string>(),
  media: new Set<string>(),
  plugin: () => Effect.void,
  gate: undefined,
})
let probe = fresh()
const begin = () => (probe = fresh())

/** The Location's plugin service: registers the test's callbacks on first activation, optionally behind a gate. */
const activation = (ref: Location.Ref) =>
  makeLocationNode({
    service: Plugin.Service,
    layer: Layer.effect(
      Plugin.Service,
      Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        const scope = yield* Scope.Scope
        const state = { registered: false }
        return Plugin.Service.of({
          activate: () => Effect.void,
          list: () => Effect.succeed([]),
          gui: () => Effect.succeed(undefined),
          close: () => Effect.void,
          hold: () => Effect.succeed(Effect.void),
          awaitActivation: Effect.gen(function* () {
            probe.trail.push(`activation:${ref.directory}`)
            const gate = probe.gate
            if (gate) {
              yield* Deferred.succeed(gate.entered, undefined)
              yield* Deferred.await(gate.release)
            }
            if (probe.unactivatable.has(ref.directory))
              return yield* Effect.die(new Error(`activation failed: ${ref.directory}`))
            if (!state.registered) {
              state.registered = true
              probe.registrations.push(ref.directory)
              yield* probe.plugin(ref, hooks).pipe(Scope.provide(scope))
            }
            probe.activations.push(ref.directory)
          }),
        })
      }),
    ),
    deps: [PluginHooks.node],
  })

/** Boots one Location graph on a fresh memo map, so Locations never share a PluginHooks. */
const boot = (ref: Location.Ref): LocationLayer =>
  Layer.fresh(
    Layer.suspend((): LocationLayer => {
      probe.builds.push(ref.directory)
      if (probe.unroutable.has(ref.directory))
        return Layer.effectDiscard(
          Effect.fail(
            new FileSystem.DirectoryNotFoundError({ directory: ref.directory, cause: new Error("test: unroutable") }),
          ),
        ) as unknown as LocationLayer
      return Layer.mergeAll(
        // Upstream v2.4.3 reads media_blob through the flag registry (SessionBlob.enabledFor), which needs Flag
        // as well as the Location's Config; Flag.testLayer provides both.
        Flag.testLayer([
          new Document({
            type: "document",
            info: new Info({
              experimental: new ConfigExperimental.Info({ media_blob: probe.media.has(ref.directory) }),
            }),
          }),
        ]),
        LayerNode.compile(LayerNode.group([PluginHooks.node, activation(ref)])),
      ) as unknown as LocationLayer
    }),
  )

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      Session.node,
      LocationServiceMap.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      Project.node.replace(globalProjectNode),
      LocationServiceMap.node.replace(
        Layer.effect(
          LocationServiceMap.Service,
          LocationServiceMap.make((ref: Location.Ref) => boot(ref)),
        ),
      ),
      SessionExecution.node.replace(SessionExecution.noopLayer),
    ],
  ),
)

const A = Location.Ref.make({ directory: AbsolutePath.make("/fork-hook/a") })
const B = Location.Ref.make({ directory: AbsolutePath.make("/fork-hook/b") })

/** Lets anything the host failed to await run, so a missing await shows up as a missing effect. */
const settle = Effect.gen(function* () {
  yield* Effect.yieldNow
  yield* Effect.yieldNow
  yield* Effect.yieldNow
})

const messagesOf = (session: Session.Interface, sessionID: Session.ID) =>
  session.messages({ sessionID, order: "asc" }).pipe(Effect.orDie)

const label = (message: SessionMessage.Info): string =>
  message.type === "synthetic"
    ? `synthetic:${message.text}`
    : message.type === "assistant"
      ? `assistant:${message.time.completed === undefined ? "running" : "done"}`
      : message.type === "shell"
        ? `shell:${message.status}`
        : message.type

/**
 * A parent whose history interleaves settled and unsettled rows, written as events so no Location is entered:
 * alpha, a finished assistant, a running assistant, a running shell, charlie. Fork copies only the settled three.
 */
const seed = (session: Session.Interface, sessionID: Session.ID) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const model = Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("provider") })
    const step = { agent: Agent.ID.make("build"), model, started: 0 }
    const finished = SessionMessage.ID.create()
    const running = SessionMessage.ID.create()
    yield* bus.publish(SessionEvent.Synthetic, { sessionID, text: "alpha" })
    yield* bus.publish(SessionEvent.Step.Started, { sessionID, assistantMessageID: finished, ...step })
    yield* bus.publish(SessionEvent.Step.Ended, {
      sessionID,
      assistantMessageID: finished,
      finish: "stop",
      cost: Money.USD.make(0.75),
      tokens: { input: 6, output: 3, reasoning: 1, cache: { read: 2, write: 1 } },
    })
    yield* bus.publish(SessionEvent.Step.Started, { sessionID, assistantMessageID: running, ...step })
    yield* bus.publish(SessionEvent.Shell.Started, {
      sessionID,
      shell: Shell.Info.make({
        id: Shell.ID.make(`sh_fork_hook_${sessionID}`),
        status: "running",
        command: "sleep 10",
        cwd: AbsolutePath.make("/fork-hook"),
        shell: "/bin/sh",
        file: "/tmp/sh_fork_hook.out",
        metadata: {},
        time: { started: 0 },
      }),
    })
    yield* bus.publish(SessionEvent.Synthetic, { sessionID, text: "charlie" })
    const rows = yield* messagesOf(session, sessionID)
    expect(rows.map(label)).toEqual([
      "synthetic:alpha",
      "assistant:done",
      "assistant:running",
      "shell:running",
      "synthetic:charlie",
    ])
    return { rows, settled: [rows[0], rows[1], rows[4]] }
  })

/** The receipt a correct fork hands over: each settled parent row with the child row copied from it, in order. */
const pairs = (parents: ReadonlyArray<SessionMessage.Info>, children: ReadonlyArray<SessionMessage.Info>): Pair[] =>
  parents.map((parent, index) => [parent.id, children[index].id] as const)

/** Records each run of a callback, yielding first so a dispatch the host did not await would lose the race. */
const recorder =
  (session: Session.Interface) =>
  (name: string, ref: Location.Ref) =>
  (event: SessionFork): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* settle
      const children = yield* messagesOf(session, event.sessionID)
      probe.trail.push(`callback:${name}`)
      probe.calls.push({
        name,
        directory: ref.directory,
        parentID: event.parentID,
        sessionID: event.sessionID,
        rows: event.rows.map((pair) => [pair[0], pair[1]] as const),
        live: event.rows,
        transcript: children.map((message) => message.id),
      })
    })

const forksOf = (parentID: Session.ID) =>
  Database.Service.use(({ db }) =>
    db
      .select({ id: SessionTable.id })
      .from(SessionTable)
      .where(eq(SessionTable.fork_session_id, parentID))
      .all()
      .pipe(Effect.orDie),
  ).pipe(Effect.map((rows) => rows.map((row) => row.id)))

interface Entry {
  readonly level: string
  readonly message: unknown
}

const logged = () => {
  const entries: Entry[] = []
  const logger = Logger.make((entry) => {
    entries.push({ level: entry.logLevel, message: entry.message })
  })
  return { entries, layer: Logger.layer([logger]) }
}

/** Warnings or errors about a fork hook, matched by level and wording rather than by payload shape. */
const hookFailures = (entries: ReadonlyArray<Entry>) =>
  entries.filter(
    (entry) =>
      (entry.level === "Warn" || entry.level === "Error") &&
      Array.isArray(entry.message) &&
      typeof entry.message[0] === "string" &&
      /fork hook/i.test(entry.message[0]),
  )

describe("Session.fork hook (CP-ocp-074 S11)", () => {
  it.effect("hands every settled copied pair to the hook, in order, before fork returns", () =>
    Effect.gen(function* () {
      const p = begin()
      const session = yield* Session.Service
      const record = recorder(session)
      p.plugin = (ref, hooks) =>
        Effect.gen(function* () {
          yield* hooks.register("session", "fork", record("one", ref))
          yield* hooks.register("session", "fork", record("two", ref))
        })
      const parent = yield* session.create({ location: A, title: "parent" })
      const history = yield* seed(session, parent.id)
      expect(p.builds).toEqual([])

      const child = yield* session.fork({ sessionID: parent.id })
      p.trail.push("returned")
      yield* settle

      const copied = yield* messagesOf(session, child.id)
      expect(copied.map(label)).toEqual(history.settled.map(label))
      const expected = pairs(history.settled, copied)
      // Both callbacks finished, in registration order, before fork returned; nothing ran twice or later.
      expect(p.trail).toEqual([`activation:${A.directory}`, "callback:one", "callback:two", "returned"])
      expect(p.calls.map((call) => call.name)).toEqual(["one", "two"])
      for (const call of p.calls) {
        expect(call.directory).toBe(A.directory)
        expect(call.parentID).toBe(parent.id)
        expect(call.sessionID).toBe(child.id)
        // Exact pairs, parent row first, in history order; the interleaved unsettled rows are absent.
        expect(call.rows).toEqual(expected)
        expect(call.rows.flat()).not.toContain(history.rows[2].id)
        expect(call.rows.flat()).not.toContain(history.rows[3].id)
        expect(call.rows.every(([from, to]) => from !== to)).toBe(true)
        // The copy was committed and readable while the hook ran.
        expect(call.transcript).toEqual(copied.map((message) => message.id))
      }
      expect(p.builds).toEqual([A.directory, A.directory])
      expect(p.registrations).toEqual([A.directory])
    }),
  )

  it.effect("hands over only the rows copied before an explicit boundary", () =>
    Effect.gen(function* () {
      const p = begin()
      const session = yield* Session.Service
      const record = recorder(session)
      p.plugin = (ref, hooks) => hooks.register("session", "fork", record("only", ref)).pipe(Effect.asVoid)
      const parent = yield* session.create({ location: A })
      const history = yield* seed(session, parent.id)

      // Everything before charlie: alpha and the finished assistant are copied; the unsettled rows are not.
      const child = yield* session.fork({ sessionID: parent.id, before: history.rows[4].id })

      const copied = yield* messagesOf(session, child.id)
      expect(copied.map(label)).toEqual(["synthetic:alpha", "assistant:done"])
      expect(p.calls).toHaveLength(1)
      expect(p.calls[0].rows).toEqual(pairs(history.settled.slice(0, 2), copied))
    }),
  )

  for (const media of [false, true]) {
    it.effect(`maps derived rows and part-backed media with parent media_blob=${media}, not the caller's`, () =>
      Effect.gen(function* () {
        const p = begin()
        const session = yield* Session.Service
        const bus = yield* Bus.Service
        const { db } = yield* Database.Service
        const map = yield* LocationServiceMap.Service
        const record = recorder(session)
        p.media.add(media ? A.directory : B.directory)
        p.plugin = (ref, hooks) => hooks.register("session", "fork", record("media", ref)).pipe(Effect.asVoid)
        const parent = yield* session.create({ location: A })
        const history = yield* seed(session, parent.id)
        const bytes = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          "base64",
        )
        const uri = `data:image/png;base64,${bytes.toString("base64")}`
        // Native storage written by another compatible release: the settled assistant's content is in session_part.
        yield* db
          .insert(SessionPartTable)
          .values({
            message_id: history.rows[1].id,
            session_id: parent.id,
            ordinal: 0,
            type: "tool",
            call_id: "fork_shot",
            time_created: 0,
            time_updated: 0,
            data: {
              type: "tool",
              id: "fork_shot",
              name: "screenshot",
              executed: true,
              state: { status: "completed", input: {}, content: [{ type: "file", uri, mime: "image/png" }] },
              time: { created: 0, ran: 0, completed: 0 },
            },
          })
          .run()
          .pipe(Effect.orDie)
        // Real native events derive additional settled rows; the receipt must include them, not just the old three.
        yield* bus.publish(SessionEvent.InstructionsUpdated, {
          sessionID: parent.id,
          delta: {},
          text: "derived update",
        })
        yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parent.id })
        const before = yield* messagesOf(session, parent.id)
        expect(before.map(label)).toEqual([...history.rows.map(label), "system", "idle"])
        const settled = [before[0], before[1], before[4], before[5], before[6]]
        const parts = yield* db.select().from(SessionPartTable).all().pipe(Effect.orDie)
        const raw = yield* db
          .select()
          .from(SessionMessageTable)
          .where(eq(SessionMessageTable.session_id, parent.id))
          .all()
          .pipe(Effect.orDie)

        const child = yield* session.fork({ sessionID: parent.id }).pipe(Effect.provide(map.get(B)))

        const copied = yield* messagesOf(session, child.id)
        expect(copied.map(label)).toEqual(settled.map(label))
        expect(p.calls).toHaveLength(1)
        expect(p.calls[0].directory).toBe(A.directory)
        expect(p.calls[0].rows).toEqual(pairs(settled, copied))
        expect(p.calls[0].transcript).toEqual(copied.map((message) => message.id))
        expect(p.registrations).toEqual([A.directory])
        expect(copied[1]).toMatchObject({
          type: "assistant",
          content: [{ type: "tool", id: "fork_shot", state: { content: [{ type: "file", uri, mime: "image/png" }] } }],
        })
        // v2.4.3: the fork copies a split parent's session_part rows itself (upstream's projectFork), rather than
        // folding them into the copied row as ACF's earlier fork did, so the copy has its parts once, in its own rows.
        const stored = yield* db
          .select()
          .from(SessionPartTable)
          .where(eq(SessionPartTable.message_id, copied[1].id))
          .all()
          .pipe(Effect.orDie)
        const hash = SessionBlob.hashBytes(bytes)
        expect(stored).toMatchObject([
          {
            session_id: child.id,
            ordinal: 0,
            data: { type: "tool", state: { content: [{ type: "file", uri: media ? SessionStored.ref(hash) : uri }] } },
          },
        ])
        expect(yield* db.select({ hash: BlobTable.hash }).from(BlobTable).all().pipe(Effect.orDie)).toEqual(
          media ? [{ hash }] : [],
        )
        expect(
          yield* db
            .select({ session: BlobRefTable.session_id, message: BlobRefTable.message_id, hash: BlobRefTable.hash })
            .from(BlobRefTable)
            .all()
            .pipe(Effect.orDie),
        ).toEqual(media ? [{ session: child.id, message: copied[1].id, hash }] : [])
        // The parent's rows are never rewritten.
        expect(
          yield* db
            .select()
            .from(SessionPartTable)
            .where(eq(SessionPartTable.session_id, parent.id))
            .all()
            .pipe(Effect.orDie),
        ).toEqual(parts)
        expect(
          yield* db
            .select()
            .from(SessionMessageTable)
            .where(eq(SessionMessageTable.session_id, parent.id))
            .all()
            .pipe(Effect.orDie),
        ).toEqual(raw)
      }),
    )
  }

  // Extra: the design says "the exact row map", and the work in progress still dispatches when it is empty.
  it.effect("still dispatches, with an empty receipt, when the boundary copies nothing", () =>
    Effect.gen(function* () {
      const p = begin()
      const session = yield* Session.Service
      const record = recorder(session)
      p.plugin = (ref, hooks) => hooks.register("session", "fork", record("empty", ref)).pipe(Effect.asVoid)
      const parent = yield* session.create({ location: A })
      const history = yield* seed(session, parent.id)

      const child = yield* session.fork({ sessionID: parent.id, before: history.rows[0].id })

      expect(yield* messagesOf(session, child.id)).toEqual([])
      expect(p.calls).toHaveLength(1)
      expect(p.calls[0].sessionID).toBe(child.id)
      expect(p.calls[0].rows).toEqual([])
    }),
  )

  // Revert control: build the pairs after publish, not in the commit callback, and the receipt comes back empty.
  it.effect("keeps the receipt when the parent is reverted and deleted between the copy and the dispatch", () =>
    Effect.gen(function* () {
      const p = begin()
      const session = yield* Session.Service
      const bus = yield* Bus.Service
      const { db } = yield* Database.Service
      const record = recorder(session)
      p.plugin = (ref, hooks) => hooks.register("session", "fork", record("late", ref)).pipe(Effect.asVoid)
      const parent = yield* session.create({ location: A })
      const history = yield* seed(session, parent.id)
      const once = { done: false }
      // Listeners run inside publish: after the fork commits, before fork reads the child back or dispatches.
      yield* bus.listen((event) =>
        event.type !== SessionEvent.Forked.type || once.done
          ? Effect.void
          : Effect.gen(function* () {
              once.done = true
              yield* db
                .delete(SessionMessageTable)
                .where(eq(SessionMessageTable.session_id, parent.id))
                .run()
                .pipe(Effect.orDie)
              yield* db.delete(SessionTable).where(eq(SessionTable.id, parent.id)).run().pipe(Effect.orDie)
            }),
      )

      const child = yield* session.fork({ sessionID: parent.id })

      // The change really happened: the parent and its rows are gone.
      expect(once.done).toBe(true)
      expect(
        yield* db
          .select({ id: SessionTable.id })
          .from(SessionTable)
          .where(eq(SessionTable.id, parent.id))
          .get()
          .pipe(Effect.orDie),
      ).toBeUndefined()
      expect(
        yield* db
          .select({ id: SessionMessageTable.id })
          .from(SessionMessageTable)
          .where(eq(SessionMessageTable.session_id, parent.id))
          .all()
          .pipe(Effect.orDie),
      ).toEqual([])
      // ... and the hook still received the receipt taken inside the committing transaction.
      const copied = yield* messagesOf(session, child.id)
      expect(copied.map(label)).toEqual(history.settled.map(label))
      expect(p.calls).toHaveLength(1)
      expect(p.calls[0].rows).toEqual(pairs(history.settled, copied))
    }),
  )

  it.effect("keeps what the hook received when the parent is removed after fork returns", () =>
    Effect.gen(function* () {
      const p = begin()
      const session = yield* Session.Service
      const record = recorder(session)
      p.plugin = (ref, hooks) => hooks.register("session", "fork", record("early", ref)).pipe(Effect.asVoid)
      const parent = yield* session.create({ location: A })
      const history = yield* seed(session, parent.id)

      const child = yield* session.fork({ sessionID: parent.id })
      const copied = yield* messagesOf(session, child.id)
      const expected = pairs(history.settled, copied)
      expect(p.calls).toHaveLength(1)

      yield* session.remove(parent.id)
      yield* settle

      expect(p.calls).toHaveLength(1)
      expect(p.calls[0].rows).toEqual(expected)
      // The array the host handed over is a settled record, not a view onto the parent.
      expect(p.calls[0].live).toEqual(expected)
      expect((yield* messagesOf(session, child.id)).map(label)).toEqual(history.settled.map(label))
    }),
  )

  // Revert control: dispatch with plain trigger and the first defect stops the rest, so "third" never runs.
  it.effect("contains a throwing callback, logs each, and keeps running the later callbacks", () => {
    const logs = logged()
    return Effect.gen(function* () {
      const p = begin()
      const session = yield* Session.Service
      const record = recorder(session)
      p.plugin = (ref, hooks) =>
        Effect.gen(function* () {
          yield* hooks.register("session", "fork", () => Effect.die(new Error("first callback defect")))
          yield* hooks.register("session", "fork", () => {
            throw new Error("second callback threw synchronously")
          })
          yield* hooks.register("session", "fork", record("third", ref))
        })
      const parent = yield* session.create({ location: A })
      const history = yield* seed(session, parent.id)

      const child = yield* session.fork({ sessionID: parent.id })

      expect(p.calls.map((call) => call.name)).toEqual(["third"])
      expect(hookFailures(logs.entries)).toHaveLength(2)
      // The fork is intact: one child, with its copied rows.
      expect(yield* forksOf(parent.id)).toEqual([child.id])
      const copied = yield* messagesOf(session, child.id)
      expect(copied.map(label)).toEqual(history.settled.map(label))
      expect(p.calls[0].rows).toEqual(pairs(history.settled, copied))
    }).pipe(Effect.provide(logs.layer))
  })

  // Revert control: omit Plugin.awaitActivation and the fork never reaches the gate, so this test times out.
  it.effect("waits for a cold Location to activate, then runs the hook its plugins register", () =>
    Effect.gen(function* () {
      const p = begin()
      const session = yield* Session.Service
      const record = recorder(session)
      p.plugin = (ref, hooks) => hooks.register("session", "fork", record("late", ref)).pipe(Effect.asVoid)
      const parent = yield* session.create({ location: A })
      yield* seed(session, parent.id)
      const gate = { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      p.gate = gate
      // Cold: nothing has booted this Location, and its plugins have not registered anything yet.
      expect(p.builds).toEqual([])
      const state = { returned: false }

      const running = yield* session.fork({ sessionID: parent.id }).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            state.returned = true
          }),
        ),
        Effect.forkChild,
      )
      yield* Deferred.await(gate.entered)
      yield* settle
      // The fork booted the child's Location and is waiting on its activation: not returned, nothing dispatched.
      expect(state.returned).toBe(false)
      expect(p.builds).toEqual([A.directory, A.directory])
      expect(p.calls).toEqual([])
      expect(p.registrations).toEqual([])

      yield* Deferred.succeed(gate.release, undefined)
      const child = yield* Fiber.join(running)

      expect(state.returned).toBe(true)
      expect(p.trail).toEqual([`activation:${A.directory}`, "callback:late"])
      expect(p.registrations).toEqual([A.directory])
      expect(p.calls.map((call) => [call.name, call.directory, call.sessionID])).toEqual([
        ["late", A.directory, child.id],
      ])
    }),
  )

  // Revert control: omit instances.provide and the ambient (other) Location's callbacks run instead.
  it.effect("runs the hook in the forked session's Location even when the caller stands in another", () =>
    Effect.gen(function* () {
      const p = begin()
      const session = yield* Session.Service
      const map = yield* LocationServiceMap.Service
      const record = recorder(session)
      p.plugin = (ref, hooks) => hooks.register("session", "fork", record(ref.directory, ref)).pipe(Effect.asVoid)
      const inA = yield* session.create({ location: A })
      const inB = yield* session.create({ location: B })
      yield* seed(session, inA.id)
      yield* seed(session, inB.id)

      // A plugin or tool running in the other Location calls the global Session service from there.
      const childA = yield* session.fork({ sessionID: inA.id }).pipe(Effect.provide(map.get(B)))
      const childB = yield* session.fork({ sessionID: inB.id }).pipe(Effect.provide(map.get(A)))

      expect(p.calls.map((call) => [call.name, call.directory, call.sessionID])).toEqual([
        [A.directory, A.directory, childA.id],
        [B.directory, B.directory, childB.id],
      ])
      expect(p.registrations).toEqual([A.directory, B.directory])
    }),
  )

  it.effect("contains routing and activation failures: logs each and still returns the committed fork", () => {
    const logs = logged()
    return Effect.gen(function* () {
      const p = begin()
      const session = yield* Session.Service
      const record = recorder(session)
      p.plugin = (ref, hooks) => hooks.register("session", "fork", record("never", ref)).pipe(Effect.asVoid)
      p.unroutable.add(A.directory)
      p.unactivatable.add(B.directory)
      const routing = yield* session.create({ location: A, title: "routing" })
      const activating = yield* session.create({ location: B, title: "activating" })
      const first = yield* seed(session, routing.id)
      const second = yield* seed(session, activating.id)

      // The child's Location fails to boot.
      const forkedA = yield* session.fork({ sessionID: routing.id })
      expect(hookFailures(logs.entries)).toHaveLength(1)
      // The child's Location boots but its activation dies.
      const forkedB = yield* session.fork({ sessionID: activating.id })
      expect(hookFailures(logs.entries)).toHaveLength(2)

      expect(p.builds.toSorted()).toEqual([A.directory, A.directory, B.directory, B.directory])
      expect(p.registrations).toEqual([])
      expect(p.calls).toEqual([])
      expect(yield* forksOf(routing.id)).toEqual([forkedA.id])
      expect(yield* forksOf(activating.id)).toEqual([forkedB.id])
      expect((yield* messagesOf(session, forkedA.id)).map(label)).toEqual(first.settled.map(label))
      expect((yield* messagesOf(session, forkedB.id)).map(label)).toEqual(second.settled.map(label))
    }).pipe(Effect.provide(logs.layer))
  })

  it.effect("interrupts the remaining callbacks, and keeps the fork, when the caller is cancelled mid-callback", () =>
    Effect.gen(function* () {
      const p = begin()
      const session = yield* Session.Service
      const record = recorder(session)
      const entered = yield* Deferred.make<void>()
      const state = { interrupted: false }
      p.plugin = (ref, hooks) =>
        Effect.gen(function* () {
          yield* hooks.register("session", "fork", () =>
            Effect.gen(function* () {
              p.trail.push("callback:waiting")
              yield* Deferred.succeed(entered, undefined)
              yield* Effect.never
            }).pipe(
              // Install the observer before signalling entry: cancellation may arrive immediately at that latch.
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  state.interrupted = true
                }),
              ),
            ),
          )
          yield* hooks.register("session", "fork", record("after", ref))
        })
      const parent = yield* session.create({ location: A })
      const history = yield* seed(session, parent.id)

      const running = yield* session.fork({ sessionID: parent.id }).pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      yield* Fiber.interrupt(running)
      const exit = yield* Fiber.await(running)
      yield* settle

      expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBeTrue()
      expect(state.interrupted).toBe(true)
      // The first callback started and was stopped; the later one never started.
      expect(p.trail).toEqual([`activation:${A.directory}`, "callback:waiting"])
      expect(p.calls).toEqual([])
      // The fork stays: committed, with its copied rows.
      const forks = yield* forksOf(parent.id)
      expect(forks).toHaveLength(1)
      expect((yield* messagesOf(session, forks[0])).map(label)).toEqual(history.settled.map(label))
    }),
  )

  it.effect("keeps the fork and runs nothing when the caller is cancelled while a Location activates", () =>
    Effect.gen(function* () {
      const p = begin()
      const session = yield* Session.Service
      const record = recorder(session)
      p.plugin = (ref, hooks) => hooks.register("session", "fork", record("never", ref)).pipe(Effect.asVoid)
      const parent = yield* session.create({ location: A })
      const history = yield* seed(session, parent.id)
      const gate = { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      p.gate = gate

      const running = yield* session.fork({ sessionID: parent.id }).pipe(Effect.forkChild)
      yield* Deferred.await(gate.entered)
      yield* Fiber.interrupt(running)
      const exit = yield* Fiber.await(running)
      // A dispatch left running in the background would continue once activation is released.
      yield* Deferred.succeed(gate.release, undefined)
      yield* settle

      expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBeTrue()
      expect(p.registrations).toEqual([])
      expect(p.calls).toEqual([])
      const forks = yield* forksOf(parent.id)
      expect(forks).toHaveLength(1)
      expect((yield* messagesOf(session, forks[0])).map(label)).toEqual(history.settled.map(label))
    }),
  )

  it.effect("does not dispatch when a recorded fork event is replayed", () =>
    Effect.gen(function* () {
      const p = begin()
      const session = yield* Session.Service
      const bus = yield* Bus.Service
      const { db } = yield* Database.Service
      const record = recorder(session)
      p.plugin = (ref, hooks) => hooks.register("session", "fork", record("once", ref)).pipe(Effect.asVoid)
      const parent = yield* session.create({ location: A })
      yield* seed(session, parent.id)
      const child = yield* session.fork({ sessionID: parent.id })
      const before = (yield* messagesOf(session, child.id)).map((message) => message.id)
      const recorded = yield* db
        .select()
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, child.id))
        .get()
        .pipe(Effect.orDie)
      if (!recorded) return yield* Effect.die(new Error("Fork event not found"))
      expect(p.calls).toHaveLength(1)

      yield* db.delete(SessionTable).where(eq(SessionTable.id, child.id)).run().pipe(Effect.orDie)
      yield* bus.remove(child.id)
      yield* bus.replay({
        id: recorded.id,
        created: recorded.created,
        aggregateID: recorded.aggregate_id,
        seq: recorded.seq,
        type: recorded.type,
        data: recorded.data,
      })
      yield* settle

      // The replay re-projected the child, and never reached the hook.
      expect((yield* messagesOf(session, child.id)).map((message) => message.id)).toEqual(before)
      expect(p.calls).toHaveLength(1)
    }),
  )

  it.effect("forks as before when nothing registers a callback, and boots no Location for a rejected fork", () => {
    const logs = logged()
    return Effect.gen(function* () {
      const p = begin()
      const session = yield* Session.Service
      const empty = yield* session.create({ location: A, title: "empty" })
      const parent = yield* session.create({ location: A, title: "parent" })
      const history = yield* seed(session, parent.id)

      // Rejected forks fail before anything commits, so no Location boots and no hook can run.
      expect(Exit.isFailure(yield* Effect.exit(session.fork({ sessionID: empty.id })))).toBe(true)
      expect(
        Exit.isFailure(yield* Effect.exit(session.fork({ sessionID: parent.id, before: SessionMessage.ID.create() }))),
      ).toBe(true)
      expect(p.builds).toEqual([])
      expect(p.calls).toEqual([])

      // With no callback registered, fork pays only the Location's activation.
      const child = yield* session.fork({ sessionID: parent.id })
      expect(p.registrations).toEqual([A.directory])
      expect(p.activations).toEqual([A.directory])
      expect(p.calls).toEqual([])
      expect(hookFailures(logs.entries)).toEqual([])
      expect((yield* messagesOf(session, child.id)).map(label)).toEqual(history.settled.map(label))
    }).pipe(Effect.provide(logs.layer))
  })
  // ACF CP-ocp-060 on v2.4.3: upstream's internal fork notice runs on this hook in every session, as a stored event
  // notice, so it is never the input of a turn nobody started (no wake that finds only it pending runs the model).
  it.effect("ACF: the fork notice is a stored event notice, one per fork, keyed by the fork", () =>
    Effect.gen(function* () {
      const p = begin()
      const session = yield* Session.Service
      // The plugin's own body, on a host stand-in that forwards only what it uses.
      const host = (hooks: PluginHooks.Interface) =>
        ({
          session: {
            hook: (name: "fork", callback: (event: SessionFork) => Effect.Effect<void>) =>
              hooks.register("session", name, callback),
            synthetic: (input: Parameters<Session.Interface["synthetic"]>[0]) => session.synthetic(input),
          },
        }) as unknown as Parameters<typeof ForkNoticePlugin.Plugin.effect>[0]
      p.plugin = (_, hooks) => ForkNoticePlugin.Plugin.effect(host(hooks)).pipe(Effect.asVoid, Effect.orDie)
      const parent = yield* session.create({ location: A, title: "parent" })
      yield* seed(session, parent.id)
      const first = yield* session.fork({ sessionID: parent.id })
      const second = yield* session.fork({ sessionID: parent.id })
      const marker = (sessionID: Session.ID) => ({
        producer: "opencode.fork-notice",
        key: `fork:${sessionID}`,
        kind: "event",
      })
      for (const fork of [first, second])
        expect(yield* session.inbox(fork.id)).toMatchObject([
          {
            id: `msg_fork_notice_${fork.id}`,
            type: "synthetic",
            delivery: "steer",
            payload: { description: "Fork notice", metadata: { stored_notice: marker(fork.id) } },
          },
        ])
      // The parent gets none, and a repeated notice for the same fork is the waiting copy, not a second item.
      expect(yield* session.inbox(parent.id)).toEqual([])
      yield* session.synthetic({ sessionID: first.id, text: "again", metadata: { stored_notice: marker(first.id) } })
      expect(yield* session.inbox(first.id)).toHaveLength(1)
    }),
  )
})
