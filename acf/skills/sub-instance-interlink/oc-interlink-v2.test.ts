// CP-ocp-073 C1+C2 authoring checkpoint. These are tests-to-run, NOT recorded outcomes.
// No listener/OpenCode service/model/watch is launched: HTTP is an injected fetch function.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { chmod, mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { join, resolve } from "node:path"
import { type Bag, type Fetcher, type Inbox, type Message, type Session, type Tool, type Transport,
  HttpError, NativeClient, confirmAdmission, message, page, record } from "./v2/wire.ts"
import { type Facts, type Launch, CHILD_CENSUS_LIMIT, collectInterval, commandOf, controlling, eligibility, evidence, launchOf, loadFacts, readChildCensus,
  readSnapshot, refreshProof, refreshTail, terminal } from "./v2/collector.ts"
import { type Lock, DRIVER, TEST_MODE_ENV, TEST_ROOT_ENV, STATE_ROOT_ENV, SCRATCH_ROOT_ENV, acquireLock, assertLock,
  atomicJson, ensureStateRoot, homeDirectory, nativeFile, readHome, releaseLock, stateRoot, withLock } from "./v2/state.ts"
import { type Platform, Target, listenerEvidence } from "./v2/target.ts"
import { RecordedWorkError, collectHome, createHome, generateID, homeReceipt, main, parseArgs, parseModel,
  sendHome, wantsFast, wantsWatch } from "./oc-interlink-v2.ts"
import { CHILD, MODEL, PROJECT, ROOT, TEST_ROOT, assistant, callback, facts, idle, inboxItem,
  fixtureBuild, fixtureLaunch, fixtureScope, memoryTransport, nativeFailure, nativeInput, nativeTask, pendingCallback, sessionInfo, snapshot, synthetic, tool, user } from "./v2/test/fixtures.ts"
import { type Oracle, assertConformance, loadOracle, mirror } from "./v2/test/native-oracle.ts"
import { type WatchEffects } from "./v2/watch.ts"
import type { Runtime } from "./v2/lifecycle.ts"
import { inspectSession } from "./v2/diagnostics.ts"

let oracle: Oracle
const scope = fixtureScope("core")
const windowsTest = process.platform === "win32" ? test : test.skip
const linuxTest = process.platform === "linux" ? test : test.skip
beforeAll(async () => {
  await scope.setup()
  try { oracle = await loadOracle() } catch (error) { scope.restore(); throw error }
})
afterAll(() => { scope.restore() }) // Parent retains fixture state for its own disposition.
function scenario(rows: Message[], information: Facts = facts(), prefixComplete = false) {
  oracle.decode(rows)
  Object.values(information.children).forEach(oracle.session)
  information.inbox?.forEach(oracle.inbox)
  return collectInterval(snapshot(rows, { prefixComplete }), information)
}
const launch = (part = tool()) => assistant("msg_launch", { finish: "tool-calls", content: [part] })
// shell.ts toolResult/backgroundResult and shell/result.ts notification: metadata is JSON, including null lookalikes.
const shell = (metadata: Bag = {}): Tool => ({ type: "tool", id: "call_shell", name: "shell",
  state: { status: "completed", input: { command: "fixture command", background: true, attach: true },
    content: [{ type: "text", text: `Command moved to the background (shell ID: sh_fixture).\nOutput is streaming to: ${join(TEST_ROOT, "shell-output")}` },
      { type: "text", text: "You will be notified automatically when the command finishes. This command is attached: ending a subagent response before its result arrives is a yield." }],
    metadata: { status: "running", truncated: false, shellID: "sh_fixture", attach: true,
      notificationID: "msg_shell_notice", ...metadata } }, time: { created: 310, completed: 320 } })
const shellNotice = (id = "msg_shell_notice", metadata: Bag = {}) => synthetic(id,
  { source: "shell", shellID: "sh_fixture", jobID: "sh_fixture", attach: true, state: "completed",
    ...((metadata.state ?? "completed") === "completed" ? { truncated: false, exit: 0 } : {}), ...metadata })

describe("actual pinned native oracle and discriminating corruption control", () => {
  test("final/launchOf/commandOf/eligibility/select conform on schema-decoded source fixtures", () => {
    const cases: Message[][] = [
      [user(), assistant("msg_answer"), idle()],
      [user(), launch(), assistant("msg_yield"), callback(), assistant("msg_answer"), idle()],
      [user(), launch(tool({ notification: null })), callback("msg_early", { early: "msg_prior" }),
        assistant("msg_yield"), callback(), assistant("msg_answer"), idle()],
      [user(), launch(tool({ receipt: "released" })), assistant("msg_yield"), callback("msg_notice", { passive: true }), idle()],
      [user(), launch(), assistant("msg_join", { finish: "tool-calls", content: [tool({ id: "call_join", receipt: "joined-async", input: { sessionID: CHILD } })] }),
        callback(), assistant("msg_answer"), idle()],
      [user(), assistant("msg_join", { finish: "tool-calls", content: [tool({ receipt: "joined-sync", input: { sessionID: CHILD } })] }), assistant("msg_answer"), idle()],
      [user(), assistant("msg_unclean", { finish: "error", error: { type: "network", message: "fixture outage" } }),
        synthetic("msg_restart", { notice: "restart" }), assistant("msg_answer"), idle()],
      [user(), synthetic("msg_instruction", { instruction: true }), synthetic("msg_plan"), assistant("msg_answer")],
    ]
    for (const rows of cases) assertConformance(oracle, rows)
    for (const finish of ["stop", "unknown", "length", "tool-calls", "content-filter", "error"] as const)
      assertConformance(oracle, [user(), assistant(`msg_${finish}`, { finish }), idle()])
    assertConformance(oracle, [user(), assistant("msg_open", { finish: null, completed: null })])
    assertConformance(oracle, [user(), synthetic("msg_restart", { notice: "restart" }), assistant("msg_yield"),
      callback(), assistant("msg_answer"), idle()], mirror, [], [{ childID: CHILD }])
    assertConformance(oracle, [user(), callback(), assistant("msg_answer"), idle()], mirror,
      [{ notificationID: "msg_notice", childID: CHILD }])
  })
  test("control changes early-callback semantics, not fixture validity or the verdict stub", () => {
    const rows = [user(), launch(tool({ notification: null })), callback("msg_early", { early: "msg_prior" }),
      assistant("msg_yield"), callback(), assistant("msg_answer"), idle()]
    assertConformance(oracle, rows)
    expect(oracle.native.eligibility(oracle.decode(rows)).get("msg_yield")).toBe(false)
    const corrupted = { ...mirror, eligibility: (values: readonly Message[], debt: readonly Launch[] = [], recovered: readonly Launch[] = []) =>
      eligibility(values.map((row) => row.type === "synthetic" && row.metadata?.reply !== undefined
        ? { ...row, metadata: { ...row.metadata, reply: undefined } } : row), debt, recovered) }
    expect(corrupted.eligibility(rows).get("msg_yield")).toBe(true)
    expect(() => assertConformance(oracle, rows, corrupted)).toThrow("native semantic mismatch: eligibility")
    // A second confusable control detects counting joins as launches.
    const joinedRows = [user(), launch(tool({ receipt: "joined-async", input: { sessionID: CHILD } }))]
    const corruptJoin = { ...mirror, launchOf: (part: Parameters<typeof launchOf>[0]) => part.type === "tool"
      ? launchOf({ ...part, state: { ...part.state, metadata: { ...part.state.metadata, receipt: "started" } } }) : launchOf(part) }
    expect(() => assertConformance(oracle, joinedRows, corruptJoin)).toThrow("native semantic mismatch: launchOf")
  })
  test("a malformed fixture is rejected by the ACTUAL schema before any agreement", () => {
    const valid = assistant("msg_valid")
    expect(() => oracle.decode([{ ...valid, time: { created: "not-a-date" } } as unknown as Message])).toThrow()
    expect(() => oracle.decode([{ ...valid, content: [{ type: "tool", id: "x" }] } as unknown as Message])).toThrow()
    expect(() => message({ info: { role: "assistant" }, parts: [] })).toThrow()
  })
})

