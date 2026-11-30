// ACF: CP-ocp-113 slice 8, C20-COMPOSITION (§10.5; the co-owner's condition on its C20 AGREE): K's own `peerTx` over
// N-07's composed provider. N's real bootstrap attaches home A of N's real store and hands K its `active` fact with the
// transport's surface; K's `peerTx`, on Core's real driver, takes that surface's `validity`. A commit holds N's real
// guard through the transaction (N's own writer cannot retire the peer meanwhile) and releases it after; a body's
// error rolls back and releases; an interruption in the mask's gap runs no body and releases. Then the same on the
// real service: K built by `AcfInterlink.configured` from that fixed input with the carrier's `kernel` part, and a
// holder's return through the real `interlink` tool. Synthetic IDs only.
import { afterAll, expect } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { eq } from "drizzle-orm"
import { Cause, Deferred, Effect, Exit, Fiber, Scope } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import type { ActiveNetwork, KCut } from "@opencode/core/acf/interlink/contract"
import { InterlinkNetworkBootstrap } from "@opencode/core/acf/interlink/network/bootstrap"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { Database } from "@opencode/core/database/database"
import { Instance } from "@opencode/core/instance/service"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionStore } from "@opencode/core/session/store"
import { tmpdirScoped } from "../../../fixture/tmpdir"
import { testEffect } from "../../../lib/effect"
import { call, location, nodeList, party, replacements, text, withDir } from "../harness"
import { actualValidity } from "../network/identity.fixtures"
import { addEnd, holder, revoke, storeFixture, type StoreFixture } from "../network/store.fixtures"
import { InterlinkPeerScope, InterlinkPeerTables, parts, peerRow, receipt, routes, scope } from "./harness"

const Scopes = InterlinkPeerTables.ScopeTable
const Rows = InterlinkPeerTables.PeerInterlinkTable

/** Home A of N's real store, booted through N-07's real bootstrap: its fixed `active` input, N's composed surface. */
const composed = Effect.gen(function* () {
  const root = yield* tmpdirScoped("k-compose-").pipe(Effect.orDie)
  const f = yield* Effect.acquireRelease(
    Effect.promise(() => storeFixture(root.path, {}, { validity: actualValidity(), clock: () => Date.now() })),
    (fixture) => Effect.sync(() => fixture.vault.close()),
  )
  f.leaseA.release()
  const lease = f.vault.lease(f.pathsA.home, holder("service"))
  if ("type" in lease) return yield* Effect.die(new Error("Fixture lease unexpectedly busy"))
  const prepared = { vault: f.vault, reference: f.referenceA, paths: f.pathsA, controls: {} }
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => InterlinkNetworkBootstrap.release(prepared, lease).catch(() => {})),
  )
  const fixed = yield* InterlinkNetworkBootstrap.handle(prepared, lease).bootstrap(yield* Scope.Scope)
  if (fixed.fact.type !== "active")
    return yield* Effect.die(new Error(`expected an active fact, got ${fixed.fact.type}`))
  return { f, fixed: fixed as ActiveNetwork }
})

/** Whether N's registry guard is free now: a real read that is not busy, released at once. */
const free = (f: StoreFixture) => {
  const read = f.vault.read()
  if ("type" in read) return false
  read.release()
  return true
}

/** Whether N's own writer could publish home B's retirement now (it needs the same guard). */
const retirable = (f: StoreFixture) =>
  f.vault.publish(f.leaseB, f.registry.generation, addEnd(f, revoke(f, f.b))).type === "published"

