// CP-ocp-073 C5 author-only tests-to-run. No listener, filesystem, environment mutation or process spawn.
// Source shapes: fefcc138c1 schema/session-message.ts:128–175,206–298;
// server/handlers/message.ts:35–61; core/tool/plugin/subagent.ts:174–205,253–277,322.
import { describe, expect, test } from "bun:test"
import { type Message, type Session, type Tool, NativeClient, message } from "./v2/wire.ts"
import { boundedScope, inspectSession, rawRead, renderInspection, renderNativeProgress } from "./v2/diagnostics.ts"
import { CHILD, PROJECT, ROOT, assistant, callback, idle, inboxItem, memoryTransport, pendingCallback,
  sessionInfo, synthetic, tool, user } from "./v2/test/fixtures.ts"

const input = { sessionID: ROOT, directory: PROJECT }
const running = (part = tool({ status: "running" })) => assistant("msg_launch", { finish: null, completed: null, content: [part] })
const launched = (part = tool()) => assistant("msg_launch", { finish: "tool-calls", content: [part] })
const child = (options: Parameters<typeof sessionInfo>[1] = {}) => sessionInfo(CHILD, { parentID: ROOT, callMessage: "msg_launch", ...options })
const inspect = (memory: ReturnType<typeof memoryTransport>, scanLimit = 50) => inspectSession(memory.transport, { ...input, scanLimit })