describe("native Interlink input boundaries", () => {
  const own = () => assistant("msg_own_reply", { stamp: 120, completed: 150 })
  const other = () => assistant("msg_foreign_reply", { stamp: 300, completed: 350 })
  const unfinished = () => assistant("msg_own_step", { stamp: 120, completed: 150, finish: "tool-calls" })
  const launched = (part = nativeTask()) => assistant("msg_native_launch", { stamp: 120, completed: 150, finish: "tool-calls", content: [part] })
  const foreign = () => nativeInput("msg_foreign_task", "task")
  const asUser = (row: Message) => message({ ...row, type: "user" })
  async function published(rows: Message[]) {
    oracle.decode(rows)
    const memory = memoryTransport(rows), snap = await readSnapshot(memory.transport, ROOT, "msg_U1")
    const snapshotCalls = [...memory.calls]
    const information = await loadFacts(memory.transport, snap), result = collectInterval(snap, information)
    expect(snap.complete).toBe(true)
    expect(result.proof).toBeDefined()
    expect(await refreshProof(memory.transport, snap, information, result.proof!)).toBe(true)
    return { memory, snap, information, result, snapshotCalls }
  }
  test("queued foreign native task closes at the own reply, exactly like a user boundary", async () => {
    const task = foreign(), returning = assistant("msg_foreign_return_step", { stamp: 220, completed: 250,
      finish: "tool-calls", content: [nativeTask("msg_return_sent", { kind: "return", task: task.id, stamp: 230 })] })
    for (const boundary of [task, asUser(task)]) {
      const { result } = await published([user(), own(), boundary, returning, other(), idle()])
      expect(result.state).toBe("terminal")
      expect(result.assistant?.id).toBe("msg_own_reply")
      expect(result.proof?.closureID).toBe(task.id)
      expect(result.proof?.ownReturnID).not.toBe("msg_foreign_reply")
    }
  })
  test("native steer absorbs an unfinished U and names its synthetic absorber", async () => {
    const input = nativeInput("msg_native_steer", "message")
    for (const boundary of [input, asUser(input)]) {
      const { result } = await published([user(), unfinished(), boundary, other(), idle()])
      expect(result.state).toBe("terminal-merged")
      expect(result.outcome).toBe("no-integrated-reply")
      expect(result.assistant).toBeUndefined()
      expect(result.proof?.absorbedBy).toBe(input.id)
      expect(result.proof?.effectiveUserID).toBe(input.id)
    }
  })
  test("an exact U-launched task ID preserves a native return and task-linked follow-ups", async () => {
    for (const kind of ["return", "message", "notice"]) for (const finished of [false, true]) {
      const input = nativeInput(`msg_tied_${kind}`, kind, { task: "msg_native_owned_task" })
      const { result } = await published([user(), launched(), ...(finished ? [own()] : []), input, other(), idle()])
      expect(result.state).toBe("terminal")
      expect(result.assistant?.id).toBe("msg_foreign_reply") // Here it is U's integrated continuation, not foreign work.
      expect(result.proof?.absorbedBy).toBeUndefined()
      expect(result.proof?.messageIDs).toContain(input.id)
      expect(result.proof?.messageIDs).toContain("msg_native_launch")
    }
  })
  test("the same sender with an untied task is foreign, not an exemption", async () => {
    for (const finished of [false, true]) {
      const input = nativeInput("msg_same_sender_return", "return", { task: "msg_unrelated_task" })
      const { result } = await published([user(), launched(), ...(finished ? [own()] : []), input, other(), idle()])
      expect(result.state).toBe(finished ? "terminal" : "terminal-merged")
      expect(result.assistant?.id).toBe(finished ? "msg_own_reply" : undefined)
      expect(result.proof?.absorbedBy).toBe(finished ? undefined : input.id)
    }
  })
  test("pre-U launches and return/message receipts cannot bless a native task tie", () => {
    const input = nativeInput("msg_old_task_return", "return", { task: "msg_native_owned_task" })
    const before = scenario([launched(), user(), unfinished(), input, other(), idle()], facts(), true)
    expect(before.state).toBe("terminal-merged")
    for (const kind of ["return", "message"]) {
      const result = scenario([user(), launched(nativeTask("msg_sent_not_task", { kind, task: "msg_native_owned_task" })), input, other(), idle()])
      expect(result.state).toBe("terminal-merged")
      expect(result.assistant).toBeUndefined()
    }
  })
  describe("CP-121 User Task receipts", () => {
    const earlierID = "msg_earlier_peer_task", userTaskID = "msg_user_review"
    const earlier = () => assistant("msg_earlier_peer_call", { stamp: 30, completed: 60, finish: "tool-calls",
      content: [nativeTask(earlierID, { stamp: 40 })] })
    const peerReturn = () => nativeInput("msg_earlier_peer_return", "return", { task: earlierID, stamp: 260 })
    const userTaskPart = (action: "sent" | "closed"): Tool => ({
      type: "tool", id: "call_user_task", name: "interlink", executed: false, time: { created: 130, completed: 140 },
      state: { status: "completed", input: action === "sent" ? { kind: "task", user: true, prompt: "Review this" } : { cancel: userTaskID },
        content: [{ type: "text", text: "User Task receipt" }], metadata: { title: "User Task", user_task: { id: userTaskID, action } } },
    })
    const withEarlierReturn = (part: Tool) => [earlier(), user(), launched(part), peerReturn(), other(), idle()]
    test("completed send does not make a prior-turn peer return UNKNOWN", () => {
      const result = scenario(withEarlierReturn(userTaskPart("sent")), facts(), true)
      expect(result.state).toBe("terminal-merged")
      expect(result.proof?.absorbedBy).toBe(peerReturn().id)
      expect(result.assistant).toBeUndefined()
    })
    test("completed cancel closes only the User Task; an own peer launch still has its tie", () => {
      const close = assistant("msg_user_task_closed", { stamp: 165, completed: 190, finish: "tool-calls", content: [userTaskPart("closed")] })
      const returned = peerReturn()
      const result = scenario([user(), launched(nativeTask(earlierID)), close, returned, other(), idle()])
      expect(result.state).toBe("terminal")
      expect(result.assistant?.id).toBe("msg_foreign_reply")
      expect(result.proof?.messageIDs).toContain(returned.id)
    })
    test("an errored User Task-shaped refusal cannot exclude a peer launch from raw input", () => {
      const part = nativeTask("msg_refused_task", { error: true })
      // The User Tasks schema refuses this target field; the peer-only schema drops user and accepts the same target.
      part.state.input = { kind: "task", user: true, sessionID: "ses_peer1", prompt: "Review this" }
      const result = scenario(withEarlierReturn(part), facts(), true)
      expect(result.state).toBe("unknown")
      expect(result.proof).toBeUndefined()
      expect(result.diagnostic).toContain("own native launch has no usable recorded task ID")
    })
    test("a replay of the stored sent receipt produces the same foreign boundary", async () => {
      const rows = withEarlierReturn(userTaskPart("sent"))
      const { memory, information, result } = await published(rows)
      expect(result.proof?.absorbedBy).toBe(peerReturn().id)
      // byCall returns the same receipt for the same assistant tool part, not a second message with the same ID.
      memory.state.rows = structuredClone(rows)
      const snap = await readSnapshot(memory.transport, ROOT, "msg_U1")
      expect(collectInterval(snap, information)).toEqual(result)
      expect(await refreshProof(memory.transport, snap, information, result.proof!)).toBe(true)
    })
    // CP-ocp-123 T46: a sync call's receipt keeps action "sent" and adds its outcome, so either outcome gives the
    // foreign boundary the async sent receipt gives; the collector needs no change.
    test("a sync receipt, answered or waited, gives the same foreign boundary as the async sent receipt", () => {
      const sent = scenario(withEarlierReturn(userTaskPart("sent")), facts(), true)
      expect(sent.proof?.absorbedBy).toBe(peerReturn().id)
      for (const outcome of ["answered", "waited"]) {
        const part = userTaskPart("sent")
        part.state.input = { kind: "task", user: true, async: false, prompt: "Review this" }
        part.state.metadata = { title: "User Task", user_task: { id: userTaskID, action: "sent", outcome } }
        expect(scenario(withEarlierReturn(part), facts(), true)).toEqual(sent)
      }
    })
    test("missing or malformed User Task metadata cannot clear an uncertain launch", () => {
      for (const metadata of [{ title: "User Task" }, { user_task: { action: "sent" } },
        { user_task: { id: userTaskID, action: "unexpected" } },
        { user_task: { id: userTaskID, action: "sent" }, recipient: "ses_peer1" }]) {
        const part = userTaskPart("sent")
        part.state.metadata = metadata
        const result = scenario(withEarlierReturn(part), facts(), true)
        expect(result.state).toBe("unknown")
        expect(result.proof).toBeUndefined()
      }
    })
    test("a native task receipt keeps its tie despite raw user intent or contradictory metadata", () => {
      const native = nativeTask(earlierID, { metadata: { user_task: { id: userTaskID, action: "sent" } } })
      native.state.input = { ...record(native.state.input), user: true }
      const result = scenario([user(), launched(native), peerReturn(), other(), idle()])
      expect(result.state).toBe("terminal")
      expect(result.assistant?.id).toBe("msg_foreign_reply")
      expect(result.proof?.absorbedBy).toBeUndefined()
    })
  })
  describe("CP-121 peer cancel receipts", () => {
    const earlierID = "msg_earlier_peer_task", cancelledID = "msg_other_peer_task"
    const earlier = assistant("msg_earlier_peer_calls", { stamp: 30, completed: 60, finish: "tool-calls",
      content: [nativeTask(earlierID, { stamp: 40 }), nativeTask(cancelledID, { stamp: 45 })] })
    const returned = nativeInput("msg_earlier_peer_return", "return", { task: earlierID, stamp: 260 })
    const cancel = (extraKind = false) => {
      const part = nativeTask(cancelledID, { kind: "cancel", task: cancelledID })
      part.state.input = { cancel: cancelledID, ...(extraKind ? { kind: "task" } : {}) }
      return part
    }
    const withoutID = () => {
      const part = nativeTask(earlierID)
      delete part.state.metadata?.id
      return part
    }
    const withEarlierReturn = (part: Tool) => scenario([earlier, user(), launched(part), returned, other(), idle()], facts(), true)
    test("a completed peer cancel with a raw task kind leaves an unrelated return foreign", () => {
      const result = withEarlierReturn(cancel(true))
      expect(result.state).toBe("terminal-merged")
      expect(result.proof?.absorbedBy).toBe(returned.id)
      expect(result.assistant).toBeUndefined()
    })
    test("plain completed peer cancel still leaves the return foreign", () => {
      const result = withEarlierReturn(cancel())
      expect(result.state).toBe("terminal-merged")
      expect(result.proof?.absorbedBy).toBe(returned.id)
    })
    test("an errored cancel with raw task kind stays uncertain even with cancel metadata", () => {
      const completed = cancel(true)
      for (const metadata of [{}, completed.state.metadata]) {
        // A failed tool part may also store metadata; only completion establishes the receipt.
        const errored = nativeTask(cancelledID, { kind: "cancel", task: cancelledID, error: true, metadata })
        errored.state.input = completed.state.input
        const result = withEarlierReturn(errored)
        expect(result.state).toBe("unknown")
        expect(result.proof).toBeUndefined()
        expect(result.diagnostic).toContain("own native launch has no usable recorded task ID")
      }
    })
    test("a raw cancel without a stored cancel receipt does not clear uncertainty", () => {
      const part = cancel(true)
      part.state.metadata = { title: "Interlink cancel" }
      const result = withEarlierReturn(part)
      expect(result.state).toBe("unknown")
      expect(result.proof).toBeUndefined()
    })
    test("a real peer launch still needs its receipt ID to prove a continuation", () => {
      const follow = (part: Tool) => scenario([user(), launched(part), returned, other(), idle()], facts(), true)
      const own = follow(nativeTask(earlierID))
      expect(own.state).toBe("terminal")
      expect(own.proof?.messageIDs).toContain(returned.id)
      expect(own.proof?.absorbedBy).toBeUndefined()
      const uncertain = follow(withoutID())
      expect(uncertain.state).toBe("unknown")
      expect(uncertain.proof).toBeUndefined()
    })
    test("a completed cancel neither hides a sibling call nor clears its uncertainty", () => {
      for (const content of [[cancel(true), withoutID()], [withoutID(), cancel(true)]]) {
        const mixed = assistant("msg_mixed_cancel_launch", { finish: "tool-calls", content })
        const result = scenario([user(), mixed, returned, other(), idle()], facts(), true)
        expect(result.state).toBe("unknown")
        expect(result.proof).toBeUndefined()
      }
    })
  })
  test("only launches in U's still-unabsorbed interval establish a tie", () => {
    const later = nativeInput("msg_absorber_task_return", "return", { task: "msg_native_owned_task" })
    const result = scenario([user(), unfinished(), user("msg_U2", 160), launched(), later, other(), idle()])
    expect(result.state).toBe("terminal-merged")
    expect(result.proof?.absorbedBy).toBe("msg_U2")
    expect(result.proof?.effectiveUserID).toBe(later.id)
  })
  test("native tasks are never awaited debt and a later return cannot steal a first-idle answer", () => {
    const prefix = [user(), launched(), own(), idle("msg_first_idle")]
    expect(scenario(prefix).assistant?.id).toBe("msg_own_reply")
    const result = scenario([...prefix, nativeInput("msg_late_return", "return", { task: "msg_native_owned_task", stamp: 600 }),
      assistant("msg_late_reply", { stamp: 700, completed: 750 }), { ...idle("msg_late_idle"), time: { created: 800 } }])
    expect(result.assistant?.id).toBe("msg_own_reply")
    expect(result.proof?.closureID).toBe("msg_first_idle")
    expect(result.delegationOutcomes).toEqual([])
  })
  test("genuine passive native notices and HTTP admission markers remain passive", () => {
    const notice = nativeInput("msg_native_passive", "notice", { task: "msg_other_task", passive: true })
    const marker = synthetic("msg_http_marker", { stored_notice: { producer: "acf.interlink", key: "marker:msg_U1", kind: "event" } }, 50)
    const result = scenario([marker, user(), own(), notice, idle()])
    expect(result.state).toBe("terminal")
    expect(result.assistant?.id).toBe("msg_own_reply")
    expect(result.proof?.messageIDs).toContain(notice.id)
  })
  test("failure notices preserve a representative U-task tie before and after the own final", async () => {
    for (const finished of [false, true]) {
      const notice = nativeFailure("msg_tied_failure", { tasks: ["msg_native_owned_task", "msg_another_task"] })
      const { result } = await published([user(), launched(),
        ...(finished ? [own()] : []), notice, other(), idle()])
      expect(record(record(notice.metadata?.acf)?.interlink)?.kind).toBe("notice") // Not a new metadata kind "failed".
      expect(result.state).toBe("terminal")
      expect(result.assistant?.id).toBe("msg_foreign_reply")
      expect(result.proof?.absorbedBy).toBeUndefined()
      expect(result.proof?.messageIDs).toContain(notice.id)
    }
  })
  test("an unowned failure representative cannot hide a U task behind its display-only group", () => {
    const prior = assistant("msg_pre_u_launch", { stamp: 20, completed: 70, finish: "tool-calls",
      content: [nativeTask("msg_prior_task", { stamp: 30 })] })
    for (const namesOwnInText of [false, true]) {
      const notice = nativeFailure("msg_grouped_failure", { tasks: ["msg_prior_task", ...(namesOwnInText ? ["msg_native_owned_task"] : [])] })
      const result = scenario([prior, user(), launched(), own(), notice, other(), idle()], facts(), true)
      expect(result.state).toBe("unknown")
      expect(result.assistant).toBeUndefined()
      expect(result.proof).toBeUndefined()
      expect(result.diagnostic).toContain("group")
      expect(result.diagnostic).toContain("dependency stays kept")
      expect(result.diagnostic).not.toContain("ollect again")
    }
  })
  test("same-peer failure of a pre-U task is foreign when U launched no native task", async () => {
    const prior = assistant("msg_pre_u_launch", { stamp: 20, completed: 70, finish: "tool-calls",
      content: [nativeTask("msg_prior_task", { stamp: 30 })] })
    for (const finished of [false, true]) {
      const notice = nativeFailure("msg_untied_failure", { tasks: ["msg_prior_task", "msg_native_owned_task"] }) // Text alone cannot create a U tie.
      const rows = [prior, user(), launched(nativeTask("msg_ordinary_message", { kind: "message" })), ...(finished ? [own()] : []), notice, other(), idle()]
      const { result } = await published(rows)
      expect(result.state).toBe(finished ? "terminal" : "terminal-merged")
      expect(result.assistant?.id).toBe(finished ? "msg_own_reply" : undefined)
      expect(result.proof?.absorbedBy).toBe(finished ? undefined : notice.id)
    }
  })
  test("group ambiguity after absorption cannot invent a new UNKNOWN or a canonical absorber answer", () => {
    const notice = nativeFailure("msg_absorber_failure", { tasks: ["msg_outside_u_task", "msg_native_owned_task"] })
    const result = scenario([user(), launched(), user("msg_U2", 160), notice, other(), idle()])
    expect(result.state).toBe("terminal-merged")
    expect(result.assistant).toBeUndefined()
    expect(result.proof?.absorbedBy).toBe("msg_U2")
  })
  test("passive failure groups neither absorb U nor reset a held idle", () => {
    const notice = nativeFailure("msg_passive_failure", { tasks: ["msg_prior_task", "msg_native_owned_task"], passive: true, stamp: 600 })
    const ordinary = scenario([user(), launched(), own(), notice, { ...idle(), time: { created: 700 } }])
    expect(ordinary.state).toBe("terminal")
    expect(ordinary.assistant?.id).toBe("msg_own_reply")
    const held = scenario([user(), launched(), launch(), assistant("msg_waiting_for_child"), idle("msg_held_idle"), notice, callback("msg_notice", { passive: true })])
    expect(held.state).toBe("terminal-detached")
    expect(held.proof?.passive).toBe(true)
  })
  test("a known own message reference only excludes task involvement and never creates a continuation", () => {
    for (const finished of [false, true]) {
      const message = launched(nativeTask("msg_own_message", { kind: "message" }))
      const task = assistant("msg_second_launch", { stamp: 160, completed: 180, finish: "tool-calls", content: [nativeTask()] })
      for (const input of [nativeFailure("msg_message_failure", { messages: ["msg_own_message"] }),
        nativeInput("msg_invalid_return_to_message", "return", { task: "msg_own_message" })]) {
        const result = scenario([user(), message, task, ...(finished ? [own()] : []), input, other(), idle()])
        expect(result.state).toBe(finished ? "terminal" : "terminal-merged")
        expect(result.assistant?.id).toBe(finished ? "msg_own_reply" : undefined)
      }
    }
  })
  test("non-task errors do not invent uncertain tasks for failure notices", () => {
    const notice = nativeFailure("msg_unrelated_failure", { tasks: ["msg_prior_task"] })
    for (const part of [nativeTask("msg_failed_message", { kind: "message", error: true }),
      nativeTask("msg_running_message", { kind: "message", running: true }), nativeTask("msg_failed_return", { kind: "return", task: "msg_prior_task", error: true })]) {
      const result = scenario([user(), launched(part), notice, other(), idle()])
      expect(result.state).toBe("terminal-merged")
      expect(result.proof?.absorbedBy).toBe(notice.id)
    }
    const uncertain = scenario([user(), launched(nativeTask("msg_running_task", { running: true })), notice, other(), idle()])
    expect(uncertain.state).toBe("unknown")
    expect(uncertain.diagnostic).toContain("own native launch has no usable recorded task ID")
    expect(uncertain.diagnostic).toContain("Collect again only if")
  })
  test("a ninth-outage failure preserves retry row shape and the terminal failed cause", () => {
    const error = { type: "network", message: "fixture ninth failure: provider outage" }
    const waiting = assistant("msg_outage", { finish: null, completed: null, retry: { attempt: 9, at: 900, error } })
    oracle.decode([user(), waiting])
    expect(scenario([user(), waiting], facts({ active: { [ROOT]: { type: "running" } } })).state).toBe("active")
    const failed = assistant("msg_outage", { finish: "error", error, stamp: 120, completed: 950 })
    const ended = message({ ...idle("msg_failed_idle", "failed"), error, time: { created: 960 } })
    const result = scenario([user(), failed, ended])
    expect(result.state).toBe("terminal-detached")
    expect(result.outcome).toBe("failed")
    expect(result.assistant).toBeUndefined()
    expect(result.failure).toContain(error.message)
  })
  test("unknown native kinds and malformed metadata stay unknown with a cause and next step", () => {
    const bad = (change: (metadata: Bag) => void) => {
      const row = nativeInput("msg_bad_native", "return", { task: "msg_native_owned_task" })
      change(row.metadata!)
      return row
    }
    const rows = [nativeInput("msg_future_kind", "future", { task: "msg_native_owned_task" }),
      nativeInput("msg_missing_task", "return"), nativeInput("msg_conflicting_task", "task", { task: "msg_wrong_task" }),
      bad(m => { record(record(m.acf)!.interlink)!.task = 7 }), bad(m => { delete record(m.acf)!.interlink }),
      bad(m => { record(record(record(m.acf)!.origin)!.relation)!.task = "msg_conflict" }),
      bad(m => { m.stored_notice = { producer: "interlink", key: "msg_bad_native", kind: "event" } })]
    for (const input of rows) {
      const result = scenario([user(), launched(), input, other(), idle()])
      expect(result.state).toBe("unknown")
      expect(result.assistant).toBeUndefined()
      expect(result.proof).toBeUndefined()
      expect(result.diagnostic).toContain(input.id)
      expect(result.diagnostic).toContain("inspect")
      expect(result.diagnostic).toContain("same session/message IDs; never resend")
    }
  })
  test("a potentially relevant native launch without a recorded ID cannot prove a foreign return", () => {
    for (const part of [nativeTask("msg_unsettled", { running: true }), nativeTask("msg_unrecorded", { metadata: { id: null } }),
      nativeTask("msg_failed_task", { error: true }), nativeTask("msg_conflicting_receipt", { kind: "message", metadata: { kind: "task", id: null } })]) {
      const result = scenario([user(), launched(part), nativeInput("msg_early_return", "return", { task: "msg_possible_own_task" }), other(), idle()])
      expect(result.state).toBe("unknown")
      expect(result.diagnostic).toContain("own native launch has no usable recorded task ID")
    }
  })
  test("failed and running non-task calls do not invent an uncertain native launch", () => {
    for (const part of [nativeTask("msg_failed_message", { kind: "message", error: true }),
      nativeTask("msg_running_message", { kind: "message", running: true }), nativeTask("msg_failed_return", { kind: "return", task: "msg_old_task", error: true })]) {
      const input = nativeInput("msg_untied_return", "return", { task: "msg_unrelated_task" })
      const result = scenario([user(), launched(part), input, other(), idle()])
      expect(result.state).toBe("terminal-merged")
      expect(result.proof?.absorbedBy).toBe(input.id)
      expect(result.assistant).toBeUndefined()
    }
  })
  test("no-native rows retain the same complete collection result", () => {
    const baseline = scenario([user(), assistant("msg_answer"), idle()])
    for (const metadata of [{ source: "isc", stored_notice: { producer: "isc", key: "unread:fixture", kind: "event" } },
      { source: "sams", stored_notice: { producer: "sams", key: "state:fixture", kind: "context" } },
      { source: "other-plugin" }, { stored_notice: { producer: "acf.interlink", key: "marker:msg_U1", kind: "event" } }])
      expect(scenario([user(), synthetic("msg_legacy_passive", metadata), assistant("msg_answer"), idle()])).toEqual(baseline)
  })
  test("proof refresh rejects a changed native correlation row", async () => {
    const input = nativeInput("msg_tied_return", "return", { task: "msg_native_owned_task" })
    const { memory, snap, information, result } = await published([user(), launched(), input, other(), idle()])
    memory.state.changeAnchor = input.id
    expect(await refreshProof(memory.transport, snap, information, result.proof!)).toBe(false)
  })
  test("paging inheritance stops at the native boundary, not a later foreign join", async () => {
    const prefix = Array.from({ length: 205 }, (_, i) => synthetic(`msg_prefix_${i}`, undefined, i - 300))
    const laterJoin = assistant("msg_foreign_join", { stamp: 300, completed: 350, finish: "tool-calls",
      content: [tool({ receipt: "joined-sync", child: "ses_unrelated_foreign_child", notification: null, input: { sessionID: "ses_unrelated_foreign_child" } })] })
    const { memory, snap, result, snapshotCalls } = await published([...prefix, user(), own(), foreign(), laterJoin, idle()])
    expect(snap.prefixComplete).toBe(false)
    expect(snap.pages).toBe(1)
    expect(snapshotCalls.filter(call => call.operation === "messages")).toHaveLength(1)
    expect(memory.calls.filter(call => call.operation === "children" || call.operation === "session")).toHaveLength(0)
    expect(result.assistant?.id).toBe("msg_own_reply")
  })
  test("restart recovery does not adopt interrupted subagent work beyond the native boundary", () => {
    const interruptedForeign = assistant("msg_foreign_interrupted", { stamp: 300, completed: 350, finish: "tool-calls",
      content: [tool({ status: "error", child: null, notification: null, receipt: null })] })
    const result = scenario([user(), synthetic("msg_restart", { notice: "restart" }, 110), own(), foreign(), interruptedForeign, idle()])
    expect(result.state).toBe("terminal")
    expect(result.assistant?.id).toBe("msg_own_reply")
  })
  test("a native absorber retains original subagent debt without returning the absorber's answer", () => {
    const result = scenario([user(), launch(), nativeInput("msg_native_absorber", "message"), callback(), other(), idle()])
    expect(result.state).toBe("terminal-merged")
    expect(result.assistant).toBeUndefined()
    expect(result.proof?.absorbedBy).toBe("msg_native_absorber")
    expect(result.delegationOutcomes).toEqual([{ notificationID: "msg_notice", childID: CHILD, state: "completed", pending: false }])
  })
  test("a waking tied input prevents passive closure at an older held idle", () => {
    const prefix = [user(), launched(), launch(), assistant("msg_waiting_for_child"), idle("msg_held_idle")]
    for (const kind of ["return", "message", "notice"]) {
      const input = nativeInput(`msg_waking_${kind}`, kind, { task: "msg_native_owned_task", stamp: 600 })
      const result = scenario([...prefix, input, callback("msg_notice", { passive: true })])
      expect(result.state).toBe("unknown")
      expect(result.assistant).toBeUndefined()
      expect(result.proof).toBeUndefined()
    }
    const passive = nativeInput("msg_native_passive", "notice", { task: "msg_native_owned_task", passive: true, stamp: 600 })
    const result = scenario([...prefix, passive, callback("msg_notice", { passive: true })])
    expect(result.state).toBe("terminal-detached")
    expect(result.proof?.passive).toBe(true)
  })
})

describe("native parent Interlink inputs", () => {
  // N: ProfileIdentity.stored:64–74 -> forCall:164–172 -> reads.sender:163–173 -> rows.origin:236–254.
  // CP111 child:true changes the LABEL only. The frozen identity's parentID is the recorded relation.
  const parentMessage = (parent = ROOT, sender = CHILD) => nativeInput("msg_parent_message", "message", { sender, parent })
  const delegation = () => {
    const part = tool({ nested: "completed", receipt: null, notification: null })
    part.time = { created: 130, completed: 170 }
    return assistant("msg_launch", { stamp: 120, completed: 180, finish: "tool-calls", content: [part] })
  }
  const own = () => assistant("msg_own_answer", { stamp: 190, completed: 195 })
  const answer = () => assistant("msg_integrated_answer", { stamp: 300, completed: 350 })
  async function published(rows: Message[]) {
    oracle.decode(rows)
    const memory = memoryTransport(rows), snap = await readSnapshot(memory.transport, ROOT, "msg_U1")
    const information = await loadFacts(memory.transport, snap), result = collectInterval(snap, information)
    expect(result.proof).toBeDefined()
    expect(await refreshProof(memory.transport, snap, information, result.proof!)).toBe(true)
    return { memory, snap, information, result }
  }
  test("a delegated child's native message continues U and returns S's own integrated answer", async () => {
    for (const finished of [false, true]) {
      const input = parentMessage()
      const { result, memory } = await published([user(), delegation(), ...(finished ? [own()] : []), input, answer(), idle()])
      expect(result.state).toBe("terminal")
      expect(result.assistant?.id).toBe("msg_integrated_answer")
      expect(result.proof?.absorbedBy).toBeUndefined()
      expect(result.proof?.closureID).toBe("msg_idle")
      expect(result.proof?.messageIDs).toContain(input.id)
      expect(result.delegationOutcomes).toEqual([])
      expect(memory.calls.filter(call => call.operation === "session" || call.operation === "children")).toHaveLength(0)
    }
  })
  test("a foreign peer with the same display identity remains an input boundary", async () => {
    for (const parent of [undefined, "ses_another_parent"]) for (const finished of [false, true]) {
      const input = nativeInput("msg_peer_message", "message", { sender: "ses_foreign_peer", ...(parent ? { parent } : {}) })
      const { result } = await published([user(), delegation(), ...(finished ? [own()] : []), input, answer(), idle()])
      expect(result.state).toBe(finished ? "terminal" : "terminal-merged")
      expect(result.assistant?.id).toBe(finished ? "msg_own_answer" : undefined)
      expect(result.proof?.closureID).toBe(finished ? input.id : "msg_idle")
      expect(result.proof?.absorbedBy).toBe(finished ? undefined : input.id)
    }
  })
  test("the frozen parent relation, not a matching child name or label, decides the tie", () => {
    const ownInput = parentMessage(); ownInput.text = "No child label, arbitrary display text"
    expect(scenario([user(), delegation(), ownInput, answer(), idle()]).assistant?.id).toBe("msg_integrated_answer")
    const peer = nativeInput("msg_impostor_label", "message", { sender: CHILD })
    peer.text = "[Interlink message · your subagent] same name as a real child"
    expect(scenario([user(), delegation(), peer, answer(), idle()]).proof?.absorbedBy).toBe(peer.id)
  })
  test("a frozen own-parent relation survives an older or deleted child without another lookup", async () => {
    const prior = delegation()
    const { result, memory } = await published([prior, user(), parentMessage(), answer(), idle()])
    expect(result.assistant?.id).toBe("msg_integrated_answer")
    expect(result.proof?.absorbedBy).toBeUndefined()
    expect(memory.calls.filter(call => call.operation === "session" || call.operation === "children")).toHaveLength(0)
  })
  test("a native parent message creates no callback debt and cannot steal an older idle close", () => {
    const prefix = [user(), delegation(), parentMessage(), answer(), idle("msg_first_idle")]
    expect(scenario(prefix).assistant?.id).toBe("msg_integrated_answer")
    const late = nativeInput("msg_later_parent_message", "message", { sender: CHILD, parent: ROOT, stamp: 600 })
    const result = scenario([...prefix, late, assistant("msg_later_answer", { stamp: 700, completed: 750 }), idle("msg_later_idle")])
    expect(result.proof?.closureID).toBe("msg_first_idle")
    expect(result.assistant?.id).toBe("msg_integrated_answer")
    expect(result.delegationOutcomes).toEqual([])
  })
  test("a parent link is not a blanket exemption for native tasks or returns", () => {
    for (const kind of ["task", "return"]) {
      const input = nativeInput(`msg_child_${kind}`, kind, { sender: CHILD, parent: ROOT, ...(kind === "return" ? { task: "msg_unrelated_task" } : {}) })
      expect(scenario([user(), delegation(), input, answer(), idle()]).proof?.absorbedBy).toBe(input.id)
    }
  })
  test("a conflicting frozen sender/parent identity stays UNKNOWN rather than blessing a continuation", () => {
    const changes = [
      (identity: Bag, _origin: Bag) => { identity.parentID = null },
      (identity: Bag, _origin: Bag) => { identity.parentID = 7 },
      (identity: Bag, _origin: Bag) => { identity.sessionID = "ses_different_sender" },
      (identity: Bag, _origin: Bag) => { identity.scope = "selection" },
      (identity: Bag, _origin: Bag) => { identity.parentID = CHILD },
      (_identity: Bag, origin: Bag) => { origin.kind = "unknown" },
    ]
    for (const change of changes) {
      const input = parentMessage(), origin = record(record(input.metadata!.acf)!.origin)!
      change(record(record(origin.sender)!.identity)!, origin)
      const result = scenario([user(), delegation(), input, answer(), idle()])
      expect(result.state).toBe("unknown")
      expect(result.proof).toBeUndefined()
      expect(result.diagnostic).toContain("parent")
    }
  })
  test("the target session, not any parent value, scopes a parent continuation", () => {
    const result = collectInterval({ ...snapshot([user(), delegation(), parentMessage(), answer(), idle()]), sessionID: "ses_other_target" }, facts())
    expect(result.state).toBe("terminal-merged")
    expect(result.proof?.absorbedBy).toBe("msg_parent_message")
  })
  test("proof refresh rejects a changed frozen parent relation", async () => {
    const input = parentMessage(), { memory, snap, information, result } = await published([user(), delegation(), input, answer(), idle()])
    memory.state.changeAnchor = input.id
    expect(await refreshProof(memory.transport, snap, information, result.proof!)).toBe(false)
  })
  test("parent-message continuation preserves targeted pre-U inheritance for a later join", async () => {
    const before = assistant("msg_initial", { stamp: 20, completed: 40, finish: "tool-calls", content: [tool({ notification: null })] })
    const prefix = Array.from({ length: 205 }, (_, index) => synthetic(`msg_parent_prefix_${index}`, undefined, 50))
    const joined = assistant("msg_join", { stamp: 220, completed: 250, finish: "tool-calls", content: [tool({ receipt: "joined-async", notification: null, input: { sessionID: CHILD } })] })
    const rows = [before, ...prefix, user(), own(), parentMessage(), joined, callback(), answer(), idle()]
    oracle.decode(rows)
    const memory = memoryTransport(rows, { children: [sessionInfo(CHILD, { parentID: ROOT, callMessage: before.id })] })
    const snap = await readSnapshot(memory.transport, ROOT, "msg_U1")
    expect(snap.prefixComplete).toBe(true)
    expect(snap.pages).toBeGreaterThan(1)
    const information = await loadFacts(memory.transport, snap), result = collectInterval(snap, information)
    expect(result.assistant?.id).toBe("msg_integrated_answer")
    expect(await refreshProof(memory.transport, snap, information, result.proof!)).toBe(true)
  })
  test("tail refresh keeps the same parent scope when new rows demand pre-U inheritance", async () => {
    const joined = assistant("msg_parent_tail_join", { stamp: 220, completed: 250, finish: "tool-calls", content: [tool({ receipt: "joined-async", notification: null, input: { sessionID: CHILD } })] })
    const rows = [user(), own(), parentMessage(), joined]
    oracle.decode(rows)
    const memory = memoryTransport(rows)
    expect(await refreshTail(memory.transport, snapshot(rows, { prefixComplete: false }))).toBeUndefined()
  })
})

