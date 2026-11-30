// ACF: CP-ocp-113 slice 1 (K 2.8.1, 2.8.7, 2.21): K's detection and storage branch at boot (the D parts of K-FI-NH1
// (a)-(c), (f2), with (f3), (h) and the database-only copy as the forking controls; K-T-MIGRATE's boot cases), its
// first named cut, and `peerTx`'s guard release after the whole transaction.
import { describe, expect } from "bun:test"
import Sqlite from "bun:sqlite"
import { sql } from "drizzle-orm"
import { Deferred, Effect, Fiber } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import type { SessionMessage } from "@opencode/schema/session-message"
import { InterlinkBase } from "@opencode/core/acf/interlink/base"
import { defaults, type KCut } from "@opencode/core/acf/interlink/contract"
import { InterlinkGates } from "@opencode/core/acf/interlink/gates"
import { InterlinkLifecycle } from "@opencode/core/acf/interlink/lifecycle"
import type { EnrollmentFact, ValidatedSnapshot } from "@opencode/core/acf/interlink/network/contract"
import { InterlinkPeerScope } from "@opencode/core/acf/interlink/peer/scope"
import { InterlinkPeerTables } from "@opencode/core/acf/interlink/peer/tables"
import { InterlinkReads } from "@opencode/core/acf/interlink/reads"
import { InterlinkRows } from "@opencode/core/acf/interlink/rows"
import { InterlinkSend } from "@opencode/core/acf/interlink/send"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Instance } from "@opencode/core/instance/service"
import { Job } from "@opencode/core/job"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Project } from "@opencode/core/project"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionStore } from "@opencode/core/session/store"
import { tempGlobalLayer } from "../../../fixture/global"
import { offlineModels } from "../../../fixture/models"
import { testEffect } from "../../../lib/effect"
import { partial } from "./harness"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionStore.node,
      SessionExecution.node,
      SessionInbox.node,
      Instance.node,
      Project.node,
      Job.node,
      Session.node,
      LocationServiceMap.node,
    ]),
    [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Database.node.replace(Database.configured({ path: "interlink-peer-boot.db" })),
    ],
  ),
)

const own = {
  serviceID: "srv_fixture_b",
  hostID: "host_fixture",
  homeGrantID: "grant_fixture_b",
  context: "host:host_fixture" as const,
  admission: "adm_fixture_b",
  profile: "local-1a-v1" as const,
}
const facts = {
  absent: { type: "absent" },
  active: { type: "active", own },
  retired: { type: "retired", own, endRecordID: "end_fixture", revokedAt: 0 },
  unavailable: { type: "unavailable", failure: { cause: "vault", observation: "fixture vault", since: 7 } },
} satisfies Record<string, EnrollmentFact>

type DB = Database.Interface["db"]
const run = (db: DB, statement: string) => db.run(sql.raw(statement)).pipe(Effect.orDie)
/** K's scope table alone, found by name, so the order of K's DDL statements is free. */
const scopeTable = InterlinkPeerTables.peerTableStatements.find((statement) =>
  statement.startsWith("CREATE TABLE IF NOT EXISTS _acf_interlink_scope "),
)!
const names = (db: DB) =>
  db
    .all<{
      name: string
    }>(sql.raw("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '_acf_interlink%' ORDER BY name"))
    .pipe(
      Effect.orDie,
      Effect.map((rows) => rows.map((row) => row.name)),
    )
const schemaVersion = (db: DB) =>
  db.all<{ schema_version: number }>(sql.raw("PRAGMA schema_version")).pipe(
    Effect.orDie,
    Effect.map(([row]) => row.schema_version),
  )
const peerColumns = (db: DB) =>
  db.all<{ name: string }>(sql.raw("PRAGMA table_info(_acf_interlink)")).pipe(
    Effect.orDie,
    Effect.map((rows) => rows.map((row) => row.name).filter((name) => name.startsWith("peer_"))),
  )
const k1a = ["_acf_interlink", "_acf_interlink_in", "_acf_interlink_out", "_acf_interlink_scope"]

