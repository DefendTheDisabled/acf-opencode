import { expect, test } from "bun:test"
import { AIError } from "@opencode/ai/effect"
import { classifyProviderFailure, isRetryable, providerErrorMessage } from "../../../../../ai/src/provider-error"
import { httpFailure } from "../../../../../ai/src/route/executor"
import { InterlinkText } from "../../../../src/acf/interlink/text"
import { toSessionError } from "../../../../src/session/to-session-error"
import {
  acceptedCancelReply, cancelFollowup, type ExactPeerInput, type Intent, isPassiveText, isReconcileNotice, passiveDigest, type PassiveInput, stripPassives, matchesHistoryInput, matchesNotice, matchIntent, modelConfig, nativeRestartText,
  rejectionResponse, resolveReply, restartInput, scriptedModel, scriptedRejectionMessage, streamResponse,
} from "./model"
import { jsonChanges } from "./home"
import { object } from "./manifest"

const body = {
  model: "scripted",
  stream: true,
  messages: [{ role: "user", content: [{ type: "text", text: "FixtureCurrent" }] }],
  tools: [
    { type: "function", function: { name: "interlink", parameters: { properties: { service: { type: "string" } } } } },
  ],
}
const task: Intent = {
  label: "FixtureTask",
  cue: { role: "user", text: "FixtureCurrent" },
  reply: { tool: "interlink", args: { kind: "message" } },
  expectRemoteField: true,
}

test("old cue, wrong tool or absent remote field cannot select the send response", () => {
  expect(matchIntent(body, task)).toEqual({ remoteField: true })
  expect(() =>
    matchIntent({ ...body, messages: [...body.messages, { role: "user", content: "FixtureLater" }] }, task),
  ).toThrow("Latest native input")
  expect(() => matchIntent({ ...body, tools: [] }, task)).toThrow("not offered")
  expect(() => matchIntent(body, { ...task, expectRemoteField: false })).toThrow("remote service field")
})

test("an exact planned prompt and peer input reject a different sender, kind or any extra text", () => {
  const from = "fixture:fixture%2Fscripted%3Adefault@FixtureProject:ses_000000:Local%20device:FixtureA"
  const text = "Fixture payload"
  const request = (content: string) => ({ ...body, messages: [{ role: "user", content }] })
  const intent: Intent = { label: "FixtureExactPeer", cue: { role: "fixture-input", text }, reply: { text: "Fixture reply" } }
  const peer: Intent = { ...intent, cue: { role: "fixture-input", text, peer: { kind: "message", from, clockLabel: "FixtureA" } } }
  const native = `[Interlink message · from ${from} · 2000-01-01 00:00 +00:00]\n${text}`
  const later = native.replace("]\n", " · sent 1999-12-31 23:58 +00:00 (FixtureA's clock)]\n")
  expect(matchIntent(request(text), intent).remoteField).toBe(true)
  expect(matchIntent(request(native), peer).remoteField).toBe(true)
  expect(matchIntent(request(later), peer).remoteField).toBe(true)
  for (const confusable of [text, native + "\nExtra", native.replace("FixtureA", "FixtureB"), native.replace("Interlink message", "Interlink task"),
    later.replace("FixtureA's clock", "FixtureB's clock"), later.replace("1999-12-31", "unknown")])
    expect(() => matchIntent(request(confusable), peer)).toThrow("Latest native input")
  expect(() => matchIntent(request("Old text " + text), intent)).toThrow("Latest native input")
})

test("tool follow-up accepts the latest matching tool call, not a lookalike result", () => {
  const finish: Intent = {
    label: "FixtureFinish",
    cue: { role: "tool", after: "FixtureTask" },
    reply: { text: "Fixture end" },
  }
  const reply = {
    ...body,
    messages: [...body.messages, { role: "tool", tool_call_id: "FixtureCall7", content: "Fixture success" }],
  }
  expect(matchIntent(reply, finish, 7).remoteField).toBe(true)
  expect(() => matchIntent(reply, finish, 6)).toThrow("Latest native input")
  expect(() =>
    matchIntent({ ...reply, messages: [...reply.messages, { role: "user", content: "FixtureNew" }] }, finish, 7),
  ).toThrow()
})

test("a planned remote return must carry the exact original task and holder", () => {
  const text = "Fixture H2d back"
  const taskID = "msg_000000FixtureTask"
  const from = "fixture:fixture%2Fscripted%3Adefault@FixtureProject:ses_000000:Local%20device:FixtureB"
  const step: Intent = {
    label: "FixtureReturn", cue: { role: "fixture-input", text, peer: { kind: "return", from, clockLabel: "FixtureB", task: taskID } },
    reply: { text: "Fixture H2d back read" },
  }
  const exact = `[Interlink return · from ${from} · task ${taskID} · 2000-01-01 00:00 +00:00]\n${text}`
  const request = (content: string) => ({ ...body, messages: [{ role: "user", content }] })
  expect(matchIntent(request(exact), step).remoteField).toBe(true)
  for (const wrong of [exact.replace("FixtureTask", "FixtureOther"), exact.replace("ses_000000", "ses_000001"),
    exact.replace("Interlink return", "Interlink notice"), `${exact}\nExtra`])
    expect(() => matchIntent(request(wrong), step)).toThrow("Latest native input")
})

test("a local recovery input cannot impersonate the attested close report or carry a peer clock", () => {
  const local = "fixture:scripted@FixtureProject:ses_000000"
  const peer = "fixture:fixture%2Fscripted%3Adefault@0000000000000000000000000000000000000000:ses_000000:Local%20device:FixtureB"
  const at = "2000-01-01 00:00 +00:00"
  const task = "msg_000000"
  const request = (content: string) => ({ ...body, messages: [{ role: "user", content }] })
  const exact = `[Interlink notice · from ${peer} · task ${task} · ${at}]\nFixture exact close`
  const closed: Intent = { label: "FixtureClosed", reply: { text: "Fixture read" },
    cue: { role: "fixture-input", text: "Fixture exact close", peer: { kind: "notice", task, from: peer, clockLabel: "FixtureB" } } }
  expect(matchIntent(request(exact), closed).remoteField).toBe(true)
  for (const bad of [exact.replace(peer, local), exact.replace(task, "msg_000001"), exact.replace("notice", "message"), `${exact}\nextra`])
    expect(() => matchIntent(request(bad), closed)).toThrow("Latest native input")

  const wake: Intent = { label: "FixtureWake", reply: { text: "Fixture read" },
    cue: { role: "fixture-input", text: "Fixture wake", peer: { kind: "message", from: local } } }
  const wakeInput = `[Interlink message · from ${local} · ${at}]\nFixture wake`
  expect(matchIntent(request(wakeInput), wake).remoteField).toBe(true)
  expect(() => matchIntent(request(wakeInput.replace("]", ` · sent ${at} (FixtureB's clock)]`)), wake)).toThrow("Latest native input")
  expect(() => matchIntent(request(wakeInput.replace(local, peer)), wake)).toThrow("Latest native input")
})

