import { afterEach, expect, test } from "bun:test"
import {
  readSubagentSummary,
  resetSubagentSummaries,
  type ListMessages,
} from "../../../src/routes/session/subagent-history"

// ACF CP-ocp-072: the finished subagent's server read behind its cards' totals: at most two reads at once, one read
// shared by the cards of one subagent, a newer finish read again, a failed read forgotten.

afterEach(() => resetSubagentSummaries())

const page = (calls: number) => ({
  data: [
    { id: "msg_u", type: "user", text: "Look", time: { created: 1_000 } },
    {
      id: "msg_a",
      type: "assistant",
      content: Array.from({ length: calls }, (_, index) => ({ type: "tool", id: `t${index}` })),
      time: { created: 1_100, completed: 3_000 },
    },
  ] as never,
  cursor: {},
})

/** A server whose reads wait until released, recording which subagents were asked for. */
function gated() {
  const started: string[] = []
  const gates = new Map<string, PromiseWithResolvers<void>>()
  const list: ListMessages = async (input) => {
    started.push(input.sessionID)
    const gate = Promise.withResolvers<void>()
    gates.set(input.sessionID, gate)
    await gate.promise
    if (input.sessionID.includes("fail")) throw new Error("read failed")
    return page(Number(input.sessionID.match(/\d+$/)?.[0] ?? 1))
  }
  return { list, started, release: (id: string) => gates.get(id)!.resolve() }
}

const tick = () => Bun.sleep(5)

test("a burst of finished subagents runs at most two reads at once; a finishing read hands its slot on", async () => {
  const server = gated()
  const reads = ["ses_a1", "ses_b2", "ses_c3"].map((id) => readSubagentSummary(server.list, id, 10))
  await tick()
  expect(server.started).toEqual(["ses_a1", "ses_b2"])

  server.release("ses_a1")
  await tick()
  expect(server.started).toEqual(["ses_a1", "ses_b2", "ses_c3"])
  // Still two at once: a fourth waits for one of the two running reads.
  const fourth = readSubagentSummary(server.list, "ses_d4", 10)
  await tick()
  expect(server.started).toHaveLength(3)

  server.release("ses_b2")
  server.release("ses_c3")
  await tick()
  server.release("ses_d4")
  expect(await Promise.all([...reads, fourth])).toEqual([
    { calls: 1, duration: 2_000 },
    { calls: 2, duration: 2_000 },
    { calls: 3, duration: 2_000 },
    { calls: 4, duration: 2_000 },
  ])
})

test("a failed read releases its slot to a waiting read and is forgotten", async () => {
  const server = gated()
  const failing = readSubagentSummary(server.list, "ses_fail1", 10)
  const other = readSubagentSummary(server.list, "ses_b2", 10)
  const waiting = readSubagentSummary(server.list, "ses_c3", 10)
  await tick()
  expect(server.started).toEqual(["ses_fail1", "ses_b2"])

  server.release("ses_fail1")
  await expect(failing).rejects.toThrow("read failed")
  await tick()
  expect(server.started).toEqual(["ses_fail1", "ses_b2", "ses_c3"])
  server.release("ses_b2")
  server.release("ses_c3")
  await Promise.all([other, waiting])

  // Forgotten: the next card reads again.
  const again = readSubagentSummary(server.list, "ses_fail1", 10)
  await tick()
  expect(server.started.filter((id) => id === "ses_fail1")).toHaveLength(2)
  server.release("ses_fail1")
  await expect(again).rejects.toThrow("read failed")
})

test("cards of one subagent share one read; a newer finish reads again; an older one keeps the newer total", async () => {
  const server = gated()
  const first = readSubagentSummary(server.list, "ses_a1", 10)
  const shared = readSubagentSummary(server.list, "ses_a1", 10)
  expect(shared).toBe(first)
  await tick()
  server.release("ses_a1")
  await first
  expect(server.started).toEqual(["ses_a1"])

  const newer = readSubagentSummary(server.list, "ses_a1", 20)
  expect(newer).not.toBe(first)
  await tick()
  expect(server.started).toEqual(["ses_a1", "ses_a1"])
  server.release("ses_a1")
  await newer
  expect(readSubagentSummary(server.list, "ses_a1", 15)).toBe(newer)
})
