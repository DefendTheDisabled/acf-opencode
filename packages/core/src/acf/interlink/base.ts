export * as InterlinkBase from "./base.js"

import { Clock, Effect, Scope } from "effect"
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
import { unordered, type Settings } from "./contract.js"
import { project } from "./projectors.js"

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
    /**
     * One immediate transaction. It holds the database's only connection permit (`database/sqlite.ts:62-71`), so no
     * other statement in this process interleaves with its reads and writes.
     */
    const atomically = <A>(effect: Effect.Effect<A>) =>
      db.transaction(() => effect, { behavior: "immediate" }).pipe(Effect.orDie)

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
    }
  })

export type Part = Effect.Success<ReturnType<typeof make>>
