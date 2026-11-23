import path from "node:path"
import { peerDefaults } from "../../../../src/acf/interlink/contract"
import { InterlinkText } from "../../../../src/acf/interlink/text"
import {
  armTool,
  cancellation,
  firstTurn,
  idle,
  item,
  launchMetadata,
  nativeNoticeReceipt,
  prompt,
  received,
  requireFact,
  response,
  sameService,
  seen,
  session,
  startedInProject,
  type StoppedHome,
  stoppedKRows,
  terminalTask,
  tool,
} from "./assert"
import { cancelContinuation, cancelOutcomeNotice, cancelRetryWindow, cancelTexts, settleCancelOutcome, storedCancelTiming } from "./cancel"
import type { Attempt, Pair } from "./cases"
import { controlled, liveIncarnation } from "./control"
import type { Home, Homes } from "./home"
import { writeNew } from "./manifest"
import { matchesNotice, type scriptedModel } from "./model"
import { digest, type Case } from "./report"
import type { StoppedInputs } from "./stopped-inputs"

type Model = ReturnType<typeof scriptedModel>

/** The smoke's stopped re-read row: every other row that recorded an input is provisional on it. */
export const smokeStoppedGate = "Fixture-Smoke-Stopped-Inputs"

/** `ordinaryVault`: Windows' ordinary custody run, whose boots and helpers are ordinary (no fixture ancestry). */
function smokeRows(windows: boolean, ordinaryVault = false) {
  const lane = windows && !ordinaryVault ? "instrumented" : "ordinary"
  return {
    same: { id: "Fixture-Same-Service-Plain", lane: "ordinary" },
    links: { id: "Fixture-K-Linked-Status", lane },
    task: { id: "Fixture-Remote-Task-Return", lane },
    message: { id: "Fixture-Remote-Plain-Message", lane },
    start: { id: "Fixture-Remote-New-Session-Start", lane },
    cancel: { id: "Fixture-Remote-Cancel-Unread", lane },
    query: { id: "Fixture-Remote-Session-Status", lane },
    retired: { id: "Fixture-Stopped-Retirement-Completion", lane },
    off: { id: "Fixture-Enrolled-N-Off-Control", lane: "instrumented" },
    projectOff: { id: "Fixture-Project-Interlink-Off-Control", lane },
    launchMetadata: { id: "Fixture-Remote-Launch-Metadata", lane },
    stopped: { id: smokeStoppedGate, lane },
    corpus: {
      id: "Fixture-Collector-Corpus",
      lane,
      missing: "NOT RUN: the separate CP-ocp-115 collector export includes later inputs and all §2.6 negatives",
    },
  } as const satisfies Record<string, Case>
}

export function smokeCases(windows: boolean, ordinaryVault = false): readonly Case[] {
  const rows = Object.values(smokeRows(windows, ordinaryVault))
  if (!windows) return rows
  // The ordinary run is itself the Windows ordinary smoke; the N-off control keeps its own instrumented lane.
  if (ordinaryVault)
    return rows.map((row) => ({ ...row, qualification: row.lane === "ordinary"
      ? "Windows, ordinary (account-folder vault; N's real ancestor walk)"
      : "Windows, instrumented listener-off boot on the account-folder vault (no fixture ancestry)" }))
  return [
    ...rows.map((row) => ({ ...row, qualification: "Windows, instrumented (fixture ancestry)" })),
    {
      id: "Fixture-Windows-Ordinary-Smoke",
      lane: "ordinary",
      qualification: "Windows, ordinary",
      missing: "MISSING: runs only in the ordinary custody smoke (smoke-ordinary), on an account-folder vault",
    },
  ]
}

// Projections for the stopped re-run of each live predicate: the keyed identities and values the live check used.
type OutRow = Awaited<ReturnType<typeof item>>
type InRow = Awaited<ReturnType<typeof received>>
const outbox = (row: OutRow) => ({ id: row.id, kind: row.kind, local_session: row.local_session, local_message: row.local_message,
  local_call: row.local_call, delivery: row.delivery, peer_service: row.peer_service, peer_session: row.peer_session })