describe("attached-shell completion parity with the actual pinned Core", () => {
  test("a running attached shell keeps the subagent reply ineligible", () => {
    const rows = [user(), launch(shell()), assistant("msg_yield")]
    assertConformance(oracle, rows)
    expect(commandOf(shell())).toEqual({ notificationID: "msg_shell_notice" })
    expect(eligibility(rows).get("msg_yield")).toBe(false)
    expect(mirror.select(rows).answer).toBe(false)
    // Actual consumer: a later user must not close the pre-callback reply as this input's answer.
    expect(terminal(scenario([...rows, user("msg_U2")]))).toBe(false)
  })
  test("the matching source:shell notice clears the debt only for later replies", () => {
    for (const state of ["completed", "error", "cancelled"]) {
      const rows = [user(), launch(shell()), assistant("msg_yield"), shellNotice("msg_shell_notice", { state }),
        assistant("msg_answer"), idle()]
      assertConformance(oracle, rows)
      expect([...eligibility(rows)]).toEqual([["msg_yield", false], ["msg_answer", true]])
      expect(mirror.select(rows).earlier).toEqual([])
      expect(mirror.select(rows).answer).toBe(true)
      expect(scenario(rows).assistant?.id).toBe("msg_answer")
    }
  })
  test("no attached shell is complete as before; null metadata is not an attachment", () => {
    const cases = [[], [shell({ attach: false })], [shell({ attach: null })],
      [shell({ notificationID: null })], [shell({ status: "completed" })]]
    for (const content of cases) {
      const rows = [user(), ...(content.length ? [assistant("msg_shell_step", { finish: "tool-calls", content })] : []),
        assistant("msg_answer"), idle()]
      assertConformance(oracle, rows)
      expect(eligibility(rows).get("msg_answer")).toBe(true)
      expect(scenario(rows).assistant?.id).toBe("msg_answer")
    }
    for (const part of [shell({ attach: null }), shell({ attach: false }), shell({ notificationID: null }),
      shell({ notificationID: 7 }), shell({ status: null }), { ...shell(), name: "other" },
      { ...shell(), state: { status: "running" as const, input: {}, metadata: shell().state.metadata } }]) {
      assertConformance(oracle, [launch(part)])
      expect(commandOf(part)).toBeUndefined()
    }
  })
  test("shell notices require the exact ID and never use the legacy child fallback", () => {
    const prefix = [user(), launch(shell())]
    for (const notice of [shellNotice("msg_other"), shellNotice("msg_shell_notice", { source: "background" })]) {
      const rows = [...prefix, notice, assistant("msg_yield")]
      assertConformance(oracle, rows)
      expect(eligibility(rows).get("msg_yield")).toBe(false)
    }
    const legacy = [user(), launch(tool({ notification: null })), shellNotice("msg_other", { childID: CHILD }),
      assistant("msg_yield"), callback(), assistant("msg_answer")]
    assertConformance(oracle, legacy)
    expect([...eligibility(legacy)]).toEqual([["msg_yield", false], ["msg_answer", true]])
    // Core's early-reply exclusion belongs to subagent notices, not shell notices.
    const exact = [...prefix, shellNotice("msg_shell_notice", { reply: "msg_early" }), assistant("msg_answer")]
    assertConformance(oracle, exact)
    expect(eligibility(exact).get("msg_answer")).toBe(true)
  })
  test("a visible shell receipt starts at its own position, without duplicating initial or recovered debt", () => {
    const rows = [user(), synthetic("msg_restart", { notice: "restart" }), assistant("msg_before"),
      launch(shell()), assistant("msg_yield"), shellNotice(), assistant("msg_answer")]
    const debt = [{ notificationID: "msg_shell_notice" }]
    for (const [initial, recovered] of [[debt, []], [[], debt]]) {
      assertConformance(oracle, rows, mirror, initial, recovered)
      expect([...eligibility(rows, initial, recovered)]).toEqual([["msg_before", true], ["msg_yield", false], ["msg_answer", true]])
    }
  })
  test("IL-2 top-level pause remains pending, and the exact shell wake permits the later answer", () => {
    const rows = [user(), launch(shell()), assistant("msg_yield"), idle("msg_first_idle"),
      shellNotice(), assistant("msg_answer"), idle("msg_later_idle")]
    assertConformance(oracle, rows)
    const paused = scenario(rows.slice(0, 4))
    expect(terminal(paused)).toBe(false)
    expect(paused.state).toBe("unknown") // The native session is idle, not proof the attached command ended.
    expect(paused.outcome).toBeUndefined()
    expect(paused.diagnostic).toContain("pending: attached background command")
    const result = scenario(rows)
    expect(result.state).toBe("terminal")
    expect(result.outcome).toBe("succeeded")
    expect(result.assistant?.id).toBe("msg_answer")
    expect(result.proof?.closureID).toBe("msg_later_idle")
    expect(result.proof?.messageIDs).toContain("msg_shell_notice")
  })
  test("IL-2 exact terminal shell evidence is required, with no wrong-source or wrong-shell discharge", () => {
    const prefix = [user(), launch(shell()), assistant("msg_yield"), idle("msg_pause")]
    for (const notice of [shellNotice("msg_other"), shellNotice("msg_shell_notice", { source: "other" }),
      shellNotice("msg_shell_notice", { shellID: "sh_other" }), shellNotice("msg_shell_notice", { state: "running" })]) {
      const result = scenario([...prefix, notice, assistant("msg_not_proved"), idle()])
      expect(terminal(result)).toBe(false)
      expect(result.assistant).toBeUndefined()
    }
    for (const state of ["completed", "error", "cancelled"]) {
      expect(scenario([...prefix, shellNotice("msg_shell_notice", { state }), assistant("msg_answer"), idle()]).assistant?.id).toBe("msg_answer")
    }
    expect(terminal(scenario([...prefix, shellNotice()]))).toBe(false) // A result alone is not an integrated answer.
  })
  test("IL-2 ordinary and unattached replies stay terminal, while an absorber carries attached debt", () => {
    for (const content of [[], [shell({ attach: false })]]) {
      expect(scenario([user(), ...(content.length ? [launch(content[0])] : []), assistant("msg_answer"), idle()]).state).toBe("terminal")
    }
    const prefix = [user(), launch(shell()), assistant("msg_yield"), idle("msg_pause"), user("msg_U2"), assistant("msg_absorber_yield"), idle("msg_owed_idle")]
    expect(terminal(scenario(prefix))).toBe(false)
    const result = scenario([...prefix, shellNotice(), assistant("msg_absorber_answer"), idle()])
    expect(result.state).toBe("terminal-merged")
    expect(result.assistant).toBeUndefined()
    expect(result.proof?.absorbedBy).toBe("msg_U2")
  })
  test("IL-2 multiple commands all settle; an idle or a passive subagent notice cannot end a shell wait", () => {
    const second = shell({ shellID: "sh_second", notificationID: "msg_second_notice" }); second.id = "call_second"
    const prefix = [user(), launch(), assistant("msg_shell_launch", { finish: "tool-calls", content: [shell()] }),
      assistant("msg_second_launch", { finish: "tool-calls", content: [second] }), assistant("msg_yield"), idle("msg_pause")]
    const afterOne = [...prefix, shellNotice(), assistant("msg_still_yield"), idle("msg_still_owed")]
    expect(terminal(scenario(afterOne, facts({ inbox: [pendingCallback()] })))).toBe(false)
    const result = scenario([...afterOne, shellNotice("msg_second_notice", { shellID: "sh_second" }), callback(), assistant("msg_answer"), idle()])
    expect(result.assistant?.id).toBe("msg_answer")
  })
  test("IL-2 collectHome recollects an idle background wait without posting or replaying", async () => {
    const memory = memoryTransport([user(), launch(shell()), assistant("msg_yield"), idle("msg_pause")])
    const target = { client: memory.transport, address: { registrationFile: "private-service.json", nativeID: "native" },
      checkRegistration: async () => {} } as unknown as Target
    const pending = await collectHome(target, ROOT, "msg_U1")
    expect(String(pending.turnState).startsWith("terminal")).toBe(false)
    expect(pending.diagnostic).toContain("pending: attached background command")
    expect(pending.warning).toContain("collect again; never resend")
    memory.state.rows.push(shellNotice(), assistant("msg_late_answer"), idle("msg_late_idle"))
    const result = await collectHome(target, ROOT, "msg_U1")
    expect(result.turnState).toBe("terminal")
    expect((result.assistant as { id?: string })?.id).toBe("msg_late_answer")
    expect(memory.calls.every(call => !["post", "prompt"].includes(call.operation))).toBe(true)
  })
  test("IL-2 diagnostic classification stays UNKNOWN at the pause and completes only after integration", async () => {
    const memory = memoryTransport([user(), launch(shell()), assistant("msg_yield"), idle("msg_pause")])
    const options = { sessionID: ROOT, directory: PROJECT, scanLimit: 50 }
    const paused = await inspectSession(memory.transport, options)
    expect(paused.classification.type).toBe("UNKNOWN")
    expect(paused.terminalEvidence.proof).toBeUndefined()
    memory.state.rows.push(shellNotice(), assistant("msg_answer"), idle("msg_after"))
    expect((await inspectSession(memory.transport, options)).classification.type).toBe("COMPLETED")
  })
  test("IL-2 a final step carrying its own shell receipt still cannot close at the next user", () => {
    const rows = [user(), assistant("msg_final_with_command", { content: [shell()] }), user("msg_U2")]
    expect(terminal(scenario(rows))).toBe(false)
  })
  test("IL-2 prefix paging crosses a shell pause to find a later inherited join", async () => {
    const old = assistant("msg_old_launch", { finish: "tool-calls", content: [tool()] })
    const rows = [user("msg_old_user"), old, idle("msg_old_idle"), user(), launch(shell()), assistant("msg_yield"), idle("msg_shell_pause"),
      assistant("msg_join", { finish: "tool-calls", content: [tool({ id: "call_join", receipt: "joined-async", input: { sessionID: CHILD } })] })]
    const memory = memoryTransport(rows, { children: [sessionInfo(CHILD, { parentID: ROOT, callMessage: old.id })] })
    const result = await readSnapshot(memory.transport, ROOT, "msg_U1")
    expect(result.complete).toBe(true)
    expect(result.prefixComplete).toBe(true)
    expect(result.messages[0]?.id).toBe("msg_old_user")
  })
  test("IL-2 stopped command evidence in the inbox closes passively at the last idle, preserving its outcome", () => {
    const metadata = { source: "shell", shellID: "sh_fixture", state: "cancelled", attach: true,
      stored_notice: { producer: "shell", key: "msg_shell_notice", kind: "event" } }
    const inbox = [inboxItem("msg_shell_notice", { type: "synthetic", metadata })]
    for (const outcome of ["succeeded", "interrupted", "failed"] as const) {
      const rows = [user(), launch(shell()), assistant("msg_yield"), idle("msg_stopped_idle", outcome)]
      const result = scenario(rows, facts({ inbox }))
      expect(result.state).toBe("terminal-detached")
      expect(result.outcome).toBe(outcome === "succeeded" ? "no-integrated-reply" : outcome)
      expect(result.assistant).toBeUndefined()
      expect(result.proof?.passive).toBe(true)
      expect(result.proof?.closureID).toBe("msg_stopped_idle")
      expect(result.proof?.pendingCallbackIDs).toEqual(["msg_shell_notice"])
    }
    for (const extra of [facts({ inbox, active: { [ROOT]: { type: "running" } } }),
      facts({ inbox: [...inbox, inboxItem("msg_runnable")] })]) {
      expect(terminal(scenario([user(), launch(shell()), assistant("msg_yield"), idle()], extra))).toBe(false)
    }
  })
  test("IL-2 stored shell rows are not wakes; malformed passive evidence never discharges", () => {
    const prefix = [user(), launch(shell()), assistant("msg_yield"), idle("msg_pause", "interrupted")]
    const marker = { producer: "shell", key: "msg_shell_notice", kind: "event" }
    const valid = shellNotice("msg_shell_notice", { state: "cancelled", stored_notice: marker })
    const result = scenario([...prefix, valid])
    expect(result.outcome).toBe("interrupted")
    expect(result.proof?.closureID).toBe("msg_pause")
    expect(result.proof?.messageIDs).toContain(valid.id)
    for (const metadata of [{ ...valid.metadata, stored_notice: { ...marker, producer: "subagent" } },
      { ...valid.metadata, stored_notice: { ...marker, key: "msg_wrong" } },
      { ...valid.metadata, stored_notice: { ...marker, kind: "invalid" } }, { ...valid.metadata, shellID: "sh_wrong" }]) {
      expect(terminal(scenario([...prefix, synthetic(valid.id, metadata)]))).toBe(false)
      expect(terminal(scenario(prefix, facts({ inbox: [inboxItem(valid.id, { type: "synthetic", metadata })] })))).toBe(false)
    }
  })
  test("IL-2 admitted non-stored results stay nonterminal and disclose integration rather than process debt", () => {
    const notice = shellNotice()
    const result = scenario([user(), launch(shell()), assistant("msg_yield"), idle()],
      facts({ inbox: [inboxItem(notice.id, { type: "synthetic", metadata: notice.metadata })] }))
    expect(terminal(result)).toBe(false)
    expect(result.diagnostic).toContain("result admitted, not integrated")
    expect(result.diagnostic).toContain("not running")
    expect(result.diagnostic).toContain("inspect the session/recovery state")
  })
  test("IL-2 passive shell proof is refreshed against exact inbox evidence, and mixed child debt still settles", async () => {
    const stopped = shellNotice("msg_shell_notice", { state: "cancelled",
      stored_notice: { producer: "shell", key: "msg_shell_notice", kind: "event" } })
    const rows = [user(), launch(), assistant("msg_shell_launch", { finish: "tool-calls", content: [shell()] }), assistant("msg_yield"), idle("msg_stopped", "interrupted")]
    const inbox = [pendingCallback(), inboxItem(stopped.id, { type: "synthetic", metadata: stopped.metadata })]
    const information = facts({ inbox }), result = scenario(rows, information)
    expect(result.outcome).toBe("interrupted")
    expect(result.proof?.pendingCallbackIDs).toEqual(["msg_notice", "msg_shell_notice"])
    const memory = memoryTransport(rows, { inbox, children: Object.values(information.children) })
    expect(await refreshProof(memory.transport, snapshot(rows), information, result.proof!)).toBe(true)
    memory.state.inbox = inbox.filter(item => item.id !== stopped.id)
    expect(await refreshProof(memory.transport, snapshot(rows), information, result.proof!)).toBe(false)
    const noIdle = scenario(rows.slice(0, -1), information)
    expect(terminal(noIdle)).toBe(false)
  })
})

describe("own interval closure, borrowed replies and absorbed debt", () => {
  test("U1,A1(stop),U2,A2,idle returns A1, even with no preceding idle", () => {
    const result = scenario([user(), assistant("msg_A1", { stamp: 900 }), user("msg_U2", 1), assistant("msg_A2", { stamp: 2 }), idle()])
    expect(result.state).toBe("terminal")
    expect(result.assistant?.id).toBe("msg_A1")
    expect(result.proof?.closureID).toBe("msg_U2")
    expect(result.proof?.effectiveUserID).toBe("msg_U1")
  })
  test("U1,A1,idle,S,Ax,idle never borrows Ax", () => {
    const result = scenario([user(), assistant("msg_A1"), idle("msg_idle1"), synthetic("msg_other_wake"), assistant("msg_Ax"), idle("msg_idle2")])
    expect(result.assistant?.id).toBe("msg_A1")
    expect(result.proof?.closureID).toBe("msg_idle1")
    expect(result.proof?.messageIDs).not.toContain("msg_Ax")
  })
  test("no final is invented from process inactivity or an old SessionInfo outcome", () => {
    const result = scenario([user()], facts({ active: {} }))
    expect(terminal(result)).toBe(false)
    expect(result.assistant).toBeUndefined()
    expect(scenario([user(), assistant("msg_open", { finish: null, completed: null })]).state).toBe("unknown")
  })
  test("root idle is not closure while exact async debt is owed", () => {
    const rows = [user(), launch(), assistant("msg_yield"), idle()]
    expect(scenario(rows).state).toBe("unknown")
    expect(scenario(rows).assistant).toBeUndefined()
    expect(scenario(rows, facts({ active: { [CHILD]: { type: "running" } } })).state).toBe("active")
  })
  test("absorption freezes own candidates, carries debt and never returns absorber answer", () => {
    const rows = [user(), launch(), assistant("msg_yield"), user("msg_U2"), assistant("msg_absorber_before_result"), idle("msg_early_idle")]
    expect(terminal(scenario(rows, facts({ active: { [ROOT]: { type: "running" } } })))).toBe(false)
    const result = scenario([...rows, callback(), assistant("msg_absorber_integrated"), idle("msg_absorber_close")])
    expect(result.state).toBe("terminal-merged")
    expect(result.assistant).toBeUndefined()
    expect(result.yieldID).toBe("msg_yield")
    expect(result.proof?.absorbedBy).toBe("msg_U2")
    expect(result.proof?.callbackIDs).toEqual(["msg_notice"])
    expect(result.proof?.closureID).toBe("msg_absorber_close")
    expect(result.proof?.ownReturnID).toBeUndefined()
  })
  test("absorber launches are not owned retroactively, but prevent its closure", () => {
    const other = "ses_other_child"
    const information = facts()
    information.children[other] = sessionInfo(other, { parentID: ROOT, callMessage: "msg_absorber_launch", callID: "call_other" })
    const rows = [user(), launch(), user("msg_U2"), callback(), assistant("msg_absorber_launch", { finish: "tool-calls",
      content: [tool({ child: other, notification: "msg_other_notice", id: "call_other" })] }), assistant("msg_yield2"), idle("msg_owed_idle")]
    expect(terminal(scenario(rows, information))).toBe(false)
    const result = scenario([...rows, callback("msg_other_notice", { child: other }), assistant("msg_answer2"), idle("msg_final_idle")], information)
    expect(result.state).toBe("terminal-merged")
    expect(result.assistant).toBeUndefined()
    expect(result.proof?.effectiveUserID).toBe("msg_U2")
  })
  test("multiple absorbing users close only at the effective absorber", () => {
    const result = scenario([user(), launch(), user("msg_U2"), user("msg_U3"), callback(), assistant("msg_A3"), idle()])
    expect(result.state).toBe("terminal-merged")
    expect(result.proof?.absorbedBy).toBe("msg_U2")
    expect(result.proof?.effectiveUserID).toBe("msg_U3")
    expect(result.assistant).toBeUndefined()
  })
  test("terminal no-answer period is not successful empty output", () => {
    const result = scenario([user(), idle()])
    expect(result.state).toBe("terminal-detached")
    expect(result.outcome).toBe("no-integrated-reply")
    expect(result.assistant).toBeUndefined()
  })
  test("returns one canonical own final; earlier answers remain identified evidence", () => {
    const result = scenario([user(), assistant("msg_earlier"), synthetic("msg_continue"), assistant("msg_final"), idle()])
    expect(result.assistant?.id).toBe("msg_final")
    expect(result.earlier).toEqual(["msg_earlier"])
    expect(result.assistant?.content).toEqual(assistant("msg_final").content)
  })
  test("first own close is stable under native-valid appended users/restarts/async activity; no borrowed reply", () => {
    const prefix = [user(), launch(), callback(), assistant("msg_own_answer"), idle("msg_first_close")]
    const appended = [user("msg_later_user"), synthetic("msg_new_restart", { notice: "restart" }),
      assistant("msg_later_launch", { finish: "tool-calls", content: [tool({ child: "ses_later", notification: "msg_later_notice", input: { sessionID: "ses_later", async: true } })] }),
      callback("msg_later_notice", { child: "ses_later" }), assistant("msg_borrowed"), idle("msg_later_close")]
    for (let count = 0; count <= appended.length; count++) {
      const result = scenario([...prefix, ...appended.slice(0, count)])
      expect(result.assistant?.id).toBe("msg_own_answer")
      expect(result.proof?.closureID).toBe("msg_first_close")
    }
  })
})

