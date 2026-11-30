// ACF: CP-ocp-114 (revision-8 body conformance, without private history or runtime wiring).
import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import golden from "./contract.golden.json"
import { fixtureBodies, fixtures, negativeTypeBodies } from "./contract.fixtures.js"

// These are byte snapshots of test inputs, not the canonical peer Item digest.
const snapshot = (body: unknown) => createHash("sha256").update(JSON.stringify(body)).digest("hex")

describe("shared revision-8 bodies", () => {
  test("the full manifest has unique names and a frozen snapshot for every body", () => {
    expect(fixtureBodies).toHaveLength(85)
    expect(new Set(fixtureBodies.map((entry) => entry.name)).size).toBe(fixtureBodies.length)
    expect(golden.map((entry) => entry.name)).toEqual(fixtureBodies.map((entry) => entry.name))
    expect(golden.every((entry) => /^[0-9a-f]{64}$/.test(entry.sha256))).toBe(true)
    expect(negativeTypeBodies).toHaveLength(41)
  })

  test.each(fixtureBodies)("$name retains the complete structural body", ({ name, body }) => {
    const expected = golden.find((entry) => entry.name === name)
    if (!expected) throw new Error(`Missing body snapshot: ${name}`)
    expect(snapshot(body)).toBe(expected.sha256)
    expect(JSON.parse(JSON.stringify(body))).toEqual(body)
  })

  test("the snapshot distinguishes a confusable receipt decision", () => {
    const expected = golden.find((entry) => entry.name === "closed-input-unconfirmed")
    if (!expected) throw new Error("Missing unconfirmed-input snapshot")
    expect(snapshot(fixtures.fUnconfirmed)).toBe(expected.sha256)
    expect(snapshot({ ...fixtures.fUnconfirmed, type: "closed-before-input" })).not.toBe(expected.sha256)
  })

  test("the unconfirmed terminal result crosses the shared carriers unchanged", () => {
    expect(fixtures.fUnconfirmedPush.replies[0].observation).toEqual({
      type: "decided",
      decision: fixtures.fUnconfirmed,
    })
    expect(fixtures.fUnconfirmedReconcile.tasks[0].receipt).toEqual(fixtures.fUnconfirmedReceipt)
    expect(fixtures.fUnconfirmedReceipt.decision).toEqual(fixtures.fUnconfirmed)
    expect(fixtures.fUnconfirmed.result.taskState.state).toBe("stopped")
  })

  test("optional native reasons stay absent and unknown creation time stays null", () => {
    expect(Object.hasOwn(fixtures.fBefore.result.taskState, "reason")).toBe(false)
    expect(fixtureBodies.find((entry) => entry.name === "unconfirmed-time-unknown")?.body).toEqual({
      type: "closed-input-unconfirmed",
      result: { ...fixtures.fUnconfirmed.result, createdAt: null },
    })
  })
})