routes.live(
  "C20-COMPOSITION: K's peerTx over N-07's composed provider holds N's real guard through its transaction and releases it after a commit, a body's error and an interruption in the mask's gap",
  () =>
    Effect.gen(function* () {
      const { f, fixed } = yield* composed
      const reached = yield* Deferred.make<void>()
      const held = yield* Deferred.make<void>()
      let hold = false
      const made = yield* parts("classified", {
        fact: fixed.fact,
        validity: fixed.validity,
        labels: fixed.labels,
        cut: (name) =>
          name === "k.tx.after-take" && hold
            ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(held)))
            : Effect.void,
      })
      // The composed surface is N's, not a double: its read of B is N's real verdict of the relationship.
      const read = yield* fixed.validity(f.b.serviceID, f.context)
      if ("type" in read) return yield* Effect.die(new Error("expected a validated snapshot"))
      expect(read.value.type).toBe("valid")
      expect(free(f)).toBe(false)
      read.release()
      expect(free(f)).toBe(true)
      const db = made.base.db
      const write = (service: string) =>
        db
          .insert(Scopes)
          .values({
            peer_service: service,
            context: f.context,
            admission: "adm_fixture",
            own_admission: "adm_fixture_own",
            epoch: 1,
            state: "valid",
            since: 1,
          })
          .run()
          .pipe(Effect.orDie)
      const stored = (service: string) =>
        db
          .select()
          .from(Scopes)
          .where(eq(Scopes.peer_service, service))
          .all()
          .pipe(
            Effect.orDie,
            Effect.map((rows) => rows.length),
          )
      const tx = <A>(body: () => Effect.Effect<A>) =>
        InterlinkPeerScope.peerTx(made.base.atomically, fixed.validity(f.b.serviceID, f.context), body, made.base.peer)
      // A commit: N's guard is held through the body, so N's own writer cannot retire the peer meanwhile.
      const during: boolean[] = []
      yield* tx(() =>
        write("srv_fixture_commit").pipe(Effect.andThen(Effect.sync(() => during.push(free(f), retirable(f))))),
      )
      expect(during).toEqual([false, false])
      expect(free(f)).toBe(true)
      expect(yield* stored("srv_fixture_commit")).toBe(1)
      // A body's error: rolled back, and released.
      const failed = yield* tx(() =>
        write("srv_fixture_error").pipe(Effect.andThen(Effect.die(new Error("the body failed (fixture)")))),
      ).pipe(Effect.exit)
      expect(failed._tag).toBe("Failure")
      expect(free(f)).toBe(true)
      expect(yield* stored("srv_fixture_error")).toBe(0)
      // An interruption in the mask's gap, with N's real guard taken and its release not yet registered: the body
      // never runs, and the guard is released.
      hold = true
      let ran = false
      const fiber = yield* tx(() => Effect.sync(() => (ran = true))).pipe(Effect.forkChild)
      yield* Deferred.await(reached)
      expect(free(f)).toBe(false)
      const interrupting = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Effect.yieldNow
      yield* Deferred.succeed(held, undefined)
      yield* Fiber.join(interrupting)
      expect(ran).toBe(false)
      expect(free(f)).toBe(true)
      // Control: with the guard free, N's own writer publishes the retirement, so its refusals above were the guard's.
      expect(retirable(f)).toBe(true)
    }),
)

