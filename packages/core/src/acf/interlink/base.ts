export * as InterlinkBase from "./base.js"

import { Clock, Effect, Exit, Scope } from "effect"
import { Bus } from "../../bus.js"
import { Database } from "../../database/database.js"
import { Instance } from "../../instance/service.js"
import { Job } from "../../job.js"
import { LocationServiceMap } from "../../location-service-map.js"
import { Session } from "../../session.js"
import { Project } from "../../project.js"
import { SessionExecution } from "../../session/execution.js"
import { SessionInbox } from "../../session/inbox.js"
import { SessionStore } from "../../session/store.js"
import { InterlinkSql } from "./tables.js"
import { unordered, type Settings } from "./contract.js"
import { project } from "./projectors.js"
import { InterlinkPeerScope } from "./peer/scope.js"

// The service's dependencies and shared state: the native services it holds, the table-readiness flag, the
// Stop ordering and the transaction helper; it registers the projectors when enabled. One of the AcfInterlink
// service's parts (CP-ocp-103); service.ts composes them.

export const make = (settings: Settings) =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const db = database.db
    const bus = yield* Bus.Service
    const store = yield* SessionStore.Service
    const execution = yield* SessionExecution.Service
    const inbox = yield* SessionInbox.Service
    const instances = yield* Instance.Service
    const projectService = yield* Project.Service
    const jobs = yield* Job.Service
    const sessions = yield* Session.Service
    const locations = yield* LocationServiceMap.Service
    const scope = yield* Scope.Scope
    const state = { ordering: unordered, ready: false }
    // Until the table exists no reader or projector issues SQL against it (§2.3, §2.10).
    if (settings.enabled) state.ready = yield* InterlinkSql.exists(db)
    const ensure = Effect.gen(function* () {
      if (state.ready) return
      yield* InterlinkSql.ensure(db)
      state.ready = true
    })
    const now = Clock.currentTimeMillis
    // ACF: CP-ocp-113 (K 2.8.0). K's readiness and latch, in memory; `off` on a home that never enrolled.
    const peer = InterlinkPeerScope.make()
    /**
     * One immediate transaction. It holds the database's only connection permit (`database/sqlite.ts:62-71`), so no
     * other statement in this process interleaves with its reads and writes.
     *
     * ACF: CP-ocp-113 (C22, K 2.8.8). Once K has left `off`, the outermost call owns a signal cell, which a nested
     * call joins, so a savepoint's release never signals. Producers mark it inside the transaction. On the call's real
     * exit a marked cell bumps K's latch: after `db.transaction` returns on success (after `COMMIT`), and on an
     * interruption, since the commit may have happened. A failure (a rollback) drops it. With K `off` this is today's.
     */
    const atomically = <A>(effect: Effect.Effect<A>) =>
      Effect.gen(function* () {
        const transaction = db.transaction(() => effect, { behavior: "immediate" }).pipe(Effect.orDie)
        if (peer.readiness === "off" || (yield* InterlinkPeerScope.SignalCell) !== undefined) return yield* transaction
        const cell: InterlinkPeerScope.Cell = { marked: false }
        return yield* transaction.pipe(
          Effect.provideService(InterlinkPeerScope.SignalCell, cell),
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (cell.marked && (Exit.isSuccess(exit) || Exit.hasInterrupts(exit))) peer.latch.bump()
            }),
          ),
        )
      })

    if (settings.enabled) yield* project(db, bus, state)

    return {
      settings,
      database,
      db,
      bus,
      store,
      execution,
      inbox,
      instances,
      projectService,
      jobs,
      sessions,
      locations,
      scope,
      state,
      ensure,
      now,
      atomically,
      peer,
    }
  })

export type Part = Effect.Success<ReturnType<typeof make>>
