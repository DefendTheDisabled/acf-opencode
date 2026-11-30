import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import {
  ClientError,
  OpenCode,
  type EventSubscribeOutput,
  type ExperimentalJobListOutput,
  type SessionActiveOutput,
  type SessionInboxListOutput,
  type SessionMessageAssistantTool,
  type SessionMessageInfo,
} from "@opencode/client/promise"
import { runNonInteractivePrompt } from "../../src/run/noninteractive"
import { AcfUserTasks } from "@opencode/schema/acf-user-tasks"

type V2Event = EventSubscribeOutput
type FormInfo = Extract<V2Event, { type: "form.created" }>["data"]["form"]
const location = { directory: "/work tree", workspaceID: "wrk_1" }

function ok<T>(data: T) {
  return Promise.resolve(data)
}

function form(id: string, sessionID: string): FormInfo {
  return {
    id,
    sessionID,
    title: "Input requested",
    fields: [{ key: "authorization", type: "external", url: "https://example.com/form" }],
  }
}

function formCreated(info: FormInfo, eventLocation = location): V2Event {
  return { id: `evt_${info.id}`, created: 0, type: "form.created", location: eventLocation, data: { form: info } }
}

function prompted(inboxID: string): V2Event {
  return {
    id: "evt_prompted",
    created: 0,
    type: "session.inbox.delivered",
    durable: { aggregateID: "ses_1", seq: 0, version: 1 },
    data: { sessionID: "ses_1", inboxID },
  }
}

const EOF = "test.stream.end"
const streamEnd = { id: "evt_eof", type: EOF, data: {} } as unknown as V2Event

function settled(outcome: "success" | "interrupted" = "success"): V2Event {
  if (outcome === "interrupted")
    return {
      id: "evt_interrupted",
      created: 0,
      type: "session.execution.interrupted",
      durable: { aggregateID: "ses_1", seq: 1, version: 1 },
      data: { sessionID: "ses_1", reason: "user" },
    }
  return {
    id: "evt_succeeded",
    created: 0,
    type: "session.execution.succeeded",
    durable: { aggregateID: "ses_1", seq: 1, version: 1 },
    data: { sessionID: "ses_1" },
  }
}

function stepStarted(): V2Event {
  return {
    id: "evt_step_started",
    created: 1,
    type: "session.step.started",
    durable: { aggregateID: "ses_1", seq: 1, version: 1 },
    data: {
      started: 1,
      sessionID: "ses_1",
      assistantMessageID: "msg_assistant",
      agent: "build",
      model: { providerID: "test", id: "test-model" },
    },
  }
}

function stepFailed(message: string): V2Event {
  return {
    id: "evt_step_failed",
    created: 2,
    type: "session.step.failed",
    durable: { aggregateID: "ses_1", seq: 2, version: 1 },
    data: {
      sessionID: "ses_1",
      assistantMessageID: "msg_assistant",
      error: { type: "provider.transport", message },
    },
  }
}

function executionFailed(message: string): V2Event {
  return {
    id: "evt_execution_failed",
    created: 3,
    type: "session.execution.failed",
    durable: { aggregateID: "ses_1", seq: 3, version: 1 },
    data: {
      sessionID: "ses_1",
      error: { type: "provider.transport", message },
    },
  }
}

function idleMessage(outcome: "succeeded" | "failed" | "interrupted", id = "msg_idle") {
  return {
    id,
    type: "idle",
    outcome,
    ...(outcome === "failed" ? { error: { type: "provider.transport", message: "Execution failed" } } : {}),
    time: { created: 5 },
  } satisfies SessionMessageInfo
}

// A step that failed and was retried, followed by the step that recovered.
function recoveredMessages(outcome: "succeeded" | "failed" | "interrupted") {
  return (messageID: string): SessionMessageInfo[] => [
    idleMessage(outcome),
    {
      id: "msg_recovered",
      type: "assistant",
      agent: "build",
      model: { providerID: "test", id: "test-model" },
      content: [{ type: "text", text: "Recovered answer" }],
      finish: "stop",
      time: { created: 3, completed: 4 },
    },
    {
      id: "msg_assistant",
      type: "assistant",
      agent: "build",
      model: { providerID: "test", id: "test-model" },
      content: [],
      finish: "error",
      error: { type: "provider.transport", message: "Recovered transport error" },
      time: { created: 2, completed: 3 },
    },
    { id: messageID, type: "user", text: "hello", time: { created: 1 } },
  ]
}

function jsonLines(stdout: string) {
  return stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

function failedTool(inboxID: string): V2Event[] {
  return [
    prompted(inboxID),
    {
      id: "evt_failed_tool_input",
      created: 1,
      type: "session.tool.input.started",
      durable: { aggregateID: "ses_1", seq: 1, version: 1 },
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_failed_tool",
        id: "call_failed_tool",
        name: "shell",
      },
    },
    {
      id: "evt_failed_tool_called",
      created: 2,
      type: "session.tool.called",
      durable: { aggregateID: "ses_1", seq: 2, version: 1 },
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_failed_tool",
        id: "call_failed_tool",
        input: { command: "printf partial && false" },
        executed: true,
      },
    },
    {
      id: "evt_failed_tool_progress",
      created: 3,
      type: "session.tool.progress",
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_failed_tool",
        id: "call_failed_tool",
        metadata: { checkpoint: 1 },
      },
    },
    {
      id: "evt_failed_tool_terminal",
      created: 4,
      type: "session.tool.failed",
      durable: { aggregateID: "ses_1", seq: 4, version: 2 },
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_failed_tool",
        id: "call_failed_tool",
        error: { type: "unknown", message: "tool failed" },
        metadata: { checkpoint: 1 },
        content: [{ type: "text", text: "partial output" }],
        executed: true,
      },
    },
    settled(),
  ]
}

