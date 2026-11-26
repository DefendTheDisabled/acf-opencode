// CP-ocp-115 §9.1: H-NO-TEST-HOME's pure operands, each check against a confusable case that must give the opposite.
import { expect, test } from "bun:test"
import path from "node:path"
import { copyPortSuites, isNSuite, isNthSuite, isSuite, nthSuites } from "../../../../../cli/script/interlink-homes-suites"
import { InterlinkNetworkText as text } from "../../../../src/acf/interlink/network/text"
import { homeEnv, homeRoots, launcherEnv, launcherShapeProblems, profileFolder } from "./manifest"
import {
  activeProblems, beforeBindingProblems, bindingRefusedProblems, bootTrace, C20, c20Verdict, type Cut, environmentProblems, fencedCuts,
  helperExitProblems, nthSchedule, storeBusyCause, TIMING_STARTS, timingSample, type TimingSample,
} from "./nh-operands"

const windows = process.platform === "win32"
const root = windows ? String.raw`C:\Fixture runs\cp115\FixtureRun` : "/fixture-runs/cp115/FixtureRun"
const run = { root, id: "FixtureRunID", path: [path.dirname(process.execPath)], systemRoot: windows ? String.raw`C:\Windows` : undefined }
const roots = homeRoots(root, "FixtureA")
const vault = path.join(root, "Vault")
const profile = profileFolder(run)
const source = async (file: string) =>
  (await Bun.file(path.resolve(import.meta.dir, "../../../../..", file)).text()).replace(/\r\n/g, "\n")

test("the H-NO-TEST-HOME suites: standalone, wrapper-named, not N's, distinct rows; only the timed suite takes a copy port", () => {
  const wrapper = /^(?:smoke|corpus(?:-unrecorded)?|h-[a-z0-9]+(?:-[a-z0-9]+)*)$/
  for (const suite of nthSuites) {
    expect(isSuite(suite) && isNthSuite(suite) && !isNSuite(suite) && wrapper.test(suite)).toBe(true)
    for (const platform of [true, false]) {
      const ids = nthSchedule(suite, platform).map((row) => row.id)
      expect(new Set(ids).size).toBe(ids.length)
    }
  }
  expect(copyPortSuites.includes("h-no-test-home")).toBe(true)
  expect(copyPortSuites.includes("h-no-test-home-busy") || copyPortSuites.includes("h-no-test-home-timing")).toBe(false)
  expect(isNthSuite("h-lease-hang")).toBe(false)
  // C20's verdict is the timing suite's alone; the functional suite records its samples without one.
  const timing = (suite: (typeof nthSuites)[number]) => nthSchedule(suite, windows).filter((row) => row.id.includes("C20"))
  expect(timing("h-no-test-home-timing").length).toBe(1)
  expect(timing("h-no-test-home").length + timing("h-no-test-home-busy").length).toBe(0)
  expect(TIMING_STARTS).toBeGreaterThan(C20.minSamples)
  // The ordinary CLI active row is Linux's alone.
  expect(nthSchedule("h-no-test-home", false).some((row) => row.lane === "ordinary" && row.id.includes("ordinary CLI"))).toBe(true)
  expect(nthSchedule("h-no-test-home", true).some((row) => row.id.includes("ordinary CLI"))).toBe(false)
})

