import path from "node:path"
import { peerDefaults } from "../../../../src/acf/interlink/contract"
import { InterlinkText } from "../../../../src/acf/interlink/text"
import {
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
  terminalTask,
  tool,
} from "./assert"
import type { Attempt, Pair } from "./cases"
import { controlled, liveIncarnation } from "./control"
import type { Home, Homes } from "./home"
import { writeNew } from "./manifest"
import { matchesNotice, type scriptedModel } from "./model"
import { digest, type Case } from "./report"
import { StoppedInputs } from "./stopped-inputs"
import { storedText, storedTimes } from "./stopped-times"

type Model = ReturnType<typeof scriptedModel>

function smokeRows(windows: boolean) {
  const lane = windows ? "instrumented" : "ordinary"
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
    stopped: { id: "Fixture-Smoke-Stopped-Inputs", lane },
    corpus: {
      id: "Fixture-Collector-Corpus",
      lane,
      missing: "NOT RUN: the separate CP-ocp-115 collector export includes later inputs and all §2.6 negatives",
    },
  } as const satisfies Record<string, Case>
}

export function smokeCases(windows: boolean): readonly Case[] {
  const rows = Object.values(smokeRows(windows))
  if (!windows) return rows
  return [
    ...rows.map((row) => ({ ...row, qualification: "Windows, instrumented (fixture ancestry)" })),
    {
      id: "Fixture-Windows-Ordinary-Smoke",
      lane: "ordinary",
      qualification: "Windows, ordinary",
      missing: "MISSING: safe Windows vault custody pending the user's decision",
    },
  ]
}

const finished = <T>(
  value: T,
  observation: string,
  control: string,
  facts?: Record<string, string | number | boolean | null>,
) => ({ value, proof: { observation, control, facts } })

// CP-ocp-115's native comparisons are independent of the owner-provided K verdict.
export async function sameServiceControl(home: Home, model: Model, attempt: Attempt, inputs?: StoppedInputs) {
  await attempt(smokeRows(process.platform === "win32").same, async () => {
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
    inputs?.tool(home, "FixtureLocalSend", "interlink", sent)
    await seen(model, "FixtureLocalReceive")
    await idle(home, holder)
    const entry = await sameService(home, sent, holder)
    inputs?.rows(home, "FixtureLocalSend row", (k) => k.localRows.some((row) => row.id === entry && row.kind === "message" &&
      row.sender_session === caller && row.recipient_session === holder && row.admitted === "read"))
    return finished(
      undefined,
      "Same-service native tool produced a real read inbox row",
      "Remote service field and peer outbox both absent",
      { item: digest(entry) },
    )
  })
}

