import type { JobInfo, SessionMessageInfo } from "@opencode/client"
import { describe, expect, test } from "bun:test"
import { contextUsage, ownedJobs, scriptLabel, sessionFamily, usageLimit } from "../../src/util/session"

describe("util.session", () => {
  test("flattens nested subagents from any session in the family", () => {
    const sessions = [
      { id: "root" },
      { id: "child-a", parentID: "root" },
      { id: "grandchild-a", parentID: "child-a" },
      { id: "great-grandchild-a", parentID: "grandchild-a" },
      { id: "grandchild-a2", parentID: "child-a" },
      { id: "child-b", parentID: "root" },
      { id: "grandchild-b", parentID: "child-b" },
    ]

    expect(sessionFamily(sessions, "great-grandchild-a")).toEqual([
      { session: sessions[1], prefix: "" },
      { session: sessions[2], prefix: "├─ " },
      { session: sessions[3], prefix: "│  └─ " },
      { session: sessions[4], prefix: "└─ " },
      { session: sessions[5], prefix: "" },
      { session: sessions[6], prefix: "└─ " },
    ])
  })
})

// ACF CP-ocp-070 (CACHE-04): the gauge divides by the input the model accepts, else by its context window.
describe("util.session context usage", () => {
  test("usageLimit prefers the input limit", () => {
    expect(usageLimit({ context: 400_000, input: 272_000 })).toBe(272_000)
    expect(usageLimit({ context: 200_000 })).toBe(200_000)
    expect(usageLimit({ context: 0 })).toBeUndefined()
    expect(usageLimit(undefined)).toBeUndefined()
  })

  test("contextUsage reports a share of the input limit", () => {
    const message = {
      id: "msg_1",
      type: "assistant",
      model: { providerID: "acf-fake", id: "fake" },
      tokens: { input: 232_005, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 1, completed: 2 },
    }
    const model = (limit: { context: number; input?: number; output: number }) => [
      { providerID: "acf-fake", id: "fake", limit },
    ]
    const usage = (limit: { context: number; input?: number; output: number }) =>
      contextUsage([message] as never, model(limit) as never)
    expect(usage({ context: 400_000, input: 272_000, output: 128_000 })).toEqual({ tokens: 232_005, percent: 85 })
    expect(usage({ context: 400_000, output: 128_000 })).toEqual({ tokens: 232_005, percent: 58 })
  })

  test("Q-AH uses upstream usage for an unknown owner figure, but keeps positive behavior", () => {
    const messages = [
      {
        id: "msg_qah",
        type: "assistant",
        model: { providerID: "acf-fake", id: "fake" },
        tokens: { input: 100, output: 20, reasoning: 10, cache: { read: 50, write: 20 } },
        time: { created: 1, completed: 2 },
      },
    ] as unknown as Parameters<typeof contextUsage>[0]
    const models = [{ providerID: "acf-fake", id: "fake", limit: { input: 1000 } }] as unknown as Parameters<
      typeof contextUsage
    >[1]
    const positive = { figure: 75, limit: 500, status: "active" } as const
    const unknown = { ...positive, figure: 0 }
    expect(contextUsage([], models, undefined, positive)).toEqual({ tokens: 75, percent: 15, status: "active" })
    expect(contextUsage(messages, models, undefined, positive)).toEqual({ tokens: 75, percent: 15, status: "active" })
    // Collect both unknown-figure cases so the old-code failure displays both wrong results.
    expect([contextUsage([], models, undefined, unknown), contextUsage(messages, models, undefined, unknown)]).toEqual([
      undefined,
      { tokens: 200, percent: 20 },
    ])
  })
})

test("ownedJobs follows a subagent job to its child when the child's parent is not loaded", () => {
  const parents: Record<string, string> = { child: "session" }
  const jobs: JobInfo[] = [
    { kind: "codemode", id: "cm_grandchild", sessionID: "grandchild", status: "running", time: { started: 1 } },
    {
      kind: "subagent",
      id: "sub_nested",
      sessionID: "child",
      childSessionID: "grandchild",
      agent: "general",
      description: "Nested",
      status: "running",
      time: { started: 1 },
    },
  ]
  expect(ownedJobs(jobs, "child", (id) => parents[id]).map((job) => job.id)).toEqual(["sub_nested"])
  expect(ownedJobs(jobs, "session", (id) => parents[id]).map((job) => job.id)).toEqual(["sub_nested"])
  expect(ownedJobs(jobs, "grandchild", (id) => parents[id]).map((job) => job.id)).toEqual([
    "cm_grandchild",
    "sub_nested",
  ])
})

test("scriptLabel names a script by its first line of code, then its title", () => {
  const job: JobInfo = { kind: "codemode", id: "cm_1", sessionID: "session", status: "running", time: { started: 1 } }
  const messages = [
    {
      id: "msg",
      type: "assistant",
      content: [
        {
          type: "tool",
          id: "part",
          name: "execute",
          state: { status: "completed", input: { code: "\n  // Build both\nawait 1" }, metadata: { jobID: "cm_1" } },
        },
      ],
    },
  ] as unknown as SessionMessageInfo[]
  expect(scriptLabel(messages, job)).toBe("// Build both")
  expect(scriptLabel([], { ...job, title: "Build" })).toBe("Build")
  expect(scriptLabel([], job)).toBe("Script")
})