describe("native synthetics, exact launches, joins and resumptions", () => {
  test("ordinary native control/synthetic/shell rows are passive for attribution", () => {
    const controls: Message[] = [
      synthetic("msg_restart", { notice: "restart" }), synthetic("msg_stream"), synthetic("msg_output_limit"),
      synthetic("msg_instruction", { instruction: true }), synthetic("msg_plan"), synthetic("msg_background", { source: "background" }),
      synthetic("msg_stored_context", { stored_notice: { producer: "fixture", key: "context", kind: "context" } }),
      message({ id: "msg_system", type: "system", text: "fixture system update", time: { created: 200 } }),
      message({ id: "msg_skill", type: "skill", skill: "fixture-skill", name: "fixture", text: "fixture skill text", time: { created: 200 } }),
      message({ id: "msg_shell", type: "shell", shellID: "sh_fixture", command: "fixture command", status: "exited", exit: 0, time: { created: 200, completed: 201 } }),
      message({ id: "msg_model", type: "model-switched", model: MODEL, time: { created: 200 } }),
      message({ id: "msg_agent", type: "agent-switched", agent: "fixture-agent", time: { created: 200 } }),
      message({ id: "msg_location", type: "location-switched", location: { directory: PROJECT }, time: { created: 200 } }),
      message({ id: "msg_compaction", type: "compaction", status: "completed", reason: "manual", summary: "fixture summary", time: { created: 200 } }),
    ]
    const result = scenario([user(), ...controls, assistant("msg_answer"), idle()])
    expect(result.state).toBe("terminal")
    expect(result.assistant?.id).toBe("msg_answer")
  })
  test("joined receipt creates no second debt; a later started resume creates a new one", () => {
    const join = assistant("msg_join", { finish: "tool-calls", content: [tool({ id: "call_join", receipt: "joined-async", input: { sessionID: CHILD } })] })
    const rows = [user(), launch(), join, callback(), assistant("msg_resume", { finish: "tool-calls", content: [tool({
      id: "call_resume", notification: "msg_resume_notice", input: { sessionID: CHILD, async: true } })] }), assistant("msg_yield"), idle("msg_owed")]
    expect(terminal(scenario(rows))).toBe(false)
    const result = scenario([...rows, callback("msg_resume_notice"), assistant("msg_answer"), idle()], facts(), true)
    expect(result.state).toBe("terminal")
    expect(result.proof?.callbackIDs).toEqual(["msg_notice", "msg_resume_notice"])
    expect(result.proof?.dispatchMessageIDs).toEqual(["msg_launch", "msg_resume"])
    expect(launchOf(join.content[0]!)).toBeUndefined()
  })
  test("joined-sync alongside a source-proved foreground completion is not invented async debt", () => {
    const part = tool({ id: "call_foreground", nested: "completed", notification: null, receipt: null, input: { sessionID: CHILD, async: false } })
    const information = facts({ child: sessionInfo(CHILD, { parentID: ROOT, callMessage: "msg_parallel", callID: "call_foreground" }) })
    const rows = [user(), assistant("msg_parallel", { finish: "tool-calls", content: [part,
      tool({ id: "call_join", receipt: "joined-sync", notification: null, input: { sessionID: CHILD } })] }), assistant("msg_answer"), idle()]
    expect(scenario(rows, information).state).toBe("terminal")
  })
  test("same-row attached-return join BEFORE its resumed started/released receipt has one unique obligation", () => {
    for (const receipt of ["started", "released"] as const) {
      const old = assistant("msg_old_create", { finish: "tool-calls", content: [tool({ id: "call_old", nested: "completed", notification: null, receipt: null,
        input: { agent: "fixture-agent", prompt: "fixture original foreground input", description: "fixture", async: false } })] })
      const information = facts({ child: sessionInfo(CHILD, { parentID: ROOT, callMessage: old.id, callID: "call_old" }) })
      const join = tool({ id: "call_join", receipt: "joined-async", notification: null, input: { sessionID: CHILD, async: true } })
      const started = tool({ id: "call_resume", receipt, notification: "msg_current_notice", input: { sessionID: CHILD, async: receipt === "started" } })
      const row = assistant("msg_parallel", { finish: "tool-calls", content: [join, started] })
      const rows = [user("msg_old"), old, assistant("msg_old_answer"), idle("msg_old_idle"), user(), row,
        callback("msg_current_notice"), assistant("msg_answer"), idle()]
      assertConformance(oracle, rows)
      const result = scenario(rows, information, true)
      expect(result.assistant?.id).toBe("msg_answer")
      expect(result.proof?.dispatchMessageIDs).toEqual([row.id])
      expect(result.proof?.callbackIDs).toEqual(["msg_current_notice"])
      const earlier = assistant("msg_old_create", { finish: "tool-calls", content: [tool({ id: "call_old", notification: "msg_older_notice" })] })
      const ambiguous = [user("msg_old"), earlier, assistant("msg_old_yield"), idle("msg_old_idle"), user(), row,
        callback("msg_current_notice"), assistant("msg_answer"), idle()]
      expect(scenario(ambiguous, information, true).state).toBe("unknown")
      // Non-attached-return receipt branch CAN supply notificationID, which discriminates the generation.
      const exact = assistant(row.id, { finish: "tool-calls", content: [{ ...join, state: {
        ...join.state, metadata: { ...join.state.metadata, notificationID: "msg_current_notice" } } }, started] })
      expect(scenario(ambiguous.map((item) => item.id === row.id ? exact : item), information, true).assistant?.id).toBe("msg_answer")
    }
  })
  test("source-proved failed/cancelled foreground sibling plus joined-sync is not missing async debt or global failure", () => {
    for (const cause of [`Subagent failed (sessionID: ${CHILD}).\nCause: fixture child failure`, `Subagent cancelled (sessionID: ${CHILD})`]) {
      const failed = tool({ id: "call_foreground", status: "error", child: null, notification: null, receipt: null,
        input: { sessionID: CHILD, async: false }, error: { type: "tool.execution", message: cause } })
      failed.state.metadata = {}; failed.executed = true
      const join = tool({ id: "call_join", receipt: "joined-sync", notification: null, input: { sessionID: CHILD, async: false } })
      const rows = [user(), assistant("msg_parallel", { finish: "tool-calls", content: [join, failed] }), assistant("msg_answer"), idle()]
      assertConformance(oracle, rows)
      const result = scenario(rows)
      expect(result.assistant?.id).toBe("msg_answer")
      expect(result.outcome).toBe("succeeded")
      expect(result.failure).toBeUndefined()
      expect(result.proof?.callbackIDs).toEqual([])
      for (const error of [{ type: "aborted", message: `Tool execution interrupted: subagent (sessionID: ${CHILD})` },
        { type: "tool.execution", message: "generic failure before outcome; not a completed invocation proof" }]) {
        const unknown = assistant("msg_parallel", { finish: "tool-calls", content: [join, { ...failed, state: { ...failed.state, error } }] })
        expect(scenario(rows.map((item) => item.id === unknown.id ? unknown : item), facts(), true).state).toBe("unknown")
      }
    }
  })
  test("exact inherited join is verified against older dispatch/parent/call, not arbitrary old activity", () => {
    const rows = [user("msg_old"), launch(), user(), assistant("msg_join", { finish: "tool-calls", content: [tool({
      id: "call_join", receipt: "joined-async", input: { sessionID: CHILD } })] }), assistant("msg_yield"), idle("msg_owed"),
      callback(), assistant("msg_answer"), idle()]
    const result = scenario(rows, facts(), true)
    expect(result.state).toBe("terminal")
    expect(result.proof?.dispatchMessageIDs).toContain("msg_launch")
    const unrelated = scenario([user("msg_old"), launch(), user(), assistant("msg_answer"), idle()])
    expect(unrelated.state).toBe("terminal") // No join/carry: old unrelated work is not newly owned.
  })
  test("ambiguous/missing inherited receipt stays unknown, without a blanket supplement detector", () => {
    const rows = [user(), assistant("msg_join", { finish: "tool-calls", content: [tool({
      notification: null, receipt: "joined-async", input: { sessionID: CHILD } })] }), assistant("msg_answer"), idle()]
    expect(scenario(rows, facts(), true).state).toBe("unknown")
  })
  test("early reply never discharges final debt, even when it says completed", () => {
    const rows = [user(), launch(tool({ notification: null })), callback("msg_early", { early: "msg_reply" }), assistant("msg_yield"), idle()]
    expect(terminal(scenario(rows))).toBe(false)
    expect(scenario(rows).proof).toBeUndefined()
    expect(scenario([...rows, callback(), assistant("msg_final"), idle("msg_final_idle")]).assistant?.id).toBe("msg_final")
  })
  test("wrong child/parent/call, missing both identities and conflicting terminal rows stay unknown", () => {
    expect(scenario([user(), launch(), callback("msg_notice", { child: "ses_wrong" }), assistant("msg_answer"), idle()]).state).toBe("unknown")
    expect(scenario([user(), launch(), callback(), assistant("msg_answer"), idle()], facts({
      child: sessionInfo(CHILD, { parentID: "ses_other_parent", callMessage: "msg_launch" }) })).state).toBe("unknown")
    expect(scenario([user(), launch(), callback(), assistant("msg_answer"), idle()], facts({
      child: sessionInfo(CHILD, { parentID: ROOT, callMessage: "msg_wrong_call" }) })).state).toBe("unknown")
    expect(scenario([user(), launch(tool({ child: null, notification: null })), assistant("msg_answer"), idle()],
      { children: {}, childrenComplete: false, inbox: [], active: {} }).state).toBe("unknown")
    const rows = [user(), launch(tool({ notification: null })), callback("msg_first"), callback("msg_duplicate"), assistant("msg_answer"), idle()]
    expect(scenario(rows).state).toBe("unknown")
  })
})

describe("passive ending and crash-lost receipt reconstruction", () => {
  test("own/absorbed finished or failed STEP plus passive callback is NOT a period end without idle", () => {
    for (const absorbed of [false, true]) for (const pending of [false, true]) for (const failed of [false, true]) {
      const step = assistant("msg_shutdown_step", failed ? { finish: "error", error: { type: "network", message: "fixture step failed" } } : {})
      const rows = [user(), launch(), ...(absorbed ? [assistant("msg_own_yield"), user("msg_U2")] : []), step]
      const information = facts({ inbox: pending ? [pendingCallback("msg_notice", { state: "cancelled" })] : [] })
      const history = pending ? rows : [...rows, callback("msg_notice", { passive: true, state: "cancelled" })]
      const result = scenario(history, information)
      expect(terminal(result)).toBe(false)
      expect(result.assistant).toBeUndefined()
      // Positive opposite: an actual subsequent period-end can close; uncertainty is not a frozen mark.
      expect(terminal(scenario([...history, idle("msg_actual_period_end", "interrupted")], information))).toBe(true)
    }
  })
  test("old idle cannot close a resumed/shutdown period; nonpassive callback/restart does not prove no continuation", () => {
    const before = [user(), launch(), assistant("msg_yield"), idle("msg_prior_idle")]
    expect(terminal(scenario([...before, assistant("msg_resumed_final"), callback("msg_notice", { passive: true })]))).toBe(false)
    expect(terminal(scenario([...before, synthetic("msg_restart", { notice: "restart" }), callback("msg_notice", { passive: true })]))).toBe(false)
    expect(terminal(scenario([...before, callback()]))).toBe(false)
    expect(terminal(scenario([user(), launch(), synthetic("msg_restart1", { notice: "restart" }), assistant("msg_yield"),
      idle("msg_prior_idle"), synthetic("msg_restart2", { notice: "restart" }), callback("msg_notice", { passive: true })]))).toBe(false)
  })
  test("history stored callback is terminal fact without invented integrated answer", () => {
    const result = scenario([user(), launch(), assistant("msg_yield"), idle("msg_stopped", "interrupted"),
      callback("msg_notice", { passive: true, state: "cancelled" })])
    expect(result.state).toBe("terminal-detached")
    expect(result.assistant).toBeUndefined()
    expect(result.proof?.passive).toBe(true)
    expect(result.proof?.closureID).toBe("msg_notice")
    expect(result.delegationOutcomes).toEqual([{ notificationID: "msg_notice", childID: CHILD, state: "cancelled", pending: false }])
  })
  test("pending passive callback closes with positive evidence + no execution/runnable input", () => {
    const rows = [user(), launch(), assistant("msg_yield"), idle("msg_stopped", "interrupted")]
    const result = scenario(rows, facts({ inbox: [pendingCallback("msg_notice", { state: "error" })] }))
    expect(result.state).toBe("terminal-detached")
    expect(result.proof?.pendingCallbackIDs).toEqual(["msg_notice"])
    expect(result.proof?.messageIDs).not.toContain("msg_notice")
    expect(result.proof?.closureID).toBe("msg_notice")
    expect(result.delegationOutcomes?.[0]?.state).toBe("error")
    expect(result.assistant).toBeUndefined()
    expect(terminal(scenario(rows, facts()))).toBe(false) // Empty inbox / inactive alone proves nothing.
    expect(terminal(scenario(rows, facts({ inbox: [pendingCallback()], active: { [ROOT]: { type: "running" } } })))).toBe(false)
    expect(terminal(scenario(rows, facts({ inbox: [pendingCallback(), inboxItem("msg_new_input")] })))).toBe(false)
    expect(terminal(scenario(rows, facts({ inbox: [pendingCallback(), inboxItem("msg_bad_marker", {
      type: "synthetic", metadata: { stored_notice: {} } })] })))).toBe(false)
  })
  test("absorbed work needs an effective absorber boundary even after pending passive discharge", () => {
    const base = [user(), launch(), user("msg_U2")]
    const information = facts({ inbox: [pendingCallback("msg_notice", { state: "cancelled" })] })
    expect(terminal(scenario(base, information))).toBe(false)
    const result = scenario([...base, assistant("msg_A2_yield"), idle("msg_absorber_stopped", "interrupted")], information)
    expect(result.state).toBe("terminal-merged")
    expect(result.proof?.effectiveUserID).toBe("msg_U2")
    expect(result.assistant).toBeUndefined()
  })
  test("early or malformed pending notice cannot discharge", () => {
    const rows = [user(), launch(tool({ notification: null })), assistant("msg_yield"), idle()]
    expect(terminal(scenario(rows, facts({ inbox: [pendingCallback("msg_early", { early: "msg_old_reply" })] })))).toBe(false)
    const bad = pendingCallback()
    bad.payload.metadata = { source: "subagent", childID: CHILD, state: "completed", stored_notice: { producer: "subagent", key: "msg_other", kind: "event" } }
    expect(scenario(rows, facts({ inbox: [bad] })).state).toBe("unknown")
  })
  test("receipt-lost interrupted call uses durable creating-call child, not a title", () => {
    const stale = tool({ status: "error", child: null, notification: null, receipt: null,
      input: { agent: "fixture-agent", description: "fixture", prompt: "fixture", async: true } })
    stale.state.metadata = {}
    const rows = [user(), assistant("msg_launch", { finish: null, content: [stale] }), synthetic("msg_restart", { notice: "restart" }),
      assistant("msg_recovered_yield"), idle("msg_owed")]
    expect(scenario(rows).state).toBe("unknown")
    expect(scenario(rows).diagnostic).toContain("exact terminal callback")
    expect(scenario(rows, { children: {}, childrenComplete: true, inbox: [], active: {} }).state).toBe("unknown")
    const result = scenario([...rows, callback(), assistant("msg_integrated"), idle("msg_done")])
    expect(result.state).toBe("terminal")
    expect(result.assistant?.id).toBe("msg_integrated")
  })
  test("ordinary foreground crash has NO presumed callback; child idle/parent final do not erase public ambiguity", () => {
    const stale = tool({ status: "error", child: null, notification: null, receipt: null, input: {
      agent: "fixture-agent", description: "fixture", prompt: "fixture", async: false } })
    stale.state.metadata = {}
    const rows = [user(), assistant("msg_launch", { finish: null, content: [stale] }), synthetic("msg_restart", { notice: "restart" }),
      assistant("msg_yield"), idle("msg_old_idle")]
    // No synthetic callback is appended: ordinary foreground Job.attach has no notification record.
    // Core releases/settles its child claims; /active absence cannot rule out the adjacent promotion crash window.
    const result = scenario(rows)
    expect(result.state).toBe("unknown")
    expect(result.assistant).toBeUndefined()
    expect(result.diagnostic).toContain("not promised")
    expect(terminal(scenario([...rows, callback("msg_early", { early: "msg_old" })]))).toBe(false)
  })
  test("foreground promoted durably BEFORE directive/receipt: later exact callback resolves, but absence stays unknown", () => {
    // job.backgroundAll -> markBackground -> persistBackground precedes Session.background.synthetic.
    // Projection before the callback can be IDENTICAL to the ordinary foreground case above. No directive is invented.
    const stale = tool({ status: "error", child: null, notification: null, receipt: null, input: {
      agent: "fixture-agent", description: "fixture", prompt: "fixture", async: false } })
    stale.state.metadata = {}
    const before = [user(), assistant("msg_launch", { finish: null, content: [stale] }), synthetic("msg_restart", { notice: "restart" }),
      assistant("msg_yield"), idle("msg_old_idle")]
    expect(scenario(before).state).toBe("unknown")
    const after = scenario([...before, callback("msg_promoted_terminal", { passive: true, state: "cancelled" })])
    expect(after.state).toBe("terminal-detached")
    expect(after.proof?.callbackIDs).toEqual(["msg_promoted_terminal"])
    expect(after.assistant).toBeUndefined()
  })
  test("explicit released receipt has a real background obligation/callback, with no ordinary-sync promise", () => {
    const rows = [user(), launch(tool({ receipt: "released", input: { agent: "fixture-agent", async: false } })),
      assistant("msg_yield"), idle("msg_released_idle"), callback("msg_notice", { passive: true, state: "completed" })]
    const result = scenario(rows)
    expect(result.state).toBe("terminal-detached")
    expect(result.proof?.callbackIDs).toEqual(["msg_notice"])
  })
  test("multiple crashes/lost calls for one resumed child never silently collapse by childID", () => {
    const lost = (id: string, callID: string) => {
      const part = tool({ id: callID, status: "error", child: null, notification: null, receipt: null,
        input: { sessionID: CHILD, async: true }, error: { type: "aborted", message: `Tool execution interrupted: subagent (sessionID: ${CHILD})` } })
      part.state.metadata = {}; part.executed = true
      return assistant(id, { finish: null, content: [part] })
    }
    const first = lost("msg_lost1", "call_lost1")
    const second = lost("msg_lost2", "call_lost2")
    const restarts = [first, synthetic("msg_restart1", { notice: "restart" }), second, synthetic("msg_restart2", { notice: "restart" })]
    const one = [user(), ...restarts, callback("msg_terminal1"), assistant("msg_not_proved"), idle()]
    assertConformance(oracle, one, mirror, [], [{ childID: CHILD }, { childID: CHILD }])
    expect(oracle.native.select(oracle.decode(one), [], [{ childID: CHILD }, { childID: CHILD }]).answer).toBe(false)
    expect(scenario(one).state).toBe("unknown")
    expect(scenario(one).diagnostic).toContain("indeterminate recovered obligations")
    expect(scenario(one).proof).toBeUndefined()
    // Child-only messages cannot identify which interrupted calls were joins versus separate generations.
    expect(scenario([...one, callback("msg_terminal2"), assistant("msg_still_indeterminate"), idle("msg_later_idle")]).state).toBe("unknown")
    const prefix = [user("msg_old"), ...restarts, assistant("msg_old_yield"), idle("msg_old_owed"), user(),
      assistant("msg_join", { finish: "tool-calls", content: [tool({ notification: null, receipt: "joined-async", input: { sessionID: CHILD } })] }),
      callback("msg_terminal1"), assistant("msg_not_proved"), idle()]
    expect(scenario(prefix, facts(), true).state).toBe("unknown") // The inherited-prefix reconstruction must not dedup either.
    const partial = [user(), launch(tool({ notification: "msg_recorded", input: { sessionID: CHILD, async: true } })),
      first, synthetic("msg_restart1", { notice: "restart" }), callback("msg_recorded"), assistant("msg_not_proved"), idle()]
    expect(terminal(scenario(partial))).toBe(false) // A known receipt cannot erase a DIFFERENT receipt-lost call to its child.
    // Stronger SOURCE-VALID variant: actual started receipts identify separate generations; no private Job read or fabricated callback.
    const recorded = [user(), assistant("msg_started1", { finish: "tool-calls", content: [tool({ notification: "msg_generation1", input: { sessionID: CHILD, async: true } })] }),
      synthetic("msg_restart1", { notice: "restart" }), assistant("msg_started2", { finish: "tool-calls", content: [tool({
        notification: "msg_generation2", id: "call_resume2", input: { sessionID: CHILD, async: true } })] }), synthetic("msg_restart2", { notice: "restart" }),
      callback("msg_generation1"), assistant("msg_yield"), idle("msg_owed")]
    expect(terminal(scenario(recorded))).toBe(false)
    const complete = [...recorded, callback("msg_generation2"), assistant("msg_integrated"), idle("msg_complete")]
    assertConformance(oracle, complete)
    expect(scenario(complete).assistant?.id).toBe("msg_integrated")
  })
  test("same-ID retry clears transient finish/error; failure is not frozen before closure", async () => {
    const failed = assistant("msg_mutable", { finish: "error", error: { type: "network", message: "transient fixture" } })
    const before = [user(), failed]
    expect(terminal(scenario(before))).toBe(false)
    const open = assistant("msg_mutable", { finish: null, completed: null })
    const completed = assistant("msg_mutable")
    const transport = memoryTransport([user(), open])
    const refreshed = await refreshTail(transport.transport, snapshot(before))
    expect(refreshed?.messages.at(-1)?.time.completed).toBeUndefined()
    transport.state.rows = [user(), completed, idle()]
    const after = await refreshTail(transport.transport, refreshed!)
    expect(scenario(after!.messages).assistant?.id).toBe("msg_mutable")
  })
  test("native controlling failure facts preserve partial own work, never refused text", () => {
    const refused = assistant("msg_refused", { finish: "content-filter", content: [
      { type: "text", text: "REFUSED-CONTENT-SENTINEL" }, { type: "reasoning", text: "REFUSED-REASONING-SENTINEL" }] })
    const result = scenario([user(), assistant("msg_partial"), refused, idle("msg_failure", "failed")])
    expect(result.outcome).toBe("failed")
    expect(result.assistant).toBeUndefined()
    expect(result.failure).toContain("Reply msg_partial")
    expect(result.failure).not.toContain("REFUSED-CONTENT")
    expect(result.failure).not.toContain("REFUSED-REASONING")
    expect(evidence(refused)).not.toHaveProperty("text")
    expect(controlling([refused, assistant("msg_recovered")])).toBeUndefined()
  })
})

