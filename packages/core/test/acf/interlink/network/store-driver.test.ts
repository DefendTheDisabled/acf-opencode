// ACF: CP-ocp-114 (real permit, real N guard, external COMMIT observer and all-exit release).
import { expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { join } from "node:path"
import { tmpdir } from "../../../fixture/tmpdir.js"
import { acquisitionCuts, addEnd, attach, holder, publish, revoke, storeFixture } from "./store.fixtures.js"
import { committed, permitFree, withDriver, withSnapshot } from "./store-driver.fixtures.js"
import type { StoreFixture } from "./store.fixtures.js"
import type { Driver } from "./store-driver.fixtures.js"
import type { InterlinkNetworkStore } from "../../../../src/acf/interlink/network/store.js"

async function fixture(body: (f: StoreFixture) => Promise<void>, controls: InterlinkNetworkStore.BackendControls = {}) {
  await using root = await tmpdir("peer-driver-fixture-")
  const f = await storeFixture(root.path, controls)
  try {
    await body(f)
  } finally {
    f.vault.close()
  }
}
test("the early callback-release mutant lets retirement win before a stale SQL commit", () =>
  fixture(async (f) => {
    const provider = attach(f)
    const end = addEnd(f, revoke(f, f.b))
    await withDriver(join(f.pathsA.data, "fixture-driver.db"), (driver) =>
      driver.db
        .transaction(
          () =>
            Effect.gen(function* () {
              const snapshot = yield* provider.validity(f.b.serviceID, f.context)
              if ("type" in snapshot) return yield* Effect.die(new Error("Unexpected busy"))
              try {
                yield* driver.db.run("INSERT INTO fixture (id) VALUES (1)")
              } finally {
                // Deliberately WRONG boundary: the callback is not the real transaction exit.
                snapshot.release()
                publish(f, end)
                expect(driver.native.inTransaction).toBe(true)
                expect(committed(driver)).toBe(0)
              }
            }),
          { behavior: "immediate" },
        )
        .pipe(
          Effect.orDie,
          Effect.tap(() =>
            Effect.sync(() => {
              expect(committed(driver)).toBe(1)
              const current = f.vault.read()
              if ("type" in current) throw new Error("Unexpected busy")
              expect(current.registry.generation).toBe("2")
              current.release()
            }),
          ),
        ),
    )
  }))

function state(driver: Driver, f: StoreFixture) {
  const end = addEnd(f, revoke(f, f.b))
  return {
    transaction: driver.native.inTransaction,
    committed: committed(driver),
    permit: permitFree(driver),
    publisher: f.vault.publish(f.leaseB, f.registry.generation, end).type,
  }
}

test("C20 keeps the store fence after real COMMIT and permit release, not callback or savepoint return", () =>
  fixture(async (f) => {
    const provider = attach(f)
    const seen: Array<{ at: string; transaction: boolean; committed: number; permit: boolean; publisher: string }> = []
    await withDriver(join(f.pathsA.data, "fixture-driver.db"), (driver) => {
      const observe = (at: string) => seen.push({ at, ...state(driver, f) })
      return withSnapshot(
        driver,
        provider.validity(f.b.serviceID, f.context),
        () =>
          Effect.gen(function* () {
            yield* driver.db.run("INSERT INTO fixture (id) VALUES (1)")
            observe("body")
            yield* driver.db.transaction(() => Effect.void)
            observe("savepoint-return")
          }),
        { afterTransaction: () => observe("transaction-return"), beforeRelease: () => observe("release") },
      ).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            expect(seen).toEqual([
              { at: "body", transaction: true, committed: 0, permit: false, publisher: "busy" },
              { at: "savepoint-return", transaction: true, committed: 0, permit: false, publisher: "busy" },
              { at: "transaction-return", transaction: false, committed: 1, permit: true, publisher: "busy" },
              { at: "release", transaction: false, committed: 1, permit: true, publisher: "busy" },
            ])
            const end = addEnd(f, revoke(f, f.b))
            publish(f, end)
          }),
        ),
      )
    })
  }))

test.each(["body-error", "commit-error"] as const)("C20 releases only after the real %s rollback", (mode) =>
  fixture(async (f) => {
    const provider = attach(f)
    await withDriver(join(f.pathsA.data, "fixture-driver.db"), (driver) => {
      const seen: ReturnType<typeof state>[] = []
      const body =
        mode === "commit-error"
          ? driver.db.run("INSERT INTO fixture (id,parent) VALUES (2,99)")
          : driver.db
              .run("INSERT INTO fixture (id) VALUES (1)")
              .pipe(Effect.andThen(Effect.die(new Error("Fixture body failure"))))
      return withSnapshot(driver, provider.validity(f.b.serviceID, f.context), () => body, {
        afterTransaction: () => {
          seen.push(state(driver, f))
        },
        beforeRelease: () => {
          seen.push(state(driver, f))
        },
      }).pipe(
        Effect.exit,
        Effect.tap((exit) =>
          Effect.sync(() => {
            expect(Exit.isFailure(exit)).toBe(true)
            expect(seen).toEqual([
              { transaction: false, committed: 0, permit: true, publisher: "busy" },
              { transaction: false, committed: 0, permit: true, publisher: "busy" },
            ])
            publish(f, addEnd(f, revoke(f, f.b)))
          }),
        ),
      )
    })
  }),
)