/** A native row in the dd5a format, written through native's declaration. */
const nativeRow = (db: DB, id: string) =>
  db
    .insert(InterlinkSql.InterlinkTable)
    .values({
      id: id as SessionMessage.ID,
      schema_version: 1,
      kind: "message",
      sender_session: "ses_fixture_sender" as Session.ID,
      recipient_session: "ses_fixture_holder" as Session.ID,
      created: false,
      admitted: "read",
      followups: 0,
      time_created: 1,
    })
    .run()
    .pipe(Effect.orDie)

/**
 * Native's parts, as `service.ts` composes them, constructed after `prepare` has shaped the database, then one boot.
 * Returns once K's branch, if it forked, has finished.
 */
const boot = (input: {
  fact?: EnrollmentFact
  prepare?: (db: DB) => Effect.Effect<void>
  cut?: (name: KCut) => Effect.Effect<void>
  during?: (base: InterlinkBase.Part) => Effect.Effect<void>
}) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    if (input.prepare) yield* input.prepare(db)
    const version = yield* schemaVersion(db)
    const base = yield* InterlinkBase.make(
      { ...defaults, enabled: true },
      { network: input.fact === undefined ? undefined : partial({ fact: input.fact }), test: { cut: input.cut } },
    )
    const rowPart = yield* InterlinkRows.make(base)
    const readPart = yield* InterlinkReads.make(base, rowPart)
    const sendPart = yield* InterlinkSend.make(base, rowPart)
    const gatePart = yield* InterlinkGates.make(base, readPart)
    const life = yield* InterlinkLifecycle.make(base, rowPart, readPart, sendPart, gatePart)
    const result = yield* life.boot
    if (input.during) yield* input.during(base)
    if (base.peer.branch) yield* Fiber.join(base.peer.branch)
    return { base, db, result, changed: (yield* schemaVersion(db)) !== version }
  })