test("a passive peer input: the history phrase on the label line, otherwise exactly the cue", () => {
  const peer = "fixture:fixture%2Fscripted%3Adefault@0000000000000000000000000000000000000000:ses_000000:Local%20device:FixtureB"
  const at = "2000-01-01 00:00 +00:00"
  const task = "msg_000000"
  const earlier = InterlinkText.peer.history.earlier
  const cue = { text: "Fixture exact close", peer: { kind: "notice" as const, task, from: peer, clockLabel: "FixtureB" } }
  const label = `[Interlink notice · from ${peer} · task ${task} · ${at}]`
  expect(matchesHistoryInput(`${label} ${earlier}\nFixture exact close`, cue, earlier)).toBe(true)
  for (const bad of [
    `${label}\nFixture exact close`, // no phrase: the waking form
    `${label}\nFixture exact close ${earlier}`, // the phrase in the body, not on the label line
    `${label} ${InterlinkText.peer.history["earlier-since-returned"]}\nFixture exact close`, // another phrase
    `${label} ${earlier}\nFixture other close`, // another body
    `${label.replace(task, "msg_000001")} ${earlier}\nFixture exact close`, // another task
    `${label} ${earlier}\nFixture exact close\nextra`,
  ]) expect(matchesHistoryInput(bad, cue, earlier)).toBe(false)
})

test("the exact native restart cue must be the new tail and name the earlier issued tool call", () => {
  const step: Intent = { label: "FixtureRestart", cue: { role: "native-restart", after: "FixtureOriginal" }, reply: { text: "Fixture resume acknowledged" } }
  const tool = { role: "tool", tool_call_id: "FixtureCall7", content: "Tool execution interrupted: interlink" }
  const restart = { role: "user", content: nativeRestartText }
  expect(matchIntent({ ...body, messages: [tool, restart] }, step, 7).remoteField).toBe(true)
  for (const messages of [[tool, restart, { role: "user", content: "Fixture later" }],
    [{ ...tool, tool_call_id: "FixtureCall8" }, restart], [tool, { ...restart, content: `${nativeRestartText}\nextra` }],
    [tool, { role: "tool", content: nativeRestartText }]])
    expect(() => matchIntent({ ...body, messages }, step, 7)).toThrow("Latest native input")
})

test("a copy's restart cue: the marker then native's exact changed-environment update, in the chat route's two lowerings", () => {
  const environment = "The environment you are running in is now:\n<env>\n  Working directory: FixtureSource\n</env>"
  const step: Intent = { label: "FixtureRestart", cue: { role: "native-restart", after: "FixtureOriginal", environment },
    reply: { text: "Fixture resume acknowledged" } }
  const tool = { role: "tool", tool_call_id: "FixtureCall7", content: "Tool execution interrupted: interlink" }
  // The chat route escapes and wraps a mid-conversation system message (`ai/src/protocols/shared.ts:188-198`).
  const update = "<system-update>\nThe environment you are running in is now:\n&lt;env&gt;\n  Working directory: FixtureSource\n&lt;/env&gt;\n</system-update>"
  expect(restartInput(`${nativeRestartText}\n${update}`, environment)).toBe(true)
  expect(restartInput([{ type: "text", text: nativeRestartText }, { type: "text", text: update, cache_control: {} }], environment)).toBe(true)
  expect(matchIntent({ ...body, messages: [tool, { role: "user", content: `${nativeRestartText}\n${update}` }] }, step, 7).remoteField).toBe(true)
  // Near misses: the bare marker, an unwrapped or changed update, another order, and an extra part.
  for (const content of [nativeRestartText, `${nativeRestartText}\n${environment}`, `${nativeRestartText}\n${update.replace("FixtureSource", "FixtureCopy")}`,
    `${update}\n${nativeRestartText}`, `${nativeRestartText}\n${update}\n`,
    [{ type: "text", text: nativeRestartText }, { type: "text", text: update }, { type: "text", text: "extra" }]]) {
    expect(restartInput(content, environment)).toBe(false)
    expect(() => matchIntent({ ...body, messages: [tool, { role: "user", content }] }, step, 7)).toThrow("Latest native input")
  }
  // Without an environment the update is refused: the ordinary cue stays the bare marker.
  expect(restartInput(`${nativeRestartText}\n${update}`)).toBe(false)
})

test("a notice's fixed spans: exact with no timestamp, with two, and the one-timestamp form unchanged", () => {
  const at = "2000-01-01 00:00 +00:00"
  const task = "msg_000000"
  const header = `[Interlink notice · task ${task} · ${at}]`
  // No timestamp: the copy rule's notices are exact text.
  const copied = InterlinkText.peer.outcome.copied(["msg_1", "msg_2"])
  expect(matchesNotice(`${header}\n${copied}`, { task, spans: [copied] })).toBe(true)
  for (const wrong of [`${header}\n${copied} `, `${header}\n${InterlinkText.peer.outcome.copied(["msg_2", "msg_1"])}`,
    `${header.replace(task, "msg_000001")}\n${copied}`, `${header}\n${copied}\nextra`])
    expect(matchesNotice(wrong, { task, spans: [copied] })).toBe(false)
  // Two timestamps: an exposed expiry's send and stop times, each a native timestamp in its place.
  const spans = ["Interlink task msg_1: delivery unknown (x). It was sent to S at ", " and no answer came back. Retrying stopped at ", ". End."]
  const body = `${spans[0]}${at}${spans[1]}${at}${spans[2]}`
  expect(matchesNotice(`${header}\n${body}`, { task, spans })).toBe(true)
  for (const wrong of [`${spans[0]}${at}${spans[1]}${spans[2]}`, `${spans[0]}${at}${spans[1]}unknown time here${spans[2]}`,
    `${spans[0]}${at}${spans[1]}${at}${spans[2]}!`, `${spans[0]}${at}${at}${spans[1]}${spans[2]}`])
    expect(matchesNotice(`${header}\n${wrong}`, { task, spans })).toBe(false)
  // The one-timestamp form reads as two spans.
  expect(matchesNotice(`${header}\nBefore ${at} after.`, { task, before: "Before ", after: " after." })).toBe(true)
  expect(matchesNotice(`${header}\nBefore ${at} after.`, { task, spans: ["Before ", " after."] })).toBe(true)
  expect(matchesNotice(`${header}\nBefore  after.`, { task, before: "Before ", after: " after." })).toBe(false)
})

test("only the copy may resume a call its source was killed in, observed on the source's address", async () => {
  const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) })
  const port = free.port!
  await free.stop(true)
  const model = scriptedModel(port)
  const post = (side: string, request: unknown) => fetch(`http://127.0.0.1:${port}/${side}/v1/chat/completions`, {
    method: "POST", headers: { authorization: `Bearer ${model.password}`, "content-type": "application/json" },
    body: JSON.stringify(request),
  }).then(async (response) => ({ status: response.status, text: await response.text() }))
  try {
    model.enqueue("a", { label: "FixtureOriginal", cue: { role: "user", text: "FixtureCurrent" }, reply: { text: "Fixture first" } })
    expect((await post("a", body)).status).toBe(200)
    const call = model.observations()[0]!.call
    const restart = { role: "user", content: nativeRestartText }
    const resumed = { ...body, messages: [{ role: "tool", tool_call_id: `FixtureCall${call}`, content: "Tool execution interrupted: interlink" }, restart] }
    // The same cue on B, naming A: B may not borrow A's observation, so nothing there matches.
    model.enqueue("b", { label: "FixtureNotCopy", cue: { role: "native-restart", after: "FixtureOriginal", from: "a" }, reply: { text: "Fixture no" } })
    expect((await post("b", resumed)).status).toBe(400)
    // The copy, naming A, resumes A's call; without `from` it would look on its own address and find nothing.
    model.enqueue("copy", { label: "FixtureOwnOnly", cue: { role: "native-restart", after: "FixtureOriginal" }, reply: { text: "Fixture no" } })
    model.enqueue("copy", { label: "FixtureCopyResume", cue: { role: "native-restart", after: "FixtureOriginal", from: "a" }, reply: { text: "Fixture resumed" } })
    expect((await post("copy", resumed)).status).toBe(200)
    expect(model.observations().map((step) => [step.side, step.label])).toEqual([["a", "FixtureOriginal"], ["copy", "FixtureCopyResume"]])
  } finally {
    const closed = await model.close()
    expect(closed.failures.map((failure) => failure.side)).toEqual(["b"])
    expect(closed.unconsumed.sort()).toEqual(["FixtureNotCopy", "FixtureOwnOnly"])
  }
})

