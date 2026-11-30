// CP-ocp-115 §28: the smoke's live predicates re-run on a stopped file, their projections compared, and dependent PASS
// rows withdrawn from the emitted scorecard when the stopped row did not pass.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { firstTurn, startedInProject, type StoppedHome } from "./assert"
import type { Home, Homes } from "./home"
import { canonical, type Fingerprint } from "./manifest"
import { score, settleProvisional, type Case, type Receipt } from "./report"
import { StoppedInputs } from "./stopped-inputs"

async function fixture() {
  const folder = await mkdtemp(path.join(os.tmpdir(), "cp115-stopped-inputs-"))
  const project = path.join(folder, "project")
  const file = path.join(folder, "Fixture.db")
  const db = new Database(file, { create: true, strict: true })
  db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, directory TEXT, title TEXT)")
  db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT)")
  db.query("INSERT INTO session_v2 VALUES ('ses_old', 'p1', ?, 'Old')").run(project)
  db.query("INSERT INTO session_v2 VALUES ('ses_new', 'p1', ?, 'Fixture start title')").run(project)
  db.query("INSERT INTO session_message VALUES ('msg_a', 'ses_new', 'assistant', 2, ?)").run(
    JSON.stringify({ content: [{ type: "text", text: "Fixture first native reply" }] }))
  db.close()
  await Bun.write(path.join(project, ".keep"), "")
  const home = { name: "FixtureT", roots: { home: folder, database: file, project } } as unknown as Home
  const stopped: StoppedHome = { home, stopped: await canonical(file, "file") }
  const homes = { offlineDatabase: async (target: Home) => (target === home ? stopped.stopped : Promise.reject(new Error("not this home"))) } as unknown as Homes
  return { folder, file, home, stopped, homes }
}

const row: Case = { id: "Fixture-Remote-New-Session-Start", lane: "instrumented" }

test("a stopped source reads once: a fact that holds returns its value, one that does not fails at once without waiting", async () => {
  const { folder, home, stopped } = await fixture()
  try {
    expect(await startedInProject(stopped, "ses_old", "ses_new")).toEqual({ project: "p1", directory: "" })
    expect(await firstTurn(stopped, "ses_new", "Fixture start title", "Fixture first native reply")).toEqual({
      title: "Fixture start title", assistant: "msg_a" })
    const began = performance.now()
    await expect(firstTurn(stopped, "ses_new", "Another title", "Fixture first native reply")).rejects.toThrow("Not held in the stopped database")
    expect(performance.now() - began).toBeLessThan(1_000)
    await expect(firstTurn(stopped, "ses_new", "Fixture start title", "Another reply")).rejects.toThrow("successful first native reply")
    // A stopped source must name the home's own proven file.
    await expect(startedInProject({ home, stopped: path.join(folder, "Other.db") }, "ses_old", "ses_new")).rejects.toThrow("proven stopped file")
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

test("a replay must hold stopped and project equal; a different projection or a failing predicate is a difference", async () => {
  const { folder, home, homes } = await fixture()
  try {
    const inputs = new StoppedInputs()
    const live = await startedInProject(home, "ses_old", "ses_new")
    inputs.replay(row, home, "project", live, async (at) => startedInProject(await at(home), "ses_old", "ses_new"), (value) => value)
    inputs.replay(row, home, "changed", { ...live, project: "p2" }, async (at) => startedInProject(await at(home), "ses_old", "ses_new"), (value) => value)
    inputs.replay(row, home, "absent", { title: "x", assistant: "y" },
      async (at) => firstTurn(await at(home), "ses_new", "Another title", "Fixture first native reply"), (value) => value)
    expect(() => inputs.replay(row, home, "late", live, async () => live, (value) => value, "pre-enrollment")).not.toThrow()
    expect(inputs.settled().missing.sort()).toEqual(["final", "pre-enrollment"])
    const final = await inputs.attest(homes, "final", path.join(folder, "final.json"))
    expect(final.count).toBe(3)
    expect(final.differences).toEqual([
      "changed: the stopped predicate's result differs from its live result",
      "absent: the live predicate does not hold on the stopped file: Not held in the stopped database: persisted title of the started fixture session",
    ])
    expect(() => inputs.replay(row, home, "after", live, async () => live, (value) => value)).toThrow("after that phase")
    expect(inputs.settled()).toMatchObject({ missing: ["pre-enrollment"], count: 3 })
    expect([...inputs.dependents()]).toEqual([row.id])
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

test("the emitted scorecard withdraws every dependent PASS unless the stopped row passed", () => {
  const gate = "Fixture-Smoke-Stopped-Inputs"
  const schedule: Case[] = [
    { id: "Fixture-Plain-Provision", lane: "ordinary" },
    { id: "Fixture-Remote-Task-Return", lane: "instrumented" },
    { id: "Fixture-Remote-Launch-Metadata", lane: "instrumented" },
    { id: "Fixture-Project-Interlink-Off-Control", lane: "instrumented" },
    { id: gate, lane: "instrumented" },
  ]
  const pass = (id: string, lane: Case["lane"]): Receipt => ({ id, lane, result: "passed", observation: "seen", control: "compared" })
  const live = schedule.slice(0, 4).map((item) => pass(item.id, item.lane))
  // As the canonical smoke registers them: recorded inputs, plus launch metadata and project-off by declaration.
  const dependents = new Set(["Fixture-Remote-Task-Return", "Fixture-Remote-Launch-Metadata", "Fixture-Project-Interlink-Off-Control"])
  const print: Fingerprint = { pin: "p", tree: "t", runtime: "r", clean: true } as unknown as Fingerprint
  const card = (observed: Receipt[]) => score(schedule, settleProvisional(observed, gate, dependents), { start: print, end: print, unresolved: 0 })
  // One changed stopped part: the gate row failed with a finding.
  const failed = card([...live, { id: gate, lane: "instrumented", result: "failed", observation: "Assertion failed; see private case diagnostics" }])
  expect(Object.fromEntries(failed.result.map((item) => [item.id, item.result]))).toEqual({
    "Fixture-Plain-Provision": "passed", "Fixture-Remote-Task-Return": "invalidated", "Fixture-Remote-Launch-Metadata": "invalidated",
    "Fixture-Project-Interlink-Off-Control": "invalidated", [gate]: "failed" })
  expect(failed.result[1]!.invalidation).toBe(`the stopped re-read ${gate} failed`)
  expect(failed.complete).toBe(false)
  // Never reached: the dependents still lose credit.
  const unreached = card(live)
  expect(unreached.result.filter((item) => item.result === "invalidated").map((item) => item.id)).toEqual([...dependents])
  expect(unreached.result[1]!.invalidation).toBe(`the stopped re-read ${gate} was not reached`)
  // The stopped row passed: every live PASS stands.
  const held = card([...live, pass(gate, "instrumented")])
  expect(held.result.every((item) => item.result === "passed")).toBe(true)
  expect(held.complete).toBe(true)
})