describe("K's detection and storage at boot (K 2.8.1; K-FI-NH1's D parts)", () => {
  it.live("(a) no Interlink table and no proof: nothing runs, nothing is created", () =>
    Effect.gen(function* () {
      const { base, db, changed } = yield* boot({ fact: facts.absent })
      expect(base.peer.readiness).toBe("off")
      expect(base.peer.branch).toBeUndefined()
      expect(changed).toBe(false)
      expect(yield* names(db)).toEqual([])
    }),
  )

  it.live("K-T-MIGRATE (a): a never-joined home with a native table and rows gets no DDL", () =>
    Effect.gen(function* () {
      const { base, db, changed } = yield* boot({
        prepare: (db) =>
          Effect.gen(function* () {
            yield* InterlinkSql.ensure(db)
            yield* nativeRow(db, "msg_fixture_native_a")
          }),
      })
      expect(base.peer.readiness).toBe("off")
      expect(changed).toBe(false)
      expect(yield* names(db)).toEqual(["_acf_interlink"])
      expect(yield* peerColumns(db)).toEqual([])
    }),
  )

  it.live("(b) an enrolled home with an empty journal: native `ensure`, the base step and the peer tables", () =>
    Effect.gen(function* () {
      const { base, db } = yield* boot({ fact: facts.active })
      expect(base.peer.readiness).toBe("stored")
      expect(base.state.ready).toBe(true)
      // Exactly the 1a tables: no 1b table is created (X1 L11).
      expect(yield* names(db)).toEqual(k1a)
      expect((yield* peerColumns(db)).length).toBe(6)
    }),
  )

  it.live(
    "K-T-MIGRATE (b): a dd5a-format table with rows, enrolled offline, migrated at boot; native still reads it",
    () =>
      Effect.gen(function* () {
        const { base, db } = yield* boot({
          fact: facts.active,
          prepare: (db) =>
            Effect.gen(function* () {
              yield* InterlinkSql.ensure(db)
              yield* nativeRow(db, "msg_fixture_native_b")
            }),
          // Native writes while the branch migrates the table.
          during: (base) =>
            Effect.forEach(
              ["msg_fixture_mixed_1", "msg_fixture_mixed_2"],
              (id) => base.atomically(nativeRow(base.db, id)),
              {
                discard: true,
              },
            ),
        })
        expect(base.peer.readiness).toBe("stored")
        const read = yield* db
          .select({ id: InterlinkSql.InterlinkTable.id, admitted: InterlinkSql.InterlinkTable.admitted })
          .from(InterlinkSql.InterlinkTable)
          .all()
          .pipe(Effect.orDie)
        expect(read.map((row): string => row.id).toSorted()).toEqual([
          "msg_fixture_mixed_1",
          "msg_fixture_mixed_2",
          "msg_fixture_native_b",
        ])
        // A second boot on the migrated database changes nothing.
        const again = yield* boot({ fact: facts.active })
        expect(again.base.peer.readiness).toBe("stored")
        expect(again.changed).toBe(false)
      }),
  )

  it.live("(c) a partial base step is completed", () =>
    Effect.gen(function* () {
      const { base, db } = yield* boot({
        fact: facts.active,
        prepare: (db) =>
          Effect.gen(function* () {
            yield* InterlinkSql.ensure(db)
            yield* run(db, "ALTER TABLE _acf_interlink ADD COLUMN peer_service TEXT")
            yield* run(db, "ALTER TABLE _acf_interlink ADD COLUMN peer_host TEXT")
          }),
      })
      expect(base.peer.readiness).toBe("stored")
      expect((yield* peerColumns(db)).length).toBe(6)
    }),
  )

  it.live("(c) a malformed table leaves K `storing`, flagged with its cause, while native boot completes", () =>
    Effect.gen(function* () {
      const { base, result } = yield* boot({
        fact: facts.active,
        prepare: (db) =>
          Effect.gen(function* () {
            yield* InterlinkSql.ensure(db)
            yield* run(db, "ALTER TABLE _acf_interlink ADD COLUMN peer_service INTEGER")
          }),
      })
      expect(base.peer.readiness).toBe("storing")
      expect(base.peer.failed?.step).toBe("storage")
      expect(base.peer.failed?.cause).toContain("peer_service")
      expect(result.complete).toBe(true)
    }),
  )

  it.live("(f2) an `unavailable` fact with no footprint: no DDL, no fork, N's cause kept in memory", () =>
    Effect.gen(function* () {
      const { base, db, changed } = yield* boot({ fact: facts.unavailable, prepare: (db) => InterlinkSql.ensure(db) })
      expect(base.peer.readiness).toBe("off")
      expect(base.peer.branch).toBeUndefined()
      expect(base.peer.unavailable).toEqual(facts.unavailable.failure)
      expect(changed).toBe(false)
      expect(yield* names(db)).toEqual(["_acf_interlink"])
    }),
  )

  it.live("(f3) the same fact with K's footprint forks and completes storage (the confusable control)", () =>
    Effect.gen(function* () {
      const { base } = yield* boot({
        fact: facts.unavailable,
        prepare: (db) =>
          Effect.gen(function* () {
            yield* InterlinkSql.ensure(db)
            yield* run(db, scopeTable)
          }),
      })
      expect(base.peer.readiness).toBe("stored")
      expect(base.peer.unavailable).toEqual(facts.unavailable.failure)
    }),
  )

  it.live("a database-only copy (`absent` with K's footprint) forks; (h) a `retired` fact with no footprint does", () =>
    Effect.gen(function* () {
      const copy = yield* boot({
        fact: facts.absent,
        prepare: (db) =>
          Effect.gen(function* () {
            yield* InterlinkSql.ensure(db)
            yield* run(db, scopeTable)
          }),
      })
      expect(copy.base.peer.readiness).toBe("stored")
      yield* run(copy.db, "DROP TABLE _acf_interlink_scope")
      yield* run(copy.db, "DROP TABLE _acf_interlink_in")
      yield* run(copy.db, "DROP TABLE _acf_interlink_out")
      yield* run(copy.db, "DROP TABLE _acf_interlink")
      const retired = yield* boot({ fact: facts.retired })
      expect(retired.base.peer.readiness).toBe("stored")
      expect(yield* names(retired.db)).toEqual(k1a)
    }),
  )
})