test("the launcher's shape: test home and config folder removed, profile separate, XDG and database inside the home", () => {
  const fixture = homeEnv(run, roots)
  const shaped = launcherEnv(fixture, roots.home, profile)
  const expected = { home: roots.home, vault, profile }
  expect(launcherShapeProblems(shaped, expected)).toEqual([])
  expect("OPENCODE_TEST_HOME" in shaped || "OPENCODE_CONFIG_DIR" in shaped).toBe(false)
  expect(shaped.OPENCODE_DB).toBe(roots.database)
  expect(shaped.XDG_DATA_HOME).toBe(path.join(roots.home, "data"))
  // The fixture's own environment is not the shape: its test home, config folder and profile all differ.
  expect(launcherShapeProblems(fixture, expected)).toEqual(expect.arrayContaining([
    "OPENCODE_TEST_HOME is set", "OPENCODE_CONFIG_DIR is set", "HOME is not the run's profile", "the carrier's home binding is not the home",
  ]))
  // Emptied is not removed: native would read "" as the home (`OPENCODE_TEST_HOME ?? os.homedir()`).
  expect(launcherShapeProblems({ ...shaped, OPENCODE_TEST_HOME: "" }, expected)).toEqual(["OPENCODE_TEST_HOME is set"])
  // A profile that is the home, holds it, or holds the vault.
  expect(launcherShapeProblems({ ...shaped, HOME: roots.home, USERPROFILE: roots.home }, { ...expected, profile: roots.home }))
    .toContain("the profile and the home overlap")
  expect(launcherShapeProblems({ ...shaped, HOME: root, USERPROFILE: root }, { ...expected, profile: root }))
    .toEqual(expect.arrayContaining(["the profile and the home overlap", "the profile holds the vault"]))
  // XDG outside the home, or the database outside the data folder.
  expect(launcherShapeProblems({ ...shaped, XDG_STATE_HOME: path.join(root, "state") }, expected)).toEqual(["XDG_STATE_HOME is not inside the home"])
  expect(launcherShapeProblems({ ...shaped, OPENCODE_DB: path.join(roots.home, "state", "Fixture.db") }, expected))
    .toEqual(["OPENCODE_DB is not a database inside the data folder"])
  // A renamed data folder keeps the shape when everything names it.
  const renamed = { ...roots, data: path.join(roots.home, "data-renamed", "opencode"), database: path.join(roots.home, "data-renamed", "opencode", "Fixture.db") }
  expect(launcherShapeProblems(launcherEnv(homeEnv(run, renamed), roots.home, profile), expected)).toEqual([])
})

const cut = (name: string, sequence: number, mono: number, action = "observe"): Cut => ({ name, sequence, mono, action })
/** A stream from names and child-clock times, numbered from 1. */
const stream = (...items: [string, number][]) => items.map(([name, mono], index) => cut(name, index + 1, mono))
/** An active start on each platform: Linux's guard also cuts a lock (`store.posix.ts:332`), Windows' does not. */
const active = (linux: boolean) => stream(
  ["n.store.lock-acquired", 1], ["n.store.binding-check", 10], ...(linux ? [["n.store.lock-acquired", 11] as [string, number]] : []),
  ["n.store.guard-acquired", 12], ["n.store.guard-tracked", 12], ["n.store.binding-checked", 15], ["n.store.lock-acquired", 16],
  ["n.lease.acquired", 17], ["n.store.guard-acquired", 40], ["n.bootstrap.before-registry", 41])

test("a boot's cut stream is read only when complete up to its fence", () => {
  const events = [{ type: "ready" }, ...active(true).map((item) => ({ type: "cut", ...item })), { type: "clock-beacon" }]
  const fence = { cursor: events.length - 1, cutSequence: active(true).length }
  expect(fencedCuts(events, fence)).toEqual(active(true))
  // One cut missing, a sequence gap, or the clock going backwards: no stream.
  expect(fencedCuts(events, { ...fence, cutSequence: fence.cutSequence + 1 })).toBeUndefined()
  expect(fencedCuts(events.filter((_, index) => index !== 3), { cursor: fence.cursor - 1, cutSequence: fence.cutSequence })).toBeUndefined()
  expect(fencedCuts(events.map((event, index) => (index === 3 ? { ...event, sequence: 99 } : event)), fence)).toBeUndefined()
  const backwards = events.map((event, index) => (index === 4 ? { ...event, mono: 0 } : event))
  expect(fencedCuts(backwards, fence)).toBeUndefined()
})

