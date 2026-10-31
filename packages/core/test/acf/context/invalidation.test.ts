import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { HttpClientRequest } from "effect/http"
import { TestClock } from "effect/testing"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { CacheHoldInvalidation } from "@opencode/core/acf/cache-hold/invalidation"
import { Bus } from "@opencode/core/bus"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { Session } from "@opencode/core/session"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { AbsolutePath } from "@opencode/schema/schema"
import { Workspace } from "@opencode/schema/workspace"
import { authenticated, measured, middleware, raw, setup } from "../../fixture/cache-hold"
import { PluginTestLayer } from "../../plugin/fixture"
import { testEffect } from "../../lib/effect"

const it = testEffect(Layer.effect(Job.Service, Job.make).pipe(Layer.provideMerge(PluginTestLayer)))

it.effect(
  "the shared invalidator selects directory AND workspace, awaits the selected service, and forwards reason",
  () =>
    Effect.gen(function* () {
      const current = Location.Ref.make({ directory: AbsolutePath.make("C:/one") })
      const other = Location.Ref.make({ directory: AbsolutePath.make("C:/two") })
      const workspace = Location.Ref.make({ directory: current.directory, workspaceID: Workspace.ID.make("wrk_other") })
      const calls: unknown[] = []
      const sessionID = Session.ID.make("ses_route")
      for (const target of [current, other, workspace]) {
        const route = CacheHoldInvalidation.make({
          location: current,
          get: () => Effect.succeed({ location: target }),
          holds: {
            invalidate: (id, reason) =>
              Effect.sync(() => {
                calls.push(["local", id, reason])
              }),
          },
          remote: (location) =>
            Effect.sync(() => {
              calls.push(["lookup", location])
              return {
                invalidate: (id: typeof sessionID, reason?: string) =>
                  Effect.sync(() => {
                    calls.push(["remote", id, reason])
                  }),
              }
            }),
        })
        yield* route({ sessionID, reason: "context.committed" })
      }
      expect(calls).toEqual([
        ["local", sessionID, "context.committed"],
        ["lookup", other],
        ["remote", sessionID, "context.committed"],
        ["lookup", workspace],
        ["remote", sessionID, "context.committed"],
      ])
    }),
)

it.effect(
  "context lifecycle subscribers invalidate real captures, while committed remains deliberately off the subscriber",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const bus = yield* Bus.Service
      const holds = yield* CacheHold.make({ ...CacheHold.defaults, enabled: true })
      const capture = Effect.gen(function* () {
        const attempt = yield* holds.acquire(fixture.root.id)
        if (!attempt) throw new Error("Missing capture attempt")
        const body = new TextEncoder().encode(
          JSON.stringify({
            system: [{ type: "text", text: "prefix", cache_control: { type: "ephemeral", ttl: "1h" } }],
            messages: [],
          }),
        )
        yield* attempt.capture(
          HttpClientRequest.bodyUint8Array(raw, body, "application/json"),
          authenticated,
          middleware,
          0,
        )
        expect(yield* attempt.accept(true, measured)).toBe(true)
      })
      const author = yield* bus.publish(SessionEvent.Synthetic, { sessionID: fixture.root.id, text: "author" })
      const enrolled = yield* bus.publish(AcfContextEvent.Enrolled, {
        sessionID: fixture.root.id,
        owner: "icm",
        api: 1,
        template: null,
      })
      yield* TestClock.adjust(0)
      yield* capture
      const original = holds.get(fixture.root.id)
      yield* bus.publish(AcfContextEvent.Committed, {
        sessionID: fixture.root.id,
        owner: "icm",
        base: enrolled.durable.seq,
        author: { kind: "operator", messageID: SessionMessage.ID.fromEvent(author.id), seq: author.durable.seq },
        records: [],
        retire: [],
        closure: [],
        supersede: [],
        normalized: [],
        state: { version: 1, blob: false },
      })
      yield* TestClock.adjust(0)
      expect(holds.get(fixture.root.id)).toBe(original)
      yield* bus.publish(AcfContextEvent.Retired, { sessionID: fixture.root.id, ids: [], reason: "content-changed" })
      yield* TestClock.adjust(0)
      expect(holds.get(fixture.root.id)).toBeUndefined()
      yield* capture
      yield* bus.publish(AcfContextEvent.Released, { sessionID: fixture.root.id, owner: "icm" })
      yield* TestClock.adjust(0)
      expect(holds.get(fixture.root.id)).toBeUndefined()
      yield* capture
      yield* bus.publish(AcfContextEvent.Reenrolled, { sessionID: fixture.root.id, owner: "icm" })
      yield* TestClock.adjust(0)
      expect(holds.get(fixture.root.id)).toBeUndefined()
    }),
)