test("a recovered peer start's title requires its full native header, not the same trailing text", () => {
  const text = "Fixture S72 start"
  const from = "fixture:fixture%2Fscripted%3Adefault@FixtureProject:ses_000000:Local%20device:FixtureA"
  const task = "msg_000000"
  const step: Intent = { label: "FixtureTitle", cue: { role: "title", text, peer: { kind: "task", from, clockLabel: "FixtureA", task } },
    reply: { text: "Fixture H start title" } }
  const header = `[Interlink task · from ${from} · task ${task} · 2000-01-01 00:00 +00:00]`
  const request = (first: string) => ({ ...body, tools: [], messages: [{ role: "user",
    content: `Here is the first message of the conversation:\n\n<message>\n${first}\n</message>\n\nReply with only the title.`,
  }] })
  expect(matchIntent(request(`${header}\n${text}`), step).remoteField).toBe(false)
  for (const wrong of [text, `${header.replace(task, "msg_000001")}\n${text}`, `${header.replace("FixtureA", "FixtureB")}\n${text}`])
    expect(() => matchIntent(request(wrong), step)).toThrow("Latest native input")
})

test("the two planned retirement notices can be co-promoted, not borrowed from old history or a third input", () => {
  const time = "2000-01-01 00:00 +00:00"
  const task = { task: "msg_000000FixtureTask", before: "Fixture task ended at ", after: "." }
  const message = { task: "msg_000000FixtureMessage", before: "Fixture message ended at ", after: "." }
  const toText = (notice: typeof task) => `[Interlink notice · task ${notice.task} · ${time}]\n${notice.before}${time}${notice.after}`
  const step: Intent = {
    label: "FixtureTask", cue: { role: "notice", ...task, paired: { label: "FixtureMessage", cue: message } },
    reply: { text: "Fixture closure read" },
  }
  const user = (content: string) => ({ role: "user", content })
  const request = (...messages: unknown[]) => ({ ...body, messages })
  const t = user(toText(task))
  const u = user(toText(message))
  expect(matchIntent(request(t), step).pairedLabel).toBeUndefined()
  expect(matchIntent(request(u, t), step).pairedLabel).toBe("FixtureMessage")
  expect(matchIntent(request(user(`${u.content}\n${t.content}`)), step).pairedLabel).toBe("FixtureMessage")
  expect(matchIntent(request(u, { role: "assistant", content: "Fixture old reply" }, t), step).pairedLabel).toBeUndefined()
  for (const inputs of [[t, t], [t, u, user("Fixture other")], [t, user(u.content.replace("FixtureMessage", "FixtureOther"))]])
    expect(() => matchIntent(request(...inputs), step)).toThrow("Latest native input")
})

test("two plain paired cues: each alone matches only its own input; together one turn holding both, one each", () => {
  const back = "[Interlink return · task msg_000000FixtureT1 · 2000-01-01 00:00 +00:00]\nFixture back"
  const stop = "[Interlink notice · task msg_000000FixtureT2 · 2000-01-01 00:00 +00:00]\nTask msg_000000FixtureT2 was stopped on FixtureA."
  const step: Intent = {
    label: "FixtureBack", cue: { role: "user", text: "Fixture back", paired: { label: "FixtureStop", text: "was stopped on" } },
    reply: { text: "Fixture back read" },
  }
  const user = (content: string) => ({ role: "user", content })
  const request = (...messages: unknown[]) => ({ ...body, messages })
  expect(matchIntent(request(user(back)), step).pairedLabel).toBeUndefined()
  expect(matchIntent(request(user(stop), user(back)), step)).toMatchObject({ pairedLabel: "FixtureStop", pairedLast: true })
  expect(matchIntent(request(user(back), user(stop)), step)).toMatchObject({ pairedLabel: "FixtureStop", pairedLast: false })
  expect(matchIntent(request(user(`${stop}\n${back}`)), step)).toMatchObject({ pairedLabel: "FixtureStop", pairedLast: true })
  // Confusable near misses: its partner alone, an input carrying both texts, a repeated input, a third input, or the
  // partner answered in an earlier turn (old history is never borrowed).
  for (const messages of [[user(stop)], [user(`${back} was stopped on`)], [user(back), user(back)],
    [user(stop), user(back), user("Fixture other")], [user(stop), { role: "assistant", content: "Fixture old" }, user(back), user(back)]])
    expect(() => matchIntent(request(...messages), step)).toThrow("Latest native input")
})

const nh12fTime = "2000-01-01 00:00 +00:00"
const nh12fEarlier = "(about an earlier state of this task)"
const nh12fT2 = "msg_000000FixtureT2"
const nh12fT3 = "msg_000000FixtureT3"
const nh12fFrom = (project: string, session = "ses_000000FixtureH2") =>
  `fixture:fixture%2Fscripted%3Adefault@${project}:${session}:Local%20device:FixtureA`
const nh12fStored = "0123456789abcdef0123456789abcdef01234567"
const nh12fReportCues = ["FixtureProject", nh12fStored].map((project) => ({ text: `Task ${nh12fT2} was stopped on FixtureA.`,
  peer: { kind: "notice" as const, from: nh12fFrom(project), task: nh12fT2, clockLabel: "FixtureA" } }))
const nh12fHeader = (project = "FixtureProject", task = nh12fT2, session?: string) =>
  `[Interlink notice · from ${nh12fFrom(project, session)} · task ${task} · ${nh12fTime} · sent ${nh12fTime} (FixtureA's clock)]`
const nh12fReport = `${nh12fHeader()}\nTask ${nh12fT2} was stopped on FixtureA.`
const nh12fPassive = `${nh12fHeader()} ${nh12fEarlier}\nTask ${nh12fT2} was stopped on FixtureA.`
const nh12fRound = (...lines: string[]) =>
  [`[Interlink notice · ${nh12fTime}]`, `Reconciled with FixtureA (it answered at ${nh12fTime}).`, ...lines].join("\n")
const nh12fT2There = `Task ${nh12fT2} was stopped there at ${nh12fTime}.`
const nh12fBack = "[Interlink return · task msg_000000FixtureT1 · 2000-01-01 00:00 +00:00]\nFixture back"
const nh12fDelivered = (task = nh12fT3, minutes = "2") =>
  `[Interlink notice · task ${task} · ${nh12fTime}]\nInterlink ${task} was delivered to FixtureA at ${nh12fTime}, ${minutes} minutes after it was sent.`
