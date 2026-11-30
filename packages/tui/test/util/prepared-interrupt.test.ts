import { expect, test } from "bun:test"
import type { SessionMessageInfo } from "@opencode/client"
import { createRoot } from "solid-js"
import { usePreparedInterrupt } from "../../src/util/session-interrupt"

// ACF CP-ocp-122: a loaded receipt is not evidence until the read is current.
const started: SessionMessageInfo[] = [
  {
    id: "msg_started",
    type: "assistant",
    agent: "build",
    model: { providerID: "fixture", id: "model" },
    time: { created: 1 },
    content: [
      {
        id: "call_started",
        type: "tool",
        name: "subagent",
        time: { created: 1, completed: 2 },
        state: {
          status: "completed",
          input: {},
          content: [{ type: "text", text: "started" }],
          metadata: { sessionID: "A", status: "running", receipt: "started" },
        },
      },
    ],
  },
]

type Store = { loaded: SessionMessageInfo[]; current: boolean }

function harness(sync: (count: number, store: Store) => Promise<void>) {
  return createRoot((dispose) => {
    const store: Store = { loaded: [], current: false }
    const reads: string[] = []
    const sent: string[] = []
    const interrupt = usePreparedInterrupt({
      sessions: {
        list: () => [{ id: "R" }, { id: "C", parentID: "R" }, { id: "A", parentID: "C" }],
        status: (id) => (id === "R" ? "idle" : "running"),
        message: {
          list: (id) => (id === "C" ? store.loaded : []),
          current: (id) => id === "C" && store.current,
          sync: (id) => {
            reads.push(id)
            return sync(reads.length, store)
          },
        },
      },
      selected: () => "C",
      connected: () => true,
    })
    return { press: () => interrupt("C", async (step) => void sent.push(step)), reads, sent, [Symbol.dispose]: dispose }
  })
}

test("stale then current: joins one replacement and finds the session-only step", async () => {
  using app = harness(async (count, store) => {
    store.loaded = started
    store.current = count === 2
  })
  await app.press()
  expect(app.reads).toEqual(["C", "C"])
  expect(app.sent).toEqual(["session"])
})

test("stale twice: stops after one replacement and falls back despite the loaded receipt", async () => {
  using app = harness(async (_, store) => {
    store.loaded = started
  })
  await app.press()
  expect(app.reads).toEqual(["C", "C"])
  expect(app.sent).toEqual(["branch"])
})

test("a read still stalled at the deadline sends one branch Stop, and no late interrupt", async () => {
  const response = Promise.withResolvers<void>()
  const returned = Promise.withResolvers<void>()
  using app = harness(async (_, store) => {
    await response.promise
    store.loaded = started
    store.current = true
    returned.resolve()
  })
  try {
    const press = app.press()
    expect(app.sent).toEqual([])
    await press
    // The fixture's shared read still hasn't returned. The user's Stop cannot wait on it forever.
    expect(app.reads).toEqual(["C"])
    expect(app.sent).toEqual(["branch"])
    response.resolve()
    await returned.promise
    await Promise.resolve()
    expect(app.sent).toEqual(["branch"])
  } finally {
    response.resolve()
  }
}, 8_000)

test("a fast current read keeps the session-only step", async () => {
  using app = harness(async (_, store) => {
    store.loaded = started
    store.current = true
  })
  await app.press()
  expect(app.reads).toEqual(["C"])
  expect(app.sent).toEqual(["session"])
})
