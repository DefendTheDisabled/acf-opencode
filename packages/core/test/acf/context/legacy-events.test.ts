// CP-ocp-097 audit: persist:true hosts can retain these historical v1 payloads after the mutators are removed.
import { expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect, Exit, Schema, Stream } from "effect"
import { Event } from "@opencode/schema/event"
import { EventManifest } from "@opencode/schema/event-manifest"
import { SessionID } from "@opencode/schema/session-id"
import { SessionMessage } from "@opencode/schema/session-message"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { EventTable } from "@opencode/core/event/sql"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextSessionTable } from "@opencode/core/acf/context/tables"
import { ContextStore } from "@opencode/core/acf/context/store"
import { ContextFixture } from "./fixture"
import { testEffect } from "../../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Global.node,
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      ContextStore.node,
    ]),
    [Bus.node.replace(Bus.configured({ persist: true }))],
  ),
)

// Exact pre-Part-2 producer shapes, not modern API exports or a fake manifest.
const historical = [
  Event.durable({
    type: "context.released",
    durable: { aggregate: "sessionID", version: 1 },
    schema: { sessionID: SessionID, owner: Schema.String },
  }),
  Event.durable({
    type: "context.reenrolled",
    durable: { aggregate: "sessionID", version: 1 },
    schema: { sessionID: SessionID, owner: Schema.String },
  }),
]

for (const definition of historical)
  it.effect(`historical ${definition.type}.1 persists, decodes and replays without a context handler`, () =>
    Effect.gen(function* () {
      const f = yield* ContextFixture.seed()
      const enrolled = yield* ContextFixture.enroll(f)
      const commits = yield* ContextCommit.make(() => Effect.void).pipe(
        Effect.provideService(ContextOwners.Service, f.owners),
      )
      expect(
        (yield* commits.commit("icm", f.id, {
          base: enrolled.revision,
          author: { kind: "operator" },
          records: [
            { id: "live", kind: "carrier", anchor: SessionMessage.ID.fromEvent(f.first.id), text: "keep this record" },
          ],
          state: { version: 1, blob: { kept: "owner state" } },
        })).ok,
      ).toBe(true)
      const before = yield* f.store.session(f.id)
      const records = yield* f.store.entries(f.id)
      const payload = { sessionID: f.id, owner: "icm" }
      const published = yield* f.bus.publish(definition, payload)
      const stored = (yield* f.db.select().from(EventTable).where(eq(EventTable.id, published.id)).get())!
      expect(stored.type).toBe(`${definition.type}.1`)
      expect(stored.data).toEqual(payload)
      const replay = Event.ID.create()
      yield* f.bus.replay({
        id: replay,
        created: stored.created,
        aggregateID: f.id,
        seq: stored.seq + 1,
        type: stored.type,
        data: stored.data,
      })
      const replayed = (yield* f.db.select().from(EventTable).where(eq(EventTable.id, replay)).get())!
      expect(replayed.type).toBe(stored.type)
      expect(replayed.data).toEqual(payload)
      const log = yield* f.bus.log({ aggregateID: f.id, follow: false }).pipe(Stream.runCollect)
      const decoded = log
        .flatMap((item) => (Bus.isSynced(item) ? [] : [item]))
        .filter((item) => item.type === definition.type)
      expect(decoded).toHaveLength(2)
      expect(decoded.map((item) => item.data)).toEqual([payload, payload])
      expect(decoded.some(EventManifest.isServer)).toBe(false)
      // Sequence/log writes are real, but no legacy release/reenroll projector may retire records or reset state.
      expect(yield* f.store.session(f.id)).toEqual(before)
      expect(yield* f.store.entries(f.id)).toEqual(records)
      expect(
        yield* f.db
          .select({ released: ContextSessionTable.released_seq })
          .from(ContextSessionTable)
          .where(eq(ContextSessionTable.session_id, f.id))
          .get(),
      ).toEqual({ released: null })
    }),
  )

it.effect("historical compatibility recognizes only the exact v1 codecs and validates their owner field", () =>
  Effect.gen(function* () {
    const f = yield* ContextFixture.seed()
    for (const type of ["context.released.2", "context.reenrolled.2", "context.foreign.1"]) {
      const rejected = yield* f.bus
        .replay({ id: Event.ID.create(), aggregateID: f.id, seq: 3, type, data: { sessionID: f.id, owner: "icm" } })
        .pipe(Effect.exit)
      expect(Exit.isFailure(rejected)).toBe(true)
      expect(String(rejected)).toContain("Unknown durable event type")
    }
    for (const definition of historical) {
      const rejected = yield* f.bus
        .replay({
          id: Event.ID.create(),
          aggregateID: f.id,
          seq: 3,
          type: `${definition.type}.1`,
          data: { sessionID: f.id, owner: 7 },
        })
        .pipe(Effect.exit)
      expect(Exit.isFailure(rejected)).toBe(true)
      expect(String(rejected)).toContain("owner")
    }
  }),
)
