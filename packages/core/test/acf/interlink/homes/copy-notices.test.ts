// CP-ocp-115: the copy plans' notice cues, rendered from native's own text at time 0 and split there, match the text
// native renders with real stored times, and refuse the confusable forms (the other home's peer name or cause).
import { expect, test } from "bun:test"
import { InterlinkNetworkText } from "../../../../src/acf/interlink/network/text"
import { InterlinkText } from "../../../../src/acf/interlink/text"
import { matchesNotice } from "./model"
import { copyBesideCause, renamedCause } from "./n-operands"

const task = "msg_000000FixtureOwed"
const service = "srv_000000FixtureB"
/** The copy beside its source at 9c6a47fff8 (N1): its database is not inside the reference's home. */
const mismatch = copyBesideCause
const off = InterlinkText.peer.linksOffNote(mismatch)
/** Before N1 the same copy failed at the reference comparison: a confusable cause that must not match the cue. */
const preN1 = InterlinkText.peer.linksOffNote(renamedCause)
const header = (id: string, at: number) => `${InterlinkText.notice.label(id, at)}`
const split = (text: string) => text.split(InterlinkText.localTime(0))

test("the copy's links-off cause is one line naming its links off", () => {
  expect(mismatch.includes("\n")).toBe(false)
  expect(off.includes("links to other services are off")).toBe(true)
  expect(off.includes("(last: ")).toBe(false)
})

test("NH10's two expiry forms: each home's own cue matches its own notice only", () => {
  const expires = Date.UTC(2026, 10, 22, 21, 40, 12)
  const row = (at: number, sent: number | null) => ({ id: task, kind: "task", task: null, expires_at: at, first_sent_at: sent, admission: null })
  const lastA = "The peer could not be reached or verified; no item bytes were sent for this attempt."
  const copyCue = { task, spans: split(InterlinkText.peer.outcome.expired(row(0, 0), service, false, 0, off)) }
  const aCue = { task, spans: split(InterlinkText.peer.outcome.expired(row(0, 0), "FixtureB", false, 0, lastA)) }
  expect(copyCue.spans).toHaveLength(2)
  const copyText = `${header(task, expires + 9)}\n${InterlinkText.peer.outcome.expired(row(expires, expires - 59_000), service, false, expires + 3, off)}`
  const aText = `${header(task, expires + 7)}\n${InterlinkText.peer.outcome.expired(row(expires, expires - 59_000), "FixtureB", false, expires + 2, lastA)}`
  expect(matchesNotice(copyText, copyCue)).toBe(true)
  expect(matchesNotice(aText, aCue)).toBe(true)
  expect(matchesNotice(copyText, aCue)).toBe(false)
  expect(matchesNotice(aText, copyCue)).toBe(false)
  // The restart form names neither cause: never this cue.
  const restart = `${header(task, expires + 9)}\n${InterlinkText.peer.outcome.expired(row(expires, null), service, false, expires + 3, off, { startedAt: expires + 1 })}`
  expect(matchesNotice(restart, copyCue)).toBe(false)
  // The pre-N1 cause in the same notice: not the copy's cause at 9c6a47fff8, so never this cue.
  const before = `${header(task, expires + 9)}\n${InterlinkText.peer.outcome.expired(row(expires, expires - 59_000), service, false, expires + 3, preN1)}`
  expect(matchesNotice(before, copyCue)).toBe(false)
  expect(mismatch).toBe(InterlinkNetworkText.failure("home-mismatch", "The service database is not inside this home's folder"))
})

test("NH10 exposed: the uncertain task's two timestamps and the reserved start's one", () => {
  const expires = Date.UTC(2026, 10, 22, 21, 40, 12)
  const u = (at: number, sent: number) => ({ id: task, kind: "task", task: null, expires_at: at, first_sent_at: sent, admission: null })
  const r = (at: number) => ({ id: "msg_000001FixtureStart", kind: "start", task: null, expires_at: at, first_sent_at: at - 60_000, admission: "reserved" })
  const uCue = { task, spans: split(InterlinkText.peer.outcome.expired(u(0, 0), service, true, 0, off)) }
  const rCue = { task: "msg_000001FixtureStart", spans: split(InterlinkText.peer.outcome.expired(r(0), service, true, 0, off)) }
  expect(uCue.spans).toHaveLength(3)
  expect(rCue.spans).toHaveLength(2)
  const uText = `${header(task, expires + 4)}\n${InterlinkText.peer.outcome.expired(u(expires, expires - 58_000), service, true, expires + 1, off)}`
  const rText = `${header(rCue.task, expires + 4)}\n${InterlinkText.peer.outcome.expired(r(expires), service, true, expires + 1, off)}`
  expect(uText.includes("delivery unknown")).toBe(true)
  expect(rText.includes("reserved it and had not finished")).toBe(true)
  expect(matchesNotice(uText, uCue)).toBe(true)
  expect(matchesNotice(rText, rCue)).toBe(true)
  expect(matchesNotice(uText, rCue)).toBe(false)
  // Not exposed would be "was not delivered": a different body.
  const notExposed = `${header(task, expires + 4)}\n${InterlinkText.peer.outcome.expired(u(expires, expires - 58_000), service, false, expires + 1, off)}`
  expect(matchesNotice(notExposed, uCue)).toBe(false)
})

test("the copy rule's holder notice: label and ServiceID alternatives are exact and distinct", () => {
  const label = InterlinkText.notice.endedBy(task, "FixtureA", 0, "copy")
  const byService = InterlinkText.notice.endedBy(task, "srv_000000FixtureA", 0, "copy")
  expect(split(label)).toHaveLength(1)
  const text = `${header(task, Date.UTC(2026, 10, 22))}\n${InterlinkText.notice.endedBy(task, "FixtureA", Date.UTC(2026, 10, 22), "copy")}`
  expect(matchesNotice(text, { task, spans: [label] })).toBe(true)
  expect(matchesNotice(text, { task, spans: [byService] })).toBe(false)
  expect(label.includes("the task belongs to the home that accepted it")).toBe(true)
  expect(InterlinkText.peer.outcome.copied([task]).toLowerCase().includes("the task belongs to the home that accepted it")).toBe(false)
})
