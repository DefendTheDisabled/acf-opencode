// CP-ocp-097 A7 M-1. Based on Associate-Opus's revert/fork/withholding lifetime probes.
import { expect } from "bun:test"
import { Effect } from "effect"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { Session } from "@opencode/schema/session"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { SessionHistory } from "@opencode/core/session/history"
import { ContextFixture } from "./fixture"
import { testEffect } from "../../lib/effect"

const it = testEffect(ContextFixture.layer)
const setup = Effect.fn(function* () {
  const f = yield* ContextFixture.seed()
  yield* f.owners.register("plugin", ContextFixture.registration())
  const enrolled = (yield* f.owners.enroll(f.input))!
  const commits = yield* ContextCommit.make(() => Effect.void).pipe(
    Effect.provideService(ContextOwners.Service, f.owners),
  )
  const target = SessionMessage.ID.fromEvent(f.first.id)
  const first = yield* commits.commit("plugin", f.id, {
    base: enrolled.revision,
    author: { kind: "preparation" },
    records: [{ id: "A", kind: "replace", target: { messageID: target }, field: "text", value: "distilled" }],
  })
  if (!first.ok) throw new Error(JSON.stringify(first.rejected))
  return { ...f, commits, target, first }
})
const replacement = (messageID: SessionMessage.ID) => ({
  id: "B",
  kind: "replace" as const,
  target: { messageID },
  field: "text" as const,
  value: "withheld",
  recoverable: true,
})
const shown = (db: Parameters<typeof SessionHistory.loadPresented>[0], id: Session.ID) =>
  SessionHistory.loadPresented(db, id, "latest").pipe(
    Effect.map((rows) => rows.flatMap((row) => (row.type === "synthetic" ? [row.text] : []))),
  )

for (const mode of ["retire", "supersede", "retire-no-revert"] as const)
  it.effect(`A7 withholding over a retired distill, then revert of the withholding's author: ${mode}`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const later = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.id, text: "later turn" })
      const second = yield* f.commits.commit("plugin", f.id, {
        base: f.first.revision,
        author: { kind: "preparation" },
        records: [replacement(f.target)],
        ...(mode === "supersede" ? { supersede: [{ by: "B", ids: ["A"] }] } : { retire: ["A"] }),
      })
      expect(second.ok).toBe(true)
      if (mode !== "retire-no-revert")
        yield* f.bus.publish(SessionEvent.RevertEvent.Committed, {
          sessionID: f.id,
          to: SessionMessage.ID.fromEvent(later.id),
        })
      const records = yield* f.store.records(f.id)
      expect(records.map((row) => row.id)).toEqual(["A", "B"])
      expect(records[0]?.retired?.reason).toBe(mode === "retire-no-revert" ? "owner" : undefined)
      expect(records[0]?.masked).toBe(mode === "supersede")
      expect(records[1]?.retired).toBeUndefined()
      expect(yield* shown(f.db, f.id)).toContain("withheld")
      expect(yield* shown(f.db, f.id)).not.toContain("distilled")
      const state = (yield* f.store.session(f.id))!
      const next = yield* f.commits.commit("plugin", f.id, {
        base: state.revision,
        author: { kind: "preparation" },
        records: [],
        state: { version: 1, blob: "state after undo" },
      })
      expect(next.ok).toBe(true)
      if (!next.ok) throw new Error(JSON.stringify(next.rejected))
      // A record-bearing commit must also ignore an existing x existing conflict on an unrelated target.
      const carrier = yield* f.commits.commit("plugin", f.id, {
        base: next.revision,
        author: { kind: "preparation" },
        records: [{ id: "C", kind: "carrier", anchor: f.target, text: "unrelated summary" }],
      })
      expect(carrier.ok).toBe(true)
    }),
  )