describe("semantic-message budget and separately disclosed coverage evidence", () => {
  test("rejects noninteger/out-of-range limits before any transport operation", async () => {
    const memory = memoryTransport([user()])
    for (const limit of [0, -1, 201, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(inspect(memory, limit)).rejects.toThrow("1..200")
      await expect(boundedScope(memory.transport, ROOT, limit)).rejects.toThrow("1..200")
    }
    expect(memory.calls).toEqual([])
  })
  test("1 and 200 are hard semantic caps, with exactly one 1-row nonsemantic probe", async () => {
    for (const limit of [1, 200]) {
      const rows = [user(), ...Array.from({ length: 201 }, (_, index) => synthetic(`msg_row_${index}`, undefined, 100))]
      const memory = memoryTransport(rows)
      const scope = await boundedScope(memory.transport, ROOT, limit)
      expect(scope.scan).toMatchObject({ scanLimit: limit, messagesExamined: limit, coverageProbeCount: 1,
        anchorChecks: 1, coverage: "truncated", scanTruncated: true })
      expect(scope.messages).toHaveLength(limit)
      expect(scope.messages.map((row) => row.id)).toEqual(rows.slice(-limit).map((row) => row.id))
      const pages = memory.calls.filter((call) => call.operation === "messages")
      expect(pages).toHaveLength(2)
      expect(pages[0]!.query).toEqual({ limit, order: "desc" })
      expect(pages[1]!.query).toMatchObject({ limit: 1, cursor: expect.any(String) })
      expect(pages[1]!.query).not.toHaveProperty("order")
      expect(memory.calls.filter((call) => call.operation === "exact").map((call) => call.id)).toEqual([rows.at(-limit)!.id])
    }
  })
  test("native cursors on a short/full page are not evidence that older rows exist", async () => {
    const memory = memoryTransport([user(), assistant("msg_answer"), idle()])
    const scope = await boundedScope(memory.transport, ROOT)
    expect(scope.scan).toMatchObject({ messagesExamined: 3, coverageProbeCount: 1, coverage: "complete", scanTruncated: false,
      oldestBoundary: { messageID: "msg_U1", created: 100 } })
    expect(scope.messages.map((row) => row.id)).toEqual(["msg_U1", "msg_answer", "msg_idle"])
  })
  test("an empty initial page needs no fabricated anchor or extra page", async () => {
    const memory = memoryTransport([])
    const result = await inspect(memory)
    expect(result.scan).toMatchObject({ messagesExamined: 0, coverageProbeCount: 0, anchorChecks: 0,
      coverage: "complete", oldestBoundary: null })
    expect(result.classification.type).toBe("UNKNOWN")
    expect(memory.calls.filter((call) => call.operation === "messages")).toHaveLength(1)
  })
  test("the coverage probe's native row is counted, but no property is inspected or returned", async () => {
    const anchor = user()
    const hidden = new Proxy(synthetic("msg_hidden", { source: "subagent", childID: CHILD, state: "completed" }), {
      get() { throw new Error("coverage row was semantically examined") },
    })
    const memory = memoryTransport([anchor])
    const messages = memory.transport.messages
    memory.transport.messages = async (sessionID, query = {}) => query.cursor
      ? { data: [hidden], cursor: {} } : messages(sessionID, query)
    const result = await inspect(memory, 1)
    expect(result.scan.coverage).toBe("truncated")
    expect(result.scan.coverageProbeCount).toBe(1)
    expect(result.scan.probeErrors).toEqual([])
    expect(result.tools).toEqual([])
    expect(JSON.stringify(result)).not.toContain("msg_hidden")
  })
  test("vanished and changed anchors make coverage UNKNOWN, never empty-page completeness", async () => {
    for (const kind of ["missing", "changed"]) {
      const memory = memoryTransport([user(), assistant("msg_answer"), idle()])
      if (kind === "missing") memory.state.missing.add("msg_U1")
      if (kind === "changed") memory.state.changeAnchor = "msg_U1"
      const result = await inspect(memory)
      expect(result.scan.coverage).toBe("unknown")
      expect(result.scan).toMatchObject({ scanTruncated: null, coverageProbeCount: 1, anchorChecks: 1 })
      expect(result.scan.probeErrors).toContainEqual(expect.objectContaining({ probe: "coverage-anchor" }))
      expect(result.classification.type).toBe("UNKNOWN")
      expect(result.terminalEvidence.proof).toBeUndefined()
    }
  })
  test("probe and semantic-read errors have separate counters, safe error provenance and no retry scan", async () => {
    for (const failInitial of [false, true]) {
      const memory = memoryTransport([user(), assistant("msg_answer"), idle()])
      const messages = memory.transport.messages
      const queries: unknown[] = []
      memory.transport.messages = async (sessionID, query = {}) => {
        queries.push(query)
        if (failInitial || query.cursor) throw new Error("sensitive prompt must not appear in inspect")
        return messages(sessionID, query)
      }
      const result = await inspect(memory)
      expect(result.scan).toMatchObject({ messagesExamined: failInitial ? 0 : 3,
        coverageProbeCount: failInitial ? 0 : 1, coverage: "unknown", scanTruncated: null })
      expect(result.scan.probeErrors[0]!.probe).toBe(failInitial ? "semantic-messages" : "coverage-probe")
      expect(queries).toHaveLength(failInitial ? 1 : 2)
      expect(JSON.stringify(result)).not.toContain("sensitive prompt")
      expect(result.classification.type).toBe("UNKNOWN")
    }
  })
  test("a missing root cannot be repaired by hidden prefix paging or by the probe row", async () => {
    const memory = memoryTransport([user(), assistant("msg_answer"), idle()])
    const result = await inspect(memory, 2)
    expect(result.scan).toMatchObject({ messagesExamined: 2, coverage: "truncated" })
    expect(result.classification.type).toBe("UNKNOWN")
    expect(result.classification.basis).toContain("effective user is outside the bounded scan")
    expect(result.terminalEvidence.proof).toBeUndefined()
    expect(memory.calls.filter((call) => call.operation === "messages")).toHaveLength(2)
  })
  test("unrelated older history does not block a complete bounded own interval", async () => {
    const memory = memoryTransport([synthetic("msg_old"), user(), assistant("msg_answer"), idle()])
    const result = await inspect(memory, 3)
    expect(result.scan.coverage).toBe("truncated")
    expect(result.classification.type).toBe("COMPLETED")
    expect(result.terminalEvidence.proof?.ownReturnID).toBe("msg_answer")
    expect(result.terminalEvidence.proof?.messageIDs).not.toContain("msg_old")
  })
  test("an inherited join needing an older launch stays UNKNOWN inside the same cap", async () => {
    const rows = [user("msg_prior"), launched(), user(), assistant("msg_join", { finish: "tool-calls",
      content: [tool({ id: "call_join", receipt: "joined-async", input: { sessionID: CHILD } })] }), assistant("msg_answer"), idle()]
    const memory = memoryTransport(rows, { children: [child()] })
    const result = await inspect(memory, 4)
    expect(result.scan.messagesExamined).toBe(4)
    expect(result.scan.coverage).toBe("truncated")
    expect(result.classification.type).toBe("UNKNOWN")
    expect(result.terminalEvidence.proof).toBeUndefined()
    expect(memory.calls.filter((call) => call.operation === "messages")).toHaveLength(2)
  })
})

describe("quiet-session classification requires exact unresolved fact + actual child relationship + current child activity", () => {
  test("durable creating-call metadata proves linkage when running progress metadata was not persisted", async () => {
    const memory = memoryTransport([user(), running()], { children: [child()], active: { [CHILD]: { type: "running" } } })
    const result = await inspect(memory)
    expect(result.classification.type).toBe("WAITING_ON_DELEGATION")
    expect(result.tools[0]).toMatchObject({ messageID: "msg_launch", callID: "call_launch", status: "running", unfinished: true,
      link: { childID: CHILD, parentID: ROOT, source: "creating-call", activity: "running", invocationLiveness: "verified-by-linked-child" } })
    expect(result.auxiliary.creatingCallCensus).toMatchObject({ limit: 4096, rows: 1, complete: true })
    expect(memory.calls.filter((call) => call.operation === "children").map((call) => call.query))
      .toEqual([{ parentID: ROOT, limit: 4096, order: "desc" }])
    expect(renderInspection(result)).toContain("classification: WAITING_ON_DELEGATION")
  })
  test("live parent with missing/wrong creating-call linkage is WORKING, not waiting", async () => {
    for (const children of [[], [child({ callID: "call_other" })], [child({ callMessage: "msg_other" })]]) {
      const memory = memoryTransport([user(), running()], { children, active: { [ROOT]: { type: "running" }, [CHILD]: { type: "running" } } })
      const result = await inspect(memory)
      expect(result.classification.type).toBe("WORKING")
      expect(result.tools[0]!.link?.invocationLiveness).toBe("unverified")
      expect(renderInspection(result)).toContain("invocation liveness unverified")
    }
  })
  test("exact linked but inactive child and absent parent status mean UNKNOWN, not stall/idle", async () => {
    const memory = memoryTransport([user(), running()], { children: [child()] })
    const result = await inspect(memory)
    expect(result.classification.type).toBe("UNKNOWN")
    expect(result.tools[0]!.link).toMatchObject({ source: "creating-call", activity: "not-in-current-map", invocationLiveness: "unverified" })
    expect(result.sessionStatus).toEqual({ type: "not-in-current-map", source: "/api/session/active", durable: false })
  })
  test("explicit resumed child is valid only with the actual parent relationship", async () => {
    for (const parentID of [ROOT, "ses_wrong_parent"]) {
      const part = tool({ status: "running", input: { sessionID: CHILD, prompt: "fixture resume" } })
      const memory = memoryTransport([user(), running(part)], { children: [child({ parentID, callMessage: "msg_original" })],
        active: { [CHILD]: { type: "running" } } })
      const result = await inspect(memory)
      expect(result.classification.type).toBe(parentID === ROOT ? "WAITING_ON_DELEGATION" : "UNKNOWN")
      expect(result.tools[0]!.link?.source).toBe(parentID === ROOT ? "explicit-resume" : "unverified")
      expect(result.auxiliary.creatingCallCensus).toBeUndefined()
    }
  })
  test("a receipt/metadata child hint with a wrong creating call is not exact correlation", async () => {
    const part = tool({ status: "running" })
    part.state.metadata = { sessionID: CHILD, status: "running" }
    const memory = memoryTransport([user(), running(part)], { children: [child({ callID: "call_not_this_one" })], active: { [CHILD]: { type: "running" } } })
    const result = await inspect(memory)
    expect(result.classification.type).toBe("UNKNOWN")
    expect(result.tools[0]!.link?.source).toBe("unverified")
  })
  test("conflicting metadata and explicit-resume identities never choose the live-looking child", async () => {
    const part = tool({ status: "running", input: { sessionID: "ses_other", description: CHILD } })
    part.state.metadata = { sessionID: CHILD }
    const memory = memoryTransport([user(), running(part)], { children: [child()], active: { [CHILD]: { type: "running" } } })
    const result = await inspect(memory)
    expect(result.classification.type).toBe("UNKNOWN")
    expect(result.tools[0]!.link).toMatchObject({ source: "unverified", invocationLiveness: "unverified" })
    expect(result.auxiliary.childSessionIDsRead).toEqual([])
  })
  test("completed async tool receipt remains owed; exact callback clears it even if that child is active again", async () => {
    const memory = memoryTransport([user(), launched(), assistant("msg_yield"), idle("msg_early_idle")],
      { children: [child()], active: { [CHILD]: { type: "running" } } })
    const waiting = await inspect(memory)
    expect(waiting.classification.type).toBe("WAITING_ON_DELEGATION")
    expect(waiting.tools[0]).toMatchObject({ status: "completed", unfinished: false,
      link: { receipt: "started", notificationID: "msg_notice", invocationLiveness: "verified-by-linked-child" } })
    memory.state.rows.push(callback(), assistant("msg_answer"), idle("msg_final_idle"))
    const completed = await inspect(memory)
    expect(completed.classification.type).toBe("COMPLETED")
    expect(completed.terminalEvidence.proof?.callbackIDs).toEqual(["msg_notice"])
    expect(completed.tools[0]!.link?.invocationLiveness).toBe("unverified")
  })
  test("an early reply is not the terminal callback for the exact outstanding receipt", async () => {
    const memory = memoryTransport([user(), launched(), callback("msg_notice", { early: "msg_earlier_answer" }), assistant("msg_yield"), idle()],
      { children: [child()], active: { [CHILD]: { type: "running" } } })
    expect((await inspect(memory)).classification.type).toBe("WAITING_ON_DELEGATION")
  })
  test("a capped child census is disclosed, never silently paged or treated as unique absence/link proof", async () => {
    const children = [child(), ...Array.from({ length: 4095 }, (_, index) => sessionInfo(`ses_other_${index}`, {
      parentID: ROOT, callMessage: `msg_other_${index}`, callID: "call_other" }))]
    const memory = memoryTransport([user(), running()], { children, active: { [CHILD]: { type: "running" } } })
    const result = await inspect(memory)
    expect(result.classification.type).toBe("UNKNOWN")
    expect(result.auxiliary.creatingCallCensus).toMatchObject({ limit: 4096, rows: 4096, complete: false })
    expect(memory.calls.filter((call) => call.operation === "children")).toHaveLength(1)
  })
  test("unavailable child evidence is attached to the exact auxiliary probe, not fabricated waiting", async () => {
    const memory = memoryTransport([user(), running(tool({ status: "running", input: { sessionID: CHILD } }))],
      { active: { [CHILD]: { type: "running" } } })
    const result = await inspect(memory)
    expect(result.classification.type).toBe("UNKNOWN")
    expect(result.auxiliary.probeErrors).toContainEqual(expect.objectContaining({ probe: `child-session:${CHILD}` }))
  })
})

describe("activity, retries and ordered terminal proof stay separate", () => {
  test("a completed assistant step or completed foreground tool alone is not session completion", async () => {
    for (const row of [assistant("msg_answer"), launched(tool({ nested: "completed", receipt: null, notification: null }))]) {
      const memory = memoryTransport([user(), row])
      const result = await inspect(memory)
      expect(result.classification.type).toBe("UNKNOWN")
      expect(result.terminalEvidence.proof).toBeUndefined()
    }
  })
  test("parent execution wins over old error/idle evidence without making the error a frozen failure", async () => {
    const error = assistant("msg_error", { finish: "error", error: { type: "network", message: "fixture transient" } })
    const memory = memoryTransport([user(), error, idle("msg_failed", "failed")], { active: { [ROOT]: { type: "running" } } })
    const result = await inspect(memory)
    expect(result.classification.type).toBe("WORKING")
    expect(result.terminalEvidence.proof).toBeUndefined()
    expect(result.messageErrors).toContainEqual({ messageID: "msg_error", source: "assistant.error", details: "withheld" })
  })
  test("old ordered closure cannot establish current completion/failure with unavailable active/inbox evidence", async () => {
    for (const outcome of ["succeeded", "failed", "interrupted"] as const) {
      const rows = [user(), outcome === "succeeded" ? assistant("msg_old_answer") :
        assistant("msg_old_error", { finish: "error", error: { type: "network", message: "fixture old failure" } }), idle("msg_old_end", outcome)]
      expect((await inspect(memoryTransport(rows))).classification.type).toBe(outcome === "succeeded" ? "COMPLETED" : "STALLED-FAILED")
      for (const missing of [["active"], ["inbox"], ["active", "inbox"]]) {
        const memory = memoryTransport(rows)
        if (missing.includes("active")) memory.transport.active = async () => { throw new Error("fixture active unavailable") }
        if (missing.includes("inbox")) memory.transport.pending = async () => { throw new Error("fixture inbox unavailable") }
        const result = await inspect(memory)
        expect(result.classification).toEqual({ type: "UNKNOWN", basis: ["current activity/inbox evidence unavailable"] })
        expect(result.scan.coverage).toBe("complete")
        expect(result.terminalEvidence).toMatchObject({ state: "unverified" })
        expect(result.terminalEvidence.outcome).toBeUndefined()
        expect(result.terminalEvidence.proof).toBeUndefined()
        expect(result.auxiliary.probeErrors.map((item) => item.probe)).toEqual(missing)
      }
    }
  })
  test("positive parent execution and exact linked child activity remain qualified facts despite unavailable inbox", async () => {
    for (const delegated of [false, true]) {
      const memory = memoryTransport([user(), running()], { children: delegated ? [child()] : [],
        active: { [delegated ? CHILD : ROOT]: { type: "running" } } })
      memory.transport.pending = async () => { throw new Error("fixture inbox unavailable") }
      const result = await inspect(memory)
      expect(result.classification.type).toBe(delegated ? "WAITING_ON_DELEGATION" : "WORKING")
      expect(result.auxiliary.probeErrors.map((item) => item.probe)).toEqual(["inbox"])
      expect(result.terminalEvidence.proof).toBeUndefined()
      if (delegated) expect(result.tools[0]!.link?.invocationLiveness).toBe("verified-by-linked-child")
    }
  })
  test("assistant and compaction retry detail comes from their native row, not a nonexistent retry active status", async () => {
    const retry = { attempt: 2, at: 1_700_000_001_000, error: { type: "network", message: "fixture backoff" } }
    const compaction = message({ type: "compaction", id: "msg_compact", status: "running", reason: "manual", summary: "", retry, time: { created: 250 } })
    for (const row of [assistant("msg_retry", { finish: null, completed: null, retry }), compaction]) {
      const statuses: Array<Record<string, { type: "running" }>> = [{}, { [ROOT]: { type: "running" } }]
      for (const active of statuses) {
        const memory = memoryTransport([user(), row], { active })
        const result = await inspect(memory)
        expect(result.classification.type).toBe(ROOT in active ? "WORKING" : "UNKNOWN")
        expect(result.retries).toEqual([{ messageID: row.id, source: `${row.type}.retry`, attempt: 2, at: retry.at, error: true }])
        expect(result.sessionStatus.type).not.toBe("retry")
      }
    }
  })
  test("a same-ID retry is re-read on the next inspection; only final ordered closure becomes COMPLETED", async () => {
    const memory = memoryTransport([user(), assistant("msg_step", { finish: "error", error: { type: "network", message: "outage" } })])
    expect((await inspect(memory)).classification.type).toBe("UNKNOWN")
    memory.state.rows[1] = assistant("msg_step", { finish: null, completed: null,
      retry: { attempt: 2, at: 600, error: { type: "network", message: "outage" } } })
    memory.state.active = { [ROOT]: { type: "running" } }
    expect((await inspect(memory)).classification.type).toBe("WORKING")
    memory.state.rows[1] = assistant("msg_step")
    memory.state.rows.push(idle())
    memory.state.active = {}
    const result = await inspect(memory)
    expect(result.classification.type).toBe("COMPLETED")
    expect(result.terminalEvidence.proof?.ownReturnID).toBe("msg_step")
  })
  test("one tool error is a layer fact: active parent works, normal integrated closure completes", async () => {
    const failed: Tool = { ...tool({ status: "error", error: { type: "tool.execution", message: "fixture command failed" } }), name: "bash" }
    const memory = memoryTransport([user(), running(failed)], { active: { [ROOT]: { type: "running" } } })
    const working = await inspect(memory)
    expect(working.classification.type).toBe("WORKING")
    expect(working.tools[0]!.error).toBe(true)
    memory.state.rows[1] = assistant("msg_answer", { content: [failed, { type: "text", text: "Handled tool failure" }] })
    memory.state.rows.push(idle())
    memory.state.active = {}
    const completed = await inspect(memory)
    expect(completed.classification.type).toBe("COMPLETED")
    expect(completed.tools[0]!.error).toBe(true)
  })
  test("STALLED-FAILED needs positive native terminal failure/interruption, not elapsed time or status absence", async () => {
    for (const outcome of ["failed", "interrupted"] as const) {
      const memory = memoryTransport([user(), assistant("msg_error", { finish: "error", error: { type: "network", message: "failure detail withheld" } }), idle("msg_end", outcome)])
      const result = await inspect(memory)
      expect(result.classification.type).toBe("STALLED-FAILED")
      expect(result.terminalEvidence.outcome).toBe(outcome)
      expect(result.terminalEvidence.proof?.closureID).toBe("msg_end")
    }
    expect((await inspect(memoryTransport([user("msg_ancient", 0)]))).classification.type).toBe("UNKNOWN")
  })
  test("later retry/current execution cannot be declared failed using an older closing boundary", async () => {
    const error = assistant("msg_retry", { finish: "error", error: { type: "network", message: "outage" },
      retry: { attempt: 2, at: 500, error: { type: "network", message: "backoff" } } })
    const result = await inspect(memoryTransport([user(), error, idle("msg_end", "failed")]))
    expect(result.classification.type).toBe("UNKNOWN")
    expect(result.classification.basis).toContain("retry is not terminal failure")
    expect(result.terminalEvidence.proof).toBeUndefined()
  })
  test("later synthetic/assistant work cannot borrow an older completed interval", async () => {
    const memory = memoryTransport([user(), assistant("msg_old_answer"), idle("msg_old_idle"),
      synthetic("msg_restart", { notice: "restart" }), assistant("msg_open", { finish: null, completed: null })])
    const result = await inspect(memory)
    expect(result.classification.type).toBe("UNKNOWN")
    expect(result.classification.basis).toContain("execution evidence follows an older close")
  })
  test("admitted but not promoted input cannot borrow the previous stored turn's return", async () => {
    const memory = memoryTransport([user(), assistant("msg_old_answer"), idle()],
      { inbox: [inboxItem("msg_not_yet_promoted")] })
    const result = await inspect(memory)
    expect(result.classification.type).toBe("UNKNOWN")
    expect(result.classification.basis).toContain("pending runnable input has no ordered closing proof")
    expect(result.auxiliary).toMatchObject({ inboxRows: 1, runnableInputObserved: true })
    expect(result.terminalEvidence.proof).toBeUndefined()
  })
  test("a valid passive notice after closure does not invent execution; a malformed marker cannot hide a wake", async () => {
    for (const valid of [true, false]) {
      const memory = memoryTransport([user(), assistant("msg_answer"), idle(), synthetic("msg_note", {
        stored_notice: valid ? { producer: "fixture", key: "notice", kind: "event" } : {},
      })])
      expect((await inspect(memory)).classification.type).toBe(valid ? "COMPLETED" : "UNKNOWN")
    }
  })
  test("passive pending exact callback can prove terminal-without-integrated-answer, not a successful answer", async () => {
    const memory = memoryTransport([user(), launched(), assistant("msg_yield"), idle()],
      { children: [child()], inbox: [pendingCallback()] })
    const result = await inspect(memory)
    expect(result.classification.type).toBe("COMPLETED")
    expect(result.terminalEvidence.outcome).toBe("no-integrated-reply")
    expect(result.terminalEvidence.proof).toMatchObject({ passive: true, pendingCallbackIDs: ["msg_notice"] })
    expect(result.terminalEvidence.proof?.ownReturnID).toBeUndefined()
    expect(renderInspection(result)).toContain("outcome=no-integrated-reply")
    expect(renderInspection(result)).toContain("own-return=none proved")
  })
  test("unavailable auxiliary evidence is not negative evidence or concealed as a message-scan failure", async () => {
    const memory = memoryTransport([user(), running()])
    memory.transport.active = async () => { throw new Error("fixture active failure") }
    memory.transport.pending = async () => { throw new Error("fixture inbox failure") }
    const result = await inspect(memory)
    expect(result.classification.type).toBe("UNKNOWN")
    expect(result.scan.coverage).toBe("complete")
    expect(result.scan.probeErrors).toEqual([])
    expect(result.sessionStatus.type).toBe("unavailable")
    expect(result.auxiliary).toMatchObject({ active: "unavailable", inbox: "unavailable" })
    expect(result.auxiliary.probeErrors.map((item) => item.probe)).toEqual(["active", "inbox"])
  })
})

describe("native raw HTTP/renderer integration and diagnostic redaction", () => {
  test("injected raw native wrappers are GET-only, location-scoped and bounded; no service/health probe", async () => {
    const rows = [user(), assistant("msg_answer"), idle()]
    const requests: Array<{ path: string; query: URLSearchParams; method?: string }> = []
    const client = new NativeClient("http://127.0.0.1:28920", "fixture-only-password", PROJECT, async (url, init) => {
      const parsed = new URL(url)
      requests.push({ path: parsed.pathname, query: parsed.searchParams, method: init.method })
      expect(new Headers(init.headers).get("x-opencode-directory")).toBe(encodeURIComponent(PROJECT))
      const data = parsed.pathname === `/api/session/${ROOT}` ? { data: sessionInfo() } :
        parsed.pathname === "/api/session/active" ? { data: {} } :
        parsed.pathname.endsWith("/inbox") ? { data: [] } :
        parsed.pathname.endsWith("/message/msg_U1") ? { data: rows[0] } :
        parsed.pathname.endsWith("/message") ? parsed.searchParams.has("cursor") ? { data: [], cursor: {} } :
          { data: [...rows].reverse(), cursor: { previous: "opaque-previous", next: "opaque-next" } } : undefined
      if (!data) throw new Error(`unexpected fixture route ${parsed.pathname}`)
      return Response.json(data)
    })
    const result = await inspectSession(client, input)
    expect(result.classification.type).toBe("COMPLETED")
    expect(requests.every((request) => request.method === "GET")).toBe(true)
    expect(requests.some((request) => request.path === "/api/info")).toBe(false)
    const pages = requests.filter((request) => request.path.endsWith("/message"))
    expect(pages.map((request) => Object.fromEntries(request.query))).toEqual([{ order: "desc", limit: "50" }, { cursor: "opaque-next", limit: "1" }])
    expect(result.auxiliary.creatingCallCensus).toBeUndefined()
  })
  test("wrong directory is a hard gate before scanning/activity inference; session errors are not echoed", async () => {
    const memory = memoryTransport([user()])
    await expect(inspectSession(memory.transport, { ...input, directory: `${PROJECT}\\wrong` })).rejects.toThrow("directory mismatch")
    expect(memory.calls.map((call) => call.operation)).toEqual(["session"])
    memory.transport.getSession = async () => { throw new Error("sensitive prompt must not appear in inspect") }
    await expect(inspect(memory)).rejects.toThrow("inspect session unavailable; no activity inference made")
  })
  test("diagnostic JSON/human output omit all prompt/result/reasoning/error/arbitrary-field content", async () => {
    const secret = "sensitive prompt must not appear in inspect"
    const failed: Tool = { ...tool({ status: "error", input: { description: secret, prompt: secret },
      error: { type: "tool.execution", message: secret } }), name: "bash" }
    failed.state.metadata = { arbitrary: secret, environment: secret }
    failed.state.content = [{ type: "text", text: secret }]
    const prompt: Message = { ...user(), type: "user", text: secret }
    const retry = { attempt: 2, at: 600, error: { type: "network", message: secret } }
    const row = assistant("msg_private", { finish: "error", error: { type: "network", message: secret }, retry,
      content: [{ type: "text", text: secret }, { type: "reasoning", text: secret }, failed] })
    const memory = memoryTransport([prompt, row, idle("msg_end", "failed")], { inbox: [inboxItem("msg_queued", { text: secret })] })
    const get = memory.transport.getSession
    memory.transport.getSession = async (id): Promise<Session> => ({ ...await get(id), title: secret, arbitrary: { password: secret } })
    const result = await inspect(memory)
    expect(JSON.stringify(result)).not.toContain(secret)
    expect(renderInspection(result)).not.toContain(secret)
    expect(result.messageErrors).toHaveLength(1)
    expect(result.tools[0]!.error).toBe(true)
    expect(result.retries[0]!.error).toBe(true)
    expect(result.classification.type).toBe("UNKNOWN")
  })
  test("raw human progress preserves native tool state/call/times and declared receipt without inventing liveness", () => {
    const part = tool({ status: "running", input: { sessionID: CHILD } })
    part.time = { created: 10, ran: 20 }
    part.state.metadata = { sessionID: CHILD, notificationID: "msg_exact_receipt", receipt: "started" }
    const rendered = renderNativeProgress([user(), running(part)])
    expect(rendered).toContain("RAW NATIVE PROGRESS")
    expect(rendered).toContain("not a stall determination")
    expect(rendered).toContain("tool: subagent status=running call=call_launch created=10 ran=20 completed=unavailable")
    expect(rendered).toContain(`child=${CHILD} parent=unverified receipt=started notification=msg_exact_receipt correlation=unverified`)
    expect(rendered).toContain("(running; no result yet)")
    expect(renderNativeProgress([running(tool({ status: "streaming" }))])).toContain("(streaming; no result yet)")
    expect(renderNativeProgress([launched()])).toContain("source-shaped receipt")
  })
})

describe("C5 raw read parity: --since/--last/--cursor/--text-only/--wait on native pages", () => {
  const rows = (count: number) => [user(), ...Array.from({ length: count - 1 }, (_, index) => synthetic(`msg_row_${index}`))]
  test("--since is a zero-based native row index across asc cursor pages, bounded to 200 rows with nextSince", async () => {
    const memory = memoryTransport(rows(450))
    const view = await rawRead(memory.transport, ROOT, { since: 199 })
    expect(view.rows.map((row) => row.id)).toEqual(rows(450).slice(199, 399).map((row) => row.id))
    expect(view.nextSince).toBe(399)
    const pages = memory.calls.filter((call) => call.operation === "messages").map((call) => call.query)
    expect(pages[0]).toEqual({ order: "asc", limit: 200 })
    expect(pages.slice(1).every((query) => !Object.hasOwn(query as object, "order"))).toBe(true)
    const tail = await rawRead(memoryTransport(rows(450)).transport, ROOT, { since: 440 })
    expect(tail.rows).toHaveLength(10); expect(tail.nextSince).toBe(450)
    expect((await rawRead(memoryTransport(rows(5)).transport, ROOT, { since: 9 })).rows).toEqual([])
    for (const since of [-1, 1.5, Number.NaN]) await expect(rawRead(memory.transport, ROOT, { since })).rejects.toThrow("nonnegative")
    await expect(rawRead(memory.transport, ROOT, { since: 0, cursor: "opaque" })).rejects.toThrow("separate paging")
  })
  test("--last returns the newest rows in STORED order; an explicit cursor page is returned as the cursor orders it", async () => {
    const memory = memoryTransport(rows(30))
    const view = await rawRead(memory.transport, ROOT, { last: 5 })
    expect(view.rows.map((row) => row.id)).toEqual(rows(30).slice(-5).map((row) => row.id))
    expect(view.order).toBe("stored")
    const paged = await rawRead(memory.transport, ROOT, { last: 5, cursor: view.cursor!.previous })
    expect(paged.order).toContain("native cursor")
  })
  test("--wait returns at once on a native idle close; otherwise waits with the bounded hint, never a stall verdict", async () => {
    const done = memoryTransport([user(), assistant("msg_A1"), idle()])
    expect((await rawRead(done.transport, ROOT, { waitMs: 60_000, sleep: async () => { throw new Error("no wait expected") } })).timedOut).toBe(false)
    expect(done.calls.some((call) => call.operation === "wait")).toBe(false)
    const clock = { now: 0 }
    const busy = memoryTransport([user(), assistant("msg_open", { finish: null, completed: null })])
    const view = await rawRead(busy.transport, ROOT, { waitMs: 5_000, clock: () => clock.now, sleep: async (ms) => { clock.now += ms } })
    expect(view.timedOut).toBe(true)
    expect(busy.calls.filter((call) => call.operation === "wait").length).toBeLessThanOrEqual(3)
    expect(view.rows.map((row) => row.id)).toEqual(["msg_U1", "msg_open"]) // Still shows what exists.
    const queued = memoryTransport([user(), assistant("msg_A1"), idle()], { inbox: [inboxItem("msg_U2")] })
    const later = { now: 0 }
    expect((await rawRead(queued.transport, ROOT, { waitMs: 3_000, clock: () => later.now, sleep: async (ms) => { later.now += ms } })).timedOut)
      .toBe(true) // An admitted, unpromoted input behind the old idle is not a completed new turn.
  })
  test("--text-only keeps text, drops tools/reasoning; the full view keeps them", () => {
    const row = assistant("msg_mixed", { content: [{ type: "reasoning", text: "PRIVATE_REASONING" }, { type: "text", text: "VISIBLE_TEXT" }, tool()] })
    const text = renderNativeProgress([user(), row], true)
    expect(text).toContain("VISIBLE_TEXT"); expect(text).toContain("msg_U1")
    expect(text).not.toContain("PRIVATE_REASONING"); expect(text).not.toContain("tool: subagent")
    expect(renderNativeProgress([row])).toContain("tool: subagent")
  })
})
