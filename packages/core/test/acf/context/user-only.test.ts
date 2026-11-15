import { expect } from "bun:test"
import { Effect, Exit } from "effect"
import { eq, sql } from "drizzle-orm"
import { Event } from "@opencode/schema/event"
import { Money } from "@opencode/schema/money"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import type { StoredRow } from "@opencode/plugin/effect/acf-context"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextHandover } from "@opencode/core/acf/context/handover"
import { ContextLabelMap } from "@opencode/core/acf/context/label-map"
import { ContextOrdinals } from "@opencode/core/acf/context/ordinals"
import { ContextView } from "@opencode/core/acf/context/view"
import { present } from "@opencode/core/acf/context/present"
import type { ContextRecord } from "@opencode/plugin/effect/acf-context"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { testEffect } from "../../lib/effect"
import { graph, project, seed } from "./real-fixture"
import { fixtureRows, template } from "./suite"

const it = testEffect(graph)
const row = (seq: number, type: StoredRow["message"]["type"], metadata?: Record<string, unknown>): StoredRow => {
  const source = fixtureRows().find((row) => row.message.type === type)!.message
  return {
    seq,
    message: {
      ...source,
      id: SessionMessage.ID.make(`msg_qat_${seq}`),
      metadata,
      ...(type === "synthetic" ? { text: `report ${seq}`, description: `Receipt ${seq}` } : {}),
    },
  }
}
const marked = { acf: { userOnly: true } }

it.effect("control: ordinary deep assistant JSON still has a lean view with no owner and no notes", () =>
  Effect.gen(function* () {
    const deep = Array.from({ length: 1200 }).reduce<unknown>((value) => ({ nested: value }), "leaf")
    const raw = [row(0, "assistant", { deep }), row(2, "synthetic")]
    const host = yield* seed(raw)
    const view = yield* ContextView.view(host.db, host.sessionID, { presented: false })
    expect(view).not.toHaveProperty("owner")
    expect(view.rows.map((row) => row.id)).toEqual(raw.map((row) => row.message.id))
  }),
)

it.effect("Q-AT note-bit SQL stays lazy for ordinary assistant JSON that JSON1 cannot parse", () =>
  Effect.gen(function* () {
    const deep = Array.from({ length: 1200 }).reduce<unknown>((value) => ({ nested: value }), "leaf")
    const raw = [row(0, "assistant", { deep }), row(2, "synthetic"), row(4, "synthetic", marked)]
    const host = yield* seed(raw)
    const stored = yield* host.db
      .select()
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.id, raw[0]!.message.id))
      .get()
    if (!stored) throw new Error("Expected stored deep assistant")
    expect(SessionHistory.decodeMessageRowSync(stored).type).toBe("assistant")
    const rejected = yield* host.db
      .all(
        sql`SELECT json_type(${SessionMessageTable.data}, '$.metadata.acf.userOnly') FROM ${SessionMessageTable} WHERE ${SessionMessageTable.id}=${raw[0]!.message.id}`,
      )
      .pipe(Effect.exit)
    expect(Exit.isFailure(rejected)).toBe(true)
    const control = yield* host.db.all<{ note: string }>(
      sql`SELECT json_type(${SessionMessageTable.data}, '$.metadata.acf.userOnly') AS note FROM ${SessionMessageTable} WHERE ${SessionMessageTable.id}=${raw[2]!.message.id}`,
    )
    expect(control).toEqual([{ note: "true" }])
    const keys = yield* ContextView.keys(host.db, host.sessionID)
    expect(keys.map((key) => key.userOnly)).toEqual([undefined, undefined, true])
    yield* host.db.delete(SessionMessageTable).where(eq(SessionMessageTable.id, raw[2]!.message.id)).run()
    const ordinary = yield* ContextView.view(host.db, host.sessionID, { presented: false })
    expect(ordinary).not.toHaveProperty("owner")
    expect(ordinary.rows.map((row) => row.id)).toEqual(raw.slice(0, 2).map((row) => row.message.id))
  }),
)