describe("native pagination, completeness, anchor and bounded proof refresh", () => {
  test("exact root older than 1000 rows; descend next cursors then reverse stored order", async () => {
    const rows = [user(), ...Array.from({ length: 1001 }, (_, index) => synthetic(`msg_control_${index}`, undefined, 1001 - index)), assistant("msg_answer"), idle()]
    oracle.decode(rows)
    const fixture = memoryTransport(rows)
    const result = await readSnapshot(fixture.transport, ROOT, "msg_U1")
    expect(result.complete).toBe(true)
    expect(result.pages).toBe(6)
    expect(result.messages).toEqual(rows)
    const queries = fixture.calls.filter((call) => call.operation === "messages").map((call) => call.query as Bag)
    expect(queries[0]).toEqual({ limit: 200, order: "desc" })
    expect(queries.slice(1).every((query) => query.limit === 200 && typeof query.cursor === "string" && query.order === undefined)).toBe(true)
    expect(scenario(result.messages).assistant?.id).toBe("msg_answer")
  })
  test("short page cursor is not end proof; full inherited lookback needs terminal empty + stable anchor", async () => {
    const rows = [user("msg_old"), launch(), user(), assistant("msg_join", { finish: "tool-calls", content: [tool({
      receipt: "joined-async", notification: null, input: { sessionID: CHILD } })] }), assistant("msg_yield")]
    oracle.decode(rows)
    const fixture = memoryTransport(rows)
    const result = await readSnapshot(fixture.transport, ROOT, "msg_U1")
    expect(result.complete).toBe(true)
    expect(result.prefixComplete).toBe(true)
    expect(result.pages).toBe(2)
    expect(fixture.calls.at(-1)).toEqual({ operation: "exact", id: "msg_old" })
  })
  test("exact callback + closed own interval stops lookback before a later unrelated inherited join", async () => {
    const prefix = [user("msg_old"), ...Array.from({ length: 600 }, (_, index) => synthetic(`msg_irrelevant_${index}`))]
    const rows = [...prefix, user(), launch(), callback(), assistant("msg_answer"), idle("msg_own_close"), user("msg_later_user"),
      assistant("msg_later_join", { finish: "tool-calls", content: [tool({ child: "ses_later_child", notification: null,
        receipt: "joined-async", input: { sessionID: "ses_later_child" } })] })]
    oracle.decode(rows)
    const fixture = memoryTransport(rows, { children: Object.values(facts().children) })
    const bounded = await readSnapshot(fixture.transport, ROOT, "msg_U1")
    expect(bounded.complete).toBe(true)
    expect(bounded.pages).toBe(1)
    const information = await loadFacts(fixture.transport, bounded)
    expect(collectInterval(bounded, information).assistant?.id).toBe("msg_answer")
    expect(fixture.calls.some((call) => call.operation === "session" && call.id === "ses_later_child")).toBe(false)
    const conflicting = memoryTransport(rows.map((item) => item.id === "msg_notice" ? callback("msg_notice", { child: "ses_wrong" }) : item))
    expect((await readSnapshot(conflicting.transport, ROOT, "msg_U1")).pages).toBeGreaterThan(1)
  })
  test("missing cursor anchor is not an empty-history proof", async () => {
    const fixture = memoryTransport([synthetic("msg_anchor"), synthetic("msg_newest")])
    fixture.state.missing.add("msg_anchor")
    const result = await readSnapshot(fixture.transport, ROOT, "msg_missing")
    expect(result.complete).toBe(false)
    expect(result.diagnostic).toContain("anchor")
    expect(fixture.calls.some((call) => call.operation === "exact")).toBe(true)
  })
  test("changed terminal anchor, repeated cursor and changed duplicate fail incomplete", async () => {
    const changed = memoryTransport([synthetic("msg_anchor")])
    changed.state.changeAnchor = "msg_anchor"
    expect((await readSnapshot(changed.transport, ROOT, "msg_missing")).complete).toBe(false)
    const repeated = memoryTransport(Array.from({ length: 500 }, (_, index) => synthetic(`msg_${index}`)))
    repeated.state.repeat = true
    expect((await readSnapshot(repeated.transport, ROOT, "msg_missing")).diagnostic).toContain("cursor")
    const base = memoryTransport([synthetic("msg_anchor")])
    let calls = 0
    const duplicated: Transport = { ...base.transport, messages: async () => ({ data: [synthetic("msg_anchor", { revision: calls++ })], cursor: { previous: "p", next: String(calls) } }) }
    expect((await readSnapshot(duplicated, ROOT, "msg_missing")).diagnostic).toContain("changed duplicate")
  })
  test("cursor disappearance/failing page and unscoped exact IDs never become complete", async () => {
    const base = memoryTransport([synthetic("msg_other_session")])
    const failing: Transport = { ...base.transport, messages: async () => { throw new Error("fixture page unavailable") } }
    expect((await readSnapshot(failing, ROOT, "msg_U1")).complete).toBe(false)
    expect((await readSnapshot(base.transport, ROOT, "msg_U1")).complete).toBe(false)
    expect(() => page({ data: [user()], cursor: {} }, message)).toThrow()
  })
  test("proof refresh catches same-ID drift; unrelated active session does not invalidate own close", async () => {
    const rows = [user(), assistant("msg_answer"), idle()]
    const fixture = memoryTransport(rows)
    const information = facts()
    const result = scenario(rows, information)
    expect(await refreshProof(fixture.transport, snapshot(rows), information, result.proof!)).toBe(true)
    fixture.state.active = { ses_other_location: { type: "running" } }
    expect(await refreshProof(fixture.transport, snapshot(rows), information, result.proof!)).toBe(true)
    fixture.state.rows = [...rows, synthetic("msg_other_wake"), assistant("msg_unrelated_in_progress", { finish: null, completed: null })]
    expect(await refreshProof(fixture.transport, snapshot(rows), information, result.proof!)).toBe(true)
    fixture.state.rows = [user(), assistant("msg_answer", { finish: null, completed: null }), idle()]
    expect(await refreshProof(fixture.transport, snapshot(rows), information, result.proof!)).toBe(false)
  })
  test("pending callback is refreshed in inbox, not incorrectly required at exact message GET", async () => {
    const rows = [user(), launch(), assistant("msg_yield"), idle("msg_stopped", "interrupted")]
    const information = facts({ inbox: [pendingCallback()] })
    const result = scenario(rows, information)
    const fixture = memoryTransport(rows, { inbox: information.inbox, children: Object.values(information.children) })
    expect(await refreshProof(fixture.transport, snapshot(rows), information, result.proof!)).toBe(true)
    fixture.state.inbox = []
    expect(await refreshProof(fixture.transport, snapshot(rows), information, result.proof!)).toBe(false)
  })
  test("bounded tail refresh has eight-message overlap and recollects rather than paging under lock", async () => {
    const rows = [user(), ...Array.from({ length: 20 }, (_, index) => synthetic(`msg_${index}`))]
    const fixture = memoryTransport([...rows, synthetic("msg_new")])
    expect((await refreshTail(fixture.transport, snapshot(rows)))?.messages.at(-1)?.id).toBe("msg_new")
    fixture.state.rows.push(...Array.from({ length: 17 }, (_, index) => synthetic(`msg_overflow_${index}`)))
    expect(await refreshTail(fixture.transport, snapshot(rows))).toBeUndefined()
    expect(fixture.calls.filter((call) => call.operation === "messages").every((call) => (call.query as Bag).limit === 16)).toBe(true)
  })
  test("same-ID tool pushed outside 16-row tail by passive notices converges without full recollection", async () => {
    const notices = Array.from({ length: 24 }, (_, index) => synthetic(`msg_passive_${index}`, {
      stored_notice: { producer: "fixture", key: `passive_${index}`, kind: "context" } }))
    const invocation = { agent: "fixture-agent", description: "fixture", prompt: "fixture foreground child", async: false }
    const part = tool({ status: "running", input: invocation })
    part.state.metadata = {} // Native Tool.called starts with {}, not ephemeral progress or an async receipt.
    const running = assistant("msg_launch", { finish: null, completed: null, content: [part] })
    const fixture = memoryTransport([user(), running, ...notices])
    const first = await readSnapshot(fixture.transport, ROOT, "msg_U1")
    expect(terminal(scenario(first.messages))).toBe(false)
    const completed = assistant("msg_launch", { finish: "tool-calls", content: [tool({ nested: "completed", notification: null, receipt: null, input: invocation })] })
    fixture.state.rows = [user(), completed, ...notices, assistant("msg_integrated"), idle()]
    oracle.decode(fixture.state.rows)
    const refreshed = await refreshTail(fixture.transport, first)
    expect(refreshed?.messages.find((row) => row.id === "msg_launch")).toEqual(completed)
    expect(scenario(refreshed!.messages).assistant?.id).toBe("msg_integrated")
    expect(fixture.calls.filter((call) => call.operation === "exact").map((call) => call.id)).toEqual(["msg_launch"])
    expect(fixture.calls.filter((call) => call.operation === "messages" && (call.query as Bag).limit === 200)).toHaveLength(1)
  })
  test("current error/retry outside tail is exact-refreshed even before it can produce terminal proof", async () => {
    const notices = Array.from({ length: 24 }, (_, index) => synthetic(`msg_retry_notice_${index}`))
    const failed = assistant("msg_retry", { finish: "error", error: { type: "network", message: "fixture retry" },
      retry: { attempt: 1, at: 600, error: { type: "network", message: "fixture retry" } } })
    const first = snapshot([user(), failed, ...notices])
    const open = assistant("msg_retry", { finish: null, completed: null, stamp: 800 })
    const fixture = memoryTransport([user(), open, ...notices])
    const active = await refreshTail(fixture.transport, first)
    expect(active?.messages.find((row) => row.id === "msg_retry")).toEqual(open)
    expect(terminal(scenario(active!.messages))).toBe(false)
    fixture.state.rows = [user(), assistant("msg_retry", { stamp: 800 }), ...notices, idle()]
    const finished = await refreshTail(fixture.transport, active!)
    expect(scenario(finished!.messages).assistant?.id).toBe("msg_retry")
    fixture.state.missing.add("msg_retry")
    expect(await refreshTail(fixture.transport, first)).toBeUndefined()
    expect(await refreshTail({ ...fixture.transport, getMessage: async () => synthetic("msg_wrong_id") }, first)).toBeUndefined()
  })
  test("mutable refresh for an own proof excludes a deleted unrelated post-close current step", async () => {
    const rows = [user(), assistant("msg_answer"), idle("msg_own_close"), synthetic("msg_unrelated_wake"),
      assistant("msg_unrelated_current", { finish: null, completed: null }),
      ...Array.from({ length: 24 }, (_, index) => synthetic(`msg_later_${index}`))]
    const information = facts()
    const proof = scenario(rows, information).proof!
    const fixture = memoryTransport(rows)
    fixture.state.missing.add("msg_unrelated_current")
    expect(await refreshProof(fixture.transport, snapshot(rows), information, proof)).toBe(true)
    expect(fixture.calls.some((call) => call.operation === "exact" && call.id === "msg_unrelated_current")).toBe(false)
  })
  test("child creating-call scan is complete/cached; a wrong-parent row fails", async () => {
    const stale = tool({ status: "error", child: null, notification: null, receipt: null })
    stale.state.metadata = {}
    const rows = [user(), assistant("msg_launch", { finish: null, content: [stale] }), synthetic("msg_restart", { notice: "restart" })]
    const child = sessionInfo(CHILD, { parentID: ROOT, callMessage: "msg_launch" })
    oracle.decode(rows); oracle.session(child)
    const fixture = memoryTransport(rows, { children: [child] })
    const first = await loadFacts(fixture.transport, snapshot(rows))
    expect(first.childrenComplete).toBe(true)
    expect(first.childCensus?.limit).toBe(CHILD_CENSUS_LIMIT)
    expect((fixture.calls.find((call) => call.operation === "children")!.query as Bag).cursor).toBeUndefined()
    const scans = fixture.calls.filter((call) => call.operation === "children").length
    await loadFacts(fixture.transport, snapshot(rows), first)
    expect(fixture.calls.filter((call) => call.operation === "children").length).toBe(scans)
    fixture.state.children = [sessionInfo(CHILD, { parentID: "ses_wrong" })]
    await expect(loadFacts(fixture.transport, snapshot(rows))).rejects.toThrow("parent filter")
  })
  test("fresh interrupted running/streaming calls with atomic no-child proof do not invent recovered debt", async () => {
    for (const streamed of [false, true]) {
      const input = { agent: "fixture-agent", description: "fixture", prompt: "fresh call", async: true }
      const part = tool({ status: "error", child: null, notification: null, receipt: null, input })
      part.executed = false
      part.state.metadata = streamed ? { received_input: input } : {}
      // llm.settleStaleTools -> Tool.Failed -> ToolStateError. This is source-derived, not a captured runtime receipt.
      const rows = [user(), assistant("msg_fresh_call", { finish: null, content: [part] }),
        synthetic("msg_restart", { notice: "restart" }), assistant("msg_answer"), idle()]
      const fixture = memoryTransport(rows)
      const observed = await loadFacts(fixture.transport, snapshot(rows))
      const result = scenario(rows, observed)
      expect(result.assistant?.id).toBe("msg_answer")
      expect(result.proof?.noChildCalls).toEqual([{ messageID: "msg_fresh_call", callID: "call_launch" }])
      expect(result.proof?.messageIDs).toContain("msg_fresh_call")
      expect(await refreshProof(fixture.transport, snapshot(rows), observed, result.proof!)).toBe(true)
      fixture.state.children = [sessionInfo(CHILD, { parentID: ROOT, callMessage: "msg_fresh_call" })]
      expect(await refreshProof(fixture.transport, snapshot(rows), observed, result.proof!)).toBe(false)
      // A Boolean from a live cursor listing is NOT strong negative evidence.
      expect(terminal(scenario(rows, { children: {}, childrenComplete: true, inbox: [], active: {} }))).toBe(false)
    }
  })
  test("uncapped session API gives one atomic >200-child negative read; at cap/incomplete/raw resume remain UNKNOWN", async () => {
    const input = { agent: "fixture-agent", description: "fixture", prompt: "fresh", async: false }
    const part = tool({ status: "error", child: null, notification: null, receipt: null, input })
    const rows = [user(), assistant("msg_fresh_call", { finish: null, content: [part] }),
      synthetic("msg_restart", { notice: "restart" }), assistant("msg_answer"), idle()]
    const children = Array.from({ length: CHILD_CENSUS_LIMIT }, (_, index) => sessionInfo(`ses_unrelated_${index}`, { parentID: ROOT }))
    const fixture = memoryTransport(rows, { children: children.slice(0, 257) })
    const observed = await loadFacts(fixture.transport, snapshot(rows))
    expect(scenario(rows, observed).assistant?.id).toBe("msg_answer")
    const queries = fixture.calls.filter((call) => call.operation === "children")
    expect(queries).toHaveLength(1)
    expect(queries[0]!.query).toEqual({ parentID: ROOT, limit: CHILD_CENSUS_LIMIT, order: "desc" })
    const requests: URL[] = []
    const client = new NativeClient("http://127.0.0.1:28920", undefined, PROJECT, async (url) => {
      requests.push(new URL(url))
      return new Response(JSON.stringify({ data: children.slice(0, 257), cursor: { previous: "opaque-prev", next: "opaque-next" } }),
        { headers: { "Content-Type": "application/json" } })
    })
    expect((await readChildCensus(client, ROOT)).children).toHaveLength(257)
    expect(requests[0]!.searchParams.get("limit")).toBe("4096")
    expect(requests[0]!.searchParams.has("cursor")).toBe(false)
    await expect(client.messages(ROOT, { limit: CHILD_CENSUS_LIMIT })).rejects.toThrow("1..200")
    expect(requests).toHaveLength(1)
    fixture.state.children = children
    const capped = await loadFacts(fixture.transport, snapshot(rows))
    expect(terminal(scenario(rows, capped))).toBe(false)
    expect(scenario(rows, capped).diagnostic).toContain("capped/incomplete")
    await expect(loadFacts({ ...fixture.transport, sessions: async () => { throw new HttpError(503, "fixture census unavailable") } }, snapshot(rows))).rejects.toThrow("503")
    part.state.metadata = { received_text: '{"sessionID":"ses_partial' }
    expect(terminal(scenario(rows, observed))).toBe(false)
    part.state.metadata = {}
    part.state.input = { ...input, sessionID: CHILD }
    const explicit = scenario(rows, observed)
    expect(terminal(explicit)).toBe(false)
    expect(explicit.need?.childID).toBe(CHILD) // Existing/missing child is NOT a fresh no-child proof.
  })
  test("unrelated prefix/post-close children are not fetched or turned into this input's debt", async () => {
    const missing = "ses_unrelated_deleted_child"
    const rows = [user("msg_old"), assistant("msg_old_launch", { finish: "tool-calls", content: [tool({ child: missing })] }),
      user(), assistant("msg_answer"), idle(), synthetic("msg_other_wake"),
      assistant("msg_later_launch", { finish: "tool-calls", content: [tool({ child: missing, notification: "msg_later_notice" })] })]
    oracle.decode(rows)
    const fixture = memoryTransport(rows)
    const information = await loadFacts(fixture.transport, snapshot(rows))
    expect(fixture.calls.some((call) => call.operation === "session" || call.operation === "children")).toBe(false)
    expect(scenario(rows, information).assistant?.id).toBe("msg_answer")
  })
})

describe("exact admission: one POST and inbox-before-delivered proof", () => {
  test("pending durable receipt proves admission, not delivery or completion", async () => {
    const pending = inboxItem("msg_U1")
    oracle.inbox(pending)
    const fixture = memoryTransport([], { inbox: [pending] })
    expect(await confirmAdmission(fixture.transport, ROOT, "msg_U1")).toEqual({ state: "accepted", via: "inbox" })
    expect(fixture.calls.map((call) => call.operation)).toEqual(["inbox"])
  })
  test("promotion between probes is recovered, with inbox checked FIRST", async () => {
    const fixture = memoryTransport([])
    fixture.state.mutateAfterInbox = () => { fixture.state.rows = [user()] }
    expect(await confirmAdmission(fixture.transport, ROOT, "msg_U1")).toEqual({ state: "accepted", via: "message" })
    expect(fixture.calls.map((call) => call.operation)).toEqual(["inbox", "exact"])
  })
  test("404-only, failed inbox, wrong type and absent row remain unknown", async () => {
    const fixture = memoryTransport([])
    expect((await confirmAdmission(fixture.transport, ROOT, "msg_U1")).state).toBe("unknown")
    expect((await confirmAdmission({ ...fixture.transport, pending: async () => { throw new Error("fixture unavailable") } }, ROOT, "msg_U1")).state).toBe("unknown")
    fixture.state.rows = [synthetic("msg_U1")]
    expect((await confirmAdmission(fixture.transport, ROOT, "msg_U1")).state).toBe("unknown")
    fixture.state.inbox = [inboxItem("msg_U1", { type: "synthetic" })]
    expect((await confirmAdmission(fixture.transport, ROOT, "msg_U1")).state).toBe("unknown")
  })
})