routes.live(
  "K-T-SEAMS' commit cut (K-FI-H2a, NH7, BARRIER; slice 8): `k.tx.before-commit` holds the transaction open with N's real guard after the body; released it commits, failed or interrupted there it rolls back, and the guard is released each time",
  () =>
    Effect.gen(function* () {
      const { f, fixed } = yield* composed
      let at: (() => Effect.Effect<void>) | undefined
      const wrote: string[] = []
      const made = yield* parts("classified", {
        fact: fixed.fact,
        validity: fixed.validity,
        cut: (name) => (name === "k.tx.before-commit" && at !== undefined ? at() : Effect.void),
      })
      const db = made.base.db
      const write = (service: string) =>
        db
          .insert(Scopes)
          .values({
            peer_service: service,
            context: f.context,
            admission: "adm_fixture",
            own_admission: "adm_fixture_own",
            epoch: 1,
            state: "valid",
            since: 1,
          })
          .run()
          .pipe(Effect.orDie)
      const stored = (service: string) =>
        db
          .select()
          .from(Scopes)
          .where(eq(Scopes.peer_service, service))
          .all()
          .pipe(
            Effect.orDie,
            Effect.map((rows) => rows.length),
          )
      const tx = (service: string) =>
        InterlinkPeerScope.peerTx(
          made.base.atomically,
          fixed.validity(f.b.serviceID, f.context),
          () => write(service).pipe(Effect.andThen(Effect.sync(() => void wrote.push(service)))),
          made.base.peer,
        )
      const hold = () => {
        const reached = Deferred.makeUnsafe<void>()
        const held = Deferred.makeUnsafe<void>()
        at = () => Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(held)))
        return { reached, held }
      }
      // Held after the body: the transaction is open and N's guard held, so N's own writer cannot publish.
      const first = hold()
      const fiber = yield* tx("srv_fixture_barrier").pipe(Effect.forkChild)
      yield* Deferred.await(first.reached)
      expect([free(f), retirable(f)]).toEqual([false, false])
      // The body has run: the cut is after it.
      expect(wrote).toEqual(["srv_fixture_barrier"])
      yield* Deferred.succeed(first.held, undefined)
      yield* Fiber.join(fiber)
      expect(free(f)).toBe(true)
      expect(yield* stored("srv_fixture_barrier")).toBe(1)
      // A failing cut there: the body's write rolls back, and the guard is released.
      at = () => Effect.die(new Error("the cut failed (fixture)"))
      expect((yield* tx("srv_fixture_cut_failed").pipe(Effect.exit))._tag).toBe("Failure")
      expect(free(f)).toBe(true)
      expect(yield* stored("srv_fixture_cut_failed")).toBe(0)
      // An interruption there: the same.
      const second = hold()
      const interrupted = yield* tx("srv_fixture_cut_interrupted").pipe(Effect.forkChild)
      yield* Deferred.await(second.reached)
      expect(free(f)).toBe(false)
      yield* Fiber.interrupt(interrupted)
      expect(free(f)).toBe(true)
      expect(yield* stored("srv_fixture_cut_interrupted")).toBe(0)
      at = undefined
    }),
)
// ---- The real service: K built from N-07's fixed input, the carrier's `kernel` part, the real tool ------------------
const serviceRoot = await mkdtemp(path.join(os.tmpdir(), "k-compose-service-"))
const real = await storeFixture(serviceRoot, {}, { validity: actualValidity(), clock: () => Date.now() })
real.leaseA.release()
const realLease = real.vault.lease(real.pathsA.home, holder("service"))
if ("type" in realLease) throw new Error("Fixture lease unexpectedly busy")
const realPrepared = { vault: real.vault, reference: real.referenceA, paths: real.pathsA, controls: {} }
const bootScope = Effect.runSync(Scope.make())
const realFixed = await Effect.runPromise(
  InterlinkNetworkBootstrap.handle(realPrepared, realLease).bootstrap(bootScope),
)
afterAll(async () => {
  await Effect.runPromise(Scope.close(bootScope, Exit.void))
  await InterlinkNetworkBootstrap.release(realPrepared, realLease).catch(() => {})
  real.vault.close()
  await rm(serviceRoot, { recursive: true, force: true })
})

/** The one cut a step arms: it acts once, at its name, and every other cut passes. */
let armed: { readonly name: KCut; readonly act: () => Effect.Effect<void> } | undefined
const kernel = {
  cut: (name: KCut) => {
    if (armed === undefined || armed.name !== name) return Effect.void
    const { act } = armed
    armed = undefined
    return act()
  },
}
const enrolled = testEffect(
  AppNodeBuilder.build(LayerNode.group([...nodeList, SessionStore.node, SessionInbox.node, Instance.node]), [
    ...replacements({ enabled: true, network: realFixed, test: kernel }),
  ]),
)

