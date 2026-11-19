import { expect } from "bun:test"
import { Effect } from "effect"
import { eq } from "drizzle-orm"
import { SessionMessage } from "@opencode/schema/session-message"
import type { Instance } from "@opencode/core/instance/service"
import { Location } from "@opencode/core/location"
import { ContextFigure } from "@opencode/core/acf/context/figure"
import { ContextHooks } from "@opencode/core/acf/context/hooks"
import { ContextMeter } from "@opencode/core/acf/context/meter"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextRelease } from "@opencode/core/acf/context/release"
import { ContextTransfer } from "@opencode/core/acf/context/transfer"
import { ContextSessionTable } from "@opencode/core/acf/context/tables"
import { ContextFixture } from "./fixture"
import { testEffect } from "../../lib/effect"

const it = testEffect(ContextFixture.layer)

it.effect("fresh attach reads a located latest figure without owner calls; absent and cold paths stay raw", () =>
  Effect.gen(function* () {
    const f = yield* ContextFixture.seed()
    const info = (yield* f.raw.get(f.id))!
    const figures = yield* ContextFigure.make().pipe(Effect.provideService(Location.Service, info.location))
    const instances: Instance.Interface = {
      live: () => Effect.succeed(true),
      provide: () => (effect) => effect.pipe(Effect.provideService(ContextFigure.Service, figures)) as never,
    }
    expect(yield* ContextMeter.attach(instances, info)).toEqual(info)
    yield* figures.set(f.id, { figure: 42, limit: 100, status: "failing" })
    expect(yield* ContextMeter.attach(instances, info)).toEqual({
      ...info,
      acfContextFigure: { figure: 42, limit: 100, status: "failing" },
    })
    const cold: Instance.Interface = {
      live: () => Effect.succeed(false),
      provide: () => () => Effect.die("cold attach booted plugins"),
    }
    expect(yield* ContextMeter.attach(cold, info)).toEqual(info)
  }),
)

it.effect("fresh attach reads present owner status and omits a cached figure while the session is not enrolled", () =>
  Effect.gen(function* () {
    const f = yield* ContextFixture.seed()
    const info = (yield* f.raw.get(f.id))!
    const figures = yield* ContextFigure.make().pipe(Effect.provideService(Location.Service, info.location))
    yield* figures.set(f.id, { figure: 42, limit: 100, status: "active" })
    const release = yield* ContextRelease.make().pipe(Effect.provideService(ContextOwners.Service, f.owners))
    const instances: Instance.Interface = {
      live: () => Effect.succeed(true),
      provide: () => (effect) =>
        effect.pipe(
          Effect.provideService(ContextFigure.Service, figures),
          Effect.provideService(ContextRelease.Service, release),
        ) as never,
    }
    // No enrollment means that no managed preparation can have supplied the cached figure.
    expect((yield* release.status(f.id)).enrolled).toBe(false)
    expect(Object.hasOwn(yield* ContextMeter.attach(instances, info), "acfContextFigure")).toBe(false)
    yield* ContextFixture.enroll(f)
    expect((yield* release.status(f.id)).enrolled).toBe(true)
    f.owners.failed(f.id, "project")
    f.owners.failed(f.id, "project")
    expect((yield* ContextMeter.attach(instances, info)).acfContextFigure?.status).toBe("failing")
  }),
)

it.effect(
  "native mode hides a still-cached owner figure while preserving read-only ownership status",
  () =>
    Effect.gen(function* () {
      const f = yield* ContextFixture.seed()
      yield* ContextFixture.enroll(f)
      const info = (yield* f.raw.get(f.id))!
      const figures = yield* ContextFigure.make().pipe(Effect.provideService(Location.Service, info.location))
      yield* figures.set(f.id, { figure: 42, limit: 100, status: "active" })
      const release = yield* ContextRelease.make().pipe(Effect.provideService(ContextOwners.Service, f.owners))
      const instances: Instance.Interface = {
        live: () => Effect.succeed(true),
        provide: () => (effect) =>
          effect.pipe(
            Effect.provideService(ContextFigure.Service, figures),
            Effect.provideService(ContextRelease.Service, release),
          ) as never,
      }
      expect((yield* release.status(f.id)).mode).toBe("managed")
      expect((yield* ContextMeter.attach(instances, info)).acfContextFigure?.figure).toBe(42)
      // This isolates the pointer consumer; materializing a real boundary is P2-2's separate fidelity obligation.
      yield* f.db
        .update(ContextSessionTable)
        .set({ handover_id: SessionMessage.ID.fromEvent(f.first.id) })
        .where(eq(ContextSessionTable.session_id, f.id))
        .run()
      expect(yield* release.status(f.id)).toMatchObject({ enrolled: true, owner: "icm", mode: "native" })
      expect(yield* ContextMeter.attach(instances, info)).toEqual(info)
    }),
)

it.effect("transfer import lifecycle uses the bounded wrapper and reconciles failures without resetting state", () =>
  Effect.gen(function* () {
    const f = yield* ContextFixture.seed()
    yield* ContextFixture.enroll(f)
    const events: string[] = []
    const state = yield* f.store.session(f.id)
    yield* f.owners.register(
      "icm",
      ContextFixture.registration({
        hooks: {
          ...ContextFixture.hooks,
          lifecycle: (event) =>
            Effect.gen(function* () {
              expect(yield* f.store.session(f.id)).toEqual(state)
              events.push(event.type)
              if (event.type === "import") yield* Effect.die("callback failure")
            }),
        },
      }),
    )
    const hooks = yield* ContextHooks.make().pipe(Effect.provideService(ContextOwners.Service, f.owners))
    const instances: Instance.Interface = {
      live: () => Effect.succeed(true),
      provide: () => (effect) => effect.pipe(Effect.provideService(ContextHooks.Service, hooks)) as never,
    }
    yield* ContextTransfer.notify(instances, (yield* f.raw.get(f.id))!, state!.revision)
    expect(f.owners.status(state)).toBe("active")
    yield* ContextTransfer.notify(instances, (yield* f.raw.get(f.id))!, state!.revision)
    expect(f.owners.status(state)).toBe("failing")
    yield* hooks.reconcile(state!)
    expect(events).toEqual(["import", "import", "reconcile"])
    expect(f.owners.status(state)).toBe("active")
    expect(yield* f.store.session(f.id)).toEqual(state)
  }),
)
