import { expect, test } from "bun:test"
import { join } from "node:path"
import { Context, Effect, Exit, Layer, Queue, Schema, Scope } from "effect"
import type { LifecycleEvent, StoredRow } from "@opencode/plugin/effect/acf-context"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import { Synthetic } from "@opencode/schema/session-inbox"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { ContextHooks } from "@opencode/core/acf/context/hooks"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextStore } from "@opencode/core/acf/context/store"
import { ContextView } from "@opencode/core/acf/context/view"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { ProjectTable } from "@opencode/core/project/sql"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionStore } from "@opencode/core/session/store"
import { offlineModels } from "../../fixture/models.js"
import { promptLocationNode } from "../../fixture/prompt-location.js"
import { tmpdirScoped } from "../../fixture/tmpdir.js"
import { ContextFixture } from "./fixture.js"
import { M1cAdapter } from "./m1c-adapter.js"
import { runNoticeContracts, type NoticeContractAdapter, type NoticeHarness } from "./notice-fixtures.js"
import { SESSION, template } from "./suite.js"

const encode = Schema.encodeSync(Synthetic)
const retryCase = "CP124 refusing reused retry skips only this attempt's delivery"
const cases = [
  "CP124 withdrawal wins before a real step delivery",
  "CP124 wrong key is absent before any owner check",
  "CP124 delivery at boundary wins and keeps the stored row byte-identical",
  "CP124 context first payload beats a event same-key draft",
  "CP124 event first payload beats a context same-key draft",
  "CP124 writer equality requires both plugin ID and source",
  "CP124 an unowned waiting receipt cannot be claimed by a retry",
  "CP124 acknowledged withdrawal survives a durable restart",
  "CP124 clearing staged undo does not restore a withdrawal",
  "CP124 committed undo drops only still-waiting suffix synthetics",
  "CP124 receipt matches the admitted instance, not all future writes of the key",
  "CP124 delivered requires a matching valid stored synthetic",
]

const layer = (directory: string) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Session.node,
      SessionStore.node,
      SessionProjector.node,
      Bus.node,
      Database.node,
      ContextStore.node,
    ]),
    [
      Global.node.replace(
        Global.layerWith({
          home: directory,
          data: join(directory, "data"),
          config: join(directory, "config"),
          state: join(directory, "state"),
          cache: join(directory, "cache"),
          tmp: join(directory, "tmp"),
          systemTmp: directory,
          bin: join(directory, "bin"),
          log: join(directory, "log"),
          repos: join(directory, "repos"),
        }),
      ),
      Database.node.replace(Database.configured({ path: join(directory, "notices.sqlite") })),
      Bus.node.replace(Bus.configured({ persist: true })),
      // This suite drives the actual promotion boundary, without starting model turns in the background.
      SessionExecution.node.replace(SessionExecution.noopLayer),
      LocationServiceMap.node.replace(promptLocationNode),
      offlineModels,
    ],
  )