const nh12fT3Running = `Task ${nh12fT3} is still running there.`
const nh12fT3NoRecord = InterlinkText.peer.reconcile.noRecord(nh12fT3, "FixtureA", 0).split(InterlinkText.localTime(0)).join(nh12fTime)
const nh12fExact: readonly ExactPeerInput[] = [
  { name: "report-first", kind: "item", cues: nh12fReportCues },
  { name: "reconcile-first", kind: "round", head: ["Reconciled with FixtureA (it answered at ", ")."], task: nh12fT2,
    lines: [[`Task ${nh12fT2} was stopped there at `, "."], [`Task ${nh12fT2} was stopped there.`]] },
]
// The same three passive forms the harness allows, built from native's own text as `armNh12fPair` builds them.
const nh12fPassives: readonly PassiveInput[] = (() => {
  const time = InterlinkText.localTime(0)
  const [before, one] = InterlinkText.peer.outcome.delivered(nh12fT3, "FixtureA", 0, 0).split(time)
  return [
    { name: "t2-report-earlier", kind: "peer", cues: nh12fReportCues, history: nh12fEarlier },
    { name: "t3-delivered", kind: "notice", task: nh12fT3, before: before!, between: one!.slice(0, one!.indexOf("1")),
      after: one!.slice(one!.indexOf("1") + 1) },
    { name: "t3-round", kind: "round", repeats: true, head: InterlinkText.peer.reconciled("FixtureA", 0, []).split(time), task: nh12fT3,
      lines: [InterlinkText.peer.reconcile.noRecord(nh12fT3, "FixtureA", 0).split(time),
        InterlinkText.peer.reconcile.noRecordConflict(nh12fT3, "FixtureA", 0).split(time),
        [InterlinkText.peer.reconcile.running(nh12fT3)], [InterlinkText.peer.reconcile.reserved(nh12fT3)]] },
  ]
})()
const nh12fClose: Intent = { label: "FixtureStop", reply: { text: "Fixture stop read" },
  cue: { role: "user", text: "was stopped", excludes: nh12fEarlier, exact: nh12fExact,
    paired: { label: "FixtureBack", text: "Fixture back", excludes: nh12fEarlier } } }
const nh12fReturn: Intent = { label: "FixtureBack", reply: { text: "Fixture back read" },
  cue: { role: "user", text: "Fixture back", excludes: nh12fEarlier,
    paired: { label: "FixtureStop", text: "was stopped", excludes: nh12fEarlier, exact: nh12fExact } } }

test("NH12 (f)'s pair: either exact active close for t2, never an earlier-state report or a confusable", () => {
  const user = (content: string) => ({ role: "user", content })
  const request = (...messages: unknown[]) => ({ ...body, messages })
  const round = nh12fRound(nh12fT2There)
  // Either designed close alone, or with the return; the observation names which order.
  for (const [active, order] of [[nh12fReport, "report-first"], [round, "reconcile-first"]] as const) {
    expect(matchIntent(request(user(active)), nh12fClose)).toMatchObject({ alternative: order })
    expect(matchIntent(request(user(active)), nh12fClose).pairedLabel).toBeUndefined()
    expect(matchIntent(request(user(active), user(nh12fBack)), nh12fClose))
      .toMatchObject({ pairedLabel: "FixtureBack", pairedLast: false, alternative: order })
    expect(matchIntent(request(user(nh12fBack), user(active)), nh12fReturn)).toMatchObject({ pairedLabel: "FixtureStop", pairedLast: false })
  }
  // The report's sender may print its project as the label or the stored ID; an untimed t2 line; other tasks' lines,
  // before or after t2's.
  expect(matchIntent(request(user(nh12fReport.replace("@FixtureProject:", `@${nh12fStored}:`))), nh12fClose))
    .toMatchObject({ alternative: "report-first" })
  expect(matchIntent(request(user(nh12fRound(`Task ${nh12fT2} was stopped there.`))), nh12fClose)).toMatchObject({ alternative: "reconcile-first" })
  for (const lines of [[nh12fT3Running, nh12fT2There], [nh12fT2There, nh12fT3Running]])
    expect(matchIntent(request(user(nh12fRound(...lines))), nh12fClose)).toMatchObject({ alternative: "reconcile-first" })
  // The earlier-state report is never the active close (the matcher no longer filters anything itself).
  expect(() => matchIntent(request(user(nh12fPassive)), nh12fClose)).toThrow("Latest native input")
  expect(() => matchIntent(request(user(round), user(nh12fPassive), user(nh12fBack)), nh12fClose)).toThrow("Latest native input")
  // Confusable closes are neither cue's partner nor the close: another task's report or round line, a contradictory
  // header (t9) over t2's words, another sender session, another server's round, a t2 line of another state, a
  // round with two t2 lines, or an ordinary input quoting the words.
  const t9 = "msg_000000FixtureT9"
  const confusable = [
    nh12fReport.replaceAll(nh12fT2, t9),
    `${nh12fHeader("FixtureProject", t9)}\nTask ${nh12fT2} was stopped on FixtureA.`,
    `${nh12fHeader("FixtureProject", nh12fT2, "ses_000000FixtureH9")}\nTask ${nh12fT2} was stopped on FixtureA.`,
    nh12fRound(`Task ${t9} was stopped there at ${nh12fTime}.`),
    nh12fRound(nh12fT2There).replace("Reconciled with FixtureA", "Reconciled with FixtureZ"),
    nh12fRound(`Task ${nh12fT2} was cancelled there at ${nh12fTime}.`),
    nh12fRound(nh12fT2There, nh12fT2There),
    `Fixture other: Task ${nh12fT2} was stopped on FixtureA.`,
  ]
  for (const close of confusable) {
    expect(() => matchIntent(request(user(close)), nh12fClose)).toThrow("Latest native input")
    expect(() => matchIntent(request(user(close), user(nh12fBack)), nh12fClose)).toThrow("Latest native input")
    expect(() => matchIntent(request(user(nh12fBack), user(close)), nh12fReturn)).toThrow("Latest native input")
  }
})