it.effect("A7 a separate restore then withholding survives undo of both turns without blocking a carrier", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const restore = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.id, text: "restore turn" })
    const retired = yield* f.commits.commit("plugin", f.id, {
      base: f.first.revision,
      author: { kind: "operator" },
      records: [],
      retire: ["A"],
    })
    if (!retired.ok) throw new Error(JSON.stringify(retired.rejected))
    yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.id, text: "later turn" })
    const withheld = yield* f.commits.commit("plugin", f.id, {
      base: retired.revision,
      author: { kind: "preparation" },
      records: [replacement(f.target)],
    })
    expect(withheld.ok).toBe(true)
    yield* f.bus.publish(SessionEvent.RevertEvent.Committed, {
      sessionID: f.id,
      to: SessionMessage.ID.fromEvent(restore.id),
    })
    expect((yield* f.store.records(f.id)).map((row) => [row.id, row.retired, row.masked])).toEqual([
      ["A", undefined, false],
      ["B", undefined, false],
    ])
    expect(yield* shown(f.db, f.id)).toContain("withheld")
    const next = yield* f.commits.commit("plugin", f.id, {
      base: (yield* f.store.session(f.id))!.revision,
      author: { kind: "preparation" },
      records: [{ id: "C", kind: "carrier", anchor: f.target, text: "unrelated summary" }],
    })
    expect(next.ok).toBe(true)
  }),
)

it.effect("A7 fork copies the withholding but not the later retirement, without blocking child or parent commits", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.id, text: "restore turn" })
    const retired = yield* f.commits.commit("plugin", f.id, {
      base: f.first.revision,
      author: { kind: "operator" },
      records: [],
      retire: ["A"],
    })
    if (!retired.ok) throw new Error(JSON.stringify(retired.rejected))
    yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.id, text: "later turn" })
    const withheld = yield* f.commits.commit("plugin", f.id, {
      base: retired.revision,
      author: { kind: "preparation" },
      records: [replacement(f.target)],
    })
    expect(withheld.ok).toBe(true)
    const child = Session.ID.make("ses_a7_child")
    yield* f.bus.publish(SessionEvent.Forked, {
      sessionID: child,
      parentID: f.id,
      boundary: { type: "through", messageID: SessionMessage.ID.fromEvent(f.second.id) },
    })
    expect((yield* f.store.records(child)).map((row) => [row.id, row.retired, row.masked])).toEqual([
      ["A", undefined, false],
      ["B", undefined, false],
    ])
    expect(yield* shown(f.db, child)).toContain("withheld")
    for (const id of [child, f.id]) {
      const next = yield* f.commits.commit("plugin", id, {
        base: (yield* f.store.session(id))!.revision,
        author: { kind: "operator" },
        records: [],
        state: { version: 1, blob: "state after fork" },
      })
      expect(next.ok).toBe(true)
    }
  }),
)

it.effect("A7 two live stored siblings still refuse a new collision and accept a record superseding both", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const later = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: f.id, text: "later turn" })
    const withheld = yield* f.commits.commit("plugin", f.id, {
      base: f.first.revision,
      author: { kind: "preparation" },
      records: [replacement(f.target)],
      retire: ["A"],
    })
    expect(withheld.ok).toBe(true)
    yield* f.bus.publish(SessionEvent.RevertEvent.Committed, {
      sessionID: f.id,
      to: SessionMessage.ID.fromEvent(later.id),
    })
    const base = (yield* f.store.session(f.id))!.revision
    const collision = yield* f.commits.commit("plugin", f.id, {
      base,
      author: { kind: "operator" },
      records: [{ id: "D", kind: "replace", target: { messageID: f.target }, field: "text", value: "new" }],
    })
    expect(collision.ok).toBe(false)
    if (collision.ok) throw new Error("New collision was accepted")
    expect(collision.rejected).toContainEqual({ code: "duplicate-sibling", record: "D" })
    expect((yield* f.store.session(f.id))!.revision).toBe(base)
    const superseding = yield* f.commits.commit("plugin", f.id, {
      base,
      author: { kind: "operator" },
      records: [{ id: "E", kind: "replace", target: { messageID: f.target }, field: "text", value: "newest" }],
      supersede: [{ by: "E", ids: ["A", "B"] }],
    })
    expect(superseding.ok).toBe(true)
    expect((yield* f.store.records(f.id)).map((row) => [row.id, row.masked])).toEqual([
      ["A", true],
      ["B", true],
      ["E", false],
    ])
    expect(yield* shown(f.db, f.id)).toContain("newest")
    expect(yield* shown(f.db, f.id)).not.toContain("withheld")
  }),
)