const inbound = (row: InRow) => ({ id: row.id, peer_service: row.peer_service, peer_session: row.peer_session,
  sender_session: row.sender_session, recipient_session: row.recipient_session, created: row.created, read_seq: row.read_seq })
const closed = (row: Awaited<ReturnType<typeof terminalTask>>) => ({ id: row.id, task_state: row.task_state, return_id: row.return_id })
const same = <T>(value: T) => value

const finished = <T>(
  value: T,
  observation: string,
  control: string,
  facts?: Record<string, string | number | boolean | null>,
) => ({ value, proof: { observation, control, facts } })

// CP-ocp-115's native comparisons are independent of the owner-provided K verdict.
export async function sameServiceControl(home: Home, model: Model, attempt: Attempt, inputs?: StoppedInputs) {
  const row = smokeRows(process.platform === "win32").same
  await attempt(row, async () => {
    const caller = await session(home, "Fixture Local Caller")
    const holder = await session(home, "Fixture Local Holder")
    // Both sessions are on A. Either sender follow-up or receiver may reach the model first.
    response(model, "a", "FixtureLocalReceive", "FixtureLocalPayload")
    const sent = await tool(
      home,
      "a",
      caller,
      model,
      "FixtureLocalSend",
      "interlink",
      { kind: "message", sessionID: holder, prompt: "FixtureLocalPayload" },
      false,
    )
    // Both homes are still unenrolled: the absent peer outbox is re-read at the provisioned homes' stop, not at the end.
    inputs?.tool(row, home, "FixtureLocalSend", "interlink", sent, "pre-enrollment")
    await seen(model, "FixtureLocalReceive")
    await idle(home, holder)
    const entry = await sameService(home, sent, holder)
    inputs?.replay(row, home, "FixtureLocalSend same-service row", entry, async (at) => sameService(await at(home), sent, holder), same, "pre-enrollment")
    return finished(
      undefined,
      "Same-service native tool produced a real read inbox row",
      "Remote service field and peer outbox both absent",
      { item: digest(entry) },
    )
  })
}

export async function projectPolicyControl(home: Home, model: Model, attempt: Attempt, ordinaryVault = false) {
  await attempt(smokeRows(process.platform === "win32", ordinaryVault).projectOff, async () => {
    const off = await session(home, "Fixture Project Off", "project-off")
    response(model, "a", "FixtureProjectOffTurn", "FixtureProjectOffTurn", {
      expectInterlink: false,
      expectRemoteField: false,
    })
    await prompt(home, off, "FixtureProjectOffTurn", home.offProject)
    await seen(model, "FixtureProjectOffTurn")
    await idle(home, off, home.offProject)
    return finished(
      undefined,
      "Private project Interlink policy hid the tool from a real turn on enrolled A",
      "Normal project on that same boot had the tool, the remote field and linked status; this is not links-off",
    )
  })
}

export async function remoteStatusControl(
  home: Home,
  model: Model,
  attempt: Attempt,
  caller: string,
  peer: { readonly service: string; readonly session: string },
  inputs?: StoppedInputs,
  ordinaryVault = false,
) {
  const row = smokeRows(process.platform === "win32", ordinaryVault).query
  await attempt(row, async () => {
    const queried = await tool(
      home,
      "a",
      caller,
      model,
      "FixtureRemoteStatus",
      "session_status",
      { mode: "session", service: peer.service, sessionIDs: [peer.session] },
      true,
    )
    const local = await tool(
      home,
      "a",
      caller,
      model,
      "FixtureLocalStatus",
      "session_status",
      { mode: "session", sessionIDs: [peer.session] },
      true,
    )
    inputs?.tool(row, home, "FixtureRemoteStatus", "session_status", queried)
    inputs?.tool(row, home, "FixtureLocalStatus", "session_status", local)
    requireFact(
      queried.output.includes(peer.session) &&
        /as .+ reports it/.test(queried.output) &&
        !/as .+ reports it/.test(local.output),
      "Remote status answer was not distinguished from the same ID queried locally",
    )
    return finished(
      undefined,
      "B answered a real native remote status query",
      "A's non-routed query for the same ID did not return an attested remote report",
    )
  })
}

