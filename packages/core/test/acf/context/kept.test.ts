import { expect, test } from "bun:test"
import { DateTime } from "effect"
import { SessionMessage } from "@opencode/schema/session-message"
import { ContextKept } from "@opencode/core/acf/context/kept"
import type { PresentedMessage } from "@opencode/plugin/effect/acf-context"
import type { RecordEntry } from "@opencode/core/acf/context/validate"
import { lineage, metadata } from "@opencode/core/acf/context/present"
import { ContextPresentation } from "@opencode/core/acf/context/presentation"

const anchor = SessionMessage.ID.make("msg_anchor")
const carrier: PresentedMessage = {
  id: "ctx_c",
  type: "synthetic",
  text: "summary",
  time: { created: DateTime.makeUnsafe(0) },
}
const facts: ContextKept.Facts = {
  seqs: new Map([
    [carrier.id, 10],
    ["msg_kept", 15],
  ]),
  units: [{ id: "ctx_c", anchor, seq: 10, spans: [{ lo: 10, hi: 20 }] }],
}
test("D26: a carrier is cut by ctx_ but persisted as its omitted raw anchor", () => {
  expect(ContextKept.cut(carrier, facts)).toEqual({ keepID: anchor, cutID: "ctx_c" })
})
test("D26: a stored kept row within a compression span moves to the unit start", () => {
  const kept: PresentedMessage = { ...carrier, id: SessionMessage.ID.make("msg_kept") }
  expect(ContextKept.cut(kept, facts)).toEqual({ keepID: anchor, cutID: "ctx_c" })
  expect(ContextKept.cut(kept)).toEqual({ keepID: kept.id, cutID: kept.id })
  expect(ContextKept.cut(undefined, facts)).toEqual({ keepID: undefined, cutID: undefined })
})

for (const first of ["z", "a"] as const)
  test(`D26: same-anchor cut follows actual carrier order, not record-ID order (${first})`, () => {
    const kept = { ...carrier, id: SessionMessage.ID.make("msg_kept") }
    const record = (id: string, createdSeq: number): RecordEntry[] => {
      const product = { kind: "carrier" as const, id, anchor, text: `carrier ${id}` }
      const omit = {
        kind: "omit" as const,
        id: `omit_${id}`,
        intervals: [{ lo: 10, hi: 20 }],
        keep: [kept.id],
        unit: id,
      }
      const metadata = {
        owner: "icm",
        authorMessageID: anchor,
        authorSeq: 25,
        createdSeq,
        supersedes: [],
        anchorSeq: 10,
        anchorTime: DateTime.makeUnsafe(0),
      }
      return [
        { ...metadata, record: product, effective: product },
        { ...metadata, record: omit, effective: omit, unit: id },
      ]
    }
    const entries = [...record("z", first === "z" ? 26 : 27), ...record("a", first === "a" ? 26 : 27)]
    const population = { lo: 0, hi: Number.MAX_SAFE_INTEGER }
    const shown = ContextPresentation.render(
      [
        { seq: 10, message: { ...kept, id: anchor } },
        { seq: 15, message: kept },
      ],
      entries,
      { population, lineage: lineage(entries.map(metadata), population) },
    )
    expect(shown.map((row) => row.message.id)).toEqual(
      first === "z" ? ["ctx_z", "ctx_a", kept.id] : ["ctx_a", "ctx_z", kept.id],
    )
    expect(ContextKept.cut(kept, ContextKept.facts(shown, entries))).toEqual({ keepID: anchor, cutID: `ctx_${first}` })
  })