const boot = Effect.fn(function* (directory: string, enroll: boolean, rows?: readonly StoredRow[]) {
  const scope = yield* Scope.make()
  const close = Scope.close(scope, Exit.void)
  yield* Effect.addFinalizer(() => close)
  const services = yield* Layer.buildWithScope(layer(directory), scope)
  const build = Effect.gen(function* () {
    const database = yield* Database.Service
    const db = database.db
    const bus = yield* Bus.Service
    const session = yield* Session.Service
    const raw = yield* SessionStore.Service
    const store = yield* ContextStore.Service
    const owners = yield* ContextOwners.make()
    const events: LifecycleEvent[] = []
    const completed = yield* Queue.unbounded<Extract<LifecycleEvent, { type: "revert" }>>()
    yield* ContextHooks.make().pipe(Effect.provideService(ContextOwners.Service, owners))
    const domain: NoticeHarness["domain"] = {
      view: (sessionID, options) => Effect.runPromise(ContextView.view(db, sessionID, options)),
      bodies: (sessionID, ids, options) => Effect.runPromise(ContextView.bodies(db, sessionID, ids, options)),
    }
    yield* owners.register(
      M1cAdapter.caller,
      ContextFixture.registration({
        labels: template,
        hooks: {
          ...ContextFixture.hooks,
          lifecycle: (event) =>
            Effect.gen(function* () {
              events.push(event)
              if (event.type === "revert") yield* Queue.offer(completed, event)
            }),
        },
      }),
    )

    if (rows !== undefined) {
      const location = { directory: AbsolutePath.make(directory) }
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: location.directory, sandboxes: [] })
        .onConflictDoNothing()
        .run()
      yield* bus.publish(SessionEvent.Created, {
        sessionID: SESSION,
        projectID: Project.ID.global,
        location,
        slug: "notice-contract",
        version: "fixture",
      })
      yield* ContextFixture.rows(SESSION, rows)
      yield* M1cAdapter.fidelity({ db, raw, id: SESSION }, rows)
      if (enroll)
        yield* owners.enroll({
          sessionID: SESSION,
          parentID: undefined,
          agent: ContextFixture.agent,
          model: ContextFixture.model,
        })
    }
    yield* session.get(SESSION)
    expect((yield* store.session(SESSION))?.owner).toBe(enroll ? M1cAdapter.caller : undefined)

    const boundaryID = Effect.fn(function* (boundary: number) {
      const row = (yield* ContextView.keys(db, SESSION)).find((row) => row.seq === boundary)
      if (!row) throw new Error(`No stored row at native undo boundary ${boundary}`)
      return row.id
    })
    // C0's historical assistant has no snapshot coverage. Drive the actual message-undo events/projectors
    // (as M1c does), not the public file-authority planner. Never synthesize the lifecycle callback or its payload.
    const underInbox = <A, E>(effect: Effect.Effect<A, E>) => SessionInbox.serialized(SESSION, effect)
    const stage = Effect.fn(function* (boundary: number) {
      const messageID = yield* boundaryID(boundary)
      yield* bus.publish(SessionEvent.RevertEvent.Staged, {
        sessionID: SESSION,
        revert: { messageID, files: [], restoreFiles: [], messagesOnly: true },
      })
      expect((yield* session.get(SESSION)).revert?.messageID).toBe(messageID)
    })
    const clear = Effect.gen(function* () {
      expect((yield* session.get(SESSION)).revert).toBeDefined()
      yield* bus.publish(SessionEvent.RevertEvent.Cleared, { sessionID: SESSION })
      expect((yield* session.get(SESSION)).revert).toBeUndefined()
    })
    const commit = Effect.fn(function* (boundary: number) {
      const to = yield* boundaryID(boundary)
      const staged = (yield* session.get(SESSION)).revert
      if (staged) expect(staged.messageID).toBe(to)
      yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: SESSION, to })
      expect((yield* session.get(SESSION)).revert).toBeUndefined()
    })
    const append = Effect.fn(function* (row: StoredRow) {
      const before = yield* M1cAdapter.rows({ db, raw, id: SESSION })
      yield* ContextFixture.rows(SESSION, [row]).pipe(Effect.provideService(Database.Service, database))
      yield* M1cAdapter.fidelity({ db, raw, id: SESSION }, [...before, row])
    })
    const promote = Effect.gen(function* () {
      const result = yield* SessionInbox.promotion(db, bus, SESSION, "steer")
      if (!result) throw new Error("Unexpected native control at step promotion")
    })
    const harness: NoticeHarness = {
      domain,
      sessionID: SESSION,
      events: () => events,
      // Use bound writer pairs as the C0 fixture specifies. Loader provenance has its own native tests.
      asPlugin: (writer) => ({
        synthetic: async (input) => {
          const admitted = await Effect.runPromise(
            session.synthetic(
              {
                ...input,
                sessionID: SessionSchema.ID.make(input.sessionID),
                id: input.id === undefined ? undefined : SessionMessage.ID.make(input.id),
              },
              writer,
            ),
          )
          if (admitted.type !== "synthetic") throw new Error("Native synthetic admission returned another inbox type")
          return encode(admitted)
        },
        withdrawNotice: (input) =>
          Effect.runPromise(
            session.withdrawNotice(
              {
                ...input,
                sessionID: SessionSchema.ID.make(input.sessionID),
                noticeID: SessionMessage.ID.make(input.noticeID),
              },
              writer,
            ),
          ),
      }),
      drive: {
        snapshot: async () => ({ clock: await Effect.runPromise(Bus.latestSequence(db, SESSION)) }),
        pendingSynthetics: async () =>
          (await Effect.runPromise(session.inbox(SESSION)))
            .filter((item) => item.type === "synthetic")
            .map((item) => encode(item)),
        append: (row) => Effect.runPromise(append(row)),
        deliverStepBoundary: () => Effect.runPromise(promote),
        deliverBetweenAttempts: () => {
          throw new Error("CP124 retry requires a latched native runner; no retry oracle in this adapter")
        },
        stageRevert: (boundary) => Effect.runPromise(underInbox(stage(boundary))),
        clearRevert: () => Effect.runPromise(underInbox(clear)),
        revert: async (boundary, waiting) => {
          if (waiting?.length) throw new Error("CP124 undo requires actual admissions, not precomputed waiting rows")
          await Effect.runPromise(underInbox(commit(boundary)))
          if (enroll) await Effect.runPromise(Queue.take(completed).pipe(Effect.timeout("3 seconds")))
        },
      },
    }
    return { close, db, directory, enroll, harness }
  })
  return yield* build.pipe(Effect.provide(services), Scope.provide(scope))
})

const run = Effect.gen(function* () {
  const scoped = Effect.runPromiseWith(Context.make(Scope.Scope, yield* Effect.scope))
  const current: { host?: Effect.Success<ReturnType<typeof boot>> } = {}
  const create = Effect.fn(function* (rows: readonly StoredRow[], enroll: boolean) {
    if (current.host) yield* current.host.close
    const root = yield* tmpdirScoped("opencode-cp124-native-")
    current.host = yield* boot(root.path, enroll, rows)
    return current.host.harness
  })
  const restart = Effect.fn(function* (host: NoticeHarness) {
    const old = current.host
    if (!old || old.harness !== host) throw new Error("Cannot restart an inactive CP124 fixture")
    yield* old.close
    const cold = yield* boot(old.directory, old.enroll)
    expect(cold.db).not.toBe(old.db)
    current.host = cold
    return cold.harness
  })
  const adapter = {
    create: (rows, enroll) => scoped(create(rows, enroll)),
    restart: (host) => scoped(restart(host)),
    // C0 needs only this optional case selection seam. Its default still runs all 13 unchanged.
    select: (name) => name !== retryCase,
  } satisfies NoticeContractAdapter
  expect(yield* Effect.promise(() => runNoticeContracts(adapter))).toEqual(cases)
})

test(
  "CP124 native C0: 12 shared inbox and undo contracts (retry has its own native runner counterpart)",
  () => Effect.runPromise(Effect.scoped(run)),
  20_000,
)