test("NH12 (f)'s allowed passive inputs are removed exactly, wherever they ride; confusables stay", () => {
  const user = (content: string) => ({ role: "user", content })
  const request = (...messages: unknown[]) => ({ ...body, messages })
  const strip = (...messages: unknown[]) => stripPassives(request(...messages), nh12fPassives)
  const names = (found: readonly { readonly name: string }[]) => found.map((entry) => entry.name)
  const texts = (value: unknown) => (object(value).messages as Record<string, unknown>[]).map((message) => message.content)
  const round = nh12fRound(nh12fT2There)
  const t3Round = nh12fRound(nh12fT3Running)
  // With the pair, separately or joined, one or several passives: each is named once, the pair then matches.
  for (const [messages, found] of [
    [[user(round), user(nh12fPassive), user(nh12fBack)], ["t2-report-earlier"]],
    [[user(`${round}\n${nh12fPassive}\n${nh12fBack}`)], ["t2-report-earlier"]],
    [[user(nh12fDelivered()), user(nh12fReport), user(nh12fBack)], ["t3-delivered"]],
    [[user(round), user(nh12fPassive), user(nh12fDelivered()), user(nh12fBack)], ["t2-report-earlier", "t3-delivered"]],
    [[user(nh12fReport), user(t3Round), user(nh12fBack)], ["t3-round"]],
    [[user(`${nh12fReport}\n${nh12fRound(nh12fT3NoRecord)}\n${nh12fBack}`)], ["t3-round"]],
  ] as const) {
    const stripped = strip(...messages)
    expect(names(stripped.found)).toEqual([...found])
    expect(stripped.onlyPassives).toBe(false)
    expect(matchIntent(stripped.body, nh12fClose)).toMatchObject({ pairedLabel: "FixtureBack" })
  }
  // A poll's prompt followed by a passive: the prompt is again the tail; a tool result followed by one: the result is.
  const poll = strip(user("FixturePoll-1"), user(nh12fDelivered("msg_000000FixtureT3", "1")))
  expect(poll.found).toEqual([{ name: "t3-delivered", text: nh12fDelivered("msg_000000FixtureT3", "1") }])
  expect(texts(poll.body)).toEqual(["FixturePoll-1"])
  const call = { role: "assistant", content: null, tool_calls: [{ id: "FixtureCall5", type: "function", function: { name: "session_status", arguments: "{}" } }] }
  const continuation = strip(user("FixturePoll-1"), call, { role: "tool", tool_call_id: "FixtureCall5", content: "Fixture status" }, user(t3Round))
  expect(continuation.found).toEqual([{ name: "t3-round", text: t3Round }])
  // After a tool result, a request of only passives is never the optional reply's: the completion must still match.
  expect(continuation.onlyPassives).toBe(false)
  expect(matchIntent(continuation.body, { label: "FixturePoll-1-Complete", cue: { role: "tool", after: "FixturePoll-1" }, reply: { text: "Fixture done" } }, 5))
    .toMatchObject({ remoteField: true })
  // Earlier history is never touched or counted; a duplicate in one batch is named twice (the server refuses it).
  const history = strip(user(nh12fDelivered()), { role: "assistant", content: "Fixture read" }, user("FixturePoll-2"))
  expect(history.found).toEqual([])
  expect(names(strip(user(nh12fDelivered()), user(nh12fDelivered())).found)).toEqual(["t3-delivered", "t3-delivered"])
  // After an assistant reply, a request of only passives is the optional reply's.
  expect(strip(user("FixturePoll-2"), { role: "assistant", content: "Fixture read" }, user(t3Round)).onlyPassives).toBe(true)
  // A waking round is never stripped as the passive one, whatever its line order.
  for (const lines of [[nh12fT3Running, nh12fT2There], [nh12fT2There, nh12fT3Running]])
    expect(strip(user(nh12fRound(...lines)), user(nh12fBack)).found).toEqual([])
  // Confusables are left in place: another task, a zero or fractional count, another server, two t3 lines, another
  // finding, a contradictory header, or an ordinary input quoting the words.
  const t9 = "msg_000000FixtureT9"
  for (const other of [nh12fDelivered(t9), nh12fDelivered(nh12fT3, "0"), nh12fDelivered(nh12fT3, "1.5"),
    nh12fDelivered().replace("delivered to FixtureA", "delivered to FixtureZ"), nh12fPassive.replaceAll(nh12fT2, t9),
    `${nh12fHeader("FixtureProject", t9)} ${nh12fEarlier}\nTask ${nh12fT2} was stopped on FixtureA.`,
    nh12fRound(nh12fT3Running, nh12fT3Running), nh12fRound(`Task ${nh12fT3} was stopped there.`),
    nh12fRound(nh12fT3Running).replace("Reconciled with FixtureA", "Reconciled with FixtureZ"),
    `Fixture other ${nh12fEarlier} Task ${nh12fT2} was stopped on FixtureA.`]) {
    expect(strip(user(other)).found).toEqual([])
    expect(isPassiveText(other, nh12fPassives[0]!) || isPassiveText(other, nh12fPassives[1]!) || isPassiveText(other, nh12fPassives[2]!)).toBe(false)
  }
  expect(isPassiveText(nh12fDelivered(), nh12fPassives[1]!)).toBe(true)
  expect(isPassiveText(t3Round, nh12fPassives[2]!)).toBe(true)
  expect(isPassiveText(nh12fPassive, nh12fPassives[0]!)).toBe(true)
  // Without an allowance nothing is removed: a request is matched exactly as sent.
  expect(stripPassives(request(user(nh12fDelivered())), []).found).toEqual([])
})

test("allowed passive inputs reach the model once each: a request of only them gets the optional reply", async () => {
  const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) })
  const port = free.port!
  await free.stop(true)
  const model = scriptedModel(port)
  const post = (messages: unknown[]) => fetch(`http://127.0.0.1:${port}/b/v1/chat/completions`, {
    method: "POST", headers: { authorization: `Bearer ${model.password}`, "content-type": "application/json" },
    body: JSON.stringify({ ...body, messages }),
  })
  const before = [{ role: "user", content: "Fixture earlier" }, { role: "assistant", content: "Fixture stop read" }]
  try {
    model.allowPassive("b", { label: "FixturePassive", passives: nh12fPassives, reply: "Fixture passive read" })
    model.assertConsumed()
    // Two copies of a once-only passive in one batch are two inputs.
    expect((await post([...before, { role: "user", content: nh12fDelivered() }, { role: "user", content: nh12fDelivered() }])).status).toBe(400)
    // After a tool result with no armed completion, a passive does not make the request the optional reply's.
    const wrongCall = [{ role: "user", content: "FixturePoll-1" }, { role: "assistant", content: null,
      tool_calls: [{ id: "FixtureCall7", type: "function", function: { name: "session_status", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "FixtureCall7", content: "Fixture status" }]
    expect((await post(wrongCall)).status).toBe(400)
    expect((await post([...wrongCall, { role: "user", content: nh12fRound(nh12fT3Running) }])).status).toBe(400)
    const first = await post([...before, { role: "user", content: nh12fPassive }, { role: "user", content: nh12fDelivered() }])
    expect(first.status).toBe(200)
    expect(await first.text()).toContain("Fixture passive read")
    expect(model.observations()).toMatchObject([{ label: "FixturePassive", passive: true, passives: [
      { name: "t2-report-earlier", digest: passiveDigest(nh12fPassive) }, { name: "t3-delivered", digest: passiveDigest(nh12fDelivered()) }] }])
    // Served once: a later batch holding a once-only passive again is a second input.
    expect((await post([...before, { role: "user", content: nh12fDelivered() }])).status).toBe(400)
    // Rounds repeat: two distinct t3-only rounds together, then another, are each their own input.
    const noRecordRound = nh12fRound(nh12fT3NoRecord)
    expect((await post([...before, { role: "user", content: noRecordRound }, { role: "user", content: nh12fRound(nh12fT3Running) }])).status).toBe(200)
    expect((await post([...before, { role: "user", content: nh12fRound(nh12fT3Running) }])).status).toBe(200)
    expect(model.observations().at(-2)).toMatchObject({ passives: [{ name: "t3-round", digest: passiveDigest(noRecordRound) },
      { name: "t3-round", digest: passiveDigest(nh12fRound(nh12fT3Running)) }] })
  } finally {
    const closed = await model.close()
    expect(closed.failures.length).toBe(4)
    expect(closed.unconsumed).toEqual([])
  }
})

test("a passive served with the pair or a poll is spent; old history is not counted; no allowance changes nothing", async () => {
  const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) })
  const port = free.port!
  await free.stop(true)
  const model = scriptedModel(port)
  const post = (side: "a" | "b", messages: unknown[]) => fetch(`http://127.0.0.1:${port}/${side}/v1/chat/completions`, {
    method: "POST", headers: { authorization: `Bearer ${model.password}`, "content-type": "application/json" },
    body: JSON.stringify({ ...body, messages }),
  })
  const user = (content: string) => ({ role: "user", content })
  const round = nh12fRound(nh12fT2There)
  const pollCue = (label: string) => ({ label, cue: { role: "fixture-input" as const, text: label }, reply: { text: `${label} read` } })
  try {
    model.enqueue("b", nh12fClose, nh12fReturn, pollCue("FixturePoll-1"))
    model.enqueue("a", pollCue("FixturePoll-9"))
    model.allowPassive("b", { label: "FixturePassive", passives: nh12fPassives, reply: "Fixture passive read" })
    const pair = [user(round), user(nh12fPassive), user(nh12fBack)]
    const answered = await post("b", pair)
    expect(answered.status).toBe(200)
    expect(await answered.text()).toContain("Fixture back read")
    const t2Served = [{ name: "t2-report-earlier", digest: passiveDigest(nh12fPassive) }]
    expect(model.observations()).toMatchObject([
      { label: "FixtureStop", passives: t2Served, alternative: "reconcile-first" }, { label: "FixtureBack", passives: t2Served }])
    // The pair replayed as earlier history before the poll's prompt is not counted; t3's notice after the prompt is.
    const history = [...pair, { role: "assistant", content: "Fixture back read" }]
    const poll = await post("b", [...history, user("FixturePoll-1"), user(nh12fDelivered())])
    expect(poll.status).toBe(200)
    expect(await poll.text()).toContain("FixturePoll-1 read")
    expect(model.observations().at(-1)).toMatchObject({ label: "FixturePoll-1", passives: [{ name: "t3-delivered", digest: passiveDigest(nh12fDelivered()) }] })
    // A later batch holding the earlier-state report again is refused.
    expect((await post("b", [...history, { role: "assistant", content: "FixturePoll-1 read" }, user(nh12fPassive)])).status).toBe(400)
    // Side A has no allowance: a trailing notice after its poll's prompt is an extra input, as before.
    expect((await post("a", [user("FixturePoll-9"), user(nh12fDelivered())])).status).toBe(400)
    expect((await post("a", [user(nh12fDelivered()), user("FixturePoll-9")])).status).toBe(200)
  } finally {
    const closed = await model.close()
    expect(closed.failures.length).toBe(2)
    expect(closed.unconsumed).toEqual([])
  }
})


