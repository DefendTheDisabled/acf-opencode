// ACF: CP-ocp-113 slice 6 (K 2.8.7, 2.8.0, 2.4a, 2.8.2; C20). K's own composition over N's real store (CP-ocp-114's
// N-02): `peerTx` and the worker's reread with N's real `Provider.validity` and registry guard, on Core's real
// driver; a relationship's end and a retired home's fact read from N's real registry. N's own driver tests assert a
// replica of K's order (`withSnapshot`); these pin K's composition itself. One discriminating pair per condition, with
// mutants where it is subtle. Synthetic IDs only.
import { expect } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { eq } from "drizzle-orm"
import { Deferred, Effect, Fiber } from "effect"
import type { InterlinkNetworkStore } from "@opencode/core/acf/interlink/network/store"
import { tmpdirScoped } from "../../../fixture/tmpdir"
import { addEnd, attach, publish, revoke, storeFixture, type StoreFixture } from "../network/store.fixtures"
import { InterlinkPeerScope, InterlinkPeerTables, parts, peerRow, routes, rowOf, scope, session } from "./harness"

const Scopes = InterlinkPeerTables.ScopeTable
/** Real time for a forked fiber to reach its next wait. */
const tick = Effect.promise(() => Bun.sleep(30))

/** N's real store with two homes of one host (N-02's fixture), closed at the end: a stranded guard fails the close. */
const store = Effect.gen(function* () {
  const root = yield* tmpdirScoped("k-store-").pipe(Effect.orDie)
  return yield* Effect.acquireRelease(
    Effect.promise(() => storeFixture(root.path)),
    (f) => Effect.sync(() => f.vault.close()),
  )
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

/** The admission pair N's real registry gives home A's relationship with home B. */
const pairOf = (f: StoreFixture, provider: InterlinkNetworkStore.Provider) =>
  Effect.gen(function* () {
    const read = yield* provider.validity(f.b.serviceID, f.context)
    if ("type" in read || read.value.type !== "valid") return yield* Effect.die(new Error("expected a valid read"))
    read.release()
    return read.value
  })

routes.live(
  "K-T-RELEASE on N's real store and Core's driver: K's own peerTx holds N's guard through its transaction and releases it after a commit, a body's error and an interruption at the cut (C20 (b))",
  () =>
    Effect.gen(function* () {
      const f = yield* store
      const provider = attach(f)
      const reached = yield* Deferred.make<void>()
      const held = yield* Deferred.make<void>()
      let hold = false
      const made = yield* parts("classified", {
        fact: provider.fact,
        validity: provider.validity,
        cut: (name) =>
          name === "k.tx.after-take" && hold
            ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(held)))
            : Effect.void,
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
      const tx = <A>(body: () => Effect.Effect<A>) =>
        InterlinkPeerScope.peerTx(
          made.base.atomically,
          provider.validity(f.b.serviceID, f.context),
          body,
          made.base.peer,
        )
      // A commit: the guard is held through the body, so N's own writer cannot retire the peer meanwhile.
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
      // An interruption in the mask's gap, with the real guard taken and its release not yet registered: the body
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
    }),
)

routes.live(
  "K-T-LOCKORDER pair on N's real store: a K transaction waits for the database's permit before it takes N's guard (C20 (a)); the worker's reread releases the guard before its re-drive waits for the permit (K 2.4a)",
  () =>
    Effect.gen(function* () {
      const f = yield* store
      const provider = attach(f)
      const inside = yield* Deferred.make<void>()
      const hold = yield* Deferred.make<void>()
      let arm = false
      let started: Effect.Effect<void> = Effect.void
      const made = yield* parts("linked", {
        fact: provider.fact,
        // Once armed, a native transaction takes the permit while N's guard is still held by the read.
        validity: (service, context) =>
          provider.validity(service, context).pipe(
            Effect.tap(() => {
              if (!arm) return Effect.void
              arm = false
              return started
            }),
          ),
      })
      // (a) A peer transaction queued behind a native one holds nothing of N's while it waits.
      const first = yield* made.base
        .atomically(Deferred.succeed(inside, undefined).pipe(Effect.andThen(Deferred.await(hold))))
        .pipe(Effect.forkChild)
      yield* Deferred.await(inside)
      let guarded: boolean | undefined
      const k = yield* InterlinkPeerScope.peerTx(
        made.base.atomically,
        provider.validity(f.b.serviceID, f.context),
        () => Effect.sync(() => (guarded = !free(f))),
      ).pipe(Effect.forkChild)
      yield* tick
      expect(guarded).toBeUndefined()
      expect(free(f)).toBe(true)
      yield* Deferred.succeed(hold, undefined)
      yield* Fiber.join(first)
      yield* Fiber.join(k)
      expect(guarded).toBe(true)
      expect(free(f)).toBe(true)
      // (b) The reread: its read returns while a native transaction takes the permit; the re-drive then waits for it.
      const pair = yield* pairOf(f, provider)
      const holder = yield* session
      yield* scope(made.base, {
        service: f.b.serviceID,
        context: f.context,
        admission: pair.admission,
        own_admission: pair.ownAdmission,
      })
      const input = "msg_fixture_store_order"
      yield* peerRow(made.base, {
        id: input,
        kind: "message",
        recipient: holder,
        service: f.b.serviceID,
        context: f.context,
      })
      made.base.peer.rereads.add(InterlinkPeerScope.scopeKey(f.b.serviceID, f.context))
      const second = { inside: yield* Deferred.make<void>(), hold: yield* Deferred.make<void>() }
      started = made.base
        .atomically(Deferred.succeed(second.inside, undefined).pipe(Effect.andThen(Deferred.await(second.hold))))
        .pipe(Effect.forkIn(made.base.scope), Effect.andThen(Deferred.await(second.inside)))
      arm = true
      const pass = yield* made.worker.pass.pipe(Effect.forkChild)
      yield* Deferred.await(second.inside)
      yield* tick
      expect(free(f)).toBe(true)
      yield* Deferred.succeed(second.hold, undefined)
      yield* Fiber.join(pass)
      expect((yield* rowOf(made.base, input))?.admitted).toBe("admitted")
      expect(free(f)).toBe(true)
    }),
)

routes.live(
  "K-T-LOCKORDER source: every N read outside N's own folder is peerTx's (permit, then guard) or the reread's (no transaction, released at once); nothing outside it imports N's store (C20 (a))",
  () =>
    Effect.sync(() => {
      const src = join(import.meta.dir, "../../../../src")
      const reads: string[] = []
      for (const file of new Bun.Glob("**/*.ts").scanSync({ cwd: src })) {
        const path = file.replaceAll("\\", "/")
        if (path.startsWith("acf/interlink/network/")) continue
        const lines = readFileSync(join(src, file), "utf8").split(/\r?\n/)
        expect(lines.some((line) => /from ".*network\/store(\.js)?"/.test(line))).toBe(false)
        lines.forEach((line, index) => {
          const code = line.trim()
          if (code.startsWith("*") || code.startsWith("//") || !/\bvalidity\(/.test(code)) return
          const previous = lines[index - 1]?.trim() ?? ""
          const before = lines[index - 2]?.trim() ?? ""
          // An agent's own call reads through `peerTxPatient` (slice 8), which is `peerTx` on every try, checked below.
          const ok =
            code.startsWith("validity(") &&
            ((previous === "atomically," && (before.endsWith("peerTx(") || before.endsWith("peerTxPatient("))) ||
              (path === "acf/interlink/peer/worker.ts" && previous.endsWith("Effect.acquireUseRelease(")))
          if (!ok) reads.push(`${path}:${index + 1}: ${code}`)
        })
      }
      expect(reads).toEqual([])
      // `peerTxPatient` reads N only through `peerTx`, once per try, and waits between tries with nothing held.
      const scopeFile = readFileSync(join(src, "acf/interlink/peer/scope.ts"), "utf8")
      const patient = scopeFile.slice(
        scopeFile.indexOf("export const peerTxPatient"),
        scopeFile.indexOf("// ---- The admission guard"),
      )
      expect(patient.match(/peerTx\(atomically, validity, body, peer\)/g)?.length).toBe(2)
      expect(patient.match(/\bvalidity\(/g)).toBeNull()
    }),
)

/** A pending peer message in A's relationship with B, under the pair N's real registry gives, due for a reread. */
const waiting = (f: StoreFixture, provider: InterlinkNetworkStore.Provider, input: string) =>
  Effect.gen(function* () {
    const pair = yield* pairOf(f, provider)
    const made = yield* parts("linked", {
      fact: provider.fact,
      validity: provider.validity,
      peer: { rereadSteps: [0], rereadEveryMs: 0 },
    })
    const holder = yield* session
    yield* scope(made.base, {
      service: f.b.serviceID,
      context: f.context,
      admission: pair.admission,
      own_admission: pair.ownAdmission,
    })
    yield* peerRow(made.base, {
      id: input,
      kind: "message",
      recipient: holder,
      service: f.b.serviceID,
      context: f.context,
    })
    made.base.peer.rereads.add(InterlinkPeerScope.scopeKey(f.b.serviceID, f.context))
    const relationship = () =>
      made.base.db.select().from(Scopes).where(eq(Scopes.peer_service, f.b.serviceID)).get().pipe(Effect.orDie)
    return { made, relationship }
  })

routes.live(
  "K-FI-NH12 (k) on N's real store: a busy read leaves the input parked and retried; once the guard is free the re-drive reads first and admits it",
  () =>
    Effect.gen(function* () {
      const f = yield* store
      const provider = attach(f)
      const input = "msg_fixture_store_busy"
      const { made, relationship } = yield* waiting(f, provider, input)
      // Another holder keeps N's guard: the reread is `Busy`.
      const other = yield* provider.validity(f.b.serviceID, f.context)
      if ("type" in other) return yield* Effect.die(new Error("expected a snapshot"))
      yield* made.worker.pass
      expect((yield* rowOf(made.base, input))?.admitted).toBe("pending")
      expect(made.base.peer.rereads.has(InterlinkPeerScope.scopeKey(f.b.serviceID, f.context))).toBe(true)
      other.release()
      yield* made.worker.pass
      expect((yield* rowOf(made.base, input))?.admitted).toBe("admitted")
      expect((yield* relationship())?.state).toBe("valid")
    }),
)

routes.live(
  "K-FI-NH12 (j) on N's real store: with the peer's retirement in N's registry, the re-drive reads first, applies the end N reports for the stored pair and withdraws the input; it is never admitted",
  () =>
    Effect.gen(function* () {
      const f = yield* store
      const provider = attach(f)
      const input = "msg_fixture_store_ended"
      const { made, relationship } = yield* waiting(f, provider, input)
      publish(f, addEnd(f, revoke(f, f.b)))
      yield* made.worker.pass
      const row = yield* rowOf(made.base, input)
      expect(row?.admitted).toBe("withdrawn")
      const ended = yield* relationship()
      expect(ended?.state).toBe("ended")
      expect(ended?.end_cause).toBe("other")
      expect(ended?.swept).toBe(true)
    }),
)

routes.live(
  "K-FI-NH1 (h), (h2) on N's real store: a retired home's fact names the admission N reported while it was active, so its scopes end from the fact with no read; a scope under another own admission stays parked",
  () =>
    Effect.gen(function* () {
      const f = yield* store
      const active = attach(f)
      const pair = yield* pairOf(f, active)
      publish(f, addEnd(f, revoke(f, f.a)))
      const retired = attach(f)
      if (retired.fact.type !== "retired") return yield* Effect.die(new Error("expected a retired fact"))
      expect(retired.fact.own.admission).toBe(pair.ownAdmission)
      let reads = 0
      const made = yield* parts("stored", {
        fact: retired.fact,
        validity: (service, context) => Effect.suspend(() => ((reads += 1), retired.validity(service, context))),
      })
      yield* scope(made.base, {
        service: f.b.serviceID,
        context: f.context,
        admission: pair.admission,
        own_admission: pair.ownAdmission,
      })
      const restored = "srv_fixture_restored_journal"
      yield* scope(made.base, {
        service: restored,
        context: f.context,
        admission: "adm_fixture_restored",
        own_admission: "adm_fixture_restored_own",
      })
      yield* made.boot.classify
      const rows = yield* made.base.db.select().from(Scopes).all().pipe(Effect.orDie)
      const matched = rows.find((row) => row.peer_service === f.b.serviceID)
      expect(matched?.state).toBe("ended")
      expect(matched?.end_cause).toBe("other")
      expect(JSON.stringify(matched?.reason)).toContain(retired.fact.endRecordID)
      expect(rows.find((row) => row.peer_service === restored)?.state).toBe("valid")
      expect(made.base.peer.rereads.size).toBe(0)
      expect(reads).toBe(0)
      expect(made.base.peer.readiness).toBe("classified")
    }),
)