test("an active start, a binding refusal and a refusal before the check: each shape, and each other's confusables", () => {
  for (const linux of [true, false]) {
    const trace = bootTrace(active(linux))
    expect(activeProblems(trace)).toEqual([])
    expect(bindingRefusedProblems(trace, true).length).toBeGreaterThan(0)
    expect(beforeBindingProblems(trace).length).toBeGreaterThan(0)
  }
  // Refused at the binding check, A's lease free: no lock after the check. Linux's guard lock inside the window is not one.
  const refused = bootTrace(stream(["n.store.binding-check", 1], ["n.store.lock-acquired", 2], ["n.store.guard-acquired", 2],
    ["n.store.binding-checked", 3], ["k.open.before-cut", 9]))
  expect(bindingRefusedProblems(refused, true)).toEqual([])
  expect(activeProblems(refused)).toEqual(["the lease was not kept (no n.lease.acquired)"])
  // The same refusal followed by a lock: a lease attempt, refused only where the lease was free to show it.
  const attempted = bootTrace([...stream(["n.store.binding-check", 1], ["n.store.binding-checked", 3]), cut("n.store.lock-acquired", 3, 4)])
  expect(bindingRefusedProblems(attempted, true)).toEqual(["1 lock(s) taken after the binding check: a lease attempt"])
  expect(bindingRefusedProblems(attempted, false)).toEqual([])
  // Refused before the check (a beside copy at its database check): no check at all.
  const before = bootTrace(stream(["n.store.lock-acquired", 1], ["k.open.before-cut", 2]))
  expect(beforeBindingProblems(before)).toEqual([])
  expect(bindingRefusedProblems(before, true)).toEqual(["binding checks begun 0, completed 0; expected one each"])
  expect(beforeBindingProblems(refused)).toEqual(["binding checks begun 1, completed 1; expected none"])
})

test("C20's binder: one check, its completion and its own guard between; later guards ignored; any ambiguity is no sample", () => {
  for (const linux of [true, false])
    expect(timingSample(active(linux))).toEqual({ type: "sample", spanMs: 5, holdMs: 3, check: 2, checked: linux ? 6 : 5, guard: linux ? 4 : 3 })
  const reasonOf = (sample: TimingSample) => (sample.type === "inconclusive" ? sample.reason : "a sample")
  // A busy retry (two checks), a missing completion, a guard only outside the window, two guards inside it.
  expect(reasonOf(timingSample(stream(["n.store.binding-check", 1], ["n.store.binding-check", 2], ["n.store.guard-acquired", 3],
    ["n.store.binding-checked", 4])))).toContain("2 binding checks begun")
  expect(reasonOf(timingSample(stream(["n.store.binding-check", 1], ["n.store.guard-acquired", 2])))).toContain("0 binding checks completed")
  expect(reasonOf(timingSample(stream(["n.store.guard-acquired", 0], ["n.store.binding-check", 1], ["n.store.binding-checked", 4],
    ["n.store.guard-acquired", 5])))).toContain("0 guard cuts inside")
  expect(reasonOf(timingSample(stream(["n.store.binding-check", 1], ["n.store.guard-acquired", 2], ["n.store.guard-acquired", 3],
    ["n.store.binding-checked", 4])))).toContain("2 guard cuts inside")
  // A completion before the check is not its end.
  expect(reasonOf(timingSample(stream(["n.store.binding-checked", 1], ["n.store.binding-check", 2], ["n.store.guard-acquired", 3]))))
    .toContain("0 after the check")
})