test("the scripted model answers a co-promoted plain pair once, with the last input's reply, consuming both", async () => {
  const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) })
  const port = free.port!
  await free.stop(true)
  const model = scriptedModel(port)
  try {
    model.enqueue("b", { label: "FixtureBack", reply: { text: "Fixture back read" },
      cue: { role: "user", text: "Fixture back", paired: { label: "FixtureStop", text: "was stopped on" } } })
    model.enqueue("b", { label: "FixtureStop", reply: { text: "Fixture stop read" },
      cue: { role: "user", text: "was stopped on", paired: { label: "FixtureBack", text: "Fixture back" } } })
    const messages = [{ role: "user", content: "Task msg_000000FixtureT2 was stopped on FixtureA." },
      { role: "user", content: "Fixture back" }]
    const response = await fetch(`http://127.0.0.1:${port}/b/v1/chat/completions`, {
      method: "POST", headers: { authorization: `Bearer ${model.password}`, "content-type": "application/json" },
      body: JSON.stringify({ ...body, messages }),
    })
    expect(response.status).toBe(200)
    expect(await response.text()).toContain("Fixture back read")
    expect(model.observations().map((step) => step.label).sort()).toEqual(["FixtureBack", "FixtureStop"])
    model.assertConsumed()
  } finally {
    const closed = await model.close()
    expect(closed.failures).toEqual([])
    expect(closed.unconsumed).toEqual([])
  }
})
test("the native reconcile receipt has a bare header, the same peer and exactly the planned task finding", () => {
  const stamp = "2000-01-01 00:00 +00:00"
  const spans = ["Reconciled with FixtureB (it answered at ", ").\nTask msg_000000 returned at ",
    ", but its return was not delivered. To read it, run `session_status task:msg_000000 return`, which asks FixtureB for its text."] as const
  const exact = `[Interlink notice · ${stamp}]\n${spans[0]}${stamp}${spans[1]}${stamp}${spans[2]}`
  const step: Intent = { label: "FixtureReconcile", cue: { role: "reconcile-return", spans }, reply: { text: "Fixture read" } }
  const request = (content: string) => ({ ...body, messages: [{ role: "user", content }] })
  expect(matchIntent(request(exact), step).remoteField).toBe(true)
  expect(isReconcileNotice(exact)).toBe(true)
  expect(isReconcileNotice(`Fixture other text\n${exact}`)).toBe(false)
  for (const wrong of [exact.replace("notice ·", "notice · task msg_000000 ·"), exact.replace("FixtureB", "FixtureA"),
    exact.replace("msg_000000", "msg_000001"), exact.replace("returned at 2000", "returned at 200"), `${exact}\nFixture extra finding`])
    expect(() => matchIntent(request(wrong), step)).toThrow("Latest native input")
})

test("designed alternatives: K-CTL-6's two orders each match only their own exact input, and the observation names it", () => {
  const stamp = "2000-01-01 00:00 +00:00"
  const task = "msg_000000"
  const peer = "fixture:fixture%2Fscripted%3Adefault@0000000000000000000000000000000000000000:ses_000000:Local%20device:FixtureB"
  const closedText = InterlinkText.peer.closed(task, "FixtureB", "stopped")
  const blank = InterlinkText.localTime(0)
  const spans = InterlinkText.peer.reconciled("FixtureB", 0, [InterlinkText.peer.reconcile.closed(task, "stopped", 0)]).split(blank) as
    unknown as readonly [string, string, string]
  expect(spans.length).toBe(3)
  const step: Intent = {
    label: "FixtureOrder", reply: { text: "Fixture close read" },
    cue: { role: "either", options: [
      { name: "report-first", cue: { role: "fixture-input", text: closedText, peer: { kind: "notice", task, from: peer, clockLabel: "FixtureB" } } },
      { name: "reconcile-first", cue: { role: "reconcile-return", spans } },
    ] },
  }
  const request = (content: string) => ({ ...body, messages: [{ role: "user", content }] })
  const report = `[Interlink notice · from ${peer} · task ${task} · ${stamp}]\n${closedText}`
  const reconcile = `[Interlink notice · ${stamp}]\n${spans[0]}${stamp}${spans[1]}${stamp}${spans[2]}`
  expect(matchIntent(request(report), step).alternative).toBe("report-first")
  expect(matchIntent(request(reconcile), step).alternative).toBe("reconcile-first")
  // Neither alternative is relaxed: a wrong task, the other peer, or an extra line matches nothing.
  for (const wrong of [report.replace(`task ${task}`, "task msg_000001"), reconcile.replace("FixtureB", "FixtureA"),
    `${reconcile}\nFixture extra finding`, closedText])
    expect(() => matchIntent(request(wrong), step)).toThrow("exactly one designed alternative")
  // One input matching both, or a single option, is refused.
  const twice: Intent = { ...step, cue: { role: "either", options: [
    { name: "one", cue: { role: "reconcile-return", spans } }, { name: "two", cue: { role: "reconcile-return", spans } }] } }
  expect(() => matchIntent(request(reconcile), twice)).toThrow("exactly one designed alternative")
  expect(() => matchIntent(request(reconcile), { ...step, cue: { role: "either", options: [{ name: "one", cue: { role: "reconcile-return", spans } }] } }))
    .toThrow("two or more distinct")
})