// An in-process fetch stub, not a mock HTTP server. All files are below the parent's marked test root.
// An Interlink-owned scratch home (a C3 binding): CP-ocp-088 sends to it through the same path as any home.
async function serviceFixture(label: string) {
  const folder = join(scope.scratch, `${label}-${randomUUID()}`)
  const file = nativeFile(folder)
  await mkdir(join(folder, "state", "opencode"), { recursive: true })
  await mkdir(homeDirectory(folder), { recursive: true })
  const password = "SYNTHETIC-fixture-password-NOT-A-CREDENTIAL"
  const registration = { id: `fixture-${randomUUID()}`, version: "local", pid: 42510, url: "http://127.0.0.1:28920", password }
  await writeFile(file, JSON.stringify(registration), "utf8")
  const database = join(folder, "share", "fixture.db")
  await writeFile(join(folder, "test-root-owner.json"), JSON.stringify({ owner: "cp086-c1-fixture", purpose: "injected owned-scratch ledger fixture",
    retention: "parent test root retention", credential_free: true, database }))
  const build = fixtureBuild(), createdLaunch = fixtureLaunch(scope.scratch)
  const executable = createdLaunch.bun
  const runner = { pid: 42509, processStartedAtMs: 900, executable, commandLine: "fixture runner", parentPid: 42508 }
  const identity = { pid: registration.pid, processStartedAtMs: 1000, executable, commandLine: "fixture-bun.exe reviewed-cli-entry serve --service", parentPid: runner.pid }
  const lease = { instanceId: `inst_${randomUUID()}`, generation: `gen_${randomUUID()}`, creator: `owner_${randomUUID()}`, port: 28920, build, launch: createdLaunch,
    controlRoot: scope.control, spawnOperation: `op_${randomUUID()}`, state: "listening", nativeID: registration.id,
    allocator: { pid: 42508, processStartedAtMs: 800 }, spawnIntent: true, childSpawnIntent: true, runnerPid: runner.pid, runner,
    childPid: identity.pid, child: identity, handed: false, ptyShutdownUnconfirmed: false, createdAt: "fixture" }
  await writeFile(join(homeDirectory(folder), "servers.json"), JSON.stringify({ schemaVersion: 2, home: folder, database, revision: 0,
    current: lease.generation, generations: [lease], clients: [] }))
  const ledger = join(homeDirectory(folder), "work.json") // The retired work record: never written now.
  const calls: Array<{ method: string; path: string; query: URLSearchParams; headers: Headers; body?: Bag }> = []
  const sessions = new Map<string, Session>([[ROOT, sessionInfo()]])
  const history = new Map<string, Message[]>([[ROOT, []]])
  const pending = new Map<string, Inbox[]>([[ROOT, []]])
  const state = { dropCreate: false, dropPrompt: false, dropMetadata: false, beforeCreate: undefined as ((body: Bag) => Promise<void>) | undefined,
    v1: false, unauthorized: false, active: {} as Facts["active"],
    infoUrls: [] as string[], infoPID: registration.pid, infoVersion: registration.version,
    onWait: undefined as (() => void | Promise<void>) | undefined, beforePrompt: undefined as ((body: Bag) => Promise<void>) | undefined, clock: 0,
    dropBefore: 0, afterDrop: undefined as (() => Promise<void>) | undefined, activeFailures: 0,
    onActive: undefined as (() => Promise<void>) | undefined, onInbox: undefined as (() => Promise<void>) | undefined }
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } })
  const fetcher: Fetcher = async (input, init) => {
    const url = new URL(input)
    const headers = new Headers(init.headers)
    const body = typeof init.body === "string" ? record(JSON.parse(init.body)) : undefined
    const method = init.method ?? "GET"
    calls.push({ method, path: url.pathname, query: url.searchParams, headers, body })
    if (state.unauthorized || headers.get("authorization") !== `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`)
      return json({ _tag: "UnauthorizedError", message: `DO-NOT-ECHO-${password}` }, 401)
    if (url.pathname === "/api/info") return json(state.v1 ? { healthy: true, version: "v1" } :
      { version: state.infoVersion, pid: state.infoPID, urls: state.infoUrls, paths: { tmp: join(folder, "tmp") } })
    if (url.pathname === "/api/config") return json([]) // CP112: service has no configured work folder; watch retains its legacy root.
    if (url.pathname === "/api/session/active") {
      await state.onActive?.()
      if (state.activeFailures > 0) { state.activeFailures--; return json({ _tag: "Unavailable" }, 503) }
      return json({ data: state.active })
    }
    if (url.pathname === "/api/agent") return json({ location: { directory: PROJECT }, data: [{ id: "fixture-agent", name: "Fixture", description: "fixture" }] })
    if (url.pathname === "/api/session" && method === "POST") {
      await state.beforeCreate?.(body!)
      // Native contract at the pin (Session.create -> session.created -> row -> Session.Info): creation metadata is stored and returned.
      const created: Session = { ...sessionInfo(String(body!.id), { directory: String(record(body!.location)!.directory),
        agent: typeof body!.agent === "string" ? body!.agent : undefined, model: body!.model as Session["model"] }),
        ...(state.dropMetadata || !record(body!.metadata) ? {} : { metadata: record(body!.metadata) }) }
      oracle.session(created)
      sessions.set(created.id, created); history.set(created.id, []); pending.set(created.id, [])
      if (state.dropCreate) throw new Error(`fixture dropped create response ${password}`)
      return json({ data: created })
    }
    if (url.pathname === "/api/session") {
      const rows = [...sessions.values()].filter((row) => !url.searchParams.has("parentID") || row.parentID === url.searchParams.get("parentID"))
      return json({ data: rows, cursor: rows.length ? { previous: "opaque-previous", next: "opaque-next" } : {} })
    }
    if (url.pathname.includes("/experimental/session/") && url.pathname.endsWith("/wait")) {
      await state.onWait?.(); state.clock += 10
      return new Response(null, { status: 204 })
    }
    const match = /^\/api\/session\/([^/]+)(?:\/(.*))?$/.exec(url.pathname)
    if (!match) return json({ _tag: "NotFound" }, 404)
    const sessionID = decodeURIComponent(match[1]!)
    const info = sessions.get(sessionID)
    if (!info) return json({ _tag: "NotFound" }, 404)
    const rest = match[2]
    if (!rest) return json({ data: info })
    if (rest === "agent" && method === "POST") { sessions.set(sessionID, { ...info, agent: String(body!.agent) }); return new Response(null, { status: 204 }) }
    if (rest === "model" && method === "POST") { sessions.set(sessionID, { ...info, model: body!.model as Session["model"] }); return new Response(null, { status: 204 }) }
    if (rest === "prompt" && method === "POST") {
      if (state.dropBefore > 0) { state.dropBefore--; await state.afterDrop?.(); throw new Error(`fixture dropped prompt request ${password}`) }
      await state.beforePrompt?.(body!)
      // Native admission is idempotent by ID: a pending input with this ID answers again; nothing is appended.
      const accepted = pending.get(sessionID)?.find((row) => row.id === body!.id) ??
        { ...inboxItem(String(body!.id), { sessionID, text: String(body!.text) }), delivery: body!.delivery === "queue" ? "queue" as const : "steer" as const }
      oracle.inbox(accepted)
      if (!pending.get(sessionID)?.includes(accepted)) pending.set(sessionID, [...(pending.get(sessionID) ?? []), accepted])
      if (state.dropPrompt) throw new Error(`fixture dropped prompt response ${password}`)
      return json({ data: accepted })
    }
    if (rest === "inbox") { await state.onInbox?.(); return json({ data: pending.get(sessionID) ?? [] }) }
    if (rest.startsWith("message/")) {
      const id = decodeURIComponent(rest.slice(8))
      const found = history.get(sessionID)?.find((row) => row.id === id)
      return found ? json({ data: found }) : json({ _tag: "MessageNotFoundError" }, 404)
    }
    if (rest === "message") {
      const fixture = memoryTransport(history.get(sessionID) ?? [])
      const found = await fixture.transport.messages(sessionID, { limit: Number(url.searchParams.get("limit") ?? 50),
        ...(url.searchParams.has("cursor") ? { cursor: url.searchParams.get("cursor")! } : { order: (url.searchParams.get("order") ?? "desc") as "desc" | "asc" }) })
      // Native wire shape captured by the 2026-10-25 walk: an empty page carries null cursors.
      return json(found.data.length ? found : { data: [], cursor: { previous: null, next: null } })
    }
    return json({ _tag: "NotFound" }, 404)
  }
  const probes: Platform = { process: async (pid) => pid === identity.pid ? identity : undefined, listeners: async () => ({ known: true, pids: [registration.pid] }) }
  const target = await Target.connect(file, PROJECT, { probes, fetcher })
  return { folder, file, password, registration, calls, sessions, history, pending, state, fetcher, probes, process: identity, target, ledger }
}
type Fixture = Awaited<ReturnType<typeof serviceFixture>>
// The CLI against the fixture (injected HTTP/process evidence): its JSON documents, and its exit code or thrown error.
async function cli(fixture: Fixture, argv: string[], env: Record<string, string> = {}) {
  const printed: string[] = [], log = console.log, error = console.error
  const prior = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]))
  console.log = (value: unknown) => { printed.push(String(value)) }; console.error = () => {}
  Object.assign(process.env, env)
  try {
    const result = await main(argv, { probes: fixture.probes, fetcher: fixture.fetcher } as unknown as Runtime).catch((thrown: unknown) => thrown)
    return { result, out: printed.map((line) => JSON.parse(line) as Bag) }
  } finally {
    console.log = log; console.error = error
    for (const [key, value] of Object.entries(prior)) value === undefined ? delete process.env[key] : process.env[key] = value
  }
}
const owned = (fixture: Fixture) => ["--service-file", fixture.file, "--instance", fixture.target.address.instanceId, "--generation", fixture.target.address.generation]
// A receipt's recipe is run as a command line, never matched as a substring.
const recipe = (command: string) => {
  const words = [...command.matchAll(/'((?:[^']|'')*)'|(\S+)/g)].map((match) => match[1] !== undefined ? match[1].replaceAll("''", "'") : match[2]!)
  const driver = words.findIndex((word) => resolve(word) === resolve(DRIVER))
  if (driver < 0) throw new Error("receipt does not name this source driver")
  return words.slice(driver + 1)
}
const replace = (fixture: Fixture) => writeFile(fixture.file, JSON.stringify({ ...fixture.registration, id: `replacement-${randomUUID()}` }), "utf8")
const retiring = async (fixture: Fixture) => { // What retirement writes under the home lock before its final report.
  const path = join(homeDirectory(fixture.folder), "servers.json"), home = JSON.parse(await readFile(path, "utf8"))
  home.generations[0].state = "stopping"; home.revision++
  await writeFile(path, JSON.stringify(home), "utf8")
}

