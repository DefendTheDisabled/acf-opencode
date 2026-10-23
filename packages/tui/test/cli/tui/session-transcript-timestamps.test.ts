// ACF CP-ocp-070 (UI-19): with session.timestamps "show", copied and exported transcripts carry the wall clock
// in each heading (both callers pass the setting to formatSessionTranscript); off, they are unchanged.
import { expect, test } from "bun:test"
import { formatSessionTranscript } from "../../../src/routes/session"
import { Locale } from "../../../src/util/locale"

const sent = Date.UTC(2026, 9, 23, 6, 8)
const done = sent + 64
const session = {
  id: "ses_1",
  title: "Transcript",
  time: { created: sent, updated: done },
} as never
const messages = [
  { id: "msg_u", type: "user", text: "leaf work done", time: { created: sent } },
  {
    id: "msg_a",
    type: "assistant",
    content: [{ type: "text", text: "fake reply" }],
    time: { created: sent, completed: done },
  },
  {
    id: "msg_r",
    type: "assistant",
    content: [{ type: "text", text: "still going" }],
    time: { created: done },
  },
] as never

test("headings carry the time when timestamps are shown", () => {
  const text = formatSessionTranscript(session, messages, true, true, true)
  expect(text).toContain(`## User · ${Locale.datetime(sent)}\n\nleaf work done`)
  expect(text).toContain(`## Assistant · ${Locale.datetime(done)}\n\nfake reply`)
  // An answer without a completion time (still running, or a retry) gets no time.
  expect(text).toContain("## Assistant\n\nstill going")
})

test("headings are unchanged by default", () => {
  const text = formatSessionTranscript(session, messages, true)
  expect(text).toContain("## User\n\nleaf work done")
  expect(text).toContain("## Assistant\n\nfake reply")
  expect(text).not.toContain(Locale.datetime(sent))
})
