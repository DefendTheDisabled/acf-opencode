import { expect, test } from "bun:test"
import type { SessionMessageInfo } from "@opencode/client"
import { interruptStep } from "../../src/util/session-interrupt"

// ACF CP-ocp-122: what the interrupt key does next, from the sessions, statuses and transcripts the TUI holds.

// One subagent call in a session's transcript, in order: `waiting` while it runs, or how it returned (its receipt).
type Call = readonly [
  child: string,
  state: "waiting" | "started" | "released" | "joined-async" | "joined-sync" | "ended",
]

type Node = {
  readonly id: string
  readonly parentID?: string
  readonly running?: boolean
  // Omitted: no subagent call, or a transcript the TUI has not loaded (both read as an empty transcript).
  readonly calls?: readonly Call[]
  // A transcript held from an earlier connection and not read since it came up.
  readonly stale?: boolean
}

const transcript = (calls: readonly Call[]) =>
  [
    {
      type: "assistant",
      content: calls.map(([child, state], index) => ({
        type: "tool",
        id: `call_${index}`,
        name: index % 2 === 0 ? "subagent" : "task",
        state:
          state === "waiting"
            ? { status: "running", input: {}, metadata: { sessionID: child } }
            : {
                status: "completed",
                input: {},
                content: [{ type: "text", text: "done" }],
                metadata: {
                  sessionID: child,
                  status: "completed",
                  ...(state === "ended" ? {} : { receipt: state }),
                },
              },
        time: { created: index },
      })),
    },
  ] as unknown as SessionMessageInfo[]

function sessions(nodes: readonly Node[]) {
  return {
    list: () => nodes.map((node) => ({ id: node.id, parentID: node.parentID })),
    status: (id: string) => (nodes.find((node) => node.id === id)?.running ? "running" : "idle"),
    message: {
      list: (id: string) => transcript(nodes.find((node) => node.id === id)?.calls ?? []),
      current: (id: string) => !nodes.find((node) => node.id === id)?.stale,
    },
  }
}

// ACF CP-ocp-122 (re-review M2): calls in a transcript that is not current count for nothing; each case has its
// current-transcript twin that takes the first step.
test.each([
  ["the busy session's own transcript", "P"],
  ["the transcript of the child it waits on", "C"],
] as const)("calls in %s, when it is not current, are no evidence", (_name, stale) => {
  const family = (staleID?: string): Node[] => [
    { id: "P", running: true, calls: [["C", "waiting"]], stale: staleID === "P" },
    { id: "C", parentID: "P", running: true, calls: [["G", "started"]], stale: staleID === "C" },
    { id: "G", parentID: "C", running: true },
  ]
  expect(interruptStep(sessions(family()), "P")).toBe("session")
  expect(interruptStep(sessions(family(stale)), "P")).toBe("branch")
})

test("a busy session's own async call, in a transcript that is not current, is no evidence", () => {
  const family = (stale: boolean): Node[] => [
    { id: "P", running: true, calls: [["C", "started"]], stale },
    { id: "C", parentID: "P", running: true },
  ]
  expect(interruptStep(sessions(family(false)), "P")).toBe("session")
  expect(interruptStep(sessions(family(true)), "P")).toBe("branch")
})

test("an idle session's stale transcripts do not hide the second step", () => {
  const family: Node[] = [
    { id: "P", calls: [["C", "waiting"]], stale: true },
    { id: "C", parentID: "P", running: true, stale: true },
  ]
  expect(interruptStep(sessions(family), "P")).toBe("subagents")
})