for (const note of [true, false])
  it.effect(`Q-AT native goal extrema ignore an undecoded marked receipt (note=${note})`, () =>
    Effect.gen(function* () {
      const goal = { source: "goal", goalID: "g" }
      const raw = [
        row(0, "user", goal),
        row(2, "synthetic", goal),
        row(4, "synthetic", { ...goal, ...(note ? marked : {}) }),
        row(6, "user"),
      ]
      const host = yield* seed(raw)
      const prepared = yield* ContextCommit.prepare(host.db, host.sessionID, "icm", {
        base: 0,
        author: { kind: "operator" },
        records: [{ kind: "omit", id: "goal-subset", intervals: [{ lo: 2, hi: 2 }] }],
      })
      expect(prepared.rows.some((row) => row.message.id === raw[2]!.message.id)).toBe(false)
      expect(prepared.validation.rejected).toEqual([])
      expect(prepared.validation.normalized).toEqual(
        note ? [{ record: "goal-subset", kept: [raw[1]!.message.id] }] : [],
      )
    }),
  )

for (const facade of ["view", "bodies"] as const)
  it.effect(`Q-AT owner-free presented ${facade} omits notes while raw reads retain them`, () =>
    Effect.gen(function* () {
      const raw = [row(2, "synthetic", marked), row(4, "user")]
      const host = yield* seed(raw)
      const actual =
        facade === "view"
          ? (yield* ContextView.view(host.db, host.sessionID, { presented: true, boundary: "local" })).rows
          : yield* ContextView.bodies(host.db, host.sessionID, undefined, { presented: true, boundary: "local" })
      expect(actual.map((message) => message.id)).toEqual([raw[1]!.message.id])
      const stored = yield* ContextView.bodies(host.db, host.sessionID, [raw[0]!.message.id], { presented: false })
      expect(stored).toHaveLength(1)
      expect(stored[0]?.metadata).toEqual(marked)
      expect((yield* ContextView.view(host.db, host.sessionID, { presented: false })).rows[0]?.userOnly).toBe(true)
    }),
  )

for (const kind of ["replace", "dropItem", "carrier"] as const)
  it.effect(`Q-AT native ${kind} directly naming a note refuses keep-only-target`, () =>
    Effect.gen(function* () {
      const raw = [row(2, "synthetic", marked), row(4, "user")]
      const host = yield* seed(raw)
      const id = raw[0]!.message.id
      const record: ContextRecord =
        kind === "carrier"
          ? { kind, id: "note-target", anchor: id, text: "short" }
          : kind === "replace"
            ? { kind, id: "note-target", target: { messageID: id }, field: "text", value: "short" }
            : { kind, id: "note-target", target: { messageID: id, callID: "absent" } }
      const result = yield* ContextCommit.prepare(host.db, host.sessionID, "icm", {
        base: 0,
        author: { kind: "operator" },
        records: [record],
      })
      expect(result.validation.rejected.map((item) => item.code)).toContain("keep-only-target")
    }),
  )

it.effect("Q-AT an omit spanning a note is transparent and an explicit keep still grants it no slot", () =>
  Effect.gen(function* () {
    const raw = [row(2, "synthetic", marked), row(4, "user")]
    const host = yield* seed(raw)
    yield* host.bus.publish(AcfContextEvent.Enrolled, { sessionID: host.sessionID, owner: "icm", api: 1, template })
    const result = yield* project(host, {
      author: { kind: "operator" },
      records: [{ kind: "omit", id: "span-note", intervals: [{ lo: 2, hi: 2 }], keep: [raw[0]!.message.id] }],
    })
    expect(result.rejected).toEqual([])
    expect(result.normalized).toEqual([])
    const shown = yield* SessionHistory.loadPresentedEntries(host.db, host.sessionID, "local")
    expect(shown.entries.map((entry) => entry.message.id)).not.toContain(raw[0]!.message.id)
    expect(shown.presentation?.population.skipped).not.toContain(2)
  }),
)

for (const region of ["prefix", "shown", "gap", "skipped"] as const)
  it.effect(`Q-AT isolated real ordinal region ${region}`, () =>
    Effect.gen(function* () {
      const raw =
        region === "prefix"
          ? [row(0, "synthetic", marked), row(2, "user")]
          : [row(0, "user"), row(2, "synthetic", marked), row(4, "user")]
      const host = yield* seed(raw)
      const keys = yield* ContextView.keys(host.db, host.sessionID)
      const selected = region === "shown" ? keys : keys.filter((key) => key.type === "user")
      const result = yield* ContextOrdinals.resolve(host.db, host.sessionID, selected, {
        intervals:
          region === "gap"
            ? [
                { lo: 0, hi: 0 },
                { lo: 4, hi: 4 },
              ]
            : [{ lo: selected[0]!.seq, hi: selected.at(-1)!.seq }],
        ...(region === "skipped" ? { skipped: keys.filter((key) => key.type === "synthetic") } : {}),
      })
      expect([...result.values()]).toEqual(region === "prefix" ? [0] : region === "shown" ? [0, undefined, 1] : [0, 1])
    }),
  )

