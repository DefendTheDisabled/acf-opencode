import { expect, test } from "bun:test"
import type { ProgramStatus } from "@opentui/core"
import { createRoot, createSignal } from "solid-js"
import { createProgramStatus, programStatusReports, type PendingSession } from "../../src/context/program-status"

function setup(initial: PendingSession[] = []) {
  return createRoot((dispose) => {
    const reports: ProgramStatus[] = []
    const [sessions, setSessions] = createSignal(initial)
    createProgramStatus({
      renderer: {
        setProgramStatus(status) {
          reports.push(status)
          return true
        },
      },
      sessions,
    })
    return { reports, setSessions, dispose }
  })
}

test("reports a blocked session on the root and its own record", () => {
  const status = setup()
  expect(status.reports).toEqual([{ state: "idle", app: "opencode" }])
  status.reports.length = 0

  status.setSessions([
    { id: "ses_a", title: "Fix\nbuild", state: "blocked", kind: "permission", message: "Allow bash?" },
  ])
  expect(status.reports).toEqual([
    { state: "blocked", kind: "permission", app: "opencode", title: "Fix build", message: "Allow bash?" },
    { state: "blocked", kind: "permission", id: "ses_a", app: "opencode", title: "Fix build", message: "Allow bash?" },
  ])
  status.dispose()
})

test("summarizes several pending sessions and clears resolved ones", () => {
  const status = setup([
    { id: "ses_a", state: "blocked", kind: "permission", message: "Allow bash?" },
    { id: "ses_b", state: "blocked", kind: "question", message: "Pick one" },
    { id: "ses_c", state: "working" },
  ])
  expect(status.reports[0]).toEqual({ state: "blocked", app: "opencode", message: "2 sessions need input" })
  status.reports.length = 0

  status.setSessions([{ id: "ses_c", state: "working" }])
  expect(status.reports).toEqual([
    { state: "clear", id: "ses_a" },
    { state: "clear", id: "ses_b" },
    { state: "working", app: "opencode" },
  ])
  status.reports.length = 0

  status.dispose()
  expect(status.reports).toEqual([{ state: "clear" }])
})

test("keeps record IDs within the protocol's name rules", () => {
  const ids = ["ses_a", `ses_panel_${"f".repeat(36)}`, "ses with spaces"]
  const records = programStatusReports(ids.map((id) => ({ id, state: "working" })))
  expect([...records.keys()].slice(1).map((id) => /^[\w.+-]{1,32}$/.test(id))).toEqual([true, true, true])
  expect(records.has("ses_a")).toBe(true)
  expect(records.size).toBe(4)
})

test("clips long titles to the protocol byte limit", () => {
  const status = setup([{ id: "ses_a", title: "é".repeat(200), state: "working" }])
  const title = status.reports[0].state === "working" ? status.reports[0].title : undefined
  expect(new TextEncoder().encode(title).byteLength).toBeLessThanOrEqual(192)
  expect(title?.endsWith("é…")).toBe(true)
  status.dispose()
})

// ACF: the sessions passed in now change only when one starts or stops needing input or working, so reports the
// renderer refused (output backpressure) are sent again on their own: a bounded number of times for one set of reports,
// and afresh for a changed set.
function refusing(sessions: () => PendingSession[]) {
  const accepted: ProgramStatus[] = []
  const renderer = { refuse: true, attempts: 0 }
  const status = createRoot((dispose) => {
    createProgramStatus({
      renderer: {
        setProgramStatus(status) {
          renderer.attempts++
          if (renderer.refuse) return false
          accepted.push(status)
          return true
        },
      },
      sessions,
    })
    return { dispose }
  })
  return { accepted, renderer, dispose: status.dispose }
}

test("refused reports are sent again without a session change, however many there are", async () => {
  const sessions = Array.from({ length: 21 }, (_, index): PendingSession => ({ id: `ses_${index}`, state: "working" }))
  const status = refusing(() => sessions)
  try {
    // The first pass and the first retry are refused; the renderer accepts from then on.
    await Bun.sleep(300)
    expect(status.accepted).toEqual([])
    status.renderer.refuse = false
    await Bun.sleep(300)
    expect(status.accepted).toHaveLength(22)
    expect(status.accepted[0]).toEqual({ state: "working", app: "opencode", message: "21 sessions working" })
  } finally {
    status.dispose()
  }
})

test("a renderer that never accepts is retried a bounded number of times; a changed report set starts again", async () => {
  const [sessions, setSessions] = createSignal<PendingSession[]>([{ id: "ses_a", state: "working" }])
  const status = refusing(sessions)
  try {
    await Bun.sleep(250 * 22)
    const settled = status.renderer.attempts
    await Bun.sleep(600)
    expect(status.renderer.attempts).toBe(settled)
    // A new state is retried afresh and arrives once the renderer accepts.
    setSessions([{ id: "ses_a", state: "blocked", kind: "permission", message: "Allow bash?" }])
    await Bun.sleep(300)
    expect(status.renderer.attempts).toBeGreaterThan(settled + 2)
    status.renderer.refuse = false
    await Bun.sleep(300)
    expect(status.accepted.map((report) => report.state)).toEqual(["blocked", "blocked"])
  } finally {
    status.dispose()
  }
})

test("disposing stops a pending retry", async () => {
  const status = refusing(() => [{ id: "ses_a", state: "working" }])
  status.dispose()
  const attempts = status.renderer.attempts
  await Bun.sleep(400)
  expect(status.renderer.attempts).toBe(attempts)
})
