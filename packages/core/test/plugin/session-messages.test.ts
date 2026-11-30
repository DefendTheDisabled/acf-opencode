import { expect } from "bun:test"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { PluginPromise } from "@opencode/core/plugin/promise"
import { Bus } from "@opencode/core/bus"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { Effect, Schema } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)
const setup = Effect.gen(function* () {
  const plugins = yield* Plugin.Service
  const context = yield* PluginHost.make(plugins, "test")
  const bus = yield* Bus.Service
  const session = yield* context.session.create({ title: "CP-074 stored history" })
  const before = yield* bus.publish(SessionEvent.Synthetic, { sessionID: session.id, text: "before" })
  yield* bus.publish(SessionEvent.Compaction.Ended, { sessionID: session.id, reason: "manual", text: "summary" })
  yield* bus.publish(SessionEvent.Synthetic, { sessionID: session.id, text: "after" })
  return { context, sessionID: session.id, before }
})

it.live("CP-074 S9 reads pre-compaction rows and Core orders, pages, types and positions", () =>
  Effect.gen(function* () {
    const s = yield* setup
    const read = s.context.session.messages!
    const all = yield* read({ sessionID: s.sessionID, order: "asc" })
    expect(all.map((row) => row.type)).toEqual(["synthetic", "compaction", "synthetic"])
    expect((yield* s.context.session.context({ sessionID: s.sessionID })).map((row) => row.type)).toEqual([
      "compaction",
      "synthetic",
    ])
    expect((yield* read({ sessionID: s.sessionID })).map((row) => row.id)).toEqual(
      all.map((row) => row.id).toReversed(),
    )
    expect((yield* read({ sessionID: s.sessionID, order: "asc", limit: 2 })).map((row) => row.id)).toEqual(
      all.slice(0, 2).map((row) => row.id),
    )
    expect(
      (yield* read({ sessionID: s.sessionID, order: "asc", cursor: { id: all[1]!.id, direction: "next" } })).map(
        (row) => row.id,
      ),
    ).toEqual([all[2]!.id])
    expect(
      (yield* read({ sessionID: s.sessionID, order: "asc", cursor: { id: all[1]!.id, direction: "previous" } })).map(
        (row) => row.id,
      ),
    ).toEqual([all[0]!.id])
    expect((yield* read({ sessionID: s.sessionID, type: "synthetic" })).map((row) => row.id)).toEqual([
      all[2]!.id,
      all[0]!.id,
    ])
    expect((yield* read({ sessionID: s.sessionID, afterSeq: s.before.durable.seq })).map((row) => row.id)).toEqual([
      all[2]!.id,
      all[1]!.id,
    ])
    expect(
      yield* read({ sessionID: s.sessionID, cursor: { id: SessionMessage.ID.make("msg_missing"), direction: "next" } }),
    ).toEqual([])
    expect(yield* read({ sessionID: Session.ID.make("ses_missing") }).pipe(Effect.flip)).toBeInstanceOf(
      Session.NotFoundError,
    )
  }),
)

it.live("CP-074 S9 Promise plugins receive the same full history with encoded timestamps", () =>
  Effect.gen(function* () {
    const s = yield* setup
    const expected = Schema.encodeSync(Schema.Array(SessionMessage.Info))(
      yield* s.context.session.messages!({ sessionID: s.sessionID }),
    )
    yield* PluginPromise.fromPromise({
      id: "test.cp074-messages",
      async setup(ctx) {
        expect(typeof ctx.session.messages).toBe("function")
        const rows = await ctx.session.messages!({ sessionID: s.sessionID })
        expect(rows).toEqual(expected)
        expect(rows).toHaveLength(3)
        expect(typeof rows[0]!.time.created).toBe("number")
        await expect(ctx.session.messages!({ sessionID: "ses_missing" })).rejects.toThrow()
      },
    }).effect(s.context)
  }),
)