it.effect("Q-AT lean SQL keys expose only a true note bit and preserve ordinary synthetic keys", () =>
  Effect.gen(function* () {
    const host = yield* seed([row(0, "synthetic", marked), row(2, "synthetic"), row(4, "user", marked)])
    const keys = yield* ContextView.keys(host.db, host.sessionID)
    expect(keys).toEqual([
      { seq: 0, id: SessionMessage.ID.make("msg_qat_0"), type: "synthetic", userOnly: true },
      { seq: 2, id: SessionMessage.ID.make("msg_qat_2"), type: "synthetic" },
      { seq: 4, id: SessionMessage.ID.make("msg_qat_4"), type: "user" },
    ])
  }),
)

it.effect("Q-AT real SQL excludes notes in prefix, shown rows, gaps and skipped keys without losing confusables", () =>
  Effect.gen(function* () {
    const raw = [
      row(0, "synthetic", marked),
      row(2, "user"),
      row(4, "synthetic", marked),
      row(6, "synthetic"),
      row(8, "synthetic", marked),
      row(10, "user"),
      row(12, "system"),
      row(14, "synthetic", marked),
      row(16, "user", marked),
      row(18, "synthetic", { acf: { userOnly: "true" } }),
      row(20, "synthetic", { acf: { userOnly: 1 } }),
      row(22, "synthetic", marked),
      row(24, "user"),
    ]
    const host = yield* seed(raw)
    const keys = yield* ContextView.keys(host.db, host.sessionID)
    const selected = keys.filter((key) => [2, 4, 6, 16, 18, 20, 22, 24].includes(key.seq))
    const actual = yield* ContextOrdinals.resolve(host.db, host.sessionID, selected, {
      intervals: [
        { lo: 2, hi: 6 },
        { lo: 16, hi: 24 },
      ],
    })
    expect([...actual.values()]).toEqual([0, undefined, 1, 3, 4, 5, undefined, 6])
    const contiguous = yield* ContextOrdinals.resolve(host.db, host.sessionID, selected, {
      intervals: [{ lo: 2, hi: 24 }],
      skipped: keys.filter((key) => [8, 10, 12, 14].includes(key.seq)),
    })
    expect(contiguous).toEqual(actual)
    const view = ContextView.describe(keys, actual)
    expect(view.filter((key) => key.userOnly).map((key) => key.seq)).toEqual([0, 4, 8, 14, 22])
    expect(view.find((key) => key.seq === 16)?.userOnly).toBeUndefined()
    expect(keys.find((key) => key.seq === 6)).not.toHaveProperty("userOnly")
    expect(keys.every((key) => !("metadata" in key))).toBe(true)
  }),
)

it.effect("Q-AT imported note labels are suppressed while the frozen maximum and cut remain intact", () =>
  Effect.gen(function* () {
    const raw = [
      row(0, "synthetic", marked),
      row(2, "user"),
      row(4, "synthetic", marked),
      row(6, "synthetic"),
      row(8, "synthetic", marked),
      row(10, "user"),
    ]
    const host = yield* seed(raw)
    const labels = [
      { messageID: raw[1]!.message.id, ordinal: 9 },
      { messageID: raw[2]!.message.id, ordinal: 20 },
      { messageID: raw[3]!.message.id, ordinal: 15 },
    ]
    yield* ContextLabelMap.write(host.db, host.sessionID, labels)
    const keys = yield* ContextView.keys(host.db, host.sessionID)
    const result = yield* ContextOrdinals.resolve(host.db, host.sessionID, keys, { intervals: [{ lo: 0, hi: 10 }] })
    expect([...result.values()]).toEqual([undefined, 9, undefined, 15, undefined, 21])
    const frozen = yield* ContextLabelMap.read(
      host.db,
      host.sessionID,
      keys.map((key) => key.id),
    )
    expect(frozen?.maximum).toBe(20)
    expect(frozen?.through).toBe(6)
    expect(frozen?.labels).toContainEqual(labels[1])
  }),
)