function successfulGrep(inboxID: string): V2Event[] {
  const text = "Found 2 matches\n/src/a.ts:\n  Line 1: needle\n/src/b.ts:\n  Line 2: needle"
  return [
    prompted(inboxID),
    {
      id: "evt_grep_input",
      created: 1,
      type: "session.tool.input.started",
      durable: { aggregateID: "ses_1", seq: 1, version: 1 },
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_grep",
        id: "call_grep",
        name: "grep",
      },
    },
    {
      id: "evt_grep_called",
      created: 2,
      type: "session.tool.called",
      durable: { aggregateID: "ses_1", seq: 2, version: 1 },
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_grep",
        id: "call_grep",
        input: { pattern: "needle" },
        executed: true,
      },
    },
    {
      id: "evt_grep_success",
      created: 3,
      type: "session.tool.success",
      durable: { aggregateID: "ses_1", seq: 3, version: 2 },
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_grep",
        id: "call_grep",
        metadata: { matches: 2 },
        content: [{ type: "text", text }],
        executed: false,
      },
    },
    settled(),
  ]
}

// Runs one non-interactive prompt against a mocked SDK. `turn` produces the
// live events the prompt admission triggers, keyed by the generated message ID.
async function run(input: {
  turn: (inboxID: string, emit: (...events: V2Event[]) => void) => V2Event[]
  pendingForms?: FormInfo[]
  standalone?: boolean
  format?: "default" | "json"
  cancel?: (input: { sessionID: string; formID: string }) => Promise<void>
  renderTool?: (part: SessionMessageAssistantTool) => Promise<void>
  renderToolError?: (part: SessionMessageAssistantTool) => Promise<void>
  messages?: (inboxID: string) => SessionMessageInfo[]
  wait?: () => Promise<void>
  jobs?: () => ExperimentalJobListOutput
  inbox?: (sessionID: string) => SessionInboxListOutput
  active?: () => SessionActiveOutput
  terminalDelay?: number
  signal?: AbortSignal
}) {
  const sdk = OpenCode.make({ baseUrl: "https://opencode.test" })
  const values: V2Event[] = [{ id: "evt_connected", type: "server.connected", data: {} }]
  let wake: (() => void) | undefined
  const emit = (...events: V2Event[]) => {
    values.push(...events)
    wake?.()
    wake = undefined
  }
  const wait = Promise.withResolvers<void>()
  const stream = (async function* (): AsyncGenerator<V2Event, void, unknown> {
    while (true) {
      const value = values.shift()
      if (!value) {
        await new Promise<void>((resolve) => {
          wake = resolve
        })
        continue
      }
      // A test marker: the server's event stream ends here (CP-ocp-053 audit I3).
      if ((value.type as string) === EOF) return
      if (value.type.startsWith("session.execution.")) {
        if (input.terminalDelay) await Bun.sleep(input.terminalDelay)
        setTimeout(wait.resolve, 0)
      }
      yield value
    }
  })()
  spyOn(sdk.event, "subscribe").mockImplementation((() => stream) as typeof sdk.event.subscribe)
  spyOn(sdk.permission, "list").mockImplementation(() => ok([]) as never)
  spyOn(sdk.permission, "reply").mockImplementation(() => ok(undefined) as never)
  spyOn(sdk.session, "interrupt").mockImplementation(() => ok(undefined) as never)
  spyOn(sdk.session.form, "list").mockImplementation(
    (request) => ok(input.pendingForms?.filter((item) => item.sessionID === request.sessionID) ?? []) as never,
  )
  spyOn(sdk.form, "list").mockImplementation(
    () =>
      ok({
        location: { ...location, project: { id: "proj_1", directory: location.directory } },
        data: input.pendingForms?.filter((item) => item.sessionID === "global") ?? [],
      }) as never,
  )
  spyOn(sdk.session.form, "cancel").mockImplementation((request) => (input.cancel?.(request) ?? ok(undefined)) as never)
  let promptID = "msg_prompt"
  spyOn(sdk.experimental.session, "wait").mockImplementation(() => input.wait?.() ?? wait.promise)
  spyOn(sdk.experimental.job, "list").mockImplementation((async () => input.jobs?.() ?? []) as never)
  spyOn(sdk.session, "active").mockImplementation((async () => input.active?.() ?? {}) as never)
  spyOn(sdk.session.inbox, "list").mockImplementation(
    (async (request: { sessionID: string }) => input.inbox?.(request.sessionID) ?? []) as never,
  )
  spyOn(sdk.session.inbox, "cancel").mockImplementation(() => ok(undefined))
  spyOn(sdk.session, "interrupt").mockImplementation(() => ok({ interrupted: true }) as never)
  spyOn(sdk.shell, "remove").mockImplementation(() => ok(undefined) as never)
  spyOn(sdk.session, "get").mockImplementation(
    ({ sessionID }) => ok({ id: sessionID, parentID: sessionID === "ses_child" ? "ses_1" : undefined }) as never,
  )
  spyOn(sdk.message, "list").mockImplementation(() =>
    ok({
      data: input.messages?.(promptID) ?? [{ id: promptID, type: "user", text: "hello", time: { created: 1 } }],
      cursor: {},
    }),
  )
  spyOn(sdk.session, "prompt").mockImplementation((request) => {
    const messageID = request.id ?? "msg_prompt"
    promptID = messageID
    emit(...input.turn(messageID, emit))
    return ok({ id: messageID, sessionID: "ses_1", time: { created: 1 } }) as never
  })
  await runNonInteractivePrompt({
    client: sdk,
    sessionID: "ses_1",
    location,
    message: "hello",
    files: [],
    thinking: false,
    format: input.format ?? "default",
    auto: false,
    standalone: input.standalone ?? false,
    signal: input.signal ?? new AbortController().signal,
    renderTool: input.renderTool ?? (() => Promise.resolve()),
    renderToolError: input.renderToolError ?? (() => Promise.resolve()),
  })
  return sdk
}

