import { expect, test } from "bun:test"
import { Schema } from "effect"
import { AcfInterlinkView } from "@opencode/schema/acf-interlink-view"
import { interlinkCount, interlinkPartners, openTaskLine } from "../../src/util/interlink-view"
import { interlinkIDs, interlinkWindowFixture } from "../fixture/interlink-window"
import { stringWidth } from "../../src/util/string-width"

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

test("B5 own work starts with count and cached caller title, never task IDs or a repainted issuing identity", () => {
  const fake = interlinkWindowFixture()
  const view = Schema.decodeUnknownSync(AcfInterlinkView.Info)(fake.view(interlinkIDs.root))
  const calls: string[] = []
  const title = (id: string) => {
    calls.push(id)
    return id === interlinkIDs.caller ? "Requesting review" : undefined
  }
  const line = openTaskLine(view, undefined, { title })
  expect(line).toBe('Open tasks: 1 from "Requesting review" · principal-opus:model (3m)')
  expect(line).not.toContain("msg_")
  expect(calls).toEqual([interlinkIDs.caller])
  expect(openTaskLine(view, undefined, { title: () => undefined })).toBe("Open tasks: 1 from principal-opus:model (3m)")
  expect(openTaskLine(view, undefined, { title: () => "" })).toBe("Open tasks: 1 from principal-opus:model (3m)")
  expect(openTaskLine(view, undefined, { compact: true, title })).toBe(
    'Open tasks: 1 from "Requesting review" · principal-opus:model',
  )
})

test("B5 own work groups only equal caller and frozen identity, with explicit oldest snapshot age", () => {
  const fake = interlinkWindowFixture()
  const raw = fake.view(interlinkIDs.root)
  const held = raw.tasks.find((task) => task.holder === interlinkIDs.root)!
  const view = Schema.decodeUnknownSync(AcfInterlinkView.Info)({
    ...raw,
    tasks: [
      held,
      { ...held, id: "msg_b5_second", age: 60_000 },
      {
        ...held,
        id: "msg_b5_other_issuing",
        age: 30_000,
        other: {
          ...held.other,
          identity: {
            ...held.other.identity,
            served: { state: "known", model: { providerID: "fixture", id: "different" } },
          },
        },
      },
      {
        ...held,
        id: "msg_b5_other_caller",
        sender: "ses_b5_other_caller",
        age: 240_000,
        other: {
          ...held.other,
          sessionID: "ses_b5_other_caller",
          identity: { ...held.other.identity, sessionID: "ses_b5_other_caller" },
        },
      },
    ],
  })
  const line = openTaskLine(view, undefined, {
    title: (id) => (id === interlinkIDs.caller ? "Requesting review" : "Another caller"),
  })!
  expect(line.startsWith("Open tasks: 4 · 2 from")).toBe(true)
  expect(line).toContain('"Requesting review" · principal-opus:model (oldest 3m)')
  expect(line).toContain('1 from "Requesting review" · principal-opus:different (<1m)')
  expect(line).toContain('1 from "Another caller" · principal-opus:model (4m)')
  expect(line).not.toContain("msg_")
})

test("B5 own-work titles are quoted on one line and bounded by terminal cells", () => {
  const fake = interlinkWindowFixture()
  const view = Schema.decodeUnknownSync(AcfInterlinkView.Info)(fake.view(interlinkIDs.root))
  const title = () => 'Review "one"\nnow\u0000界界'
  for (const width of [0, 1, 4, 28, 52, 102]) {
    const line = openTaskLine(view, undefined, { title, width })!
    expect(stringWidth(line)).toBeLessThanOrEqual(width)
    expect(line).not.toContain("\n")
    expect(line).not.toContain("\u0000")
  }
  expect(openTaskLine(view, undefined, { title, width: 102 })).toContain(JSON.stringify('Review "one" now\u0000界界'))
})

// Row 4 (a6fee87a §6.1): the line names the caller's agent ID, as the sender's formatter does; a configured friendly
// name on the frozen identity never stands in for it.
test("row 4: B5 own work names the caller's agent ID, never its configured name", () => {
  const fake = interlinkWindowFixture()
  const raw = fake.view(interlinkIDs.root)
  const held = raw.tasks.find((task) => task.holder === interlinkIDs.root)!
  const view = Schema.decodeUnknownSync(AcfInterlinkView.Info)({
    ...raw,
    tasks: [{ ...held, other: { ...held.other, identity: { ...held.other.identity, agentLabel: "Principal Opus" } } }],
  })
  expect(openTaskLine(view)).toBe("Open tasks: 1 from principal-opus:model (3m)")
  expect(openTaskLine(view)).not.toContain("Principal Opus")
})