it.effect("Q-AT real U/A/N author and saved floor tail bind U while the raw watermark still names N", () =>
  Effect.gen(function* () {
    const assistant = row(4, "assistant")
    if (assistant.message.type !== "assistant") throw new Error("assistant fixture required")
    const raw = [
      row(2, "user"),
      {
        ...assistant,
        message: { ...assistant.message, content: [], time: { created: assistant.message.time.created } },
      },
      row(6, "synthetic", marked),
    ]
    const host = yield* seed(raw)
    yield* host.bus.publish(AcfContextEvent.Enrolled, { sessionID: host.sessionID, owner: "icm", api: 1, template })
    const loaded = yield* SessionHistory.loadPresentedEntries(host.db, host.sessionID, "local")
    expect(loaded.presentation?.tailSeq).toBe(2)
    expect(loaded.presentation?.watermark).toBe(6)
    for (const kind of ["operator", "preparation"] as const) {
      const actual = yield* ContextCommit.prepare(host.db, host.sessionID, "icm", {
        base: 0,
        author: { kind },
        records: [],
      })
      expect(actual.author?.message.id).toBe(raw[0]!.message.id)
      const pinned = yield* ContextCommit.prepare(
        host.db,
        host.sessionID,
        "icm",
        {
          base: 0,
          author: { kind },
          records: [],
        },
        loaded.presentation!.tailSeq,
      )
      expect(pinned.author?.message.id).toBe(raw[0]!.message.id)
    }
  }),
)

it.effect("Q-AT pure presentation has no note slot", () =>
  Effect.gen(function* () {
    const raw = [row(2, "user"), row(4, "synthetic", marked), row(6, "synthetic")]
    expect(present(raw, []).map((entry) => entry.message.id)).toEqual([raw[0]!.message.id, raw[2]!.message.id])
  }),
)

it.effect("Q-AT handover copies exclude notes at the pure copy boundary", () =>
  Effect.gen(function* () {
    const raw = [row(2, "user"), row(4, "synthetic", marked), row(6, "synthetic")]
    const copies = ContextHandover.copies(raw, Event.ID.create())
    expect(copies.messages.filter((message) => message.type === "synthetic").map((message) => message.text)).toEqual([
      "report 6",
    ])
    expect(raw).toHaveLength(3)
  }),
)

for (const kind of ["operator", "preparation"] as const)
  it.effect(`Q-AT native ${kind} author skips a trailing note independently of floor-tail selection`, () =>
    Effect.gen(function* () {
      const raw = [row(2, "user"), row(4, "synthetic", marked)]
      const host = yield* seed(raw)
      const result = yield* ContextCommit.prepare(host.db, host.sessionID, "icm", {
        base: 0,
        author: { kind },
        records: [],
      })
      expect(result.author?.message.id).toBe(raw[0]!.message.id)
    }),
  )

it.effect("Q-AT handover semantic-tail guard looks past a note to an unfinished assistant", () =>
  Effect.gen(function* () {
    const assistant = row(4, "assistant")
    if (assistant.message.type !== "assistant") throw new Error("assistant fixture required")
    const raw = [
      row(2, "user"),
      {
        ...assistant,
        message: { ...assistant.message, content: [], time: { created: assistant.message.time.created } },
      },
      row(6, "synthetic", marked),
    ]
    const host = yield* seed(raw)
    yield* host.bus.publish(AcfContextEvent.Enrolled, { sessionID: host.sessionID, owner: "icm", api: 1, template })
    expect(
      yield* ContextHandover.handover(host.sessionID, {
        owner: "icm",
        revision: 0,
        newestSeq: 6,
        check: Effect.succeed(true),
      }),
    ).toBe("deferred")
  }),
)

it.effect("Q-AT normal terminal completion makes A eligible despite the newer note and preserves row identity", () =>
  Effect.gen(function* () {
    const assistant = row(4, "assistant")
    if (assistant.message.type !== "assistant") throw new Error("assistant fixture required")
    const raw = [
      row(2, "user"),
      {
        ...assistant,
        message: { ...assistant.message, content: [], time: { created: assistant.message.time.created } },
      },
      row(6, "synthetic", marked),
    ]
    const host = yield* seed(raw)
    yield* host.bus.publish(AcfContextEvent.Enrolled, { sessionID: host.sessionID, owner: "icm", api: 1, template })
    yield* host.bus.publish(SessionEvent.Step.Ended, {
      sessionID: host.sessionID,
      assistantMessageID: assistant.message.id,
      finish: "stop",
      cost: Money.USD.make(0),
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    const loaded = yield* SessionHistory.loadPresentedEntries(host.db, host.sessionID, "local")
    expect(loaded.presentation?.tailSeq).toBe(4)
    expect(loaded.presentation?.watermark).toBe(6)
    const prepared = yield* ContextCommit.prepare(host.db, host.sessionID, "icm", {
      base: 0,
      author: { kind: "operator" },
      records: [],
    })
    expect(prepared.author?.message.id).toBe(assistant.message.id)
  }),
)