describe("K's first named cut (CP-ocp-113 2.21; K-T-SEAMS' K-port part)", () => {
  it.live("a test holds the branch at `k.branch.after-storage`, with K already `stored`", () =>
    Effect.gen(function* () {
      const held = yield* Deferred.make<void>()
      const reached: KCut[] = []
      const fiber = yield* boot({
        fact: facts.active,
        cut: (name) => Effect.sync(() => reached.push(name)).pipe(Effect.andThen(Deferred.await(held))),
        during: (base) =>
          Effect.gen(function* () {
            while (reached.length === 0) yield* Effect.yieldNow
            expect(base.peer.readiness).toBe("stored")
            yield* Deferred.succeed(held, undefined)
          }),
      }).pipe(Effect.forkChild)
      const { base } = yield* Fiber.join(fiber)
      expect(reached).toEqual(["k.branch.after-storage"])
      expect(base.peer.readiness).toBe("stored")
    }),
  )
})

describe("peerTx: N's guard held through the whole transaction (K 2.8.7, C20)", () => {
  const scopeRow = (db: DB, peer: string) =>
    db
      .insert(InterlinkPeerTables.ScopeTable)
      .values({ peer_service: peer, context: "host:host_fixture", epoch: 1, state: "valid" })
      .run()
      .pipe(Effect.orDie)

  it.live("the guard is released only after the commit; a busy read runs nothing; a nested call is refused", () =>
    Effect.gen(function* () {
      const { base, db } = yield* boot({ fact: facts.active })
      base.peer.readiness = "classified"
      const [main] = yield* db.all<{ file: string }>(sql.raw("PRAGMA database_list")).pipe(Effect.orDie)
      const reader = yield* Effect.acquireRelease(
        Effect.sync(() => new Sqlite(main.file)),
        (open) => Effect.sync(() => open.close()),
      )
      const committed = (peer: string) =>
        reader
          .query<{ n: number }, [string]>("SELECT count(*) AS n FROM _acf_interlink_scope WHERE peer_service = ?")
          .get(peer)?.n ?? 0
      const seen: number[] = []
      const snapshot = (peer: string): ValidatedSnapshot =>
        ({
          value: { type: "valid", admission: "adm_fixture_a", ownAdmission: own.admission },
          viewRevision: "1",
          release: () => seen.push(committed(peer)),
          view: {} as ValidatedSnapshot["view"],
          registeredContact: { endpoints: [], bootID: null, addressVersion: null },
        }) as ValidatedSnapshot

      // Released after COMMIT: another connection already sees the write.
      yield* InterlinkPeerScope.peerTx(base.atomically, Effect.succeed(snapshot("srv_fixture_a")), () =>
        scopeRow(db, "srv_fixture_a"),
      )
      expect(seen).toEqual([1])

      // A rollback still releases, after it: nothing was written.
      const failed = yield* InterlinkPeerScope.peerTx(base.atomically, Effect.succeed(snapshot("srv_fixture_c")), () =>
        scopeRow(db, "srv_fixture_c").pipe(Effect.andThen(Effect.die(new Error("fixture")))),
      ).pipe(Effect.exit)
      expect(failed._tag).toBe("Failure")
      expect(seen).toEqual([1, 0])
      expect(committed("srv_fixture_c")).toBe(0)

      // Busy: the body never runs.
      let ran = false
      const busy = yield* InterlinkPeerScope.peerTx(
        base.atomically,
        Effect.succeed({ type: "busy" as const, observation: "fixture" }),
        () => Effect.sync(() => (ran = true)),
      )
      expect(busy).toEqual({ type: "busy", observation: "fixture" })
      expect(ran).toBe(false)

      // Nested, inside another transaction: refused before any guard is taken.
      const nested = yield* base
        .atomically(
          InterlinkPeerScope.peerTx(base.atomically, Effect.succeed(snapshot("srv_fixture_d")), () => Effect.void),
        )
        .pipe(Effect.exit)
      expect(nested._tag).toBe("Failure")
      expect(seen).toEqual([1, 0])
    }),
  )

  it.live(
    "an interruption, or a failure, right after the snapshot is taken still releases N's guard exactly once (C20); control: a normal commit releases once",
    () =>
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>()
        const held = yield* Deferred.make<void>()
        // What the gap cut (k.tx.after-take) or the cut after registration (k.tx.after-snapshot) does this run.
        let mode: "none" | "hold" | "fail-after" | "die-gap" | "self-gap" | "join-gap" = "none"
        let afterSnapshot = false
        const { base, db } = yield* boot({
          fact: facts.active,
          cut: (name) => {
            if (name === "k.tx.after-snapshot") {
              afterSnapshot = true
              return mode === "fail-after" ? Effect.die(new Error("the cut failed (fixture)")) : Effect.void
            }
            if (name !== "k.tx.after-take") return Effect.void
            if (mode === "hold") return Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(held)))
            if (mode === "die-gap") return Effect.die(new Error("the gap cut failed (fixture)"))
            // The co-owner's two forms: an interrupt-only cause that is the cut's own, never an external one.
            if (mode === "self-gap") return Effect.interrupt
            if (mode === "join-gap")
              return Effect.gen(function* () {
                yield* Fiber.join(yield* Effect.forkChild(Effect.interrupt))
              })
            return Effect.void
          },
        })
        base.peer.readiness = "classified"
        let released = 0
        let ran = false
        const snapshot = () =>
          ({
            value: { type: "valid", admission: "adm_fixture_a", ownAdmission: own.admission },
            viewRevision: "1",
            release: () => {
              released += 1
            },
            view: {} as ValidatedSnapshot["view"],
            registeredContact: { endpoints: [], bootID: null, addressVersion: null },
          }) as ValidatedSnapshot
        // Control: a normal commit releases exactly once.
        yield* InterlinkPeerScope.peerTx(
          base.atomically,
          Effect.sync(snapshot),
          () => scopeRow(db, "srv_fixture_e"),
          base.peer,
        )
        expect(released).toBe(1)
        // Held in the mask's gap, just after N's guard was taken and before its release is registered, the fiber is
        // interrupted from outside: the mask defers it to the body's start, so the cut after the registration runs
        // first (without the mask it would never be reached).
        mode = "hold"
        afterSnapshot = false
        const fiber = yield* InterlinkPeerScope.peerTx(
          base.atomically,
          Effect.sync(snapshot),
          () => Effect.sync(() => (ran = true)),
          base.peer,
        ).pipe(Effect.forkChild)
        yield* Deferred.await(reached)
        // The interruption is signalled before the cut lets go (started at once, then a yield to be sure).
        const interrupting = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Effect.yieldNow
        yield* Deferred.succeed(held, undefined)
        yield* Fiber.join(interrupting)
        expect(released).toBe(2)
        expect(ran).toBe(false)
        expect(afterSnapshot).toBe(true)
        // A cut that fails after the registration: the release is already owed, so it runs once.
        mode = "fail-after"
        const failed = yield* InterlinkPeerScope.peerTx(
          base.atomically,
          Effect.sync(snapshot),
          () => Effect.sync(() => (ran = true)),
          base.peer,
        ).pipe(Effect.exit)
        expect(failed._tag).toBe("Failure")
        expect(released).toBe(3)
        expect(ran).toBe(false)
        // In the gap every cause of the cut is its own (an external interruption is deferred), so each is dropped and
        // the transaction goes on: a failure, a self-interruption, a join on an interrupted fiber.
        for (const each of ["die-gap", "self-gap", "join-gap"] as const) {
          mode = each
          ran = false
          const before = released
          const exit = yield* InterlinkPeerScope.peerTx(
            base.atomically,
            Effect.sync(snapshot),
            () => Effect.sync(() => (ran = true)),
            base.peer,
          ).pipe(Effect.exit)
          expect([each, exit._tag, released - before, ran]).toEqual([each, "Success", 1, true])
        }
      }),
  )
})
