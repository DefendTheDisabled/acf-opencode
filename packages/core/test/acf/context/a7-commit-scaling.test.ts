// CP-ocp-097 A7 S-2. Count-only regression based on Associate-Opus's 200 + 200 record history probe.
import { expect } from "bun:test"
import type { SQL } from "drizzle-orm"
import { SQLiteDialect } from "drizzle-orm/sqlite-core"
import { Effect } from "effect"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { Database } from "@opencode/core/database/database"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextStore } from "@opencode/core/acf/context/store"
import { ContextFixture } from "./fixture"
import { observe } from "./real-fixture"
import { testEffect } from "../../lib/effect"

const it = testEffect(ContextFixture.layer)

it.effect("A7 state-only commit reads zero record bodies with 200 live and 200 retired replacements", () =>
  Effect.gen(function* () {
    const f = yield* ContextFixture.seed()
    yield* f.owners.register("plugin", ContextFixture.registration())
    const enrolled = (yield* f.owners.enroll(f.input))!
    const queries: SQL[] = []
    const db = observe(f.db, queries)
    const commits = yield* ContextCommit.make(() => Effect.void).pipe(
      Effect.provideService(ContextOwners.Service, f.owners),
      Effect.provideService(Database.Service, { ...(yield* Database.Service), db }),
    )
    const targets = yield* Effect.forEach(Array.from({ length: 200 }), (_, index) =>
      f.bus
        .publish(SessionEvent.Synthetic, { sessionID: f.id, text: `row ${index}` })
        .pipe(Effect.map((event) => SessionMessage.ID.fromEvent(event.id))),
    )
    const replace = (prefix: string) =>
      targets.map((messageID, index) => ({
        id: `${prefix}${index}`,
        kind: "replace" as const,
        target: { messageID },
        field: "text" as const,
        value: `${prefix} replacement ${index} `.repeat(20),
      }))
    const first = yield* commits.commit("plugin", f.id, {
      base: enrolled.revision,
      author: { kind: "preparation" },
      records: replace("old-"),
    })
    if (!first.ok) throw new Error(JSON.stringify(first.rejected))
    const retired = yield* commits.commit("plugin", f.id, {
      base: first.revision,
      author: { kind: "preparation" },
      records: [],
      retire: targets.map((_, index) => `old-${index}`),
    })
    if (!retired.ok) throw new Error(JSON.stringify(retired.rejected))
    const second = yield* commits.commit("plugin", f.id, {
      base: retired.revision,
      author: { kind: "preparation" },
      records: replace("new-"),
    })
    if (!second.ok) throw new Error(JSON.stringify(second.rejected))
    const bodies = () =>
      queries
        .map((query) => new SQLiteDialect().sqlToQuery(query).sql)
        .filter((query) => query.includes('"_acf_context_record"') && query.includes('"body"'))
    // Positive calibration: the same observed DB path sees the full read and 400 decoded bodies.
    queries.length = 0
    const entries = yield* ContextStore.entries(db, f.id)
    expect(entries).toHaveLength(400)
    expect(entries.filter((entry) => entry.retired)).toHaveLength(200)
    expect(bodies()).toHaveLength(1)
    queries.length = 0
    const state = yield* commits.commit("plugin", f.id, {
      base: second.revision,
      author: { kind: "preparation" },
      records: [],
      state: { version: 1, blob: "state only" },
    })
    expect(state.ok).toBe(true)
    expect(bodies()).toHaveLength(0)
    expect((yield* f.store.session(f.id))?.state).toEqual({ version: 1, blob: "state only" })
    // A non-state-only batch still reads stored bodies and rejects a reused historical ID.
    if (!state.ok) throw new Error(JSON.stringify(state.rejected))
    queries.length = 0
    const duplicate = yield* commits.commit("plugin", f.id, {
      base: state.revision,
      author: { kind: "preparation" },
      records: [{ id: "old-0", kind: "carrier", anchor: targets[0]!, text: "duplicate" }],
    })
    expect(duplicate.ok).toBe(false)
    if (duplicate.ok) throw new Error("Historical duplicate ID was accepted")
    expect(duplicate.rejected).toContainEqual({ code: "duplicate-id", record: "old-0" })
    expect(bodies()).toHaveLength(1)
  }),
)
