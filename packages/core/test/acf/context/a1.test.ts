import { expect } from "bun:test"
import { and, asc, eq } from "drizzle-orm"
import { Effect } from "effect"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import type { CommitInput, StoredRow } from "@opencode/plugin/effect/acf-context"
import { ContextStore } from "@opencode/core/acf/context/store"
import { validate, goals } from "@opencode/core/acf/context/validate"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessageTable, SessionPartTable } from "@opencode/core/session/sql"
import { testEffect } from "../../lib/effect"
import { graph, seed } from "./real-fixture"
import { equal, fixtureRows, match, summarize, template } from "./suite"
import { render } from "./a1"
import fixtures from "./fixtures.json"

const it = testEffect(graph)
const model = Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("model") })

it.effect("A1: all C0 record kinds and keep normalization survive real storage, parts and conversion", () =>
  Effect.gen(function* () {
    const fixture = fixtures.cases.find((item) => item.name === "all-record-kinds-and-strip-before-products")!
    const rows = fixtureRows().filter((row) => fixture.rows.includes(row.message.id))
    const host = yield* seed(rows)
    yield* host.bus.publish(AcfContextEvent.Enrolled, { sessionID: host.sessionID, owner: "icm", api: 1, template })
    const read = Effect.gen(function* () {
      const stored = yield* host.db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, host.sessionID))
        .orderBy(asc(SessionMessageTable.seq))
        .all()
      const messages = yield* SessionHistory.decodeMessageRows(host.db, stored)
      return stored.map((row, index): StoredRow => ({ seq: row.seq, message: messages[index]! }))
    })
    for (const step of fixture.steps) {
      if (step.op === "commit" && "input" in step) {
        const state = (yield* ContextStore.session(host.db, host.sessionID))!
        const input = { ...step.input, base: state.revision } as CommitInput
        const existing = (yield* ContextStore.records(host.db, host.sessionID, { bodies: true })).map(
          (row) => row.entry!,
        )
        const checked = validate(input, {
          rows: yield* read,
          entries: existing,
          owner: "icm",
          newest: Math.max(...rows.map((row) => row.seq)),
          bound: rows.at(-1),
          goals: goals(rows),
          commits: 0,
        })
        expect(checked.rejected).toEqual([])
        const author = checked.records[0]!
        yield* host.bus.publish(AcfContextEvent.Committed, {
          sessionID: host.sessionID,
          owner: "icm",
          base: state.revision,
          author: { kind: input.author.kind, messageID: author.authorMessageID, seq: author.authorSeq },
          records: checked.records.map((entry) => ({
            id: entry.record.id,
            kind: entry.record.kind,
            body: entry.record,
            authorMessageID: entry.authorMessageID,
            authorSeq: entry.authorSeq,
            anchorSeq: entry.anchorSeq,
            anchorTime: entry.anchorTime,
            targets:
              entry.record.kind === "carrier"
                ? [entry.record.anchor]
                : entry.record.kind === "replace" || entry.record.kind === "dropItem"
                  ? [entry.record.target.messageID]
                  : [],
          })),
          retire: input.retire ?? [],
          closure: checked.closure,
          supersede: input.supersede ?? [],
          normalized: checked.normalized,
        })
        continue
      }
      if (step.op !== "present" || !("expect" in step)) continue
      const state = (yield* ContextStore.session(host.db, host.sessionID))!
      const records = (yield* ContextStore.records(host.db, host.sessionID, { bodies: true })).map((row) => row.entry!)
      const result = render({ rows: yield* read, records, template: state.template, model })
      const ids = "ids" in step ? step.ids : undefined
      match(
        {
          rows: result.rows.filter((row) => !ids || ids.includes(row.message.id)).map((row) => summarize(row.message)),
        },
        step.expect,
        fixture.name,
      )
      for (const [message, source] of result.sources) {
        if (source.row.startsWith("ctx_")) expect(source).toEqual({ row: "ctx_b" })
        expect(result.messages.includes(message)).toBe(true)
      }
      expect(
        result.messages.some((message) =>
          message.content.some(
            (part) => (part.type === "tool-call" || part.type === "tool-result") && part.id === "c2",
          ),
        ),
      ).toBe(false)
    }
  }),
)

it.effect("A1 seed-fidelity gate rejects a fixture with a missing real session_part", () =>
  Effect.gen(function* () {
    const rows = fixtureRows().filter((row) => row.message.id === "msg_tools")
    const host = yield* seed(rows)
    const read = Effect.gen(function* () {
      const stored = yield* host.db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, host.sessionID))
        .all()
      return yield* SessionHistory.decodeMessageRows(host.db, stored)
    })
    equal(
      yield* read,
      rows.map((row) => row.message),
      "positive fidelity",
    )
    yield* host.db
      .delete(SessionPartTable)
      .where(and(eq(SessionPartTable.message_id, rows[0]!.message.id), eq(SessionPartTable.ordinal, 0)))
      .run()
    const wrong = yield* read
    expect(() =>
      equal(
        wrong,
        rows.map((row) => row.message),
        "negative fidelity",
      ),
    ).toThrow("negative fidelity")
  }),
)