export async function projectPolicyControl(home: Home, model: Model, attempt: Attempt) {
  await attempt(smokeRows(process.platform === "win32").projectOff, async () => {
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
) {
  await attempt(smokeRows(process.platform === "win32").query, async () => {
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
    inputs?.tool(home, "FixtureRemoteStatus", "session_status", queried)
    inputs?.tool(home, "FixtureLocalStatus", "session_status", local)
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
  await attempt(smokeRows(process.platform === "win32").off, async () => {
    // One smoke comparison, not H-PUBLISH or boot-fault matrix credit. Use the already-commissioned test carrier only.
    await startOff()
    const off = await tool(home, "a", caller, model, "FixtureNetworkOffStatus", "session_status", { mode: "peers" })
    inputs?.tool(home, "FixtureNetworkOffStatus", "session_status", off)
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
  provision: (plain: (a: Home, b: Home) => Promise<void>) => Promise<Pair>,
) {
  const rows = smokeRows(process.platform === "win32")
  // CP-ocp-115 §28: each verdict-bearing live read is recorded by native identity and re-read from the stopped homes.
  const inputs = new StoppedInputs()
  const { a, b, plan } = await provision((home) => sameServiceControl(home, model, attempt, inputs))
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
    inputs.tool(a.home, "FixtureLeftStatus", "session_status", left)
    inputs.tool(b.home, "FixtureRightStatus", "session_status", right)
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

  await projectPolicyControl(a.home, model, attempt)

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
    inputs.tool(a.home, "FixturePeerTask", "interlink", call)
    const task = await item(a.home, call, "task")
    await seen(model, "FixturePeerTaskInput")
    await idle(b.home, holder)
    await received(b.home, task.id, source, { expected: holder })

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
    inputs.tool(b.home, "FixturePeerReturn", "interlink", back)
    const returned = await terminalTask(a.home, task, "returned")
    requireFact(returned.return_id, "A has no durable return ID")
    await seen(model, "FixturePeerReturnInput")
    await idle(a.home, caller)
    await received(a.home, returned.return_id, destination, { expected: caller })
    const returnID = returned.return_id
    inputs.rows(a.home, "FixturePeerTask outbox returned", (k) => k.outbox.some((row) => row.id === task.id && row.kind === "task" &&
      row.task_state === "returned" && row.return_id === returnID))
    inputs.rows(b.home, "FixturePeerTask received", (k) => k.peerRows.some((row) => row.id === task.id && row.peer_service === a.service &&
      row.peer_session === caller && row.recipient_session === holder && row.admitted === "read") &&
      k.receipts.some((row) => row.id === task.id && row.peer_service === a.service && row.decision === "accepted"))
    inputs.rows(a.home, "FixturePeerReturn received", (k) => k.peerRows.some((row) => row.id === returnID && row.peer_service === b.service &&
      row.peer_session === holder && row.recipient_session === caller && row.admitted === "read") &&
      k.receipts.some((row) => row.id === returnID && row.peer_service === b.service && row.decision === "accepted"))
    return finished(
      { call, task },
      "Actual task accepted/read on B and actual return accepted/read on A",
      "Both native inputs tie exact peer identity and NULL native sender to durable receipts, not tool prose",
      { task: digest(task.id), return: digest(returned.return_id) },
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
    inputs.tool(a.home, "FixturePeerPlain", "interlink", sent)
    const accepted = await item(a.home, sent, "message")
    await seen(model, "FixturePeerPlainInput")
    await idle(b.home, holder)
    await received(b.home, accepted.id, source, { expected: holder })
    requireFact(accepted.task_state === null, "Plain message unexpectedly opened a task")
    inputs.rows(a.home, "FixturePeerPlain outbox accepted", (k) => k.outbox.some((row) => row.id === accepted.id &&
      row.kind === "message" && row.delivery === "accepted" && row.task_state === null))
    inputs.rows(b.home, "FixturePeerPlain received", (k) => k.peerRows.some((row) => row.id === accepted.id &&
      row.peer_service === a.service && row.recipient_session === holder && row.admitted === "read"))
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
    inputs.tool(a.home, "FixturePeerStart", "interlink", sent)
    const started = await item(a.home, sent, "start")
    await seen(model, "FixturePeerStartTitle")
    await seen(model, "FixturePeerStartedInput")
    const inbound = await received(b.home, started.id, source, { created: true })
    requireFact(
      inbound.recipient_session !== holder && inbound.recipient_session === started.peer_session,
      "Remote start did not return the new native recipient session",
    )
    const created = inbound.recipient_session
    inputs.rows(a.home, "FixturePeerStart outbox", (k) => k.outbox.some((row) => row.id === started.id && row.kind === "start" &&
      row.delivery === "accepted" && row.peer_session === created))
    inputs.rows(b.home, "FixturePeerStart created", (k) => k.peerRows.some((row) => row.id === started.id &&
      row.peer_service === a.service && row.created === true && row.recipient_session === created && row.admitted === "read"))
    await idle(b.home, inbound.recipient_session)
    await startedInProject(b.home, holder, inbound.recipient_session)
    await firstTurn(b.home, inbound.recipient_session, title, reply)
    return finished(
      { call: sent, task: started },
      "Remote start produced a different real session in B's prepared project, with its own generated title and successful first turn",
      "B's created/input row matches A's receipt; both sessions share the persisted project and directory; title and first reply used distinct native requests",
      { created: digest(inbound.recipient_session), task: digest(started.id) },
    )
  })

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

  await attempt(rows.cancel, async () => {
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
      inputs.tool(a.home, "FixturePeerQueued", "interlink", sent)
      const waiting = await item(a.home, sent, "task")
      await received(b.home, waiting.id, source, { expected: holder, unread: true })
      const call = await tool(
        a.home,
        "a",
        caller,
        model,
        "FixturePeerCancel",
        "interlink",
        { cancel: waiting.id },
        true,
        {
          task: waiting.id,
          text: InterlinkText.peer.outcome.cancelled(waiting.id, "FixtureB", {
            kind: "cancelled",
            at: "2000-01-01T00:00:00.000Z",
            input: { kind: "withdrawn-before-read" },
          }),
        },
      )
      inputs.tool(a.home, "FixturePeerCancel", "interlink", call)
      const cancel = await cancellation(a.home, b.home, call, waiting, source.service)
      requireFact(
        (await seen(model, "FixturePeerCancel-Complete")).noticeItem === cancel.id,
        "Model's native outcome did not name the exact accepted cancel item",
      )
      await terminalTask(a.home, waiting, "cancelled")
      inputs.rows(a.home, "FixturePeerCancel outbox", (k) => k.outbox.some((row) => row.id === cancel.id && row.kind === "cancel" &&
        row.notice_key === "cancel" && row.task === waiting.id && row.delivery === "accepted") &&
        k.outbox.some((row) => row.id === waiting.id && row.task_state === "cancelled"))
      inputs.rows(b.home, "FixturePeerCancel received unread", (k) => k.receipts.some((row) => row.id === cancel.id &&
        row.peer_service === a.service && row.kind === "cancel" && row.decision === "accepted") &&
        k.peerRows.some((row) => row.id === waiting.id && row.peer_service === a.service && row.state === "cancelled" && row.read_seq === null))
      return finished(
        undefined,
        "A's real cancel reached accepted and the related task closed cancelled; B had not read the input",
        "B's live model turn was held, and the receiver's unread proof precedes and follows cancellation",
        { task: digest(waiting.id), cancel: digest(cancel.id) },
      )
    } finally {
      held.resolve()
      await idle(b.home, holder)
    }
  })

  await remoteStatusControl(a.home, model, attempt, caller, destination, inputs)

  let senderNotice: { readonly id: string; readonly time: number; readonly reply: string } | undefined
  await attempt(rows.retired, async () => {
    const pendingStart = startEvidence.task
    requireFact(pendingStart.peer_session, "Missing started B session for the retirement control")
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
    await idle(b.home, pendingStart.peer_session)
    const holderNotice = await nativeNoticeReceipt(b.home, pendingStart.peer_session, pendingStart.id, endCue)
    await inputs.notice(b.home, "FixtureRetiredStartHolder notice", pendingStart.peer_session, holderNotice)
    const checked = await tool(b.home, "b", holder, model, "FixtureRetiredStatus", "session_status", { mode: "peers" })
    inputs.tool(b.home, "FixtureRetiredStatus", "session_status", checked)
    const swept = checked.output.match(/local completion done \(([1-9]\d*) scopes? ended and swept;/)
    requireFact(
      swept && !checked.output.includes("local completion NOT done"),
      "K's own completion status did not establish retirement completion",
    )
    // Allow the normal minute read plus turn headroom. No polling tool/prompt at A and no shortened K clock.
    await seen(model, "FixtureRetiredSender", peerDefaults.openCheckMs + 25_000)
    await idle(a.home, caller)
    const notice = await nativeNoticeReceipt(a.home, caller, pendingStart.id, (text) => matchesNotice(text, cue), reply)
    await inputs.notice(a.home, "FixtureRetiredSender notice", caller, notice)
    senderNotice = { id: notice.id, time: notice.time, reply }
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
    inputs.rows(b.home, "retirement end at B", (k) => k.scopes.some((scope) => scope.peer_service === a.service &&
      scope.state === "ended" && (scope.reason as { endRecordID?: unknown } | null)?.endRecordID === endRecord))
    inputs.rows(a.home, "retirement end at A", (k) => k.scopes.some((scope) => scope.peer_service === b.service &&
      scope.state === "ended" && JSON.stringify((scope.reason as { records?: unknown } | null)?.records) === JSON.stringify([endRecord])))
    const scanWaits = beforeCuts && afterCuts ? afterCuts.scanWaits - beforeCuts.scanWaits : null
    const validityReturns = beforeCuts && afterCuts ? afterCuts.validityReturns - beforeCuts.validityReturns : null
    if (process.platform === "win32")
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
    const prepared = controlled(homes, { type: "boot", fixtureAncestry: process.platform === "win32", listenerOff: true })
    a.child = await homes.start(a.home, prepared)
    await prepared.cut("n.listener.before-bind")
  }, inputs)

  // The smoke's scores stand only if every live read equals its stopped value; a difference is a finding.
  await attempt(rows.stopped, async () => {
    await homes.stop(a.child)
    await homes.stop(b.child)
    const sender = senderNotice
    requireFact(sender, "The sender notice was not recorded")
    const { count, differences } = await inputs.attest(homes, path.join(homes.run.privateDir, "stopped-inputs.json"))
    const stored = storedTimes(await homes.offlineDatabase(a.home), { messages: [sender.id] })
    const reply = stored.nextAssistant.get(sender.id)
    const exact = stored.messages.get(sender.id)?.time === sender.time && reply !== undefined && storedText(reply.data) === sender.reply
    requireFact(!differences.length && exact, `FINDING: ${[...differences, ...(exact ? [] : ["the sender notice's stored time or reply"])].join("; ")}`)
    return finished(
      undefined,
      "Every verdict-bearing smoke tool part, notice and K-row fact, re-read from the stopped homes, equalled its live read",
      "Both homes stopped and proved stopped before the read; the sender notice's stored time and reply re-read too",
      { inputs: count },
    )
  })
}