async function capture(input: Parameters<typeof run>[0]) {
  const stdout: string[] = []
  const stderr: string[] = []
  const exitCode = process.exitCode
  const stdoutWrite = spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout.push(String(chunk))
    return true
  })
  const stderrWrite = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk))
    return true
  })
  try {
    await run(input)
    return { stdout: stdout.join(""), stderr: stderr.join(""), exitCode: process.exitCode }
  } finally {
    process.exitCode = exitCode ?? 0
    stdoutWrite.mockRestore()
    stderrWrite.mockRestore()
  }
}

afterEach(() => {
  mock.restore()
  process.exitCode = 0
})

function shellJob(id: string, command: string): ExperimentalJobListOutput[number] {
  return { kind: "shell", id, sessionID: "ses_1", status: "running", shellID: id, command, time: { started: 1 } }
}

const subagentJob: ExperimentalJobListOutput[number] = {
  kind: "subagent",
  id: "ses_child",
  sessionID: "ses_1",
  status: "running",
  childSessionID: "ses_child",
  agent: "explore",
  description: "scan repo",
  time: { started: 1 },
}

const completedSubagentJob: ExperimentalJobListOutput[number] = {
  ...subagentJob,
  status: "completed",
  time: { started: 1, completed: 2 },
}

const childPaused: V2Event = {
  id: "evt_child_paused",
  created: 1,
  type: "session.step.ended",
  durable: { aggregateID: "ses_child", seq: 1, version: 1 },
  data: {
    sessionID: "ses_child",
    assistantMessageID: "msg_child_partial",
    finish: "stop",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  },
}

const childEnded: V2Event = {
  id: "evt_child_done",
  created: 2,
  type: "session.execution.succeeded",
  durable: { aggregateID: "ses_child", seq: 2, version: 1 },
  data: { sessionID: "ses_child" },
}

