import { expect, test } from "bun:test"
import { Schema } from "effect"
import { AcfInterlinkView } from "@opencode/schema/acf-interlink-view"
import { interlinkCount, interlinkPartners, openTaskLine } from "../../src/util/interlink-view"
import { interlinkIDs, interlinkWindowFixture } from "../fixture/interlink-window"

test("B5's partners and footer are distinct open-task projections, never message contacts or widened family members", () => {
  const fake = interlinkWindowFixture()
  const view = Schema.decodeUnknownSync(AcfInterlinkView.Info)(fake.view(interlinkIDs.root))
  expect(interlinkPartners(view).map(String).toSorted()).toEqual(
    [interlinkIDs.caller, interlinkIDs.running, interlinkIDs.idle].toSorted(),
  )
  expect(interlinkPartners(view)).not.toContain(interlinkIDs.message)
  expect(interlinkCount(view, new Set())).toBe(2)
  expect(interlinkCount(view, new Set([interlinkIDs.running]))).toBe(1)
  expect(interlinkCount(view, new Set([interlinkIDs.running, interlinkIDs.idle]))).toBe(0)
  expect(openTaskLine(view)).toContain("from principal-opus:model")
  expect(openTaskLine(view)).toContain("(3m)")
  expect(openTaskLine(view, interlinkIDs.child)).toBeUndefined()
  const held = Schema.decodeUnknownSync(AcfInterlinkView.Info)(fake.view(interlinkIDs.running))
  expect(openTaskLine(held, interlinkIDs.running, { compact: true })).toBe("Open tasks: 2 from principal-opus:model")
  expect(interlinkPartners(undefined)).toEqual([])
  expect(interlinkCount(undefined, new Set())).toBe(0)
  expect(openTaskLine(undefined)).toBeUndefined()
})