test("the scripted model records which designed alternative it answered", async () => {
  const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) })
  const port = free.port!
  await free.stop(true)
  const model = scriptedModel(port)
  try {
    const spans = ["Reconciled with FixtureB (it answered at ", ").\nTask msg_000000 was stopped there at ", "."] as const
    model.enqueue("a", { label: "FixtureEither", reply: { text: "Fixture close read" }, cue: { role: "either", options: [
      { name: "report-first", cue: { role: "fixture-input", text: "Fixture other" } },
      { name: "reconcile-first", cue: { role: "reconcile-return", spans } },
    ] } })
    const stamp = "2000-01-01 00:00 +00:00"
    const content = `[Interlink notice · ${stamp}]\n${spans[0]}${stamp}${spans[1]}${stamp}${spans[2]}`
    const response = await fetch(`http://127.0.0.1:${port}/a/v1/chat/completions`, {
      method: "POST", headers: { authorization: `Bearer ${model.password}`, "content-type": "application/json" },
      body: JSON.stringify({ ...body, messages: [{ role: "user", content }] }),
    })
    expect(response.status).toBe(200)
    await response.text()
    expect(model.observations().map((step) => [step.label, step.alternative])).toEqual([["FixtureEither", "reconcile-first"]])
    model.assertConsumed()
  } finally {
    const closed = await model.close()
    expect(closed.failures).toEqual([])
    expect(closed.unconsumed).toEqual([])
  }
})

test("the native title wrapper cannot consume the started session's first-turn cue", () => {
  const user: Intent = {
    label: "FixtureStartedInput",
    cue: { role: "user", text: "FixtureStart" },
    reply: { text: "Fixture reply" },
  }
  const title: Intent = { ...user, label: "FixtureStartTitle", cue: { role: "title", text: "FixtureStart" } }
  const ordinary = { ...body, messages: [{ role: "user", content: "[Interlink task]\nFixtureStart" }] }
  const named = {
    ...body,
    tools: [],
    messages: [
      {
        role: "user",
        content:
          "Here is the first message of the conversation:\n\n<message>\n[Interlink task]\nFixtureStart\n</message>\n\nReply with only the title.",
      },
    ],
  }
  expect(matchIntent(ordinary, user).remoteField).toBe(true)
  expect(matchIntent(named, title).remoteField).toBe(false)
  expect(() => matchIntent(named, user)).toThrow("Latest native input")
  expect(() => matchIntent(ordinary, title)).toThrow("Latest native input")
})

test("an H cancel distinguishes exact inline success from pending plus a separately observed notice", () => {
  const task = "msg_000000FixtureTarget"
  const item = "msg_000000FixtureCancel"
  const accepted = `Cancel of ${task} at FixtureB: cancelled at your request; its input was withdrawn before it was read.`
  const pending = `Asked FixtureB to cancel ${task}. You will get a notice of what became of it.`
  const step: Intent = {
    label: "FixtureHCancel-Complete",
    cue: { role: "cancel-continuation", after: "FixtureHCancel", task, accepted, pending },
    reply: { text: "Fixture completed" },
  }
  const toolResult = (content: unknown, call = 7) => ({ role: "tool", tool_call_id: `FixtureCall${call}`, content })
  const notice = (id: string, text: string) => ({ role: "user", content: `[Interlink notice · task ${id} · 2000-01-01 00:00 +00:00]\n${text}` })
  const request = (...messages: readonly unknown[]) => ({ ...body, messages: [...body.messages, ...messages] })
  const inline = matchIntent(request(toolResult(accepted), notice(item, accepted)), step, 7)
  expect(inline).toEqual({ remoteField: true, cancelShape: "inline", noticeItem: item })
  expect(cancelFollowup(step, inline.cancelShape)).toBeUndefined()
  const requested = matchIntent(request(toolResult(pending)), step, 7)
  expect(requested).toEqual({ remoteField: true, cancelShape: "pending" })
  const followup = cancelFollowup(step, requested.cancelShape)
  expect(followup?.reply).toEqual({ text: acceptedCancelReply })
  if (!followup) throw new Error("Expected the pending cancel's separate notice cue")
  expect(matchIntent(request(toolResult(pending), notice(item, accepted)), followup).noticeItem).toBe(item)
  for (const messages of [
    [toolResult(accepted)], [toolResult(pending, 8)], [toolResult(pending + " Extra")],
    [toolResult([{ type: "text", text: pending }, { type: "image" }])],
    [toolResult(pending), notice(item, accepted)], [toolResult(accepted), notice(task, accepted)],
    [toolResult(accepted), notice(item, accepted.replace("FixtureB", "FixtureOther"))],
  ]) expect(() => matchIntent(request(...messages), step, 7)).toThrow("Latest native input")
  expect(() => matchIntent(request(notice(task, accepted)), followup)).toThrow("Latest native input")
  expect(() => matchIntent(request(notice(item, `${accepted}\nFixtureNext`)), followup)).toThrow("Latest native input")
})

test("the live sender's sweep wake matches only its exact standalone notice, modulo native timestamps", () => {
  const cue = {
    role: "notice" as const,
    task: "msg_000000FixtureStart",
    before: "Interlink start msg_000000FixtureStart is closed here: the relationship with FixtureB ended at ",
    after: ". It is not sent again, and its return cannot reach you. It may still have run there.",
  }
  const intent: Intent = { label: "FixtureSenderEnd", cue, reply: { text: "Fixture wake read" } }
  const notice = (task: string, time: string) =>
    `[Interlink notice · task ${task} · 2000-01-01 00:01 +00:00]\n${cue.before}${time}${cue.after}`
  const exact = notice(cue.task, "2000-01-01 00:00 -06:00")
  const request = (...latest: string[]) => ({
    ...body,
    messages: [...body.messages, ...latest.map((text) => ({ role: "user", content: text }))],
  })
  expect(matchIntent(request(exact), intent).remoteField).toBe(true)
  expect(matchesNotice(exact, cue)).toBe(true)
  expect(() => matchIntent(request(notice("msg_000000Wrong", "2000-01-01 00:00 +00:00")), intent)).toThrow()
  expect(matchesNotice(notice(cue.task, "unknown"), cue)).toBe(false)
  expect(matchesNotice(exact.replace("FixtureB", "FixtureOther"), cue)).toBe(false)
  expect(() => matchIntent(request(exact, "FixtureComparison"), intent)).toThrow()
  expect(matchesNotice(`${exact}\nFixtureComparison`, cue)).toBe(false)
})

test("stream has arguments before finish and usage before DONE, with a separate text path", async () => {
  const result = await streamResponse(
    { tool: "interlink", args: { kind: "task", prompt: "Fixture payload" } },
    7,
  ).text()
  const events = result
    .split("\n\n")
    .filter(Boolean)
    .map((line) => line.slice("data: ".length))
  expect(events).toHaveLength(5)
  expect(events[0]).toContain('"id":"FixtureCall7"')
  expect(events[1]).toContain("Fixture payload")
  expect(events[2]).toContain('"finish_reason":"tool_calls"')
  expect(events[3]).toContain('"total_tokens":11')
  expect(events[4]).toBe("[DONE]")
  expect(await streamResponse({ text: "Fixture only" }, 8).text()).not.toContain("tool_calls")
})

test("a matched receiver can defer its return arguments until the actual sender result supplies an item", async () => {
  const source = Promise.withResolvers<string>()
  let calls = 0
  let finished = false
  const reply = {
    tool: "interlink" as const,
    resolve: async () => {
      calls++
      return { task: await source.promise }
    },
  }
  const intent = { ...task, reply }
  expect(() => matchIntent({ ...body, messages: [{ role: "user", content: "FixtureUnrelated" }] }, intent)).toThrow()
  expect(calls).toBe(0)
  expect(matchIntent(body, intent).remoteField).toBe(true)
  const encoded = resolveReply(reply).then((resolved) => {
    finished = true
    return streamResponse(resolved, 7).text()
  })
  expect(calls).toBe(1)
  expect(finished).toBe(false)
  source.resolve("msg_000000FixtureObserved")
  expect(await encoded).toContain("msg_000000FixtureObserved")
  expect(calls).toBe(1)
})