describe("C1 managed external HTTP and generation isolation; zero server lifecycle capability", () => {
  test("native info has empty/remote tunnel URLs; local PID/registration/listener identity still governs", async () => {
    const fixture = await serviceFixture("info-remote-urls") // Also exercises connect's global process.env before identity sampling.
    expect(fixture.state.infoUrls).toEqual([])
    await fixture.target.verify()
    fixture.state.infoUrls = ["https://remote.fixture.invalid/service", "https://another.fixture.invalid/"]
    await fixture.target.verify()
    fixture.state.infoPID++
    await expect(fixture.target.verify()).rejects.toThrow("registered PID")
    fixture.state.infoPID = fixture.registration.pid
    fixture.state.infoVersion = "different-declared-version"
    await expect(fixture.target.verify()).rejects.toThrow("registration version")
    fixture.state.infoVersion = fixture.registration.version
    await expect(Target.connect(fixture.file, PROJECT, { probes: { ...fixture.probes,
      listeners: async () => ({ known: true, pids: [fixture.registration.pid, 424244] }) }, fetcher: fixture.fetcher })).rejects.toThrow("sole-listener")
    expect(fixture.calls.some((call) => call.method === "POST")).toBe(false)
  })
  test("CP-088: an owned scratch home takes the home path from every selector, records no work, and its receipts' recipes run", async () => {
    const fixture = await serviceFixture("own-scratch")
    fixture.state.active = { ses_scratchcaller: { type: "running" } }
    const own = { XDG_STATE_HOME: join(fixture.folder, "state"), OPENCODE_SESSION_ID: "ses_scratchcaller" }
    const generation = { instanceId: fixture.target.address.instanceId, generation: fixture.target.address.generation }
    // The own-home default needs no handles (the running caller proved the home); explicit selectors need exact ones.
    const sent = await cli(fixture, ["send", "--session", ROOT, "--json", "scratch work"], own)
    expect(sent.out[0]).toMatchObject({ ...generation, serviceFile: fixture.file, sessionId: ROOT, delivery: "steer", targetBusy: false, payloadDiffers: false, admission: "accepted", posts: 1 })
    expect(sent.out[0]!.observed).toMatchObject({ state: "pending" })
    expect((await cli(fixture, ["task", "--session", ROOT, "--async", "--json", "scratch task"], own)).out[0]).toMatchObject({ ...generation, delivery: "queue" })
    expect((await cli(fixture, ["send", ...owned(fixture), "--session", ROOT, "--json", "explicit"])).out[0]).toMatchObject({ ...generation, admission: "accepted" })
    expect(String((await cli(fixture, ["send", "--service-file", fixture.file, "--session", ROOT, "--json", "no handles"])).result)).toContain("exact --instance and --generation")
    expect((await cli(fixture, ["instance-address", "--service-file", fixture.file, "--json"])).out[0]).toMatchObject(generation)
    for (const command of ["retire-instance", "recover-instance", "handoff"])
      expect(String((await cli(fixture, [command, "--json"], own)).result)).toMatch(/--home|lifecycle always refused/)
    // Both recipes carry the generation and run as printed; without it they refuse.
    const check = await cli(fixture, recipe(String(sent.out[0]!.checkCommand)))
    expect(check.out[0]).toMatchObject({ sessionId: ROOT, messageState: "pending" })
    const collected = await cli(fixture, recipe(String(sent.out[0]!.collectCommand)))
    expect(collected.out[0]).toMatchObject({ ...generation, sessionId: ROOT, messageId: sent.out[0]!.messageId, turnState: "active" })
    const bare = recipe(String(sent.out[0]!.collectCommand)).filter((_, index, all) => !["--instance", "--generation"].includes(all[index - 1] ?? "") && !["--instance", "--generation"].includes(all[index]!))
    expect(String((await cli(fixture, bare)).result)).toContain("exact --instance and --generation")
    for (const file of ["work.json", "audit.jsonl"]) expect(existsSync(join(homeDirectory(fixture.folder), file))).toBe(false)
  })
  test("Basic/location/raw wrappers and model refs follow native encoding", async () => {
    const fixture = await serviceFixture("wire")
    const created = await createHome(fixture.target, { sessionID: "ses_create_wire", agent: "fixture-agent", model: MODEL })
    expect(created.id).toBe("ses_create_wire")
    const post = fixture.calls.find((call) => call.path === "/api/session" && call.method === "POST")!
    expect(post.body).toEqual({ id: "ses_create_wire", location: { directory: PROJECT }, agent: "fixture-agent", model: MODEL })
    expect(post.headers.get("x-opencode-directory")).toBe(encodeURIComponent(PROJECT))
    expect(post.query.has("auth_token")).toBe(false)
    expect(post.body).not.toHaveProperty("modelID")
    expect((await fixture.target.client.agents())[0]?.id).toBe("fixture-agent")
    const roster = fixture.calls.find((call) => call.path === "/api/agent")!
    expect(roster.query.get("location[directory]")).toBe(PROJECT)
    expect(JSON.stringify({ address: fixture.target.address, receipt: homeReceipt(fixture.target, created.id) })).not.toContain(fixture.password)
    for (const file of ["work.json", "audit.jsonl"]) expect(existsSync(join(homeDirectory(fixture.folder), file))).toBe(false)
  })
  test("lost create response: the same-SID read-back recovers it; no second create POST", async () => {
    const fixture = await serviceFixture("lost-create")
    fixture.state.dropCreate = true
    expect((await createHome(fixture.target, { sessionID: "ses_exact_create", agent: "fixture-agent", model: MODEL })).id).toBe("ses_exact_create")
    expect(fixture.calls.filter((call) => call.method === "POST" && call.path === "/api/session")).toHaveLength(1)
    expect(fixture.calls.at(-1)).toMatchObject({ method: "GET", path: "/api/session/ses_exact_create" })
  })
  test("a created task keeps its session ID if the turn fails before posting, and its message ID once posted", async () => {
    for (const failAt of ["sample", "prompt"] as const) {
      const fixture = await serviceFixture(`composition-${failAt}`)
      if (failAt === "sample") fixture.state.activeFailures = 1 // The busy sample's read fails: nothing was posted.
      if (failAt === "prompt") fixture.state.beforePrompt = async () => { await retiring(fixture) } // Lands, then the guard sees retirement.
      const { result } = await cli(fixture, ["task", "--headless", "--async", ...owned(fixture), "--directory", PROJECT, "fixture follow-on"])
      expect(result).toBeInstanceOf(RecordedWorkError)
      const recovered = (result as RecordedWorkError).receipt
      const creates = fixture.calls.filter((call) => call.method === "POST" && call.path === "/api/session")
      expect(creates).toHaveLength(1)
      expect(recovered.sessionId).toBe(creates[0]!.body!.id)
      expect(recovered.messageId === undefined).toBe(failAt === "sample")
      expect(String(recovered.warning)).toContain(failAt === "sample" ? "its task was not posted" : "its task posted")
      expect(fixture.calls.filter((call) => call.path.endsWith("/prompt"))).toHaveLength(failAt === "sample" ? 0 : 1)
      if (failAt === "prompt") expect(recovered.collectCommand).toContain(fixture.target.address.generation)
    }
  })
  test("owned scratch uses the same-ID retry: a lost answer is one post; a lost request is an identical re-post; one admission", async () => {
    const fixture = await serviceFixture("lost-prompt")
    fixture.state.dropPrompt = true
    const answered = await sendHome(fixture.target, ROOT, "PROMPT-CONTENT", { messageID: "msg_exact_send", delivery: "steer" })
    expect(answered).toMatchObject({ admission: "accepted", posts: 1, observed: { state: "pending" } })
    const post = fixture.calls.findIndex((call) => call.path.endsWith("/prompt"))
    expect(fixture.calls.slice(post + 1).some((call) => call.path.endsWith("/inbox"))).toBe(true)
    fixture.state.dropPrompt = false; fixture.state.dropBefore = 1
    const resent = await sendHome(fixture.target, ROOT, "SECOND", { messageID: "msg_second_send", delivery: "steer" })
    const bodies = fixture.calls.filter((call) => call.path.endsWith("/prompt") && call.body?.id === "msg_second_send").map((call) => JSON.stringify(call.body))
    expect(resent).toMatchObject({ admission: "accepted", posts: 2 })
    expect(bodies).toHaveLength(2); expect(bodies[0]).toBe(bodies[1]!)
    expect(fixture.pending.get(ROOT)!.map((row) => row.id)).toEqual(["msg_exact_send", "msg_second_send"])
    expect(existsSync(fixture.ledger)).toBe(false)
  })
  test("selection endpoints run only for explicit flags, before prompt, preserving omission", async () => {
    const fixture = await serviceFixture("selection")
    await sendHome(fixture.target, ROOT, "first", { delivery: "steer" })
    expect(fixture.calls.filter((call) => call.path.endsWith("/agent") && call.method === "POST")).toHaveLength(0)
    const alternate = { providerID: "fixture", id: "alternate", variant: "high" }
    await sendHome(fixture.target, ROOT, "second", { agent: "other-agent", model: alternate, delivery: "steer" })
    const posts = fixture.calls.filter((call) => call.method === "POST").map((call) => call.path)
    expect(posts.slice(-3)).toEqual([`/api/session/${ROOT}/agent`, `/api/session/${ROOT}/model`, `/api/session/${ROOT}/prompt`])
    expect(fixture.sessions.get(ROOT)?.model).toEqual(alternate)
    expect(fixture.calls.some((call) => /pin|account/.test(call.path))).toBe(false)
  })
  test("retirement fence: a retiring generation refuses every write before any POST", async () => {
    const fixture = await serviceFixture("fence")
    await retiring(fixture)
    for (const argv of [["send", "--session", ROOT, "x"], ["task", "--session", ROOT, "--async", "x"], ["create", "--directory", PROJECT]])
      expect(String((await cli(fixture, [argv[0]!, ...owned(fixture), ...argv.slice(1), "--json"])).result)).toContain("retiring or was replaced")
    expect(fixture.calls.filter((call) => call.method === "POST")).toHaveLength(0)
  })
  test("CP-088 (A): a send that passed its guard and lands as retirement begins is admission unknown, with its cause and IDs", async () => {
    const fixture = await serviceFixture("retire-race")
    fixture.state.beforePrompt = async () => { await retiring(fixture) } // The server is preparing the prompt when retirement fences.
    const { result } = await cli(fixture, ["send", ...owned(fixture), "--session", ROOT, "--message-id", "msg_raced", "--json", "raced"])
    expect(result).toBeInstanceOf(RecordedWorkError)
    expect((result as RecordedWorkError).receipt).toMatchObject({ sessionId: ROOT, messageId: "msg_raced", admission: "unknown",
      cause: expect.stringContaining("retiring or was replaced") })
    expect(fixture.pending.get(ROOT)!.map((row) => row.id)).toEqual(["msg_raced"]) // It did land: the sender is told it cannot know.
  })
  test("a generation replaced between retry posts stops the retry: one post, admission unknown with the cause", async () => {
    const fixture = await serviceFixture("retry-replaced")
    fixture.state.dropBefore = 1; fixture.state.afterDrop = () => replace(fixture)
    const failed = await sendHome(fixture.target, ROOT, "x", { messageID: "msg_replaced", delivery: "steer" }).catch((error: unknown) => error)
    expect((failed as RecordedWorkError).receipt).toMatchObject({ messageId: "msg_replaced", admission: "unknown", cause: expect.stringContaining("registration changed") })
    expect(fixture.calls.filter((call) => call.path.endsWith("/prompt"))).toHaveLength(1)
  })
  test("same-ID contract on scratch, both sides: a pending ID reconciles; a cancelled ID is re-admitted only by an explicit resend", async () => {
    const fixture = await serviceFixture("same-id")
    await sendHome(fixture.target, ROOT, "once", { messageID: "msg_same", delivery: "queue" })
    const again = await sendHome(fixture.target, ROOT, "once", { messageID: "msg_same", delivery: "queue" }) // e.g. after a re-serve: wakes it
    expect(again).toMatchObject({ admission: "accepted", posts: 1, observed: { state: "pending", delivery: "queue" }, payloadDiffers: false })
    expect(fixture.pending.get(ROOT)!.map((row) => row.id)).toEqual(["msg_same"])
    fixture.pending.set(ROOT, []) // The user cancels it: native reconciliation can no longer find the ID.
    expect(await sendHome(fixture.target, ROOT, "once", { messageID: "msg_same", delivery: "queue" })).toMatchObject({ admission: "accepted" })
    expect(fixture.pending.get(ROOT)!.map((row) => row.id)).toEqual(["msg_same"])
  })
  test("wrong actual location refuses before prompt; percent/Unicode path is encoded exactly", async () => {
    const fixture = await serviceFixture("location")
    fixture.sessions.set(ROOT, sessionInfo(ROOT, { directory: `${PROJECT}-other` }))
    await expect(sendHome(fixture.target, ROOT, "not admitted", { delivery: "steer" })).rejects.toThrow("actual location")
    expect(fixture.calls.some((call) => call.path.endsWith("/prompt"))).toBe(false)
    const path = `${PROJECT}\\literal%2F-Δ`
    const calls: Array<{ url: URL; headers: Headers }> = []
    const client = new NativeClient("http://127.0.0.1:28920", "synthetic", path, async (url, init) => {
      calls.push({ url: new URL(url), headers: new Headers(init.headers) })
      return new Response(JSON.stringify({ location: { directory: path }, data: [] }), { headers: { "Content-Type": "application/json" } })
    })
    await client.agents()
    expect(calls[0]!.url.searchParams.get("location[directory]")).toBe(path)
    expect(decodeURIComponent(calls[0]!.headers.get("x-opencode-directory")!)).toBe(path)
  })
  test("v1 shape, auth refusal, unknown listeners/PID-start and replaced registration refuse without POST", async () => {
    const fixture = await serviceFixture("refusal")
    fixture.state.v1 = true
    await expect(Target.connect(fixture.file, PROJECT, { probes: fixture.probes, fetcher: fixture.fetcher })).rejects.toThrow("v2 info contract")
    fixture.state.v1 = false; fixture.state.unauthorized = true
    const error = await Target.connect(fixture.file, PROJECT, { probes: fixture.probes, fetcher: fixture.fetcher }).catch((error: unknown) => error)
    expect(String(error)).toContain("401")
    expect(String(error)).not.toContain(fixture.password)
    fixture.state.unauthorized = false
    await expect(Target.connect(fixture.file, PROJECT, { probes: { ...fixture.probes, listeners: async () => ({ known: false, pids: [] }) }, fetcher: fixture.fetcher })).rejects.toThrow("listener")
    const address = fixture.target.address
    fixture.process.processStartedAtMs++
    await expect(Target.connect(fixture.file, PROJECT, { instanceId: address.instanceId, generation: address.generation, probes: fixture.probes, fetcher: fixture.fetcher })).rejects.toThrow("PID/start/command changed")
    await writeFile(fixture.file, JSON.stringify({ ...fixture.registration, id: "replacement" }), "utf8")
    await expect(fixture.target.client.getSession(ROOT)).rejects.toThrow("registration changed")
    expect(fixture.calls.filter((call) => call.method === "POST")).toHaveLength(0)
  })
  test("late no-notification/old-notification join re-pages within the SAME two-poll sync wait", async () => {
    for (const exact of [false, true]) {
      const fixture = await serviceFixture(`late-join-${exact}`)
      await sendHome(fixture.target, ROOT, "one input", { messageID: "msg_U1", delivery: "steer" })
      fixture.pending.set(ROOT, [])
      fixture.sessions.set(CHILD, sessionInfo(CHILD, { parentID: ROOT, callMessage: "msg_original_creation" }))
      const before = [user("msg_prior"), assistant("msg_old_launch", { finish: "tool-calls", content: [tool({
        notification: "msg_old_notice", input: { sessionID: CHILD, async: true } })] }),
        ...Array.from({ length: 600 }, (_, index) => synthetic(`msg_prior_context_${index}`)), user(),
        assistant("msg_waiting", { finish: null, completed: null, content: [] })]
      fixture.history.set(ROOT, before)
      fixture.state.active = { [ROOT]: { type: "running" }, [CHILD]: { type: "running" } }
      let polls = 0
      fixture.state.onWait = () => {
        polls++
        const joined = assistant("msg_waiting", { finish: "tool-calls", content: [tool({ id: "call_late_join",
          receipt: "joined-async", notification: exact ? "msg_old_notice" : null, input: { sessionID: CHILD, async: true } })] })
        const rows = [...before.slice(0, -1), joined, callback("msg_old_notice"), assistant("msg_integrated"), idle()]
        oracle.decode(rows)
        fixture.history.set(ROOT, rows); fixture.state.active = {}
      }
      const result = await collectHome(fixture.target, ROOT, "msg_U1", { waitMs: 8_000,
        clock: () => fixture.state.clock, sleep: async (delay) => { fixture.state.clock += delay } })
      expect(result.turnState).toBe("terminal")
      expect(record(result.assistant)?.id).toBe("msg_integrated")
      expect(polls).toBe(1) // Initial observation, wait, then successful re-paging: no new CLI collect.
      expect(fixture.calls.filter((call) => call.path.endsWith("/message") && call.query.get("limit") === "200").length).toBeGreaterThan(1)
      expect(fixture.calls.filter((call) => call.path.endsWith("/prompt"))).toHaveLength(1)
    }
  })
  test("transient first canonical reads retry within budget, not an immediate UNKNOWN exit", async () => {
    const fixture = await serviceFixture("transient-collect")
    await sendHome(fixture.target, ROOT, "one input", { messageID: "msg_U1", delivery: "steer" })
    fixture.pending.set(ROOT, []); fixture.history.set(ROOT, [user(), assistant("msg_answer"), idle()])
    fixture.state.activeFailures = 2
    const delays: number[] = []
    const result = await collectHome(fixture.target, ROOT, "msg_U1", { waitMs: 8_000,
      clock: () => fixture.state.clock, sleep: async (delay) => { delays.push(delay); fixture.state.clock += delay } })
    expect(result.turnState).toBe("terminal")
    expect(fixture.state.activeFailures).toBe(0)
    expect(delays).toHaveLength(2)
    expect(delays.every((delay) => delay >= 1_990)).toBe(true)
    expect(fixture.calls.filter((call) => call.path.endsWith("/prompt"))).toHaveLength(1)
  })
  test("a replaced generation ends collection with its cause and IDs: during a read, during the wait, or at a zero-wait exit", async () => {
    for (const when of ["read", "wait", "exit"] as const) {
      const fixture = await serviceFixture(`collect-drift-${when}`)
      await sendHome(fixture.target, ROOT, "one input", { messageID: "msg_U1", delivery: "steer" })
      fixture.pending.set(ROOT, []); fixture.history.set(ROOT, [user(), assistant("msg_open", { finish: null, completed: null })])
      const changed = { at: -1 }
      const hook = async () => { if (changed.at < 0) { changed.at = fixture.calls.length; await replace(fixture) } }
      if (when === "read") fixture.state.onActive = hook
      if (when === "wait") fixture.state.onWait = hook
      if (when === "exit") fixture.state.onInbox = hook // The inbox read swallows the drift; no next step would see it.
      const delays: number[] = []
      const result = await collectHome(fixture.target, ROOT, "msg_U1", { waitMs: when === "exit" ? 0 : 8_000,
        clock: () => fixture.state.clock, sleep: async (delay) => { delays.push(delay); fixture.state.clock += delay } })
      expect(result).toMatchObject({ sessionId: ROOT, messageId: "msg_U1", turnState: "unknown",
        diagnostic: expect.stringContaining("registration changed"), warning: expect.stringContaining("collection stopped") })
      expect(fixture.calls.length).toBe(changed.at) // Nothing reached the replaced generation.
      expect(delays.length).toBeLessThanOrEqual(1) // It ended at the next step, not at the wait budget.
    }
  })
  test("v1 DD-F5 window resolution: sync task watches, async stays headless, explicit flags win, contradictions refuse", () => {
    const quiet = {}, headlessEnv = { OPENCODE_INTERLINK_HEADLESS: "1" }, falseEnv = { OPENCODE_INTERLINK_HEADLESS: "0" }
    expect(wantsWatch("task", {}, quiet)).toBe(true)
    expect(wantsWatch("task", { sync: "true" }, quiet)).toBe(true)
    expect(wantsWatch("task", { async: "true" }, quiet)).toBe(false)
    expect(wantsWatch("task", { async: "true", watch: "true" }, quiet)).toBe(true)
    expect(wantsWatch("task", { headless: "true" }, quiet)).toBe(false)
    expect(wantsWatch("task", {}, headlessEnv)).toBe(false)
    expect(wantsWatch("task", {}, falseEnv)).toBe(true)
    expect(wantsWatch("task", { watch: "true" }, headlessEnv)).toBe(true)
    expect(wantsWatch("serve", {}, quiet)).toBe(false)
    expect(wantsWatch("serve", { watch: "true" }, quiet)).toBe(true)
    expect(wantsWatch("send", { sync: "true" }, quiet)).toBe(false)
    for (const command of ["watch", "launch-instance"]) expect(wantsWatch(command, {}, quiet)).toBe(true)
    expect(() => wantsWatch("task", { watch: "true", headless: "true" }, quiet)).toThrow("conflict")
    expect(() => wantsWatch("task", { sync: "true", async: "true" }, quiet)).toThrow("conflict")
    expect(() => wantsWatch("send", { watch: "true" }, quiet)).toThrow("only to serve or task")
    expect(() => wantsWatch("watch", { headless: "true" }, quiet)).toThrow("always opens")
    expect(() => wantsWatch("send", { "claude-account": "never-read" }, quiet)).toThrow("deferred")
  })
  windowsTest("an unsupported terminal and malformed watch requests refuse BEFORE any HTTP, ledger or window", async () => {
    const fixture = await serviceFixture("watch-preflight")
    const setup = fixture.calls.length // The fixture's own connection verification, before main runs.
    const connect = Target.connect
    Target.connect = async () => fixture.target
    const handles = ["--service-file", fixture.file, "--instance", fixture.target.address.instanceId, "--generation", fixture.target.address.generation, "--directory", PROJECT]
    try {
      await expect(main(["task", ...handles, "--package-dir", fixtureBuild().packageDir, "--terminal", "cmd", "fixture"])).rejects.toThrow("unsupported declared terminal")
      await expect(main(["watch", ...handles, "--package-dir", fixtureBuild().packageDir])).rejects.toThrow("--session required")
      await expect(main(["launch-instance", ...handles, "--package-dir", fixtureBuild().packageDir])).rejects.toThrow("external-service lifecycle")
      await expect(main(["repair-dependency", "--ledger", fixture.file, "--dependency", "dep_x", "--session", ROOT])).rejects.toThrow("only the exact")
      expect(fixture.calls).toHaveLength(setup)
    } finally { Target.connect = connect }
  })
  linuxTest("explicit Linux managed watch paths refuse before HTTP or ledger effects", async () => {
    const fixture = await serviceFixture("linux-watch-refusal")
    const before = fixture.calls.length
    const handles = ["--service-file", fixture.file, "--instance", fixture.target.address.instanceId,
      "--generation", fixture.target.address.generation, "--directory", PROJECT]
    const bytes = await readFile(join(homeDirectory(fixture.folder), "servers.json"), "utf8")
    for (const args of [["task", ...handles, "--session", ROOT, "--watch", "fixture"], ["watch", ...handles, "--session", ROOT],
      ["focus", ...handles, "--session", ROOT], ["repair-dependency", "--ledger", join(homeDirectory(fixture.folder), "servers.json"), "--dependency", "dep_fixture"]])
      await expect(main(args)).rejects.toThrow("Windows")
    expect(fixture.calls).toHaveLength(before)
    expect(await readFile(join(homeDirectory(fixture.folder), "servers.json"), "utf8")).toBe(bytes)
  })
  test("raw read --since/--text-only and C5 inspect are wired to the native views, not placeholders", async () => {
    const fixture = await serviceFixture("read-inspect")
    fixture.history.set(ROOT, [user(), assistant("msg_A1", { content: [{ type: "text", text: "VISIBLE" }, tool()] }), idle()])
    const connect = Target.connect
    Target.connect = async () => fixture.target
    const printed: string[] = []
    const log = console.log
    console.log = (value: unknown) => { printed.push(String(value)) }
    const handles = ["--service-file", fixture.file, "--instance", fixture.target.address.instanceId, "--generation", fixture.target.address.generation, "--directory", PROJECT, "--session", ROOT]
    try {
      await main(["read", ...handles, "--since", "1", "--text-only", "--wait", "5"])
      expect(printed[0]).toContain("RAW NATIVE PROGRESS"); expect(printed[0]).toContain("VISIBLE")
      expect(printed[0]).not.toContain("msg_U1"); expect(printed[0]).not.toContain("tool: subagent")
      expect(printed[0]).toContain("\"nextSince\":3")
      await main(["inspect", ...handles, "--scan-messages", "10"])
      expect(printed[1]).toContain("classification:"); expect(printed[1]).toContain("scan: examined=3 limit=10")
      fixture.history.set(ROOT, [user(), assistant("msg_A2"), idle()]) // Coverage probe reaches the null-cursor empty page.
      await main(["inspect", ...handles, "--scan-messages", "10"])
      expect(printed[2]).toContain("classification: COMPLETED"); expect(printed[2]).toContain("coverage=complete")
      expect(() => page({ data: [], cursor: { previous: null, next: null } }, message)).not.toThrow()
      expect(page({ data: [], cursor: { previous: null, next: null } }, message).cursor).toEqual({})
      expect(() => page({ data: [], cursor: { next: 7 } }, message)).toThrow("invalid native cursor")
      await expect(main(["read", ...handles, "--last", "0"])).rejects.toThrow("1..200")
      expect(fixture.calls.every((call) => call.method === "GET")).toBe(true)
    } finally { Target.connect = connect; console.log = log }
  })
  windowsTest("task opens its tracked window BEFORE the one admission; an unacknowledged window continues headless with both handles", async () => {
    const fixture = await serviceFixture("task-watch")
    const build = fixtureBuild()
    const order: string[] = []
    const clock = { now: 1_800_000_000_000 }
    const prompts = () => fixture.calls.filter((call) => call.path.endsWith("/prompt")).length
    const effects: WatchEffects = { probes: fixture.probes, death: async () => "unknown", build: async () => build, terminal: () => "fixture-wt.exe",
      launch: () => fixtureLaunch(scope.scratch), policy: async () => {},
      open: async () => { order.push(`open-before-prompts:${prompts()}`); return 0 }, spawn: () => { throw new Error("no runner in this fixture") },
      sleep: async () => { clock.now += 120_000 }, now: () => clock.now, fetcher: fixture.fetcher }
    const connect = Target.connect
    Target.connect = async () => fixture.target
    const printed: string[] = []
    const log = console.log
    console.log = (value: unknown) => { printed.push(String(value)) }
    try {
      await main(["task", "--async", "--watch", "--package-dir", build.packageDir, "--service-file", fixture.file, "--instance", fixture.target.address.instanceId,
        "--generation", fixture.target.address.generation, "--directory", PROJECT, "fixture input"], undefined, effects)
      const result = JSON.parse(printed[0]!)
      expect(order).toEqual(["open-before-prompts:0"])
      expect(prompts()).toBe(1)
      expect(result.watch.unavailable).toContain("Viewer acknowledgment not observed")
      expect(result.watch.receipt.dependencyState).toBe("lifecycle-ambiguous") // A viewer mark, not a work record.
      expect(result).toMatchObject({ admission: "accepted", delivery: "queue", generation: fixture.target.address.generation })
      expect(existsSync(fixture.ledger)).toBe(false)
      const home = (await readHome(fixture.folder))! // An owned home keeps viewer marks in its own servers.json.
      expect(home.clients.map((client) => client.state)).toEqual(["lifecycle-ambiguous"])
      expect(JSON.stringify(home)).not.toContain(fixture.password)
    } finally { Target.connect = connect; console.log = log }
  })
  windowsTest("CP-088: a viewer opened before a failing send keeps its handle in the error receipt, for an existing and a created session", async () => {
    for (const fresh of [false, true]) for (const failAt of ["sample", "prompt"] as const) {
      const fixture = await serviceFixture(`watch-fail-${fresh}-${failAt}`)
      const clock = { now: 1_800_000_000_000 } // The acknowledgement wait ends on this clock.
      const effects: WatchEffects = { probes: fixture.probes, death: async () => "unknown", terminal: () => "fixture-wt.exe", open: async () => 0,
        build: async () => fixtureBuild(), launch: () => fixtureLaunch(scope.scratch), policy: async () => {},
        spawn: () => { throw new Error("no runner in this fixture") }, sleep: async () => { clock.now += 120_000 }, now: () => clock.now, fetcher: fixture.fetcher }
      if (failAt === "sample") fixture.state.activeFailures = 1 // Nothing is posted.
      if (failAt === "prompt") fixture.state.beforePrompt = async () => { await retiring(fixture) } // Lands; admission unknown.
      const connect = Target.connect
      Target.connect = async () => fixture.target
      const error = console.error
      console.error = () => {}
      try {
        const thrown = await main(["task", "--async", "--watch", "--package-dir", fixtureBuild().packageDir, ...owned(fixture), ...(fresh ? ["--directory", PROJECT] : ["--session", ROOT]),
          "fixture input"], undefined, effects).catch((value: unknown) => value)
        expect(thrown).toBeInstanceOf(RecordedWorkError)
        const receipt = (thrown as RecordedWorkError).receipt as Bag & { watch?: { receipt?: Bag } }
        const mark = (await readHome(fixture.folder))!.clients[0]!
        expect(receipt.watch?.receipt).toMatchObject({ dependencyId: mark.dependencyId, dependencyState: "lifecycle-ambiguous" })
        expect(receipt.sessionId).toBe(fresh ? fixture.calls.find((call) => call.method === "POST" && call.path === "/api/session")!.body!.id : ROOT)
        expect(receipt.messageId === undefined).toBe(failAt === "sample")
        if (failAt === "prompt") expect(receipt.admission).toBe("unknown")
        if (!fresh && failAt === "sample") expect(String(receipt.warning)).toContain("the message was not sent")
      } finally { Target.connect = connect; console.error = error }
    }
  })
})

