// CP-ocp-115 §2.6: the corpus's stored-order citation decision, with its confusable negatives.
import { expect, test } from "bun:test"
import { groupCitation } from "./collector-corpus"

const one = { id: "msg_one", time_created: 1_000 }
const two = { id: "msg_two", time_created: 1_001 }

test("a notice citing B's stored-first item, in issuance order, is tested", () => {
  expect(groupCitation([one, two], "msg_one", "msg_one")).toBe("tested")
})

test("a correct citation of an inverted stored order is reported, not credited", () => {
  const inverted = [{ ...one, time_created: 1_002 }, two]
  expect(groupCitation(inverted, "msg_two", "msg_one")).toBe("inverted")
})

test("a notice citing anything but the stored-first item fails", () => {
  expect(() => groupCitation([one, two], "msg_two", "msg_one")).toThrow("does not cite B's stored-first item")
  const inverted = [{ ...one, time_created: 1_002 }, two]
  expect(() => groupCitation(inverted, "msg_one", "msg_one")).toThrow("does not cite B's stored-first item")
})

test("equal times fall back to the id, as K's order does", () => {
  const tie = [{ id: "msg_b", time_created: 5 }, { id: "msg_a", time_created: 5 }]
  expect(groupCitation(tie, "msg_a", "msg_b")).toBe("inverted")
  expect(() => groupCitation(tie, "msg_b", "msg_b")).toThrow()
})