export async function listenerOffControl(
  home: Home, caller: string, model: Model, attempt: Attempt, startOff: () => Promise<void>, inputs?: StoppedInputs,
) {
  const row = smokeRows(process.platform === "win32").off
  await attempt(row, async () => {
    // One smoke comparison, not H-PUBLISH or boot-fault matrix credit. Use the already-commissioned test carrier only.
    await startOff()
    const off = await tool(home, "a", caller, model, "FixtureNetworkOffStatus", "session_status", { mode: "peers" })
    inputs?.tool(row, home, "FixtureNetworkOffStatus", "session_status", off)
    requireFact(
      /Links to other services: (off|did not start)/.test(off.output) &&
        !off.output.includes("Links to other services: on."),
      "Listener setup comparison did not report links off",
    )
    response(model, "a", "FixtureNativeStillOn", "FixtureNativeStillOn", { expectInterlink: true })
    await prompt(home, caller, "FixtureNativeStillOn")
    await seen(model, "FixtureNativeStillOn")
    await idle(home, caller)
    return finished(
      undefined,
      "Existing test-only listener-setup cut left native model and local Interlink available, but links off",
      "Healthy same enrolled home linked before the cut; a project policy denial hid the tool instead",
    )
  })
}

export function smokeComparisons(windows: boolean) {
  const { same, projectOff, off, query } = smokeRows(windows)
  return [same, projectOff, off, query]
}

