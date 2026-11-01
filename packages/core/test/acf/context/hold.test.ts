import { expect } from "bun:test"
import { Effect } from "effect"
import { Session } from "@opencode/schema/session"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { ContextHold } from "@opencode/core/acf/context/hold"
import { authenticated, measured, middleware, raw } from "../../fixture/cache-hold"
import { PluginTestLayer } from "../../plugin/fixture"
import { testEffect } from "../../lib/effect"

const it = testEffect(PluginTestLayer)

it.effect("capture and acceptance both reach the replacement attempt through the same delegate", () =>
  Effect.gen(function* () {
    const holds = yield* CacheHold.make({ ...CacheHold.defaults, enabled: true })
    const id = Session.ID.make("ses_replacement")
    const tracked = yield* ContextHold.acquire(holds, id)
    const delegate = tracked.attempt!
    const before = holds.epoch(id)
    yield* holds.invalidate(id, "context.committed")
    expect(holds.epoch(id)).not.toBe(before)
    yield* tracked.refresh
    expect(tracked.attempt).toBe(delegate)
    expect(holds.outstanding(id)).toBe(1)
    yield* delegate.capture(raw, authenticated, middleware, 0)
    expect(holds.stats().pending).toBe(1)
    expect(yield* delegate.accept(true, measured)).toBe(true)
    expect(holds.get(id)).toBeDefined()
    yield* delegate.close
    expect(holds.outstanding(id)).toBe(0)
  }),
)

it.effect("an unchanged epoch does not reacquire, and a preparation refresh can acquire only once", () =>
  Effect.gen(function* () {
    const holds = yield* CacheHold.make({ ...CacheHold.defaults, enabled: true })
    const id = Session.ID.make("ses_hold_budget")
    const observed = { count: 0 }
    const tracked = yield* ContextHold.acquire(
      {
        ...holds,
        acquire: (id) => {
          observed.count++
          return holds.acquire(id)
        },
      },
      id,
    )
    yield* tracked.refresh
    expect(observed.count).toBe(1)
    yield* holds.invalidate(id)
    yield* tracked.refresh
    expect(observed.count).toBe(2)
    yield* holds.invalidate(id)
    yield* tracked.refresh
    expect(observed.count).toBe(2)
  }),
)
