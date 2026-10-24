import { expect, test } from "bun:test"
import { SnapshotNotices } from "../src/snapshot-notices"

const first: SnapshotNotices.Message = {
  snapshotCoverage: { status: "uncovered" },
  snapshotNotice: {
    scope: "scope",
    episode: "episode",
    ordinal: 1,
    fingerprint: "capture:prepare",
    condition: "capture (prepare)",
    notice: "first",
    text: "Snapshot capture failed — capture (prepare).\nCapture failure prevents /undo from reverting file changes made during this turn.",
    acknowledge: true,
  },
}
const key = JSON.stringify(["scope", "episode"])
const pending = (messages: SnapshotNotices.Message[]) => SnapshotNotices.pending(messages, () => false)

test("renders only explicitly due first/change/cadence and recovery, independent of coverage", () => {
  for (const status of [undefined, "covered", "uncovered", "unavailable"] as const) {
    const message = { snapshotCoverage: status && { status } }
    expect(SnapshotNotices.due(message)).toBe(false)
    expect(SnapshotNotices.lines(message)).toEqual([])
  }
  for (const notice of ["first", "changed", "cadence"] as const) {
    const message = { ...first, snapshotNotice: { ...first.snapshotNotice!, notice } }
    expect(SnapshotNotices.due(message)).toBe(true)
    expect(SnapshotNotices.lines(message)).toEqual([first.snapshotNotice!.text!])
  }
  const recovery = { ...first, snapshotNotice: { ...first.snapshotNotice!, resumed: true } }
  expect(SnapshotNotices.lines(recovery)).toEqual([first.snapshotNotice!.text!, "Snapshot capture is working again."])
  expect(recovery.snapshotCoverage).toEqual({ status: "uncovered" })
  expect(SnapshotNotices.lines({ ...first, snapshotNotice: { ...first.snapshotNotice!, notice: undefined } })).toEqual(
    [],
  )
})

test("ordinary later acknowledge:false never cancels the unconfirmed first acknowledgement", () => {
  const later = {
    ...first,
    snapshotNotice: { ...first.snapshotNotice!, ordinal: 2, notice: undefined, acknowledge: false },
  }
  expect(pending([first, later])).toMatchObject({ key, recovered: false })
  expect(SnapshotNotices.pending([first, later], (value) => value === key)).toBeUndefined()
})

test("intentional unavailability suppresses current acknowledgement, never the recovery fact", () => {
  const unavailable: SnapshotNotices.Message = {
    snapshotCoverage: { status: "unavailable" },
    snapshotNotice: { ...first.snapshotNotice!, ordinal: undefined, notice: undefined, acknowledge: false },
  }
  const recovery: SnapshotNotices.Message = {
    snapshotCoverage: { status: "uncovered" },
    snapshotNotice: {
      ...first.snapshotNotice!,
      ordinal: undefined,
      notice: undefined,
      acknowledge: false,
      resumed: true,
    },
  }
  expect(pending([first, unavailable])).toBeUndefined()
  expect(pending([first, { snapshotCoverage: { status: "unavailable" } }])).toBeUndefined()
  expect(pending([first, unavailable, recovery])).toMatchObject({ key, recovered: true })
  expect(pending([first, recovery, unavailable])).toMatchObject({ key, recovered: true })
  expect(pending([first, recovery, { snapshotCoverage: { status: "unavailable" } }])).toMatchObject({ recovered: true })
  expect(
    pending([{ ...first, snapshotNotice: { ...first.snapshotNotice!, acknowledge: false, resumed: true } }]),
  ).toMatchObject({ key, recovered: true })
})

test("unstamped or merely covered later history is not a recovery certificate", () => {
  expect(pending([first, {}, { snapshotCoverage: { status: "covered" } }])).toMatchObject({ recovered: false })
  expect(pending([{}, { snapshotCoverage: { status: "covered" } }])).toBeUndefined()
})

test("acknowledgement keys distinguish scopes and episodes; confirmation consumes only its own key", () => {
  const other = { ...first, snapshotNotice: { ...first.snapshotNotice!, scope: "another scope" } }
  const restarted = { ...first, snapshotNotice: { ...first.snapshotNotice!, episode: "new episode" } }
  expect(SnapshotNotices.pending([first, other], (value) => value === key)?.key).toBe(
    JSON.stringify(["another scope", "episode"]),
  )
  expect(SnapshotNotices.pending([first, restarted], (value) => value === key)?.key).toBe(
    JSON.stringify(["scope", "new episode"]),
  )
})

test("recovery-before-display replaces exactly the C4 first sentence", () => {
  expect(SnapshotNotices.acknowledge(false)).toBe(
    "Snapshot capture is failing. Capture failure prevents /undo from reverting file changes made during affected turns. Details are in the transcript.",
  )
  expect(SnapshotNotices.acknowledge(true)).toBe(
    "Snapshot capture failed and is working again. Capture failure prevents /undo from reverting file changes made during affected turns. Details are in the transcript.",
  )
})