test.each([
  // The first press: the busy session alone while a subagent its calls show outlasting the interrupt runs under it.
  [
    "a busy session with an async child running",
    [
      { id: "P", running: true, calls: [["C", "started"]] },
      { id: "C", parentID: "P", running: true },
    ],
    "session",
  ],
  [
    "a busy session with a released child running",
    [
      { id: "P", running: true, calls: [["C", "released"]] },
      { id: "C", parentID: "P", running: true },
    ],
    "session",
  ],
  [
    "a busy session with a child it joined asynchronously, running",
    [
      { id: "P", running: true, calls: [["C", "joined-async"]] },
      { id: "C", parentID: "P", running: true },
    ],
    "session",
  ],
  // An async child that finished, with its own async child still running: that grandchild outlasts too.
  [
    "a busy session whose idle async child has an async child running",
    [
      { id: "P", running: true, calls: [["C", "started"]] },
      { id: "C", parentID: "P", calls: [["G", "started"]] },
      { id: "G", parentID: "C", running: true },
    ],
    "session",
  ],
  // Under a child the session waits on, only that child's own outlasting calls count.
  [
    "a busy session waiting on a child that has an async child running",
    [
      { id: "P", running: true, calls: [["C", "waiting"]] },
      { id: "C", parentID: "P", running: true, calls: [["G", "started"]] },
      { id: "G", parentID: "C", running: true },
    ],
    "session",
  ],
  // Without positive evidence the press stays the branch stop: the review's unloaded-transcript case.
  [
    "a busy session waiting on a child whose transcript is not loaded, with a grandchild running",
    [
      { id: "P", running: true, calls: [["C", "waiting"]] },
      { id: "C", parentID: "P", running: true },
      { id: "G", parentID: "C", running: true },
    ],
    "branch",
  ],
  [
    "a busy session whose own transcript is not loaded, with a child running",
    [
      { id: "P", running: true },
      { id: "C", parentID: "P", running: true },
    ],
    "branch",
  ],
  // A child the session waits on in a running call ends with it, as upstream's interrupt does.
  [
    "a busy session whose only running child is one it waits on",
    [
      { id: "P", running: true, calls: [["C", "waiting"]] },
      { id: "C", parentID: "P", running: true },
    ],
    "branch",
  ],
  [
    "a busy session waiting on a child that waits on its own child",
    [
      { id: "P", running: true, calls: [["C", "waiting"]] },
      { id: "C", parentID: "P", running: true, calls: [["G", "waiting"]] },
      { id: "G", parentID: "C", running: true },
    ],
    "branch",
  ],
  // The latest call decides: an async child the session then resumes in the foreground is waited on.
  [
    "a busy session that started a child asynchronously and now waits on it",
    [
      {
        id: "P",
        running: true,
        calls: [
          ["C", "started"],
          ["C", "waiting"],
        ],
      },
      { id: "C", parentID: "P", running: true },
    ],
    "branch",
  ],
  // A synchronous join changes nothing: the foreground call still waiting decides.
  [
    "a busy session waiting on a child, with a synchronous join of it returned",
    [
      {
        id: "P",
        running: true,
        calls: [
          ["C", "waiting"],
          ["C", "joined-sync"],
        ],
      },
      { id: "C", parentID: "P", running: true },
    ],
    "branch",
  ],
  // A call that ended with its child: nothing outlasts.
  [
    "a busy session whose ended call's child runs again",
    [
      { id: "P", running: true, calls: [["C", "ended"]] },
      { id: "C", parentID: "P", running: true },
    ],
    "branch",
  ],
  [
    "a busy session whose async child finished",
    [
      { id: "P", running: true, calls: [["C", "started"]] },
      { id: "C", parentID: "P" },
    ],
    "branch",
  ],
  // The second press: the idle session's subagents, whatever its transcript says.
  ["an idle session with a child running", [{ id: "P" }, { id: "C", parentID: "P", running: true }], "subagents"],
  [
    "an idle session with a stale running call on a running child",
    [
      { id: "P", calls: [["C", "waiting"]] },
      { id: "C", parentID: "P", running: true },
    ],
    "subagents",
  ],
  [
    "an idle session with a grandchild running under an idle child",
    [{ id: "P" }, { id: "C", parentID: "P" }, { id: "G", parentID: "C", running: true }],
    "subagents",
  ],
  // As before: nothing running below, busy or idle.
  ["a busy session with no children", [{ id: "P", running: true }], "branch"],
  ["an idle session with only idle children", [{ id: "P" }, { id: "C", parentID: "P" }], "branch"],
  [
    "a session whose sibling's child runs, not its own",
    [
      { id: "R" },
      { id: "P", parentID: "R", running: true, calls: [["X", "started"]] },
      { id: "S", parentID: "R" },
      { id: "X", parentID: "S", running: true },
    ],
    "branch",
  ],
  // The parent of the session is not under it.
  [
    "a session whose parent runs",
    [
      { id: "R", running: true },
      { id: "P", parentID: "R" },
    ],
    "branch",
  ],
] as const)("%s", (_name, nodes, expected) => {
  expect(interruptStep(sessions(nodes as readonly Node[]), "P")).toBe(expected)
})

test("a parent chain that loops is visited once", () => {
  expect(
    interruptStep(
      sessions([
        { id: "P", parentID: "C" },
        { id: "C", parentID: "P", running: true },
      ]),
      "P",
    ),
  ).toBe("subagents")
  expect(
    interruptStep(
      sessions([
        { id: "P", parentID: "C", running: true, calls: [["C", "started"]] },
        { id: "C", parentID: "P", running: true, calls: [["P", "started"]] },
      ]),
      "P",
    ),
  ).toBe("session")
})