describe("CP-ocp-082 Part A: --fast is a creation-time property, read back, and refused on existing sessions", () => {
  const FAST = { acf_speed: "fast" }
  const creates = (fixture: Fixture) => fixture.calls.filter((call) => call.method === "POST" && call.path === "/api/session")
  test("only the creation POST carries Fast and the session reads it back; without speed nothing is sent", async () => {
    const fixture = await serviceFixture("fast-create")
    expect((await createHome(fixture.target, { sessionID: "ses_fast_create", agent: "fixture-agent", model: MODEL, speed: "fast" })).metadata).toEqual(FAST)
    expect(await createHome(fixture.target, { sessionID: "ses_std_create", agent: "fixture-agent", model: MODEL })).not.toHaveProperty("metadata")
    expect(creates(fixture).map((call) => call.body)).toEqual([
      { id: "ses_fast_create", location: { directory: PROJECT }, agent: "fixture-agent", model: MODEL, metadata: FAST },
      { id: "ses_std_create", location: { directory: PROJECT }, agent: "fixture-agent", model: MODEL }])
  })
  test("with or without a lost response, the Fast read-back decides after one POST", async () => {
    for (const lost of [false, true]) {
      const fixture = await serviceFixture(`fast-lost-${lost}`)
      fixture.state.dropCreate = lost
      expect((await createHome(fixture.target, { sessionID: "ses_fast_lost", speed: "fast" })).metadata).toEqual(FAST)
      const dropped = await serviceFixture(`fast-dropped-${lost}`) // The server does not apply the metadata.
      dropped.state.dropCreate = lost; dropped.state.dropMetadata = true
      await expect(createHome(dropped.target, { sessionID: "ses_fast_dropped", speed: "fast" })).rejects.toThrow("speed selection was not applied")
      expect([creates(fixture).length, creates(dropped).length]).toEqual([1, 1])
    }
  })
  test("wantsFast: creation commands only and never with an existing session; an absent flag demands nothing", () => {
    const on = { fast: "true" }
    for (const command of ["send", "collect", "watch", "serve"]) expect(wantsFast(command, {}, false)).toBe(false)
    const creating = [["create", false], ["task", false], ["serve", true], ["launch-instance", true]] as const
    for (const [command, composed] of creating) expect(wantsFast(command, on, composed)).toBe(true)
    for (const command of ["send", "watch", "collect", "info", "read", "inspect", "sessions", "agents", "status", "instance-address", "serve",
      "stop", "server-runner", "retire-instance", "recover-instance", "handoff", "repair-dependency"])
      expect(() => wantsFast(command, on, false)).toThrow("--fast applies only where a session is created")
    for (const [command, composed] of creating) expect(() => wantsFast(command, { ...on, session: ROOT }, composed)).toThrow("without --session")
  })
  test("--fast is a boolean flag that consumes no value or text, and help documents it", async () => {
    const parsed = parseArgs(["task", "--fast", "--directory", PROJECT, "fixture message"])
    expect(parsed.flags).toEqual({ fast: "true", directory: PROJECT })
    expect(parsed.positional).toEqual(["fixture message"])
    expect(() => parseArgs(["create", "--fast", "--fast"])).toThrow("duplicate CLI flag")
    const printed: string[] = []
    const log = console.log
    console.log = (value: unknown) => { printed.push(String(value)) }
    try { await main(["help"]) } finally { console.log = log }
    expect(printed[0]).toContain("--fast")
  })
  test("main: create and task pass Fast into the creation only; the prompt and the turn row never carry it; plain create stays plain", async () => {
    const fixture = await serviceFixture("fast-main")
    const connect = Target.connect
    Target.connect = async () => fixture.target
    const printed: string[] = []
    const log = console.log
    console.log = (value: unknown) => { printed.push(String(value)) }
    const handles = ["--service-file", fixture.file, "--instance", fixture.target.address.instanceId, "--generation", fixture.target.address.generation, "--directory", PROJECT]
    try {
      await main(["create", ...handles, "--fast", "--json"])
      await main(["task", ...handles, "--fast", "--headless", "--async", "fixture follow-on"])
      await main(["create", ...handles, "--json"])
    } finally { Target.connect = connect; console.log = log }
    expect(creates(fixture).map((call) => call.body!.metadata)).toEqual([FAST, FAST, undefined])
    const [first, second, third] = printed.map((line) => JSON.parse(line) as Bag)
    expect(first).toMatchObject({ directory: PROJECT, speed: "fast", generation: fixture.target.address.generation })
    expect(second).toMatchObject({ admission: "accepted", speed: "fast" }) // The task output reports its created conversation's verified speed.
    expect(third).not.toHaveProperty("speed")
    const prompts = fixture.calls.filter((call) => call.path.endsWith("/prompt"))
    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.body).toMatchObject({ delivery: "queue" }) // CP-ocp-086: a task queues; the delivery is always explicit.
    expect(Object.keys(prompts[0]!.body!).sort()).toEqual(["delivery", "id", "text"])
    expect(existsSync(fixture.ledger)).toBe(false)
  })
  test("main refuses --fast on every existing-session or non-creating command before any HTTP, ledger, lifecycle or window effect", async () => {
    const fixture = await serviceFixture("fast-refuse")
    const setup = fixture.calls.length
    const connect = Target.connect
    Target.connect = async () => fixture.target
    const handles = ["--service-file", fixture.file, "--instance", fixture.target.address.instanceId, "--generation", fixture.target.address.generation, "--directory", PROJECT]
    const home = ["--home", fixture.folder, "--db", join(fixture.folder, "refused.db"), "--package-dir", fixtureBuild().packageDir]
    try {
      for (const argv of [
        ["send", ...handles, "--session", ROOT, "--fast", "fixture"],
        ["task", ...handles, "--session", ROOT, "--fast", "fixture"],
        ["watch", ...handles, "--session", ROOT, "--fast", "--package-dir", fixtureBuild().packageDir],
        ["collect", ...handles, "--dependency", "dep_x", "--fast"],
        ["info", ...handles, "--session", ROOT, "--fast"],
        ["read", ...handles, "--session", ROOT, "--fast"],
        ["inspect", ...handles, "--session", ROOT, "--fast"],
        ["sessions", ...handles, "--fast"],
        ["status", ...handles, "--fast"],
        ["agents", ...handles, "--fast"],
        ["instance-address", ...handles, "--fast"],
        ["repair-dependency", "--ledger", fixture.file, "--dependency", "dep_x", "--fast"],
        ["serve", ...home, "--fast"],
        ["serve", ...home, "--watch", "--session", ROOT, "--fast"],
        ["launch-instance", ...home, "--session", ROOT, "--fast"],
        ["retire-instance", "--home", fixture.folder, "--instance", "inst_x", "--generation", "gen_x", "--reason", "user-approved: fixture", "--fast"],
      ]) await expect(main(argv)).rejects.toThrow("--fast applies only where a session is created")
    } finally { Target.connect = connect }
    expect(fixture.calls).toHaveLength(setup)
    await expect(readFile(fixture.ledger, "utf8")).rejects.toHaveProperty("code", "ENOENT")
  })
})

describe("state/identity carry and wait cost boundaries", () => {
  test("overlapping fixture suites refuse without changing the active suite's environment", async () => {
    const keys = [TEST_MODE_ENV, TEST_ROOT_ENV, STATE_ROOT_ENV, SCRATCH_ROOT_ENV]
    const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
    const other = fixtureScope("overlap-check")
    await expect(other.setup()).rejects.toThrow("serially or in separate processes")
    expect(Object.fromEntries(keys.map((key) => [key, process.env[key]]))).toEqual(before)
  })
  test("all exported lock/publication mutators reject missing scratch-sibling operands before their own I/O", async () => {
    // Authored AFTER the production guards. Never run these calls against the unsafe old implementation.
    const safe = join(TEST_ROOT, "guard-negative", randomUUID())
    const owner = { schemaVersion: 2 as const, lockId: "lock_safety", writerPid: process.pid,
      writerProcessStartedAtMs: 1, writerIdentityVerified: false, canonicalName: "target.lock", createdAt: "fixture",
      expectedInstanceId: null, expectedGeneration: null, expectedTransitionVersion: null }
    const handle: Lock = { key: "target", directory: safe, canonicalPath: join(safe, "target.lock"),
      intentPath: join(safe, `target.lock.intent.${process.pid}.1.lock_safety.json`), record: owner }
    for (const outside of [join(TEST_ROOT, "..", `cp073-outside-${randomUUID()}`)]) {
      await expect(acquireLock(outside, "target", owner)).rejects.toThrow("TEST SAFETY")
      await expect(withLock(outside, owner, async () => { throw new Error("unsafe callback reached") })).rejects.toThrow("TEST SAFETY")
      for (const key of ["directory", "canonicalPath", "intentPath"] as const) {
        const forged = { ...handle, [key]: key === "directory" ? outside : join(outside, "target.lock") }
        await expect(assertLock(forged)).rejects.toThrow("TEST SAFETY")
        await expect(releaseLock(forged)).rejects.toThrow("TEST SAFETY")
        await expect(atomicJson(forged, join(safe, "fixture.json"), {}, (value) => value)).rejects.toThrow("TEST SAFETY")
      }
      await expect(atomicJson(handle, join(outside, "fixture.json"), {}, (value) => value)).rejects.toThrow("TEST SAFETY")
    }
    // No production-path existence probe is needed or permitted by this negative test.
  })
  test("a lexically contained but unmarked test root cannot be provisioned by a direct lock call", async () => {
    const previousRoot = process.env[TEST_ROOT_ENV]
    const previousState = process.env[STATE_ROOT_ENV]
    const previousScratch = process.env[SCRATCH_ROOT_ENV]
    const unmarked = join(TEST_ROOT, "unmarked-guard", randomUUID())
    process.env[TEST_ROOT_ENV] = unmarked; process.env[STATE_ROOT_ENV] = join(unmarked, "state"); process.env[SCRATCH_ROOT_ENV] = join(unmarked, "scratch")
    try {
      await expect(acquireLock(join(unmarked, "locks"), "target", { expectedInstanceId: null,
        expectedGeneration: null, expectedTransitionVersion: null })).rejects.toThrow("marked test-root")
      await expect(readdir(unmarked)).rejects.toHaveProperty("code", "ENOENT")
    } finally {
      if (previousRoot === undefined) delete process.env[TEST_ROOT_ENV]
      if (previousRoot !== undefined) process.env[TEST_ROOT_ENV] = previousRoot
      if (previousState === undefined) delete process.env[STATE_ROOT_ENV]
      if (previousState !== undefined) process.env[STATE_ROOT_ENV] = previousState
      if (previousScratch === undefined) delete process.env[SCRATCH_ROOT_ENV]
      if (previousScratch !== undefined) process.env[SCRATCH_ROOT_ENV] = previousScratch
    }
  })
  test("test mode refuses deployed roots BEFORE I/O; explicit marked fixture root succeeds", async () => {
    expect(() => stateRoot({ [TEST_MODE_ENV]: "1", [TEST_ROOT_ENV]: TEST_ROOT, [SCRATCH_ROOT_ENV]: scope.scratch })).toThrow()
    expect(() => stateRoot({ [TEST_MODE_ENV]: "1", [TEST_ROOT_ENV]: TEST_ROOT, [SCRATCH_ROOT_ENV]: scope.scratch,
      [STATE_ROOT_ENV]: join(TEST_ROOT, "..", `foreign-${randomUUID()}`) })).toThrow("TEST SAFETY")
    expect(() => stateRoot({ [TEST_MODE_ENV]: "1", [TEST_ROOT_ENV]: TEST_ROOT, [SCRATCH_ROOT_ENV]: scope.scratch,
      [STATE_ROOT_ENV]: join(scope.scratch, "overlap") })).toThrow("overlap")
    const folder = join(TEST_ROOT, "state-safety", randomUUID())
    const previous = process.env[STATE_ROOT_ENV]
    process.env[STATE_ROOT_ENV] = folder
    try {
      expect(await ensureStateRoot()).toBe(folder)
      expect(JSON.parse(await readFile(join(folder, "test-root-owner.json"), "utf8"))).toMatchObject({ owner: "oc-interlink-v2", purpose: "acf-source-interlink-control" })
    } finally { previous === undefined ? delete process.env[STATE_ROOT_ENV] : process.env[STATE_ROOT_ENV] = previous }
  })
  test("a foreign control marker is not adopted or rewritten", async () => {
    const folder = join(scope.root, `foreign-control-${randomUUID()}`)
    await mkdir(folder, { mode: 0o700 })
    if (process.platform === "linux") await chmod(folder, 0o700) // Exercise marker refusal, not the earlier mode check.
    const marker = join(folder, "test-root-owner.json"), bytes = JSON.stringify({ owner: "foreign", purpose: "not-public-control" })
    await writeFile(marker, bytes)
    const previous = process.env[STATE_ROOT_ENV]
    process.env[STATE_ROOT_ENV] = folder
    try {
      await expect(ensureStateRoot()).rejects.toThrow("marker")
      expect(await readFile(marker, "utf8")).toBe(bytes)
    } finally { previous === undefined ? delete process.env[STATE_ROOT_ENV] : process.env[STATE_ROOT_ENV] = previous }
  })
  linuxTest("a foreign control folder at 0755 refuses on mode before reading its marker", async () => {
    const folder = join(scope.root, `wide-control-${randomUUID()}`)
    await mkdir(folder, { mode: 0o755 })
    await chmod(folder, 0o755)
    const marker = join(folder, "test-root-owner.json"), bytes = JSON.stringify({ owner: "foreign", purpose: "not-public-control" })
    await writeFile(marker, bytes)
    const previous = process.env[STATE_ROOT_ENV]
    process.env[STATE_ROOT_ENV] = folder
    try {
      await expect(ensureStateRoot()).rejects.toThrow("scratch root must be mode 0700: your own directory, closed to group and others")
      expect(await readFile(marker, "utf8")).toBe(bytes)
    } finally { previous === undefined ? delete process.env[STATE_ROOT_ENV] : process.env[STATE_ROOT_ENV] = previous }
  })
  test("actual process test root wins over omitted/disabled/forged custom env before any provisioning", async () => {
    const outside = join(TEST_ROOT, "..", `cp073-missing-sibling-${randomUUID()}`, "probe")
    for (const env of [{ [STATE_ROOT_ENV]: outside, [SCRATCH_ROOT_ENV]: scope.scratch },
      { [STATE_ROOT_ENV]: outside, [SCRATCH_ROOT_ENV]: scope.scratch, [TEST_MODE_ENV]: "0" },
      { [STATE_ROOT_ENV]: outside, [SCRATCH_ROOT_ENV]: scope.scratch, [TEST_MODE_ENV]: "1", [TEST_ROOT_ENV]: join(TEST_ROOT, "..") }])
      await expect(ensureStateRoot(env)).rejects.toThrow("TEST SAFETY")
    // Only a unique missing scratch sibling is checked for absence; NEVER deployed/control/production roots.
    await expect(readdir(outside)).rejects.toHaveProperty("code", "ENOENT")
  })
  test("canonical lock/intent election, atomic readback and duplicate-release refusal", async () => {
    const folder = join(TEST_ROOT, "lock-fixtures", randomUUID())
    const expectation = { expectedInstanceId: null, expectedGeneration: null, expectedTransitionVersion: null }
    const lock = await acquireLock(folder, "target", expectation, { writerStartMs: 1, writerIdentityVerified: false })
    await assertLock(lock)
    const validator = (value: unknown) => { expect(record(value)?.fixture).toBe(true); return value }
    await atomicJson(lock, join(folder, "fixture.json"), { fixture: true, version: 1 }, validator)
    await atomicJson(lock, join(folder, "fixture.json"), { fixture: true, version: 2 }, validator)
    expect(JSON.parse(await readFile(join(folder, "fixture.json"), "utf8")).version).toBe(2)
    await expect(acquireLock(folder, "target", expectation, { attempts: 1, processProbe: async () => "unknown" })).rejects.toThrow()
    await releaseLock(lock)
    await expect(releaseLock(lock)).rejects.toThrow()
  })
  test("malformed canonical/owner intent never grants stale recovery", async () => {
    const folder = join(TEST_ROOT, "lock-malformed", randomUUID())
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, "target.lock"), "{torn", "utf8")
    await expect(acquireLock(folder, "target", { expectedInstanceId: null, expectedGeneration: null,
      expectedTransitionVersion: null }, { attempts: 1, processProbe: async () => "dead" })).rejects.toThrow("ambiguous")
    expect(await readFile(join(folder, "target.lock"), "utf8")).toBe("{torn")
  })
  test("positive dead-writer election recovers only its exact intent; delayed old release cannot touch successor", async () => {
    const folder = join(TEST_ROOT, "lock-recovery", randomUUID())
    const expected = { expectedInstanceId: null, expectedGeneration: null, expectedTransitionVersion: null }
    const old = await acquireLock(folder, "target", expected, { writerPid: 424242, writerStartMs: 1, writerIdentityVerified: true })
    await writeFile(join(folder, "unrelated-sentinel.txt"), "keep", "utf8")
    const fresh = await acquireLock(folder, "target", expected, { writerStartMs: 2, writerIdentityVerified: true,
      processProbe: async (pid, start) => pid === 424242 && start === 1 ? "dead" : "unknown" })
    await assertLock(fresh)
    await expect(releaseLock(old)).rejects.toThrow()
    await assertLock(fresh)
    expect(await readFile(join(folder, "unrelated-sentinel.txt"), "utf8")).toBe("keep")
    expect((await readdir(folder)).some((name) => name.includes("recovering"))).toBe(false)
    await releaseLock(fresh)
  })
  test("immediate/unsupported native wait is only a hint and respects 2-second fallback/deadline", async () => {
    const fixture = await serviceFixture("wait-cost")
    await sendHome(fixture.target, ROOT, "waiting", { messageID: "msg_U1", delivery: "steer" })
    fixture.pending.set(ROOT, [])
    const rows = [user(), ...Array.from({ length: 1001 }, (_, index) => synthetic(`msg_old_${index}`)), launch(), assistant("msg_yield"), idle()]
    oracle.decode(rows)
    const child = sessionInfo(CHILD, { parentID: ROOT, callMessage: "msg_launch" })
    const memory = memoryTransport(rows, { children: [child], active: { [CHILD]: { type: "running" } } })
    const sleep: number[] = []
    const capped: number[] = []
    const transport: Transport = { ...memory.transport, wait: async (_sessionID, timeout) => {
      capped.push(timeout); fixture.state.clock += 10; throw new Error("experimental wait unavailable")
    } }
    Object.assign(fixture.target.client, transport) // The collector reads the exact rows above (its guard still runs per step).
    const result = await collectHome(fixture.target, ROOT, "msg_U1", { waitMs: 4_010,
      clock: () => fixture.state.clock, sleep: async (delay) => { sleep.push(delay); fixture.state.clock += delay } })
    expect(result.turnState).toBe("active")
    expect(sleep.every((delay) => delay >= 1_990 || delay <= 10)).toBe(true)
    expect(capped).toEqual([4_010, 2_010, 10])
    const pages = memory.calls.filter((call) => call.operation === "messages").map((call) => call.query as Bag)
    expect(pages.filter((query) => query.limit === 200)).toHaveLength(6)
    expect(pages.filter((query) => query.limit === 16).length).toBeLessThanOrEqual(3)
    expect(memory.calls.filter((call) => call.operation === "session" && call.id === CHILD)).toHaveLength(1)
  })
  test("an old scratch --dependency maps read-only to its session and message; an unknown one is refused with the recipe", async () => {
    const fixture = await serviceFixture("legacy-dependency")
    const origin = { instanceId: fixture.target.address.instanceId, generation: fixture.target.address.generation, nativeID: fixture.target.address.nativeID }
    const work = (dependencyId: string, kind: string, extra: Bag) => ({ dependencyId, kind, sessionId: ROOT, directory: PROJECT, origin,
      state: "active", submission: "accepted", createdAt: "fixture", updatedAt: "fixture", ...extra })
    await writeFile(fixture.ledger, JSON.stringify({ schemaVersion: 2, targetKey: fixture.target.address.targetKey, registrationFile: fixture.file, revision: 2,
      work: [work("dep_old_turn", "work-turn", { messageId: "msg_U1" }), work("dep_old_create", "session-create", { state: "released" })] }))
    const before = await readFile(fixture.ledger, "utf8")
    fixture.pending.set(ROOT, [inboxItem("msg_U1")])
    expect((await cli(fixture, ["collect", ...owned(fixture), "--dependency", "dep_old_turn", "--json"])).out[0]).toMatchObject({ sessionId: ROOT, messageId: "msg_U1", turnState: "active" })
    expect((await cli(fixture, ["collect", ...owned(fixture), "--dependency", "dep_old_create", "--json"])).out[0]).toMatchObject({ sessionId: ROOT, warning: "exact creation recovered; no prompt sent" })
    expect(String((await cli(fixture, ["collect", ...owned(fixture), "--dependency", "dep_unknown", "--json"])).result)).toContain("--session S --message M")
    const different = join(scope.root, "not-the-owner-control")
    expect(String((await cli(fixture, ["collect", ...owned(fixture), "--dependency", "dep_old_turn", "--json"],
      { [STATE_ROOT_ENV]: different })).result)).toContain("recorded control root differs")
    expect(existsSync(different)).toBe(false)
    expect(await readFile(fixture.ledger, "utf8")).toBe(before)
    expect(fixture.calls.filter((call) => call.method === "POST")).toHaveLength(0)
  })
  test("native ID generator/parser and strict endpoint/CLI gates are not v1 fallbacks", async () => {
    expect(generateID("message", 1, (length) => new Uint8Array(length))).toMatch(/^msg_[a-f0-9]{12}[0-9A-Za-z]{14}$/)
    expect(generateID("session", 1, (length) => new Uint8Array(length))).toMatch(/^ses_[a-f0-9]{12}[0-9A-Za-z]{14}$/)
    expect(parseModel("fixture/model#high")).toEqual({ providerID: "fixture", id: "model", variant: "high" })
    expect(parseArgs(["send", "--session", ROOT, "--async", "fixture message"]).positional).toEqual(["fixture message"])
    expect(() => parseArgs(["send", "--directory", "--json"])).toThrow("requires a value")
    await expect(main(["send", "--session", ROOT, "--directory", PROJECT, "--port", "28920", "fixture"])).rejects.toThrow("diagnostics-only")
    await expect(main(["task", "--headless", "--directory", PROJECT, "--wait", "bad", "fixture"])).rejects.toThrow("--wait")
    expect(listenerEvidence({ pids: [] })).toEqual({ known: true, pids: [] })
    expect(listenerEvidence({ pids: [42510, 42510, 7] })).toEqual({ known: true, pids: [7, 42510] })
    for (const unknown of [null, {}, { pids: [0] }, { pids: ["42510"] }, { pids: [42510, null] }])
      expect(listenerEvidence(unknown)).toEqual({ known: false, pids: [] })
  })
})