export async function canonicalSmoke(
  homes: Homes,
  model: Model,
  attempt: Attempt,
  provision: (plain: (a: Home, b: Home) => Promise<() => Promise<void>>) => Promise<Pair>,
  inputs: StoppedInputs,
) {
  const ordinaryVault = homes.run.vaultParent !== undefined
  const rows = smokeRows(process.platform === "win32", ordinaryVault)
  // CP-ocp-115 §28: each verdict-bearing live read is recorded by native identity, and each live predicate re-run, on
  // the stopped homes. The same-service control's inputs are re-read when the still-unenrolled homes stop.
  const { a, b, plan } = await provision(async (home) => {
    await sameServiceControl(home, model, attempt, inputs)
    return async () => {
      await inputs.attest(homes, "pre-enrollment", path.join(homes.run.privateDir, "stopped-inputs-pre-enrollment.json"))
    }
  })
  const caller = await session(a.home, "Fixture Caller")
  const holder = await session(b.home, "Fixture Holder")
  const source = { service: a.service, session: caller }
  const destination = { service: b.service, session: holder }

  await attempt(rows.links, async () => {
    const left = await tool(a.home, "a", caller, model, "FixtureLeftStatus", "session_status", { mode: "peers" }, true)
    const right = await tool(
      b.home,
      "b",
      holder,
      model,
      "FixtureRightStatus",
      "session_status",
      { mode: "peers" },
      true,
    )
    inputs.tool(rows.links, a.home, "FixtureLeftStatus", "session_status", left)
    inputs.tool(rows.links, b.home, "FixtureRightStatus", "session_status", right)
    requireFact(
      [left, right].every(({ output }) => output.includes("Links to other services: on.")),
      "K did not report both homes linked",
    )
    return finished(
      undefined,
      "Both native status tools reported K linked and the model was offered the remote service field",
      "Plain case omitted the remote field; later receipt checks qualify exchange, not this status text alone",
    )
  })

  // Its control cites the normal project's linked status, the links row's attested tool part: provisional on the same gate.
  inputs.depends(rows.projectOff)
  await projectPolicyControl(a.home, model, attempt, ordinaryVault)

  const taskEvidence = await attempt(rows.task, async () => {
    const payload = "FixturePeerTaskPayload"
    response(model, "b", "FixturePeerTaskInput", payload)
    const call = await tool(
      a.home,
      "a",
      caller,
      model,
      "FixturePeerTask",
      "interlink",
      { kind: "task", service: b.service, sessionID: holder, prompt: payload },
      true,
    )
    inputs.tool(rows.task, a.home, "FixturePeerTask", "interlink", call)
    const task = await item(a.home, call, "task")
    inputs.replay(rows.task, a.home, "FixturePeerTask outbox item", task, async (at) => item(await at(a.home), call, "task"), outbox)
    await seen(model, "FixturePeerTaskInput")
    await idle(b.home, holder)
    const atB = await received(b.home, task.id, source, { expected: holder })
    inputs.replay(rows.task, b.home, "FixturePeerTask received", atB,
      async (at) => received(await at(b.home), task.id, source, { expected: holder }), inbound)

    const resultText = "FixturePeerReturnPayload"
    response(model, "a", "FixturePeerReturnInput", resultText)
    const back = await tool(
      b.home,
      "b",
      holder,
      model,
      "FixturePeerReturn",
      "interlink",
      { kind: "return", task: task.id, prompt: resultText },
      true,
    )
    inputs.tool(rows.task, b.home, "FixturePeerReturn", "interlink", back)
    const returned = await terminalTask(a.home, task, "returned")
    inputs.replay(rows.task, a.home, "FixturePeerTask returned", returned, async (at) => terminalTask(await at(a.home), task, "returned"), closed)
    const returnID = returned.return_id
    requireFact(returnID, "A has no durable return ID")
    await seen(model, "FixturePeerReturnInput")
    await idle(a.home, caller)
    const atA = await received(a.home, returnID, destination, { expected: caller })
    inputs.replay(rows.task, a.home, "FixturePeerReturn received", atA,
      async (at) => received(await at(a.home), returnID, destination, { expected: caller }), inbound)
    return finished(
      { call, task },
      "Actual task accepted/read on B and actual return accepted/read on A",
      "Both native inputs tie exact peer identity and NULL native sender to durable receipts, not tool prose",
      { task: digest(task.id), return: digest(returnID) },
    )
  })

  await attempt(rows.message, async () => {
    const payload = "FixturePeerPlainPayload"
    response(model, "b", "FixturePeerPlainInput", payload)
    const sent = await tool(
      a.home,
      "a",
      caller,
      model,
      "FixturePeerPlain",
      "interlink",
      { kind: "message", service: b.service, sessionID: holder, prompt: payload },
      true,
    )
    inputs.tool(rows.message, a.home, "FixturePeerPlain", "interlink", sent)
    const accepted = await item(a.home, sent, "message")
    inputs.replay(rows.message, a.home, "FixturePeerPlain outbox item", accepted, async (at) => item(await at(a.home), sent, "message"),
      (row) => ({ ...outbox(row), task_state: row.task_state }))
    await seen(model, "FixturePeerPlainInput")
    await idle(b.home, holder)
    const atB = await received(b.home, accepted.id, source, { expected: holder })
    inputs.replay(rows.message, b.home, "FixturePeerPlain received", atB,
      async (at) => received(await at(b.home), accepted.id, source, { expected: holder }), inbound)
    requireFact(accepted.task_state === null, "Plain message unexpectedly opened a task")
    return finished(
      undefined,
      "Remote plain message accepted and read without opening a task",
      "Unlike the same-service control it has the peer receipt, NULL local sender and actual peer input",
      { message: digest(accepted.id) },
    )
  })

  const startEvidence = await attempt(rows.start, async () => {
    const payload = "FixturePeerStartPayload"
    const title = "Fixture start title"
    const reply = "Fixture first native reply"
    model.enqueue(
      "b",
      {
        label: "FixturePeerStartTitle",
        cue: { role: "title", text: payload },
        reply: { text: title },
      },
      {
        label: "FixturePeerStartedInput",
        cue: { role: "user", text: payload },
        reply: { text: reply },
      },
    )
    const sent = await tool(
      a.home,
      "a",
      caller,
      model,
      "FixturePeerStart",
      "interlink",
      { kind: "task", service: b.service, target_project: b.home.roots.project, agent: "fixture", prompt: payload },
      true,
    )
    inputs.tool(rows.start, a.home, "FixturePeerStart", "interlink", sent)
    const started = await item(a.home, sent, "start")
    inputs.replay(rows.start, a.home, "FixturePeerStart outbox item", started, async (at) => item(await at(a.home), sent, "start"), outbox)
    await seen(model, "FixturePeerStartTitle")
    await seen(model, "FixturePeerStartedInput")
    const arrived = await received(b.home, started.id, source, { created: true })
    inputs.replay(rows.start, b.home, "FixturePeerStart received", arrived,
      async (at) => received(await at(b.home), started.id, source, { created: true }), inbound)
    requireFact(
      arrived.recipient_session !== holder && arrived.recipient_session === started.peer_session,
      "Remote start did not return the new native recipient session",
    )
    const created = arrived.recipient_session
    await idle(b.home, created)
    const project = await startedInProject(b.home, holder, created)
    inputs.replay(rows.start, b.home, "FixturePeerStart project", project, async (at) => startedInProject(await at(b.home), holder, created), same)
    const turn = await firstTurn(b.home, created, title, reply)
    inputs.replay(rows.start, b.home, "FixturePeerStart first turn", turn, async (at) => firstTurn(await at(b.home), created, title, reply), same)
    return finished(
      { call: sent, task: started },
      "Remote start produced a different real session in B's prepared project, with its own generated title and successful first turn",
      "B's created/input row matches A's receipt; both sessions share the persisted project and directory; title and first reply used distinct native requests",
      { created: digest(created), task: digest(started.id) },
    )
  })

  // Reads only the two attested tool parts' metadata and the replayed outbox rows' peer service.
  inputs.depends(rows.launchMetadata)
  await attempt(rows.launchMetadata, async () => {
    const task = launchMetadata(taskEvidence.call.metadata, taskEvidence.task)
    const start = launchMetadata(startEvidence.call.metadata, startEvidence.task)
    requireFact(task.id !== start.id, "Remote task and new-session start must have different launch IDs")
    return finished(
      undefined,
      "Actual completed native tool parts for task and new-session start both carried CP-ocp-113 launch metadata",
      "Exact call-ID tool parts yielded kind/task/id/service/delivery and no recipient; separately tied outbox rows corroborate identity but do not supply metadata",
      { taskMetadata: digest(JSON.stringify(task)), startMetadata: digest(JSON.stringify(start)) },
    )
  })

  const cancelEvidence = await attempt(rows.cancel, async () => {
    const held = Promise.withResolvers<void>()
    response(model, "b", "FixtureHoldHolder", "FixtureHoldHolder", { hold: held.promise })
    await prompt(b.home, holder, "FixtureHoldHolder")
    await seen(model, "FixtureHoldHolder")
    try {
      const sent = await tool(
        a.home,
        "a",
        caller,
        model,
        "FixturePeerQueued",
        "interlink",
        { kind: "task", service: b.service, sessionID: holder, prompt: "FixtureUnseenInput" },
        true,
      )
      inputs.tool(rows.cancel, a.home, "FixturePeerQueued", "interlink", sent)
      const waiting = await item(a.home, sent, "task")
      inputs.replay(rows.cancel, a.home, "FixturePeerQueued outbox item", waiting, async (at) => item(await at(a.home), sent, "task"), outbox)
      const unread = await received(b.home, waiting.id, source, { expected: holder, unread: true })
      inputs.replay(rows.cancel, b.home, "FixturePeerQueued received unread", unread,
        async (at) => received(await at(b.home), waiting.id, source, { expected: holder, unread: true }), inbound)
      // Either native continuation (the H driver's reviewed logic, shared): the inline accepted outcome, or the pending
      // acknowledgement and then the worker-delivered accepted notice. B's input stays held and unread throughout.
      const expected = cancelTexts(waiting.id, b.home.name)
      armTool(model, "a", "FixturePeerCancel", { role: "user", text: "FixturePeerCancel" },
        { tool: "interlink", args: { cancel: waiting.id } }, { remoteField: true, cancelRetry: expected })
      await prompt(a.home, caller, "FixturePeerCancel")
      const { shape, result: call } = await cancelContinuation(a.home, caller, model, "FixturePeerCancel", expected)
      inputs.tool(rows.cancel, a.home, "FixturePeerCancel", "interlink", call)
      const cancel = await cancellation(a.home, b.home, call, waiting, source.service)
      inputs.replay(rows.cancel, a.home, "FixturePeerCancel accepted", cancel,
        async (at) => cancellation(await at(a.home), await at(b.home), call, waiting, source.service),
        (row) => ({ id: row.id, kind: row.kind, notice_key: row.notice_key, task: row.task, local_session: row.local_session,
          peer_service: row.peer_service, delivery: row.delivery }))
      const outcome = await settleCancelOutcome(a.home, caller, model, "FixturePeerCancel", expected, shape, call.message, cancelRetryWindow)
      requireFact(outcome.item === cancel.id, "Model's native outcome did not name the exact accepted cancel item")
      await inputs.notice(rows.cancel, a.home, "FixturePeerCancel accepted notice", caller, { id: outcome.notice.id, text: outcome.notice.text })
      inputs.replay(rows.cancel, a.home, "FixturePeerCancel notice receipt and reply", outcome.notice,
        async (at) => cancelOutcomeNotice(await at(a.home), caller, outcome.item, expected, shape, call.message), same)
      const ended = await terminalTask(a.home, waiting, "cancelled")
      inputs.replay(rows.cancel, a.home, "FixturePeerQueued cancelled", ended, async (at) => terminalTask(await at(a.home), waiting, "cancelled"), closed)
      return finished(
        { shape, cancel: cancel.id, notice: outcome.notice.id },
        "A's real cancel reached accepted and the related task closed cancelled; B had not read the input",
        "B's live model turn was held, and the receiver's unread proof precedes and follows cancellation; the native continuation shape is recorded",
        { task: digest(waiting.id), cancel: digest(cancel.id), shape },
      )
    } finally {
      held.resolve()
      await idle(b.home, holder)
    }
  })

  await remoteStatusControl(a.home, model, attempt, caller, destination, inputs, ordinaryVault)

  await attempt(rows.retired, async () => {
    const pendingStart = startEvidence.task
    const startedSession = pendingStart.peer_session
    requireFact(startedSession, "Missing started B session for the retirement control")
    const at = 0 // The producer supplies A's own end time; only this field and the header timestamp are variable.
    // A has linked with B and retains its verified server label (dispatch.serverOf, scope.serverLabel).
    // N's local grant names the fixture from its home basename. The retired B boot below has no peer label view.
    const [before, afterTime, ...extra] = InterlinkText.peer.outcome
      .ended({ id: pendingStart.id, kind: "start", task: null }, b.home.name, at, true, "other")
      .split(InterlinkText.localTime(at))
    requireFact(before && afterTime && extra.length === 0, "Unexpected format for the sender's native notice")
    const cue = { role: "notice" as const, task: pendingStart.id, before, after: afterTime }
    const reply = "Fixture sender closure read"
    // A stays live. K tells and admits the active sender notice when the relationship ends (dispatch.endItems).
    // Arm before that end can happen, and do not prompt A again until it handles this exact notice on its own.
    model.enqueue("a", { label: "FixtureRetiredSender", cue, reply: { text: reply } })
    await homes.stop(b.child)
    const original = a.child
    const preEnd = await liveIncarnation(homes, original)
    const beforeCuts = plan.workerCounts(original)
    const retirement = (phase: string, fact: unknown) =>
      writeNew(path.join(homes.run.privateDir, `retirement-${phase}.json`), fact)
    await retirement("before", { ...preEnd, cuts: beforeCuts })
    const retired = await plan.retire(b.home, b.grant)
    requireFact(
      retired.code === 0 &&
        retired.result?.type === "retired" &&
        retired.result.homeGrantID === b.grant &&
        retired.result.serviceID === b.service &&
        typeof retired.result.endRecordID === "string" &&
        typeof retired.result.revokedAt === "number" &&
        Number.isSafeInteger(retired.result.revokedAt) &&
        retired.result.revokedAt >= preEnd.at,
      "Stopped helper did not return the actual matching retirement",
    )
    await retirement("helper", { at: Date.now(), revokedAt: retired.result.revokedAt, cuts: plan.workerCounts(original) })
    const endCue = InterlinkText.notice
      .endedBy(pendingStart.id, a.service, 0, "other")
      .split(InterlinkText.localTime(0))[0]
    // The real K sweep cancels the still-open start and wakes its holder, independently of the named status turn.
    response(model, "b", "FixtureRetiredStartHolder", endCue)
    const after = await plan.boot(b.home)
    requireFact(
      after.binding?.id && after.binding.id !== b.child.binding?.id,
      "K-aware boot after retirement must be a new incarnation",
    )
    b.child = after
    await seen(model, "FixtureRetiredStartHolder")
    await idle(b.home, startedSession)
    const holderNotice = await nativeNoticeReceipt(b.home, startedSession, pendingStart.id, endCue)
    await inputs.notice(rows.retired, b.home, "FixtureRetiredStartHolder notice", startedSession, holderNotice)
    inputs.replay(rows.retired, b.home, "FixtureRetiredStartHolder notice receipt", holderNotice,
      async (stopped) => nativeNoticeReceipt(await stopped(b.home), startedSession, pendingStart.id, endCue), same)
    const checked = await tool(b.home, "b", holder, model, "FixtureRetiredStatus", "session_status", { mode: "peers" })
    inputs.tool(rows.retired, b.home, "FixtureRetiredStatus", "session_status", checked)
    const swept = checked.output.match(/local completion done \(([1-9]\d*) scopes? ended and swept;/)
    requireFact(
      swept && !checked.output.includes("local completion NOT done"),
      "K's own completion status did not establish retirement completion",
    )
    // Allow the normal minute read plus turn headroom. No polling tool/prompt at A and no shortened K clock.
    await seen(model, "FixtureRetiredSender", peerDefaults.openCheckMs + 25_000)
    await idle(a.home, caller)
    const senderMatch = (text: string) => matchesNotice(text, cue)
    const notice = await nativeNoticeReceipt(a.home, caller, pendingStart.id, senderMatch, reply)
    await inputs.notice(rows.retired, a.home, "FixtureRetiredSender notice", caller, notice)
    // The stopped re-run keeps the live reply check: the next assistant after the notice succeeded with the exact text.
    inputs.replay(rows.retired, a.home, "FixtureRetiredSender notice receipt and reply", notice,
      async (stopped) => nativeNoticeReceipt(await stopped(a.home), caller, pendingStart.id, senderMatch, reply), same)
    const postNotice = await liveIncarnation(homes, original)
    const afterCuts = plan.workerCounts(original)
    await retirement("sender", { ...postNotice, notice, cuts: afterCuts })
    requireFact(
      a.child === original &&
        preEnd.pid === postNotice.pid &&
        preEnd.born === postNotice.born &&
        notice.time >= retired.result.revokedAt &&
        notice.time <= postNotice.at,
      "Sender notice must be witnessed in the same live fixture incarnation, after the end",
    )
    const endRecord = retired.result.endRecordID
    // The ends were not read live; their expected values are the helper's own end record.
    const scopeEnd = async (home: Home, peer: string, stopped: (home: Home) => Promise<StoppedHome>) => {
      const scopes = (await stoppedKRows(await stopped(home))).scopes.filter((scope) => scope.peer_service === peer)
      requireFact(scopes.length === 1, "Expected one stopped scope for the retired relationship")
      return { state: scopes[0]!.state, reason: scopes[0]!.reason as unknown }
    }
    inputs.replay(rows.retired, b.home, "retirement end at B", { state: "ended", endRecordID: endRecord },
      async (stopped) => {
        const scope = await scopeEnd(b.home, a.service, stopped)
        return { state: scope.state, endRecordID: (scope.reason as { endRecordID?: unknown } | null)?.endRecordID }
      }, same)
    inputs.replay(rows.retired, a.home, "retirement end at A", { state: "ended", records: [endRecord] },
      async (stopped) => {
        const scope = await scopeEnd(a.home, b.service, stopped)
        return { state: scope.state, records: (scope.reason as { records?: unknown } | null)?.records }
      }, same)
    const scanWaits = beforeCuts && afterCuts ? afterCuts.scanWaits - beforeCuts.scanWaits : null
    const validityReturns = beforeCuts && afterCuts ? afterCuts.validityReturns - beforeCuts.validityReturns : null
    // Only an instrumented sender reports its worker cuts; an ordinary boot has none to count (as on Linux).
    if (process.platform === "win32" && !ordinaryVault)
      requireFact(
        scanWaits !== null && scanWaits > 0 && validityReturns !== null && validityReturns > 0,
        "The instrumented sender must show worker scans and successful validity returns around the end",
      )
    return finished(
      undefined,
      "Exact stopped-helper retirement and new K-aware B boot completed its sweep; B's holder saw its cancellation wake, and the still-running A caller answered its exact sender notice",
      "Helper retirement is not completion; A's sender reply persisted before its next comparison prompt, without stopping A or co-promoting that prompt",
      { end: digest(retired.result.endRecordID), swept: Number(swept[1]), sameIncarnation: true, scanWaits, validityReturns },
    )
  })

  await listenerOffControl(a.home, caller, model, attempt, async () => {
    await homes.stop(a.child)
    const prepared = controlled(homes, { type: "boot", fixtureAncestry: process.platform === "win32" && !ordinaryVault, listenerOff: true })
    a.child = await homes.start(a.home, prepared)
    await prepared.cut("n.listener.before-bind")
  }, inputs)

  // The smoke's live rows stand only if every recorded input equals its stopped value (cases.ts settles the rest).
  await attempt(rows.stopped, async () => {
    await homes.stop(a.child)
    await homes.stop(b.child)
    await inputs.attest(homes, "final", path.join(homes.run.privateDir, "stopped-inputs.json"))
    const { missing, differences, count } = inputs.settled()
    requireFact(!missing.length && !differences.length,
      `FINDING: ${[...missing.map((phase) => `the ${phase} inputs were never re-read`), ...differences].join("; ")}`)
    // The cancel's stored delivery history, for either shape: created, first sent, decided and its notice's stored time.
    const timing = storedCancelTiming(await homes.offlineDatabase(a.home), cancelEvidence.cancel, cancelEvidence.notice, cancelEvidence.shape)
    await writeNew(path.join(homes.run.privateDir, "cancel-shape.json"), { shape: cancelEvidence.shape, ...timing })
    return finished(
      undefined,
      "Every verdict-bearing smoke tool part, notice and live predicate, re-read or re-run on the stopped homes, equalled its live read",
      "Both homes proved stopped before each read; the same-service inputs re-read at the unenrolled homes' stop",
      { inputs: count, cancelShape: cancelEvidence.shape, cancelAttempts: Number(timing.attempts),
        cancelFirstClaimAfterCreatedMs: Number(timing.firstClaim) - Number(timing.created),
        cancelNoticeAfterCreatedMs: Number(timing.notice) - Number(timing.created) },
    )
  })
}