/** The literal wire answer, pinned independently of the module's constant. */
const literalRejection = '{"error":{"message":"FixtureScriptedRejection"}}'

/** Native's own path for a provider status error: executor `httpFailure`, then `toSessionError`, then Interlink's text. */
function nativeFailure(status: number, headers: Headers, body: string) {
  const error = httpFailure({
    message: providerErrorMessage(body) ?? `Provider request failed with HTTP ${status}`,
    url: "http://127.0.0.1/b/v1/chat/completions",
    status,
    responseHeaders: Object.fromEntries(headers.entries()),
    responseBody: body,
  })
  const session = toSessionError(error)
  return { error, session, text: InterlinkText.providerError(session) }
}

test("the one planned rejection is a bodied, non-retryable 400 that native stores as its exact text", async () => {
  const response = rejectionResponse({ error: { status: 400, message: scriptedRejectionMessage } })
  const body = await response.text()
  expect(response.status).toBe(400)
  expect(response.headers.get("content-type")).toBe("application/json")
  expect(body).toBe(literalRejection)
  const message = providerErrorMessage(body)
  expect(message).toBe("FixtureScriptedRejection")
  const reason = classifyProviderFailure({ message: message!, status: 400, rawBody: body })
  expect(reason._tag).toBe("InvalidRequest")
  expect("classification" in reason ? reason.classification : undefined).toBeUndefined()
  expect(isRetryable(new AIError({ reason }))).toBe(false)
  // Through native's own normalization, with the response's actual headers and HTTP context.
  const native = nativeFailure(response.status, response.headers, body)
  expect(native.error.reason._tag).toBe("InvalidRequest")
  expect(native.error.reason.http?.status).toBe(400)
  expect(isRetryable(native.error)).toBe(false)
  expect(native.session).toEqual({ type: "provider.invalid-request", message: "FixtureScriptedRejection", status: 400,
    response: { body: literalRejection } })
  expect(native.text).toBe("400 FixtureScriptedRejection")
  // A bodiless 400 is the confusable negative: the same type, but native's text is its fallback, not the planned one.
  expect(nativeFailure(400, new Headers(), "").text).toBe("400 Provider request failed with HTTP 400")
  // A different status, message or extra field is not the commissioned rejection.
  for (const wrong of [
    { error: { status: 401, message: scriptedRejectionMessage } },
    { error: { status: 400, message: "prompt is too long" } },
    { error: { status: 400, message: scriptedRejectionMessage, code: "x" } },
  ])
    expect(() => rejectionResponse(wrong as never)).toThrow("pinned scripted rejection")
})

test("a held planned rejection is consumed as a step, recorded as no failure, and answered only after release", async () => {
  const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) })
  const port = free.port!
  await free.stop(true)
  const model = scriptedModel(port)
  try {
    const held = Promise.withResolvers<void>()
    model.enqueue("b", {
      label: "FixtureRejected",
      cue: { role: "user", text: "FixtureCurrent" },
      reply: { error: { status: 400, message: scriptedRejectionMessage } },
      hold: held.promise,
    })
    expect(() => model.enqueue("b", {
      label: "FixtureRejectedWrong", cue: { role: "user", text: "FixtureOther" },
      reply: { error: { status: 500, message: scriptedRejectionMessage } } as never,
    })).toThrow("pinned scripted rejection")
    let answered = false
    const request = fetch(`http://127.0.0.1:${port}/b/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${model.password}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }).then(async (response) => {
      answered = true
      return { status: response.status, type: response.headers.get("content-type"), text: await response.text() }
    })
    // Barrier: the match is recorded; nothing has been answered while it is held.
    for (let tries = 0; tries < 200 && !model.observations().length; tries++) await Bun.sleep(10)
    expect(model.observations().map((step) => step.label)).toEqual(["FixtureRejected"])
    expect(model.responses()).toEqual([])
    expect(answered).toBe(false)
    held.resolve()
    expect(await request).toEqual({ status: 400, type: "application/json", text: literalRejection })
    expect(model.responses()).toEqual([{ side: "b", label: "FixtureRejected", call: 1, sent: "rejection" }])
    model.assertConsumed()
  } finally {
    const closed = await model.close()
    expect(closed.failures).toEqual([])
    expect(closed.unconsumed).toEqual([])
  }
})

test("a copy's configuration moves only its model address, and only that address serves the copy's steps", async () => {
  const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) })
  const port = free.port!
  await free.stop(true)
  const model = scriptedModel(port)
  try {
    const source: unknown = JSON.parse(JSON.stringify(model.config("a")))
    const copied = model.copyConfig(source, "a")
    expect(copied).toEqual(model.config("copy"))
    expect(jsonChanges(source, copied)).toEqual(["providers.fixture.settings.baseURL"])
    expect(copied.providers.fixture.settings.baseURL).toBe(`http://127.0.0.1:${port}/copy/v1`)
    expect(model.copyConfig(JSON.parse(JSON.stringify(model.config("b", false))), "b")).toEqual(model.config("copy", false))
    // The named source side only: the other home's valid configuration, the copy's own, an extra changed field and
    // another password are each refused.
    expect(() => model.copyConfig(JSON.parse(JSON.stringify(model.config("b"))), "a")).toThrow("exact fixture configuration")
    expect(() => model.copyConfig(source, "b")).toThrow("exact fixture configuration")
    const extraField = JSON.parse(JSON.stringify(model.config("a")))
    extraField.providers.fixture.settings.timeout = 1
    for (const wrong of [model.config("copy"), { ...model.config("a"), extra: true }, extraField,
      modelConfig(`http://127.0.0.1:${port}`, "a", "Other", true)])
      expect(() => model.copyConfig(JSON.parse(JSON.stringify(wrong)), "a")).toThrow("exact fixture configuration")
    model.enqueue("copy", { label: "FixtureCopyCue", cue: { role: "user", text: "FixtureCurrent" }, reply: { text: "Fixture copy read" } })
    const post = (side: string) => fetch(`http://127.0.0.1:${port}/${side}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${model.password}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }).then(async (response) => ({ status: response.status, text: await response.text() }))
    // The same request on the source's address finds nothing armed there; on the copy's own address it is served.
    expect((await post("a")).status).toBe(400)
    expect((await post("copy")).status).toBe(200)
    expect(model.observations().map((step) => [step.side, step.label])).toEqual([["copy", "FixtureCopyCue"]])
    expect(() => model.assertConsumed()).toThrow("mismatch or unconsumed")
  } finally {
    const closed = await model.close()
    expect(closed.failures.map((failure) => failure.side)).toEqual(["a"])
    expect(closed.unconsumed).toEqual([])
  }
})

test("model config uses built-in provider at the one explicit loopback route", () => {
  const config = modelConfig("http://127.0.0.1:17551", "b", "FixtureSyntheticKey", true)
  expect(config.providers.fixture.package).toBe("@opencode/ai/providers/openai-compatible")
  expect(config.providers.fixture.settings.baseURL).toBe("http://127.0.0.1:17551/b/v1")
  for (const address of ["http://0.0.0.0:17551", "http://localhost:17551", "http://127.0.0.1:17551/Fixture"])
    expect(() => modelConfig(address, "a", "FixtureSyntheticKey", true)).toThrow("explicit loopback")
})