test("C20's verdict: pass at 250 ms, fail above it or at 1 s, no verdict below five samples or with an unbound start", () => {
  const sample = (spanMs: number, holdMs = 1): TimingSample => ({ type: "sample", spanMs, holdMs, check: 1, checked: 2, guard: 3 })
  const five = (span: number) => [sample(3), sample(4), sample(5), sample(6), sample(span, 9)]
  expect(c20Verdict(five(C20.spanMaxMs))).toMatchObject({ result: "passed", samples: 5, spanMaxMs: 250, holdMaxMs: 9 })
  expect(c20Verdict(five(C20.spanMaxMs + 1))).toMatchObject({ result: "failed", spanMaxMs: 251 })
  expect(c20Verdict(five(C20.spanNoneMs)).reason).toContain("reached 1000 ms")
  expect(c20Verdict(five(4).slice(0, 4)).result).toBe("inconclusive")
  expect(c20Verdict([...five(4), { type: "inconclusive", reason: "two checks" }]).result).toBe("inconclusive")
})

test("the child's environment report: exactly one, test home and config folder absent, home folder the run's profile", () => {
  const report = { type: "fixture-environment", testHome: "absent", configDir: "absent", homedir: profile }
  expect(environmentProblems([{ type: "ready" }, report], profile)).toEqual([])
  expect(environmentProblems([report, report], profile)).toEqual(["2 environment reports; expected exactly one"])
  expect(environmentProblems([], profile)).toEqual(["0 environment reports; expected exactly one"])
  expect(environmentProblems([{ ...report, testHome: "present" }], profile)).toEqual(["OPENCODE_TEST_HOME was present in the child"])
  expect(environmentProblems([{ ...report, configDir: "present" }], profile)).toEqual(["OPENCODE_CONFIG_DIR was present in the child"])
  expect(environmentProblems([{ ...report, homedir: roots.home }], profile)[0]).toContain("is not the run's profile")
})

test("guard busy (b): exit 75 after the window, naming the owned helper as the lease records it; each other ending fails", () => {
  const executable = String.raw`C:\runtime\bun.exe`
  const diagnostic = { kind: "helper", pid: 4242, birth: "2026-11-25T01:02:03.004Z", executable, home: "x" }
  const line = (kind: "an enrollment helper" | "another start", pid = 4242) =>
    text.busy(roots.home, `${kind}, PID ${pid}, started ${diagnostic.birth}, executable ${JSON.stringify(executable)}`)
  const expected = { home: roots.home, pid: 4242, diagnostic }
  const ended = { code: 75, stderr: `noise\n${line("an enrollment helper")}\n`, endToEndMs: 17_200 }
  expect(helperExitProblems(ended, expected)).toEqual([])
  expect(helperExitProblems({ ...ended, endToEndMs: 14_999 }, expected)).toEqual(["ended after 14999 ms, inside the 15000 ms window"])
  expect(helperExitProblems({ ...ended, code: 1 }, expected)).toEqual(["exit 1, not the lease deadline's 75"])
  // The ordinary unverified failure (row 141) has no tag: never this exit.
  expect(helperExitProblems({ code: 1, stderr: text.unverified(roots.home, "a fault", true), endToEndMs: 17_000 }, expected)[1])
    .toContain("no single busy line")
  expect(helperExitProblems({ ...ended, stderr: line("another start") }, expected))
    .toEqual(["the holder is start, not a helper", "the line's kind differs from the lease record"])
  expect(helperExitProblems({ ...ended, stderr: line("an enrollment helper", 7) }, expected))
    .toEqual(["the holder is not the owned holder child", "the line's pid differs from the lease record"])
  expect(helperExitProblems(ended, { ...expected, diagnostic: { ...diagnostic, birth: "other" } }))
    .toEqual(["the line's birth differs from the lease record"])
})

test("N1's store-busy cause is the product's own: the busy setup wait, no detail, before the lease", async () => {
  expect(storeBusyCause).toBe(text.off["store-busy"])
  const bootstrap = await source("core/src/acf/interlink/network/bootstrap.ts")
  expect(bootstrap).toContain('fixed: unavailable("store-busy", undefined, controls.clock),')
  expect(bootstrap.indexOf('unavailable("store-busy"')).toBeLessThan(bootstrap.indexOf("export function lease("))
  expect(text.off["store-busy"]).toContain("two-second setup wait")
})
