import { expect } from "bun:test"
import { Effect, Fiber, Stream } from "effect"
import { AbsolutePath } from "@opencode/schema/schema"
import { Project } from "@opencode/schema/project"
import { Session } from "@opencode/schema/session"
import { ContextFigure } from "@opencode/core/acf/context/figure"
import { Location } from "@opencode/core/location"
import { ContextFixture } from "./fixture"
import { testEffect } from "../../lib/effect"

const it = testEffect(ContextFixture.layer)

it.effect("figure keeps the latest session value and publishes only a located ephemeral observation", () =>
  Effect.gen(function* () {
    const f = yield* ContextFixture.seed()
    const directory = AbsolutePath.make("C:/cp097")
    const figures = yield* ContextFigure.make().pipe(
      Effect.provideService(Location.Service, {
        directory,
        project: { id: Project.ID.global, directory, canonical: directory },
      }),
    )
    expect(figures.get(f.id)).toBeUndefined()
    const revision = yield* f.store.session(f.id)
    const waiting = yield* f.bus
      .subscribe(ContextFigure.Updated)
      .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild({ startImmediately: true }))
    const first = { figure: 120, limit: 1000, status: "active" } as const
    const last = { figure: 80, limit: 1000, status: "failing" } as const
    yield* figures.set(f.id, first)
    yield* figures.set(f.id, last)
    const events = yield* Fiber.join(waiting)
    expect(figures.get(f.id)).toEqual(last)
    expect(events.map((event) => event.data)).toEqual([
      { sessionID: f.id, ...first },
      { sessionID: f.id, ...last },
    ])
    expect(events.every((event) => event.durable === undefined && event.location?.directory === directory)).toBe(true)
    const other = Session.ID.make("ses_figure_other")
    yield* figures.set(other, first)
    figures.delete(f.id)
    expect(figures.get(f.id)).toBeUndefined()
    expect(figures.get(other)).toEqual(first)
    expect(yield* f.store.session(f.id)).toEqual(revision)
  }),
)
