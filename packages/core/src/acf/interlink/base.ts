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
import { UserTaskSql } from "./user-tasks/tables.js"
import { unordered, type KTestControls, type NetworkInput, type Settings } from "./contract.js"
import { project } from "./projectors.js"
import { InterlinkPeerScope } from "./peer/scope.js"

// The service's dependencies and shared state: the native services it holds, the table-readiness flag, the
// Stop ordering and the transaction helper; it registers the projectors when enabled. One of the AcfInterlink
// service's parts (CP-ocp-103); service.ts composes them.

export const make = (
  settings: Settings,
  // ACF: CP-ocp-113 (2.8, 2.21): N's fixed fact and the test controls, both absent on a home that never enrolled.
  peerInput?: { readonly network?: NetworkInput; readonly test?: KTestControls },
) =>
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
    // `userReady`: CP-ocp-121 C2's flag for the User Task table, set here or when the first User Task commits. The table
    // exists only once one has been sent: a send that inserts nothing rolls its `ensure` back with it.
    const state = { ordering: unordered, ready: false, userReady: false }
    // Until the table exists no reader or projector issues SQL against it (§2.3, §2.10).
    if (settings.enabled) state.ready = yield* InterlinkSql.exists(db)
    if (settings.enabled) state.userReady = yield* UserTaskSql.exists(db)
    const ensure = Effect.gen(function* () {
      if (state.ready) return
      yield* InterlinkSql.ensure(db)
      state.ready = true
    })
    const now = Clock.currentTimeMillis
    // ACF: CP-ocp-113 (K 2.8.0). K's readiness and latch, in memory; `off` on a home that never enrolled.
    const peer = InterlinkPeerScope.make(peerInput)
    /**
     * One immediate transaction. It holds the database's only connection permit (`database/sqlite.ts:62-71`), so no
     * other statement in this process interleaves with its reads and writes.
     *
     * ACF: CP-ocp-113 (C22, K 2.8.8). Once K has left `off`, the outermost call owns a signal cell, which a nested
     * call joins, so a savepoint's release never signals. Producers mark it inside the transaction. On the call's real
     * exit a marked cell bumps K's latch: after `db.transaction` returns on success (after `COMMIT`), and on an
     * interruption, since the commit may have happened. A failure (a rollback) drops it.
     *
     * With K `off` at entry there is no cell: a home that never joins pays one comparison and an exit check. Readiness
     * is read before the permit, and the permit is not handed to waiters in order (`database/sqlite.ts:122-131`), so a
     * call that read `off` can still run its body once K is `stored` and mark. That window is normally empty: K leaves
     * `off` only in `boot`'s own step, before native work starts (K 2.8.1, review H1; no live first use or
     * enrolment reload). The exit check is the backstop if that ever changes: a call that read `off`, on a success or
     * interruption exit, bumps the latch if K has left `off` since, so such a mark costs at most one extra scan.
     */
    const bump = Effect.sync(() => peer.latch.bump())
    const exited = (marked: boolean, exit: Exit.Exit<unknown, unknown>) =>
      marked && (Exit.isSuccess(exit) || Exit.hasInterrupts(exit)) ? bump : Effect.void
    const atomically = <A>(effect: Effect.Effect<A>) =>
      Effect.gen(function* () {
        const transaction = db.transaction(() => effect, { behavior: "immediate" }).pipe(Effect.orDie)
        if (peer.readiness === "off")
          return yield* transaction.pipe(Effect.onExit((exit) => exited(peer.readiness !== "off", exit)))
        if ((yield* InterlinkPeerScope.SignalCell) !== undefined) return yield* transaction
        const cell: InterlinkPeerScope.Cell = { marked: false }
        return yield* transaction.pipe(
          Effect.provideService(InterlinkPeerScope.SignalCell, cell),
          Effect.onExit((exit) => exited(cell.marked, exit)),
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