test("C20 interruption rolls back before releasing N's successful snapshot", () =>
  fixture(async (f) => {
    const provider = attach(f)
    await withDriver(join(f.pathsA.data, "fixture-driver.db"), (driver) =>
      Effect.gen(function* () {
        const parked = yield* Deferred.make<void>()
        const seen: ReturnType<typeof state>[] = []
        const worker = yield* withSnapshot(
          driver,
          provider.validity(f.b.serviceID, f.context),
          () =>
            Effect.gen(function* () {
              yield* driver.db.run("INSERT INTO fixture (id) VALUES (1)")
              yield* Deferred.succeed(parked, undefined)
              yield* Effect.never // Deliberate interruption fixture only, not production work inside the hold.
            }),
          {
            afterTransaction: () => {
              seen.push(state(driver, f))
            },
            beforeRelease: () => {
              seen.push(state(driver, f))
            },
          },
        ).pipe(Effect.forkChild)
        yield* Deferred.await(parked)
        expect(state(driver, f)).toEqual({ transaction: true, committed: 0, permit: false, publisher: "busy" })
        yield* Fiber.interrupt(worker)
        const exit = yield* Fiber.await(worker)
        expect(Exit.hasInterrupts(exit)).toBe(true)
        expect(seen).toEqual([
          { transaction: false, committed: 0, permit: true, publisher: "busy" },
          { transaction: false, committed: 0, permit: true, publisher: "busy" },
        ])
        publish(f, addEnd(f, revoke(f, f.b)))
      }),
    )
  }))

test.each(acquisitionCuts)("C20 masks acquire+registration and releases an interrupt at N's %s", (cut) => {
  let armed = false
  let interrupt = () => {}
  return fixture(
    async (f) => {
      const provider = attach(f)
      await withDriver(join(f.pathsA.data, "fixture-driver.db"), (driver) =>
        Effect.gen(function* () {
          let bodyRan = false
          const worker = yield* Effect.withFiber((fiber) => {
            interrupt = () => fiber.interruptUnsafe()
            armed = true
            return withSnapshot(driver, provider.validity(f.b.serviceID, f.context), () =>
              Effect.sync(() => {
                bodyRan = true
              }),
            )
          }).pipe(Effect.forkChild)
          const exit = yield* Fiber.await(worker)
          expect(Exit.hasInterrupts(exit)).toBe(true)
          expect(bodyRan).toBe(false)
          expect(driver.native.inTransaction).toBe(false)
          expect(committed(driver)).toBe(0)
          expect(permitFree(driver)).toBe(true)
          publish(f, addEnd(f, revoke(f, f.b)))
        }),
      )
    },
    {
      cut: (name) => {
        if (armed && name === cut) {
          armed = false
          interrupt()
        }
      },
    },
  )
})

test("C20 Busy runs no body and does not release another reader's guard", () =>
  fixture(async (f) => {
    const provider = attach(f)
    const held = f.vault.read()
    if ("type" in held) throw new Error("Unexpected busy")
    try {
      await withDriver(join(f.pathsA.data, "fixture-driver.db"), (driver) => {
        let ran = false
        return withSnapshot(driver, provider.validity(f.b.serviceID, f.context), () =>
          Effect.sync(() => {
            ran = true
          }),
        ).pipe(
          Effect.tap((value) =>
            Effect.sync(() => {
              expect(value).toMatchObject({ type: "busy" })
              expect(ran).toBe(false)
              expect(state(driver, f)).toEqual({ transaction: false, committed: 0, permit: true, publisher: "busy" })
            }),
          ),
        )
      })
    } finally {
      held.release()
    }
    const current = f.vault.read()
    if ("type" in current) throw new Error("Unexpected busy")
    held.release() // A stale release cannot free the new owner.
    expect(f.vault.read()).toMatchObject({ type: "busy" })
    current.release()
  }))

test("native-only transactions take no N guard, even while retirement publishes", () =>
  fixture(async (f) => {
    await withDriver(join(f.pathsA.data, "fixture-driver.db"), (driver) =>
      driver.db
        .transaction(
          () =>
            Effect.gen(function* () {
              yield* driver.db.run("INSERT INTO fixture (id) VALUES (1)")
              expect(driver.native.inTransaction).toBe(true)
              expect(committed(driver)).toBe(0)
              expect(permitFree(driver)).toBe(false)
              const lease = f.vault.lease(f.pathsA.home, holder("service"))
              expect(lease).toMatchObject({ type: "busy" })
              publish(f, addEnd(f, revoke(f, f.b)))
            }),
          { behavior: "immediate" },
        )
        .pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              expect(committed(driver)).toBe(1)
              expect(permitFree(driver)).toBe(true)
            }),
          ),
        ),
    )
  }))