describe("runNonInteractivePrompt", () => {
  test.each(["default", "json"] as const)(
    "keeps snapshot diagnostics on stderr and coverage in %s step data",
    async (format) => {
      const first = stepStarted()
      if (first.type !== "session.step.started") throw new Error("Expected step start fixture")
      const notice = {
        scope: "scope",
        episode: "episode",
        ordinal: 1,
        fingerprint: "capture:prepare",
        condition: "capture (prepare)",
        notice: "first" as const,
        acknowledge: true,
        text: "Snapshot capture failed — capture (prepare).\nCapture failure prevents /undo from reverting file changes made during this turn.",
      }
      first.data.snapshotCoverage = { status: "uncovered" }
      first.data.snapshotNotice = notice
      const last: V2Event = {
        id: "evt_snapshot_ended",
        created: 2,
        type: "session.step.ended",
        durable: { aggregateID: "ses_1", seq: 2, version: 1 },
        data: {
          sessionID: "ses_1",
          assistantMessageID: "msg_assistant",
          finish: "stop",
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          snapshotCoverage: { status: "uncovered" },
          snapshotNotice: { ...notice, resumed: true },
        },
      }
      const output = await capture({ format, turn: (id) => [prompted(id), first, last, settled()] })
      expect(output.stderr.match(/Snapshot capture failed/g)).toHaveLength(1)
      expect(output.stderr).toContain("Snapshot capture is working again.")
      if (format === "default") {
        expect(output.stdout).not.toContain("Capture failure prevents")
        return
      }
      const events = output.stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
      expect(events.map((event) => event.type)).toEqual(["step_start", "step_finish"])
      expect(events[0].part.snapshotCoverage).toEqual({ status: "uncovered" })
      expect(events[1].part.snapshotCoverage).toEqual({ status: "uncovered" })
      expect(events[1].part.snapshotNotice.resumed).toBe(true)
    },
  )
  test("keeps formatted tool output and compact tool metadata in JSON", async () => {
    const output = await capture({ format: "json", turn: successfulGrep })
    const events = output.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: "tool_use",
      part: {
        tool: "grep",
        state: {
          status: "completed",
          output: expect.stringContaining("Found 2 matches"),
          metadata: {
            metadata: { matches: 2 },
            content: [{ type: "text", text: expect.stringContaining("/src/a.ts") }],
          },
        },
      },
    })
    expect(events[0].part.state.metadata.metadata).toEqual({ matches: 2 })
    expect(events[0].part.state.metadata.result).toBeUndefined()
  })

  test("uses session.wait then reconciles projected output without a terminal event", async () => {
    const idle = Promise.withResolvers<void>()
    let done = false
    const task = capture({
      format: "json",
      turn: (messageID) => [prompted(messageID)],
      wait: () => idle.promise,
      messages: (messageID) => [
        idleMessage("succeeded"),
        {
          id: "msg_assistant",
          type: "assistant",
          agent: "build",
          model: { providerID: "test", id: "test-model" },
          content: [{ type: "text", text: "projected answer" }],
          finish: "stop",
          time: { created: 2, completed: 3 },
        },
        { id: messageID, type: "user", text: "hello", time: { created: 1 } },
      ],
    }).then((output) => {
      done = true
      return output
    })

    await Bun.sleep(0)
    await Bun.sleep(0)
    expect(done).toBe(false)
    idle.resolve()
    const output = await task
    expect(
      output.stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    ).toEqual([
      expect.objectContaining({ type: "step_start", part: expect.objectContaining({ messageID: "msg_assistant" }) }),
      expect.objectContaining({ type: "text", part: expect.objectContaining({ text: "projected answer" }) }),
    ])
  })

  test("reports usage for a step that ends after the Session goes idle", async () => {
    const tokens = { input: 3, output: 5, reasoning: 7, cache: { read: 11, write: 13 } }
    const assistant = (messageID: string): SessionMessageInfo[] => [
      idleMessage("succeeded"),
      {
        id: "msg_assistant",
        type: "assistant",
        agent: "build",
        model: { providerID: "test", id: "test-model" },
        content: [{ type: "text", text: "done" }],
        finish: "stop",
        cost: 0.25,
        tokens,
        time: { created: 2, completed: 3 },
      },
      { id: messageID, type: "user", text: "hello", time: { created: 1 } },
    ]
    const lines = async (turn: (messageID: string) => V2Event[]) =>
      (await capture({ format: "json", turn, messages: assistant, wait: () => Promise.resolve() })).stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))

    const missed = await lines((messageID) => [prompted(messageID), stepStarted()])
    expect(missed.map((event) => event.type)).toEqual(["step_start", "text", "step_finish"])
    expect(missed[2].part).toMatchObject({ messageID: "msg_assistant", reason: "stop", cost: 0.25, tokens })

    const seen = await lines((messageID) => [
      prompted(messageID),
      stepStarted(),
      {
        id: "evt_step_ended",
        created: 2,
        type: "session.step.ended",
        durable: { aggregateID: "ses_1", seq: 2, version: 1 },
        data: { sessionID: "ses_1", assistantMessageID: "msg_assistant", finish: "stop", cost: 0.25, tokens },
      },
      settled(),
    ])
    expect(seen.filter((event) => event.type === "step_finish")).toHaveLength(1)
  })

  test("reports an observed execution failure before prompt promotion", async () => {
    const output = await capture({
      format: "json",
      turn: () => [executionFailed("instructions unavailable")],
      messages: () => [],
    })

    expect(
      output.stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    ).toEqual([
      expect.objectContaining({
        type: "error",
        error: { type: "provider.transport", message: "instructions unavailable" },
      }),
    ])
    expect(output.exitCode).toBe(1)
  })

  test("waits for a terminal failure when idle wins before projection", async () => {
    for (const promotedBeforeFailure of [true, false]) {
      const output = await capture({
        format: "json",
        turn: (messageID) => [
          ...(promotedBeforeFailure ? [prompted(messageID)] : []),
          executionFailed("selection unavailable"),
        ],
        messages: (messageID) =>
          promotedBeforeFailure ? [{ id: messageID, type: "user", text: "hello", time: { created: 1 } }] : [],
        wait: () => Promise.resolve(),
        terminalDelay: 10,
      })

      expect(output.exitCode).toBe(1)
      expect(output.stdout).toContain("selection unavailable")
    }
  })

  for (const standalone of [true, false]) {
    test(`${standalone ? "a standalone" : "an attached"} run ${standalone ? "cancels" : "leaves"} MCP input requests in its location`, async () => {
      const cancelled: { sessionID: string; formID: string }[] = []
      const output = await capture({
        format: "json",
        standalone,
        pendingForms: [form("frm_pending", "ses_1"), form("frm_pending_global", "global")],
        turn: (messageID) => [
          formCreated(form("frm_live", "global")),
          formCreated(form("frm_elsewhere", "global"), { ...location, directory: "/elsewhere" }),
          prompted(messageID),
          settled(),
        ],
        cancel: (request) => {
          cancelled.push(request)
          return Promise.resolve()
        },
      })
      const global = standalone ? ["frm_live", "frm_pending_global"] : []
      expect(cancelled.map((request) => request.formID).sort()).toEqual(["frm_pending", ...global].sort())
      expect(output.exitCode).toBe(1)
      expect(jsonLines(output.stdout).filter((event) => event.type === "error")).toHaveLength(1)
    })
  }

  // ACF CP-ocp-123 T44: a User Task's waiting form is a question form, so `opencode run` cancels it with its
  // message and the run goes on: the call returns its waited result, without the message (Core's T11).
  test("cancels a User Task's waiting form with the question message, and the run goes on", async () => {
    const userTask = {
      id: "frm_user_task",
      sessionID: "ses_1",
      title: "Pick a runtime",
      metadata: {
        kind: "question",
        user_task: "msg_user_task",
        tool: { messageID: "msg_tools", id: "call_user_task" },
      },
      fields: [...AcfUserTasks.fields({ subject: "Pick a runtime", prompt: "Pick the runtime the filing tool uses." })],
    } as FormInfo
    const sdk = await run({ turn: (id) => [prompted(id), formCreated(userTask), settled()] })
    const calls = (sdk.session.form.cancel as unknown as { mock: { calls: [Record<string, unknown>][] } }).mock.calls
    expect(calls.map(([request]) => [request.sessionID, request.formID])).toEqual([["ses_1", "frm_user_task"]])
    expect(calls[0]![0].message).toEqual(expect.any(String))
    expect((calls[0]![0].message as string).length).toBeGreaterThan(0)
    expect(process.exitCode).not.toBe(1)
  })

  // ACF: keep the diagnostic after its step start on the native path, not just the removed v1 bridge.
  test("JSON output reports step_start before a step failure, without duplicating the terminal error", async () => {
    const output = await capture({
      format: "json",
      turn: (messageID) => [
        prompted(messageID),
        stepStarted(),
        stepFailed("Provider request failed"),
        executionFailed("Provider request failed"),
      ],
    })

    expect(
      output.stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    ).toEqual([
      expect.objectContaining({ type: "step_start", part: expect.objectContaining({ type: "step-start" }) }),
      expect.objectContaining({
        type: "error",
        error: { type: "provider.transport", message: "Provider request failed" },
      }),
    ])
    expect(output.stderr).toBe("")
    expect(output.exitCode).toBe(1)
  })

  test("default output reports step_start before an unrelated execution failure", async () => {
    const output = await capture({
      turn: (messageID) => [prompted(messageID), stepStarted(), executionFailed("Execution failed")],
    })

    expect(output.stdout).toBe("")
    expect(output.stderr).toContain("> build · test-model")
    expect(output.stderr).toContain("Error: \u001b[0mExecution failed")
    expect(output.stderr.indexOf("> build · test-model")).toBeLessThan(output.stderr.indexOf("Execution failed"))
  })

  test("renders a native terminal failure snapshot when live progress was missed", async () => {
    const rendered: SessionMessageAssistantTool[] = []
    const failed: SessionMessageAssistantTool[] = []
    await capture({
      turn: (inboxID) => failedTool(inboxID).filter((event) => event.type !== "session.tool.progress"),
      renderTool: (part) => {
        rendered.push(part)
        return Promise.resolve()
      },
      renderToolError: (part) => {
        failed.push(part)
        return Promise.resolve()
      },
    })

    expect(rendered).toMatchObject([
      {
        id: "call_failed_tool",
        state: {
          status: "completed",
          metadata: { checkpoint: 1 },
          content: [{ type: "text", text: "partial output" }],
        },
      },
    ])
    expect(failed).toMatchObject([
      {
        id: "call_failed_tool",
        state: {
          status: "error",
          metadata: { checkpoint: 1 },
          content: [{ type: "text", text: "partial output" }],
          error: { message: "tool failed" },
        },
      },
    ])
  })

  // ACF (CP-ocp-053 C-13): the exit status follows the run's outcome; a failed step is a diagnostic.
  test("exits 0 when a later step recovers a failed step, reporting the step once", async () => {
    const output = await capture({
      format: "json",
      turn: (inboxID) => [prompted(inboxID), stepStarted(), stepFailed("The response was blocked"), settled()],
    })
    const errors = output.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((event) => event.type === "error")
    expect(errors).toHaveLength(1)
    expect(output.exitCode).toBe(0)
  })

  test("exits 1 when the run fails after a failed step, without a duplicate message", async () => {
    const output = await capture({
      format: "json",
      turn: (inboxID) => [
        prompted(inboxID),
        stepStarted(),
        stepFailed("The response was blocked"),
        executionFailed("The response was blocked"),
      ],
    })
    const errors = output.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((event) => event.type === "error")
    expect(errors).toHaveLength(1)
    expect(output.exitCode).toBe(1)
  })

  // ACF (CP-ocp-053 audit I3): a diagnostic is not a terminal outcome. The native CLI reports a disconnected run as a failure.
  test("prints one step failure and rejects when the stream drops before a terminal outcome", async () => {
    const stdout = spyOn(process.stdout, "write").mockImplementation(() => true)
    try {
      await expect(
        run({
          format: "json",
          turn: (inboxID) => [prompted(inboxID), stepStarted(), stepFailed("The response was blocked"), streamEnd],
          wait: () => Promise.resolve(),
        }),
      ).rejects.toThrow("Event stream disconnected during prompt execution")
      const output = stdout.mock.calls.map(([chunk]) => String(chunk)).join("")
      expect(jsonLines(output).filter((event) => event.type === "error")).toEqual([
        {
          type: "error",
          timestamp: 2,
          sessionID: "ses_1",
          error: { type: "provider.transport", message: "The response was blocked" },
        },
      ])
    } finally {
      stdout.mockRestore()
    }
  })
  // Audit I6: live JSON for a not-run call carries its full received text and diagnostic metadata, as projection does.
  test("live JSON for a not-run tool carries its received text and not-run metadata", async () => {
    const text = `{"command":"${"x".repeat(3_000)}"`
    const output = await capture({
      format: "json",
      turn: (inboxID) => [
        prompted(inboxID),
        {
          id: "evt_not_run_started",
          created: 1,
          type: "session.tool.input.started",
          durable: { aggregateID: "ses_1", seq: 1, version: 1 },
          data: { sessionID: "ses_1", assistantMessageID: "msg_not_run", id: "call_not_run", name: "shell" },
        },
        {
          id: "evt_not_run_delta",
          created: 2,
          type: "session.tool.input.delta",
          data: { sessionID: "ses_1", assistantMessageID: "msg_not_run", id: "call_not_run", delta: '{"comm' },
        } as unknown as V2Event,
        {
          id: "evt_not_run_failed",
          created: 3,
          type: "session.tool.failed",
          durable: { aggregateID: "ses_1", seq: 2, version: 2 },
          data: {
            sessionID: "ses_1",
            assistantMessageID: "msg_not_run",
            id: "call_not_run",
            error: {
              type: "tool.not-run",
              message: "Tool not run: the response that requested it was not accepted (reason: content-filter).",
            },
            metadata: { not_run: { reason: "content-filter" }, received_text: text },
            executed: false,
          },
        },
        settled(),
      ],
    })
    const tool = output.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((event) => event.type === "tool_use")
    expect(tool.part.state.metadata.rawInput).toBe(text)
    expect(tool.part.state.metadata.metadata).toEqual({ not_run: { reason: "content-filter" }, received_text: text })
  })
  // CP-ocp-053 §3.1 (G-20): a call from a rejected response was never called, so it shows the input it arrived with
  // and no run time.
  test("renders a not-run tool with its received input and no run time", async () => {
    const failed: SessionMessageAssistantTool[] = []
    await capture({
      turn: (inboxID) => [
        prompted(inboxID),
        {
          id: "evt_not_run_input",
          created: 1,
          type: "session.tool.input.started",
          durable: { aggregateID: "ses_1", seq: 1, version: 1 },
          data: { sessionID: "ses_1", assistantMessageID: "msg_not_run", id: "call_not_run", name: "shell" },
        },
        {
          id: "evt_not_run_failed",
          created: 2,
          type: "session.tool.failed",
          durable: { aggregateID: "ses_1", seq: 2, version: 2 },
          data: {
            sessionID: "ses_1",
            assistantMessageID: "msg_not_run",
            id: "call_not_run",
            error: {
              type: "tool.not-run",
              message: "Tool not run: the response that requested it was not accepted (reason: content-filter).",
            },
            metadata: { not_run: { reason: "content-filter" }, received_input: { command: "rm -rf build" } },
            executed: false,
          },
        },
        settled(),
      ],
      renderToolError: (part) => {
        failed.push(part)
        return Promise.resolve()
      },
    })

    expect(failed).toMatchObject([
      { id: "call_not_run", state: { status: "error", input: { command: "rm -rf build" } } },
    ])
    expect(failed[0]?.time.ran).toBeUndefined()
  })

  test("keeps failed tool partial output out of the JSON tool_use shape", async () => {
    const output = await capture({ format: "json", turn: failedTool })
    const events = output.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: "tool_use",
      part: {
        type: "tool",
        id: "call_failed_tool",
        tool: "shell",
        state: {
          status: "error",
          input: { command: "printf partial && false" },
          error: "tool failed",
        },
      },
    })
    expect(events[0].part.state.output).toBeUndefined()
    expect(events[0].part.state.metadata.metadata).toBeUndefined()
    expect(events[0].part.state.metadata.content).toBeUndefined()
    expect(output.stderr).toBe("")
  })

  test("waits for a background shell and streams the reply it wakes", async () => {
    const lists: ExperimentalJobListOutput[] = [[shellJob("sh_train", "python train.py")], []]
    const output = await capture({
      format: "json",
      jobs: () => lists.shift() ?? [],
      turn: (id) => [
        prompted(id),
        settled(),
        {
          id: "evt_text",
          created: 2,
          type: "session.text.ended",
          durable: { aggregateID: "ses_1", seq: 2, version: 1 },
          data: { sessionID: "ses_1", assistantMessageID: "msg_2", ordinal: 0, text: "Training finished." },
        },
        settled(),
      ],
    })
    expect(output.stdout).toContain("Training finished.")
  })

  test("waits for a background shell owned by a subagent", async () => {
    const lists: ExperimentalJobListOutput[] = [[{ ...shellJob("sh_test", "pytest"), sessionID: "ses_child" }], []]
    const sdk = await run({
      jobs: () => lists.shift() ?? [],
      turn: (id) => [
        prompted(id),
        settled(),
        {
          id: "evt_child_done",
          created: 2,
          type: "session.execution.succeeded",
          durable: { aggregateID: "ses_child", seq: 1, version: 1 },
          data: { sessionID: "ses_child" },
        },
      ],
    })
    expect(sdk.experimental.job.list).toHaveBeenCalledWith({ sessionID: "ses_1", descendants: true })
    expect(lists).toEqual([])
  })

  test("waits for a subagent's report and the parent turn it triggers before exiting", async () => {
    const lists: ExperimentalJobListOutput[] = [[subagentJob], []]
    const output = await capture({
      format: "json",
      jobs: () => lists.shift() ?? [],
      messages: (messageID) => [
        idleMessage("failed", "msg_report_idle"),
        { id: messageID, type: "user", text: "hello", time: { created: 1 } },
      ],
      turn: (id) => [
        prompted(id),
        settled(),
        {
          id: "evt_report_text",
          created: 2,
          type: "session.text.ended",
          durable: { aggregateID: "ses_1", seq: 2, version: 1 },
          data: { sessionID: "ses_1", assistantMessageID: "msg_report_answer", ordinal: 0, text: "Report handled." },
        },
        {
          id: "evt_report_failed",
          created: 3,
          type: "session.execution.failed",
          durable: { aggregateID: "ses_1", seq: 3, version: 1 },
          data: { sessionID: "ses_1", error: { type: "unknown", message: "report turn failed" } },
        },
      ],
    })
    const events = jsonLines(output.stdout)
    expect(events.find((event) => event.type === "background_wait")).toMatchObject({
      jobs: [{ id: "ses_child", kind: "subagent" }],
    })
    expect(output.stdout).toContain("Report handled.")
    // The first turn succeeded; the report-triggered turn decides the exit code.
    expect(output.exitCode).toBe(1)
    expect(events.find((event) => event.type === "error")).toMatchObject({
      error: { message: "Execution failed" },
    })
    expect(lists).toEqual([])
  })

  test("CR-01: rechecks a passive acknowledgement after the child's last terminal event", async () => {
    const seen = Promise.withResolvers<void>()
    let acknowledged = false
    let jobReads = 0
    const running = run({
      turn: (id) => [prompted(id), childEnded, settled()],
      jobs: () => {
        jobReads++
        seen.resolve()
        return acknowledged ? [] : [completedSubagentJob]
      },
      inbox: (sessionID) =>
        acknowledged && sessionID === "ses_1"
          ? [
              {
                id: "msg_passive_report",
                sessionID,
                type: "synthetic",
                delivery: "steer",
                time: { created: 3 },
                payload: {
                  text: "Helper finished while its caller was stopped.",
                  metadata: { stored_notice: { producer: "subagent", key: "msg_passive_report", kind: "event" } },
                },
              },
            ]
          : [],
    })
    await seen.promise
    // The row is still owed a disposition. Only acknowledgement, not an extra execution event, removes it.
    expect(await Promise.race([running.then(() => "exited"), Bun.sleep(20).then(() => "waiting")])).toBe("waiting")
    acknowledged = true
    const sdk = await running
    expect(jobReads).toBeGreaterThan(1)
    expect(sdk.session.inbox.list).toHaveBeenCalledWith({ sessionID: "ses_1" })
    expect(process.exitCode).toBe(0)
  }, 2_000)

  test("CR-01: does not wait for an independently active child that owes no wake", async () => {
    const sdk = await run({
      turn: (id) => [prompted(id), settled()],
      // A scheduled prompt may keep running after the CLI exits. It has a parent ID but no job or report to it.
      active: () => ({ ses_child: { type: "running" } }),
    })
    expect(sdk.session.active).toHaveBeenCalledTimes(1)
    expect(sdk.session.interrupt).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(0)
  }, 2_000)

  test("does not mistake another prompt parked at a report receiver for a job wake", async () => {
    const output = await capture({
      turn: (id) => [prompted(id), settled()],
      inbox: (sessionID) => [
        {
          id: "msg_another_prompt",
          sessionID,
          type: "user",
          delivery: "queue",
          time: { created: 2 },
          payload: { text: "A different client's queued prompt." },
        },
      ],
    })
    expect(output.exitCode).toBe(0)
  }, 2_000)

  test("CR-01: keeps an owned async helper through a pause, its terminal row, and the caller's report turn", async () => {
    const working = Promise.withResolvers<void>()
    const terminal = Promise.withResolvers<void>()
    const wakeRead = Promise.withResolvers<void>()
    let phase: "working" | "terminal" | "wake" | "done" = "working"
    let publish: ((...events: V2Event[]) => void) | undefined
    const running = capture({
      format: "json",
      turn: (id, emit) => {
        publish = emit
        return [prompted(id), childPaused, settled()]
      },
      jobs: () => {
        if (phase === "working") {
          working.resolve()
          return [subagentJob]
        }
        if (phase === "terminal") {
          terminal.resolve()
          return [completedSubagentJob]
        }
        return []
      },
      active: (): SessionActiveOutput => {
        if (phase !== "wake") return {}
        wakeRead.resolve()
        return { ses_1: { type: "running" } }
      },
      messages: (id) => [
        ...(phase === "done"
          ? [
              idleMessage("succeeded", "msg_report_idle"),
              {
                id: "msg_report_final",
                type: "assistant" as const,
                agent: "build",
                model: { providerID: "test", id: "test-model" },
                content: [{ type: "text" as const, text: "Handled the helper's real final." }],
                finish: "stop" as const,
                time: { created: 3, completed: 4 },
              },
            ]
          : []),
        idleMessage("succeeded"),
        { id, type: "user", text: "hello", time: { created: 1 } },
      ],
    })
    const stillWaiting = () => Promise.race([running.then(() => "exited"), Bun.sleep(20).then(() => "waiting")])
    await working.promise
    // The root has ended its first turn, but the async generation has not finished.
    expect(await stillWaiting()).toBe("waiting")
    phase = "terminal"
    publish!(childEnded)
    await terminal.promise
    // The final is in transit even though the child's last execution already ended.
    expect(await stillWaiting()).toBe("waiting")
    phase = "wake"
    await wakeRead.promise
    expect(await stillWaiting()).toBe("waiting")
    // Losing the live terminal does not lose the reply. A fresh projection must be read after the wake drains.
    phase = "done"
    const output = await running
    expect(output.exitCode).toBe(0)
    expect(output.stdout).toContain("Handled the helper's real final.")
  }, 3_500)

  test("CR-01: a blocking helper's pause does not settle the root or need a background Job row", async () => {
    const waitingForRoot = Promise.withResolvers<void>()
    const rootIdle = Promise.withResolvers<void>()
    let jobReads = 0
    const running = capture({
      format: "json",
      turn: (id) => [prompted(id), childPaused],
      wait: () => {
        waitingForRoot.resolve()
        return rootIdle.promise
      },
      jobs: () => {
        jobReads++
        return []
      },
      messages: (id) => [
        idleMessage("succeeded"),
        {
          id: "msg_blocking_final",
          type: "assistant",
          agent: "build",
          model: { providerID: "test", id: "test-model" },
          content: [{ type: "text", text: "Caller used the blocking helper's final." }],
          finish: "stop",
          time: { created: 3, completed: 4 },
        },
        { id, type: "user", text: "hello", time: { created: 1 } },
      ],
    })
    await waitingForRoot.promise
    expect(await Promise.race([running.then(() => "exited"), Bun.sleep(20).then(() => "waiting")])).toBe("waiting")
    expect(jobReads).toBe(0)
    // The real server only releases this wait after the blocking tool's result and the root's final.
    rootIdle.resolve()
    const output = await running
    expect(output.exitCode).toBe(0)
    expect(output.stdout).toContain("Caller used the blocking helper's final.")
    expect(output.stdout).not.toContain("background_wait")
  }, 2_000)

  test("a recovered step failure exits 0, reports its retry once, and still waits for background work", async () => {
    const lists: ExperimentalJobListOutput[] = [[shellJob("sh_train", "python train.py")], []]
    const retry = { attempt: 1, error: { type: "provider.transport", message: "Recovered transport error" } }
    const output = await capture({
      format: "json",
      jobs: () => lists.shift() ?? [],
      messages: recoveredMessages("succeeded"),
      turn: (id) => [
        prompted(id),
        stepStarted(),
        stepFailed("Recovered transport error"),
        {
          id: "evt_retry",
          created: 3,
          type: "session.retry.scheduled",
          durable: { aggregateID: "ses_1", seq: 3, version: 1 },
          data: { sessionID: "ses_1", assistantMessageID: "msg_assistant", at: 2003, ...retry },
        },
        stepStarted(),
        settled(),
        {
          id: "evt_text",
          created: 4,
          type: "session.text.ended",
          durable: { aggregateID: "ses_1", seq: 4, version: 1 },
          data: { sessionID: "ses_1", assistantMessageID: "msg_2", ordinal: 0, text: "Training finished." },
        },
        settled(),
      ],
    })
    const events = jsonLines(output.stdout)
    expect(output.exitCode).toBe(0)
    expect(events.filter((event) => event.type === "error" || event.type === "retry")).toEqual([
      { type: "retry", timestamp: 3, sessionID: "ses_1", messageID: "msg_assistant", nextRetryAt: 2003, ...retry },
    ])
    expect(
      events.filter((event) => event.part?.messageID === "msg_assistant" && event.type === "step_start"),
    ).toHaveLength(1)
    expect(events.find((event) => event.type === "background_wait")).toMatchObject({
      jobs: [{ id: "sh_train", kind: "shell" }],
    })
    expect(output.stdout).toContain("Training finished.")
    expect(lists).toEqual([])
  })

  for (const outcome of ["failed", "interrupted"] as const) {
    test(`a final ${outcome} outcome exits 1 with one error when the live event is dropped`, async () => {
      const output = await capture({
        format: "json",
        turn: (id) => [prompted(id)],
        // Without the failed step, so only the idle marker can report the outcome.
        messages: (id) => recoveredMessages(outcome)(id).filter((message) => message.id !== "msg_assistant"),
        wait: () => Promise.resolve(),
      })
      expect(output.exitCode).toBe(1)
      expect(jsonLines(output.stdout).filter((event) => event.type === "error")).toHaveLength(1)
    })
  }

  test("only the first idle marker after the prompt decides the outcome", async () => {
    const output = await capture({
      format: "json",
      turn: (id) => [prompted(id)],
      wait: () => Promise.resolve(),
      messages: (messageID) => [
        idleMessage("failed", "msg_later_idle"),
        { id: "msg_other_prompt", type: "user", text: "another client", time: { created: 6 } },
        ...recoveredMessages("succeeded")(messageID),
        idleMessage("failed", "msg_previous_idle"),
      ],
    })
    expect(output.exitCode).toBe(0)
    expect(output.stdout).not.toContain('"type":"error"')
  })

  test("a prompt left in the inbox by a failure before promotion does not hang", async () => {
    const output = await capture({
      format: "json",
      turn: () => [executionFailed("instructions unavailable")],
      messages: () => [],
      inbox: (sessionID) => (sessionID === "ses_1" ? [{ id: "msg_prompt" } as SessionInboxListOutput[number]] : []),
    })
    expect(output.exitCode).toBe(1)
    expect(jsonLines(output.stdout)).toEqual([
      expect.objectContaining({
        type: "error",
        error: expect.objectContaining({ message: "instructions unavailable" }),
      }),
    ])
  })

  test("keeps waiting when a woken reply moves from the inbox to running between reads", async () => {
    // The wake leaves the inbox as it is read, and its reply runs until the next check.
    let wake: "queued" | "running" | "done" = "queued"
    const output = await capture({
      format: "json",
      inbox: () => {
        if (wake === "queued") wake = "running"
        return []
      },
      active: (): SessionActiveOutput => {
        if (wake !== "running") return {}
        wake = "done"
        return { ses_1: { type: "running" } }
      },
      turn: (id) => [
        prompted(id),
        settled(),
        {
          id: "evt_text",
          created: 2,
          type: "session.text.ended",
          durable: { aggregateID: "ses_1", seq: 2, version: 1 },
          data: { sessionID: "ses_1", assistantMessageID: "msg_2", ordinal: 0, text: "Shell finished." },
        },
        settled(),
      ],
    })
    expect(output.stdout).toContain("Shell finished.")
  })

  test("fails the run when a background state read fails instead of treating it as done", async () => {
    await expect(
      run({
        turn: (id) => [prompted(id), settled()],
        active: () => {
          throw new Error("state unavailable")
        },
      }),
    ).rejects.toThrow("state unavailable")
  })

  for (const kind of ["event", "context", "invalid"] as const) {
    test(`a ${kind} stored-notice marker does not confuse a waiting notice with a synthetic wake`, async () => {
      let reads = 0
      const activeAt: number[] = []
      const output = await capture({
        turn: (id) => [prompted(id), settled()],
        inbox: () =>
          ++reads > 1
            ? []
            : [
                {
                  id: "msg_inbox",
                  sessionID: "ses_1",
                  type: "synthetic",
                  delivery: "steer",
                  time: { created: 1 },
                  payload: {
                    text: "Pending inbox item",
                    metadata: { stored_notice: { producer: "test", key: "run", kind } },
                  },
                },
              ],
        active: () => {
          activeAt.push(reads)
          return {}
        },
      })
      expect(output.exitCode).toBe(0)
      // A real synthetic wake (invalid marker) waits through one more handoff check; a stored notice does not.
      expect(activeAt).toEqual([kind === "invalid" ? 2 : 1])
    })
  }

  test("treats a server without the job list endpoint as having no jobs", async () => {
    const output = await capture({
      turn: (id) => [prompted(id), settled()],
      jobs: () => {
        throw new ClientError("UnsupportedContentType", { detail: "text/plain" })
      },
    })
    expect(output.exitCode).toBe(0)
    expect(output.stderr).toBe("")
  })

  test("does not wait on a job started before this prompt", async () => {
    // A dev server left running by an earlier turn, as with --continue.
    const output = await capture({
      turn: (id) => [prompted(id), settled()],
      jobs: () => [{ ...shellJob("sh_dev", "bun dev"), time: { started: 0 } }],
    })
    expect(output.exitCode).toBe(0)
    expect(output.stderr).not.toContain("waiting for")
  })

  test("cancelling while waiting on background work stops the Session and this prompt's jobs", async () => {
    const controller = new AbortController()
    const old = { ...shellJob("sh_dev", "bun dev"), time: { started: 0 } }
    const all = [old, shellJob("sh_train", "python train.py"), subagentJob]
    // After the cancel reads and stops this prompt's jobs, only the older dev server is left.
    let reads = 0
    const running = run({
      signal: controller.signal,
      turn: (id) => [prompted(id), settled()],
      jobs: () => (controller.signal.aborted && reads++ > 0 ? [old] : all),
    })
    expect(await Promise.race([running.then(() => "exited"), Bun.sleep(20).then(() => "waiting")])).toBe("waiting")
    controller.abort()
    const sdk = await running
    expect(sdk.session.interrupt).toHaveBeenCalledWith({ sessionID: "ses_1" })
    expect(sdk.session.interrupt).toHaveBeenCalledWith({ sessionID: "ses_child" })
    expect(sdk.shell.remove).toHaveBeenCalledWith({ id: "sh_train", location: { directory: "/work tree" } })
    expect(sdk.shell.remove).not.toHaveBeenCalledWith(expect.objectContaining({ id: "sh_dev" }))
  })

  test("cancelling mid-turn interrupts the Session and ignores the transport errors that follow", async () => {
    const controller = new AbortController()
    const closed = Promise.withResolvers<void>()
    const output = capture({
      signal: controller.signal,
      turn: (id) => [prompted(id)],
      // The private server shuts down while the idle wait is open.
      wait: () => closed.promise,
    })
    await Bun.sleep(10)
    controller.abort()
    closed.reject(new ClientError("Transport", { detail: "ECONNRESET" }))
    expect(await output).toMatchObject({ stdout: "", stderr: "", exitCode: 0 })
  })
})