enrolled.live(
  "C20-COMPOSITION on the real service: a holder's return through the real tool holds N's real guard through K's transaction and releases it after a commit, a failing cut after the take and an interruption in the mask's gap",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const f = real
        expect(realFixed.fact.type).toBe("active")
        const service = yield* AcfInterlink.Service
        yield* service.boot
        for (let at = 0; at < 400 && (yield* service.peerState).readiness !== "classified"; at++)
          yield* Effect.sleep("5 millis")
        expect((yield* service.peerState).readiness).toBe("classified")
        const b = yield* party(yield* location(dir), "principal")
        const database = yield* Database.Service
        const base = { db: database.db } as never
        // The relationship as N's real registry has it, and three peer tasks B holds from home B.
        const read = yield* (realFixed as ActiveNetwork).validity(f.b.serviceID, f.context)
        if ("type" in read || read.value.type !== "valid") return yield* Effect.die(new Error("expected a valid read"))
        read.release()
        yield* scope(base, {
          service: f.b.serviceID,
          context: f.context,
          admission: read.value.admission,
          own_admission: read.value.ownAdmission,
        })
        const tasks = ["msg_000000000000FixtureCmp01", "msg_000000000000FixtureCmp02", "msg_000000000000FixtureCmp03"]
        const Receipts = InterlinkPeerTables.ReceiptTable
        for (const task of tasks) {
          yield* peerRow(base, {
            id: task,
            kind: "task",
            recipient: b.session.id,
            admitted: "read",
            service: f.b.serviceID,
            context: f.context,
          })
          // B's accepted receipt for it, under home B's relationship.
          yield* receipt(base, { id: task, kind: "task", decision: "accepted", sessionID: b.session.id })
          yield* database.db
            .update(Receipts)
            .set({ peer_service: f.b.serviceID, context: f.context })
            .where(eq(Receipts.id, task as never))
            .run()
            .pipe(Effect.orDie)
        }
        const returns = database.db.select().from(InterlinkPeerTables.OutboxTable).all().pipe(Effect.orDie)
        const back = (task: string) => call(b, "interlink", { kind: "return", task, prompt: `done ${task}` })
        /** The held task's native row: still open with no return when the return did not commit. */
        const held = (task: string) =>
          database.db
            .select({ state: Rows.state, return_id: Rows.return_id })
            .from(Rows)
            .where(eq(Rows.id, task as never))
            .get()
            .pipe(Effect.orDie)

        // A commit: the guard is held from the take, so N's own writer cannot retire the peer meanwhile.
        const during: boolean[] = []
        armed = { name: "k.tx.after-snapshot", act: () => Effect.sync(() => void during.push(free(f), retirable(f))) }
        const committed = text(yield* back(tasks[0]!))
        expect(during).toEqual([false, false])
        expect(free(f)).toBe(true)
        expect((yield* returns).filter((row) => row.task === tasks[0])).toHaveLength(1)
        expect(committed).not.toContain("not recorded")

        expect(yield* held(tasks[0]!)).toMatchObject({ state: "returned" })

        // A failing cut after the take: the call fails with the injected defect, the transaction exits with the
        // release owed, and nothing is written: no return item, and the task still open with no return.
        armed = { name: "k.tx.after-snapshot", act: () => Effect.die(new Error("the cut failed (fixture)")) }
        const failed = yield* back(tasks[1]!).pipe(Effect.exit)
        expect(armed).toBeUndefined()
        expect(Exit.isFailure(failed) && Cause.pretty(failed.cause).includes("the cut failed (fixture)")).toBe(true)
        expect(free(f)).toBe(true)
        expect((yield* returns).filter((row) => row.task === tasks[1])).toHaveLength(0)
        expect(yield* held(tasks[1]!)).toEqual({ state: "open", return_id: null })

        // An interruption in the mask's gap, with N's real guard taken: no body runs, and the guard is released.
        const reached = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        armed = {
          name: "k.tx.after-take",
          act: () => Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release))),
        }
        const fiber = yield* back(tasks[2]!).pipe(Effect.forkChild)
        yield* Deferred.await(reached)
        expect(free(f)).toBe(false)
        const interrupting = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Effect.yieldNow
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(interrupting)
        expect(free(f)).toBe(true)
        expect((yield* returns).filter((row) => row.task === tasks[2])).toHaveLength(0)
        expect(yield* held(tasks[2]!)).toEqual({ state: "open", return_id: null })
        // Control: with the guard free, N's own writer publishes the retirement.
        expect(retirable(f)).toBe(true)
      }),
    ),
)
