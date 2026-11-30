// CP-ocp-115 §9.1: H-NO-TEST-HOME's pure operands, each check against a confusable case that must give the opposite.
import { expect, test } from "bun:test"
import path from "node:path"
import { copyPortSuites, isNSuite, isNthSuite, isSuite, nthSuites } from "../../../../../cli/script/interlink-homes-suites"
import { InterlinkNetworkText as text } from "../../../../src/acf/interlink/network/text"
import { homeEnv, homeRoots, launcherEnv, launcherShapeProblems, profileFolder } from "./manifest"
import {
  activeProblems, beforeBindingProblems, bindingRefusedProblems, bootTrace, busyFreeLockProblems, busyHeldProblems, busyWait, C20,
  c20Record, c20RecordProblems, c20Verdict, controlCaught, type Cut, environmentProblems, fencedCuts, helperExitProblems, leaseLockProblems,
  neverPresent, nthSchedule, REGISTRATION_WATCH, ROW_DISPOSITION_MEANING, storeBusyCause, TIMING_STARTS, timingSample, type TimingSample,
  type TimingStart,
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
  expect(copyPortSuites.includes("h-no-test-home-busy") || copyPortSuites.includes("h-no-test-home-timing") ||
    copyPortSuites.includes("h-no-test-home-heartbeat")).toBe(false)
  expect(isNthSuite("h-lease-hang")).toBe(false)
  // C20's verdicts are the two timed suites' alone (pre-lease span; boot publication heartbeat); the functional suite
  // records its samples without one.
  const timing = (suite: (typeof nthSuites)[number]) => nthSchedule(suite, windows).filter((row) => row.id.includes("C20"))
  expect(timing("h-no-test-home-timing").length).toBe(1)
  expect(timing("h-no-test-home-heartbeat").map((row) => row.id)).toEqual(["H-NO-TEST-HOME boot publication heartbeat (C20(c))"])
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
/**
 * An active start on each platform: Linux's guards also cut a lock (`store.posix.ts:332`), Windows' do not; the lease's
 * lock cuts on both (`store.win32.ts:184,460`). Later registry work takes a guard after the lease.
 */
const linuxOnly = (linux: boolean, item: [string, number]) => (linux ? [item] : [])
const active = (linux: boolean) => stream(
  ["n.store.binding-check", 10], ...linuxOnly(linux, ["n.store.lock-acquired", 11]),
  ["n.store.guard-acquired", 12], ["n.store.guard-tracked", 12], ["n.store.binding-checked", 15], ["n.store.lock-acquired", 16],
  ["n.lease.acquired", 17], ...linuxOnly(linux, ["n.store.lock-acquired", 39]), ["n.store.guard-acquired", 40], ["n.bootstrap.before-registry", 41])
/** A start refused at its binding check, with `before` and `after` cuts around the check. */
const refusedAt = (linux: boolean, before: [string, number][] = [], after: [string, number][] = []) => bootTrace(stream(
  ...before, ["n.store.binding-check", 10], ...linuxOnly(linux, ["n.store.lock-acquired", 11]), ["n.store.guard-acquired", 11],
  ["n.store.binding-checked", 13], ...after, ["k.open.before-cut", 20]))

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
    const platform = linux ? "linux" : "win32"
    const trace = bootTrace(active(linux))
    expect(activeProblems(trace, platform)).toEqual([])
    expect(leaseLockProblems(trace)).toEqual([])
    expect(bindingRefusedProblems(trace, platform).length).toBeGreaterThan(0)
    expect(beforeBindingProblems(trace).length).toBeGreaterThan(0)
    // The lock instrument's positive: an active stream whose lease lock is not seen fails it, lease still kept.
    const unseen = bootTrace(active(linux).filter((item) => !(item.name === "n.store.lock-acquired" && item.mono === 16)))
    expect([activeProblems(unseen, platform), leaseLockProblems(unseen).length]).toEqual([[], 1])
    // Refused at the binding check: one check completed, nothing kept, only the guard's own lock (Linux) in the window.
    const refused = refusedAt(linux)
    expect(bindingRefusedProblems(refused, platform)).toEqual([])
    expect(activeProblems(refused, platform)).toEqual(["the lease was not kept (no n.lease.acquired)"])
    // The review's confusable: the same refusal with a lock taken and let go before the check now fails, as does one after.
    expect(bindingRefusedProblems(refusedAt(linux, [["n.store.lock-acquired", 5]]), platform))
      .toEqual(["1 lock(s) taken before the binding check"])
    expect(bindingRefusedProblems(refusedAt(linux, [], [["n.store.lock-acquired", 14]]), platform))
      .toEqual(["1 lock(s) taken after the binding check"])
    expect(bindingRefusedProblems(refusedAt(linux, [], [["n.store.lock-acquired", 14], ["n.lease.acquired", 15]]), platform))
      .toEqual(["the lease was kept", "1 lock(s) taken after the binding check"])
    // The other platform's window: a guard lock where none cuts, or none where one does.
    expect(bindingRefusedProblems(refusedAt(!linux), platform))
      .toEqual([`${linux ? 0 : 1} lock(s) inside the binding check's window; its own guard makes ${linux ? 1 : 0} here`])
    // Refused before the check (a beside copy at its database check): no check, no lock at all.
    const before = bootTrace(stream(["k.open.before-cut", 2]))
    expect(beforeBindingProblems(before)).toEqual([])
    expect(beforeBindingProblems(bootTrace(stream(["n.store.lock-acquired", 1], ["k.open.before-cut", 2])))).toEqual(["1 lock(s) taken"])
    expect(bindingRefusedProblems(before, platform)).toContain("binding checks begun 0, completed 0; expected one each")
    expect(beforeBindingProblems(refused)).toEqual(["binding checks begun 1, completed 1; expected none"])
  }
})

test("the binding window: ordered endpoints and its own guard marker, the Linux lock immediately before it; malformed windows fail", () => {
  // Windows: the normal window passes; the same cuts with the completion before the start (the reviewer's stream) fail.
  const windowsNormal = stream(["n.store.binding-check", 10], ["n.store.guard-acquired", 11], ["n.store.binding-checked", 13])
  expect(bindingRefusedProblems(bootTrace(windowsNormal), "win32")).toEqual([])
  const reversed = stream(["n.store.binding-checked", 10], ["n.store.binding-check", 11], ["n.store.guard-acquired", 12])
  expect(bindingRefusedProblems(bootTrace(reversed), "win32")).toEqual(["the binding check's completion precedes its start"])
  // Windows with no guard marker, or two, inside the window.
  expect(bindingRefusedProblems(bootTrace(stream(["n.store.binding-check", 10], ["n.store.binding-checked", 13])), "win32"))
    .toEqual(["0 guard-acquired cut(s) inside the binding check's window; its own guard is exactly one"])
  expect(bindingRefusedProblems(bootTrace(stream(["n.store.binding-check", 10], ["n.store.guard-acquired", 11],
    ["n.store.guard-acquired", 12], ["n.store.binding-checked", 13])), "win32"))
    .toEqual(["2 guard-acquired cut(s) inside the binding check's window; its own guard is exactly one"])
  // ELF: the normal window, its one lock immediately before the guard's marker, passes; exactly one generic lock with no
  // marker (the reviewer's stream) fails, as does a lock after the marker in place of the guard's own.
  const elfNormal = stream(["n.store.binding-check", 10], ["n.store.lock-acquired", 11], ["n.store.guard-acquired", 11],
    ["n.store.guard-tracked", 11], ["n.store.binding-checked", 13])
  expect(bindingRefusedProblems(bootTrace(elfNormal), "linux")).toEqual([])
  const unmarked = stream(["n.store.binding-check", 10], ["n.store.lock-acquired", 11], ["n.store.binding-checked", 13])
  expect(bindingRefusedProblems(bootTrace(unmarked), "linux")).toEqual([
    "0 guard-acquired cut(s) inside the binding check's window; its own guard is exactly one",
    "1 lock(s) inside the binding check's window not immediately before its guard's marker",
  ])
  const late = stream(["n.store.binding-check", 10], ["n.store.guard-acquired", 11], ["n.store.lock-acquired", 12],
    ["n.store.binding-checked", 13])
  expect(bindingRefusedProblems(bootTrace(late), "linux"))
    .toEqual(["1 lock(s) inside the binding check's window not immediately before its guard's marker"])
  // The before-window and after-window prohibitions still hold beside a well-formed window.
  expect(bindingRefusedProblems(bootTrace([cut("n.store.lock-acquired", 1, 5), ...elfNormal.map((item) => ({ ...item, sequence: item.sequence + 1 }))]), "linux"))
    .toEqual(["1 lock(s) taken before the binding check"])
})

test("the active start's window: ordered endpoints and its own guard marker, as a refusal's; locks after it are not judged", () => {
  for (const linux of [true, false]) {
    const platform = linux ? "linux" : "win32"
    // Valid but different: later registry work adds locks and guard markers after the window, and a non-lock cut sits
    // inside it; neither changes the window, so the start still passes.
    const busier = bootTrace(stream(
      ["n.store.vault-resolved", 9], ["n.store.binding-check", 10], ...linuxOnly(linux, ["n.store.lock-acquired", 11]),
      ["n.store.guard-acquired", 12], ["n.store.guard-tracked", 12], ["n.store.before-read", 12], ["n.store.binding-checked", 15],
      ["n.store.lock-acquired", 16], ["n.lease.acquired", 17], ["n.store.lock-acquired", 39], ["n.store.guard-acquired", 40],
      ["n.store.lock-acquired", 60], ["n.store.guard-acquired", 61]))
    expect(activeProblems(busier, platform)).toEqual([])
    // Invalid: the completion before the start, the lease still kept (the reviewer's reversed stream on an active start).
    const reversed = bootTrace(stream(["n.store.binding-checked", 10], ["n.store.binding-check", 11],
      ...linuxOnly(linux, ["n.store.lock-acquired", 12]), ["n.store.guard-acquired", 12], ["n.store.lock-acquired", 16], ["n.lease.acquired", 17]))
    expect(activeProblems(reversed, platform)).toEqual(["the binding check's completion precedes its start"])
    // Invalid: no guard marker inside the window, or two.
    const unmarked = bootTrace(stream(["n.store.binding-check", 10], ["n.store.binding-checked", 15], ["n.store.lock-acquired", 16],
      ["n.lease.acquired", 17], ["n.store.guard-acquired", 40]))
    expect(activeProblems(unmarked, platform)).toEqual([
      "0 guard-acquired cut(s) inside the binding check's window; its own guard is exactly one",
      ...(linux ? ["0 lock(s) inside the binding check's window; its own guard makes 1 here"] : []),
    ])
    const twice = bootTrace(stream(["n.store.binding-check", 10], ...linuxOnly(linux, ["n.store.lock-acquired", 11]),
      ["n.store.guard-acquired", 11], ...linuxOnly(linux, ["n.store.lock-acquired", 12]), ["n.store.guard-acquired", 12],
      ["n.store.binding-checked", 15], ["n.store.lock-acquired", 16], ["n.lease.acquired", 17]))
    expect(activeProblems(twice, platform)).toEqual([
      "2 guard-acquired cut(s) inside the binding check's window; its own guard is exactly one",
      ...(linux ? ["2 lock(s) inside the binding check's window; its own guard makes 1 here"] : []),
    ])
    // Invalid: the other platform's window (a guard lock where none cuts, or none where one does).
    expect(activeProblems(bootTrace(active(!linux)), platform))
      .toEqual([`${linux ? 0 : 1} lock(s) inside the binding check's window; its own guard makes ${linux ? 1 : 0} here`])
  }
  // Invalid on Linux: its one lock in the window after the marker, not the guard's own immediately before it.
  const late = bootTrace(stream(["n.store.binding-check", 10], ["n.store.guard-acquired", 11], ["n.store.lock-acquired", 12],
    ["n.store.binding-checked", 15], ["n.store.lock-acquired", 16], ["n.lease.acquired", 17]))
  expect(activeProblems(late, "linux"))
    .toEqual(["1 lock(s) inside the binding check's window not immediately before its guard's marker"])
  // Not a window problem: the counts and the lease are reported as before, and the window is not judged without one check.
  expect(activeProblems(bootTrace(stream(["n.lease.acquired", 17])), "linux"))
    .toEqual(["binding checks begun 0, completed 0; expected one each"])
})

test("the guard's lock is the last cut before its marker: the POSIX lock cuts, then returns to the guard's cut", async () => {
  const store = await source("core/src/acf/interlink/network/store.ts")
  const guard = store.slice(store.indexOf("private guard(existingOnly = false)"))
  expect(guard.indexOf('const native = this.backend.lock(join(this.path, "registry.lock"), !existingOnly)'))
    .toBeLessThan(guard.indexOf('this.controls.cut?.("guard-acquired")'))
  expect(guard.slice(0, guard.indexOf('this.controls.cut?.("guard-acquired")'))).not.toContain("cut?.(")
  const posix = await source("core/src/acf/interlink/network/store.posix.ts")
  const lock = posix.slice(posix.indexOf("lock(path, createLock = true)"))
  const lockCut = 'controls.cut?.("lock-acquired")'
  expect(lock.indexOf(lockCut)).toBeGreaterThan(0)
  const afterCut = lock.slice(lock.indexOf(lockCut) + lockCut.length)
  expect(afterCut.slice(0, afterCut.indexOf("return () =>"))).not.toContain("cut?.(")
})

test("the lock cuts the boot negatives read: two lock sites, the check's guard existing-only, Windows cutting only a created lock", async () => {
  const store = await source("core/src/acf/interlink/network/store.ts")
  expect(store.match(/this\.backend\.lock\(/g)?.length).toBe(2)
  expect(store).toContain("releaseHandle = this.backend.lock(leasePath, !existingOnly)")
  expect(store).toContain('const native = this.backend.lock(join(this.path, "registry.lock"), !existingOnly)')
  const check = store.slice(store.indexOf("bindsBeforeLease(reference"), store.indexOf('this.controls.cut?.("binding-checked")'))
  expect(check).toContain("this.guard(true)")
  const win32 = await source("core/src/acf/interlink/network/store.win32.ts")
  expect(win32).toContain('if (share === 0 && creation === 4) controls.cut?.("lock-acquired")')
  expect(win32).toContain("return open(path, readAccess | writeAccess, 0, createLock ? 4 : 3, noReparse, sd)")
  expect(win32.match(/open\([^)]*,\s*0,\s*4\s*,/g)).toBeNull()
  const posix = await source("core/src/acf/interlink/network/store.posix.ts")
  const lock = posix.slice(posix.indexOf("lock(path, createLock = true)"))
  expect(lock.indexOf('controls.cut?.("lock-acquired")')).toBeGreaterThan(lock.indexOf("native.flock(fd, 2 | 4)"))
})

test("C20's binder: one check, its completion and its own guard between; later guards ignored; any ambiguity is no sample", () => {
  for (const linux of [true, false])
    expect(timingSample(active(linux))).toEqual({ type: "sample", spanMs: 5, holdMs: 3, check: 1, checked: linux ? 5 : 4, guard: linux ? 3 : 2 })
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

test("C20's record: the official row's verdict, over completed starts only; a schedule that did not complete never passes", () => {
  const sample = (spanMs: number): TimingSample => ({ type: "sample", spanMs, holdMs: 1, check: 1, checked: 3, guard: 2 })
  const done = (start: number, spanMs = 5) => ({ start, completed: true, sample: sample(spanMs) })
  const six = [1, 2, 3, 4, 5, 6].map((start) => done(start))
  expect(c20Record(six, undefined)).toMatchObject({ attempted: 6, completed: 6, rowDispositionMeaning: ROW_DISPOSITION_MEANING,
    verdict: { result: "passed", rowDisposition: "passed" } })
  expect(c20Record(six, undefined).verdict).not.toHaveProperty("official")
  // Six good samples, but the sixth start's links read failed after its sample: the record is failed, like the row.
  const broken = [...six.slice(0, 5), { start: 6, completed: false, sample: sample(5), failure: "links line read failed" }]
  expect(c20Record(broken, "links line read failed")).toMatchObject({ attempted: 6, completed: 5,
    verdict: { result: "failed", rowDisposition: "failed", reason: "the schedule did not complete: links line read failed" } })
  // An incomplete start is never a sample even when the run ended: four completed starts are too few.
  expect(c20Record([...six.slice(0, 4), { start: 5, completed: false, sample: sample(5) }], undefined).verdict)
    .toMatchObject({ result: "inconclusive", rowDisposition: "invalidated" })
  expect(c20Record(six.map((start, index) => (index === 2 ? done(3, 251) : start)), undefined).verdict)
    .toMatchObject({ result: "failed", rowDisposition: "failed" })
  // A completed start with no sample recorded is an unbound window: no verdict.
  expect(c20Record([...six.slice(0, 5), { start: 6, completed: true }], undefined).verdict.result).toBe("inconclusive")
})

test("C20's record validity before it is written: each malformed start beside the valid record it differs from", () => {
  // A real-shaped window per start, its sample recomputed from its own cuts, each start its own incarnation.
  const windowCuts = (spanMs: number) => stream(["n.store.binding-check", 100], ["n.store.guard-acquired", 101],
    ["n.store.binding-checked", 100 + spanMs], ["n.store.lock-acquired", 101 + spanMs], ["n.lease.acquired", 102 + spanMs])
  const started = (start: number, spanMs = 5, pid = 4_000 + start, born = `birth-${start}`): TimingStart => {
    const cuts = windowCuts(spanMs)
    return { start, completed: true, pid, birth: { pid, born }, readyMs: 900, cuts, sample: timingSample(cuts) }
  }
  const of = (starts: TimingStart[]) => ({ attempted: starts.length, completed: starts.filter((start) => start.completed).length, starts })
  const six = [1, 2, 3, 4, 5, 6].map((start) => started(start))
  expect(c20RecordProblems(of(six))).toEqual([])
  // Valid but different: a reused PID with a different birth, and an incomplete last start with nothing recorded.
  expect(c20RecordProblems(of([...six.slice(0, 5), started(6, 5, 4_001, "birth-6")]))).toEqual([])
  expect(c20RecordProblems(of([...six.slice(0, 5), { start: 6, completed: false, failure: "spawn failed" }]))).toEqual([])
  // A repeated ordinal, a non-integer one, a string `completed`.
  expect(c20RecordProblems(of([...six.slice(0, 5), { ...started(6), start: 5 }]))).toEqual(["start 6: ordinal 5 is not 6"])
  expect(c20RecordProblems(of([...six.slice(0, 5), { ...started(6), start: 6.5 }]))).toEqual(["start 6: ordinal 6.5 is not 6"])
  const typed = { ...started(6), completed: "False" } as unknown as TimingStart
  expect(c20RecordProblems({ attempted: 6, completed: 5, starts: [...six.slice(0, 5), typed] }))
    .toEqual(['start 6: completed "False" is not a Boolean'])
  // A negative span or hold, a hold beyond its span, and a sample that does not recompute from its own cuts.
  const negative = { ...started(6), cuts: undefined, sample: { type: "sample" as const, spanMs: -3, holdMs: 0, check: 1, checked: 3, guard: 2 } }
  expect(c20RecordProblems(of([...six.slice(0, 5), negative]))).toEqual(["start 6: spanMs -3 is not a non-negative integer",
    "start 6: hold 0 ms exceeds span -3 ms", "start 6: completed without its cuts"])
  const tampered = { ...started(6), sample: { type: "sample" as const, spanMs: 4, holdMs: 3, check: 1, checked: 3, guard: 2 } }
  expect(c20RecordProblems(of([...six.slice(0, 5), tampered]))).toEqual(["start 6: its sample does not recompute from its own cuts"])
  // Kept cuts with a sequence hole, or a tick that goes back (sample kept as recomputed, so only the stream is wrong).
  const holed = started(6)
  const gap = { ...holed, cuts: holed.cuts!.map((item, index) => (index >= 2 ? { ...item, sequence: item.sequence + 1 } : item)) }
  expect(c20RecordProblems(of([...six.slice(0, 5), { ...gap, sample: timingSample(gap.cuts) }])))
    .toEqual(["start 6: its cuts break at position 3 (sequence or tick)"])
  const back = { ...holed, cuts: holed.cuts!.map((item, index) => (index === 3 ? { ...item, mono: 50 } : item)) }
  expect(c20RecordProblems(of([...six.slice(0, 5), { ...back, sample: timingSample(back.cuts) }])))
    .toEqual(["start 6: its cuts break at position 4 (sequence or tick)"])
  // The same witnessed incarnation twice (the reviewer's repeated synthetic PID and birth).
  expect(c20RecordProblems(of([...six.slice(0, 5), started(6, 5, 4_001, "birth-1")]))).toEqual(["start 6: repeats start 1's incarnation"])
  // A completed start without its PID, and counts that disagree with the starts.
  expect(c20RecordProblems(of([...six.slice(0, 5), { ...started(6), pid: undefined }]))).toEqual(["start 6: completed without a PID"])
  expect(c20RecordProblems({ attempted: 7, completed: 6, starts: six })).toEqual(["attempted 7, but 6 starts"])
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
  const ended = { code: 75, stderr: `noise\n${line("an enrollment helper")}\n` }
  expect(helperExitProblems(ended, expected)).toEqual([])
  expect(helperExitProblems({ ...ended, code: 1 }, expected)).toEqual(["exit 1, not the lease deadline's 75"])
  // The ordinary unverified failure (row 141) has no tag: never this exit.
  expect(helperExitProblems({ code: 1, stderr: text.unverified(roots.home, "a fault", true) }, expected)[1])
    .toContain("no single busy line")
  expect(helperExitProblems({ ...ended, stderr: line("another start") }, expected))
    .toEqual(["the holder is start, not a helper", "the line's kind differs from the lease record"])
  expect(helperExitProblems({ ...ended, stderr: line("an enrollment helper", 7) }, expected))
    .toEqual(["the holder is not the owned holder child", "the line's pid differs from the lease record"])
  expect(helperExitProblems(ended, { ...expected, diagnostic: { ...diagnostic, birth: "other" } }))
    .toEqual(["the line's birth differs from the lease record"])
})

/** Busy setup attempts from `first` to `last` ms, every `step`, then the run's return at `returned`. */
const busyAttempts = (first: number, last: number, step = 190) => {
  const checks: [string, number][] = []
  for (let at = first; at < last; at += step) checks.push(["n.store.binding-check", at])
  checks.push(["n.store.binding-check", last])
  return stream(...checks)
}

test("guard busy (b)'s wait in the child's clock: 2 s setup and a 15 s window pass; a shortened window or setup fails", () => {
  // The source's shape: attempts over the 2 s setup, the 15 s window from the first contention after the last attempt.
  const valid = busyWait(busyAttempts(100, 2_050), 100 + 2_000 + 15_000 + 40)
  expect(valid).toMatchObject({ type: "measured", totalMs: 17_040, afterLastCheckMs: 15_090, problems: [] })
  // The review's confusables: 2 s + 13 s + 0.25 s, and 1 s + 15 s + 0.25 s (each also "launch-to-exit over 15 s").
  const shortWindow = busyWait(busyAttempts(100, 2_050), 100 + 2_000 + 13_000 + 250)
  expect(shortWindow.type === "measured" && shortWindow.problems.length).toBe(2)
  const shortSetup = busyWait(busyAttempts(100, 1_050), 100 + 1_000 + 15_000 + 250)
  expect(shortSetup.type === "measured" && shortSetup.problems).toEqual(["first binding check to the return 16250 ms, under the 2000 ms setup wait and 15000 ms window"])
  // The exact edges, integer milliseconds less one: 16,999 and 14,999 pass, 16,998 and 14,998 do not.
  const edge = (last: number, returned: number) => busyWait(stream(["n.store.binding-check", 0], ["n.store.binding-check", last]), returned)
  expect(edge(2_000, 16_999)).toMatchObject({ totalMs: 16_999, afterLastCheckMs: 14_999, problems: [] })
  expect(edge(2_000, 16_998)).toMatchObject({ totalMs: 16_998, afterLastCheckMs: 14_998, problems: [expect.any(String), expect.any(String)] })
  expect(busyWait(stream(["k.open.before-cut", 1]), 20_000)).toMatchObject({ type: "inconclusive" })
})

test("guard busy streams: (b) took no lock and completed no check; (a) took exactly the fenced lease after its attempts", () => {
  const held = busyAttempts(100, 2_050)
  expect(busyHeldProblems(held)).toEqual([])
  expect(busyHeldProblems([...held, cut("n.store.lock-acquired", held.length + 1, 2_100)]))
    .toEqual(["1 lock(s) taken while the helper held the lease and the guard"])
  expect(busyHeldProblems([...held, cut("n.store.binding-checked", held.length + 1, 2_100)]))
    .toEqual(["1 binding check(s) completed while the guard was held"])
  expect(busyHeldProblems(stream(["k.open.before-cut", 1]))).toEqual(["no binding check was begun"])
  const fenced = [...held, cut("n.store.lock-acquired", held.length + 1, 2_100)]
  expect(busyFreeLockProblems(fenced)).toEqual([])
  expect(busyFreeLockProblems(held)).toEqual(["0 lock(s) after the last setup attempt; the fenced free lease is exactly one"])
  const early = stream(["n.store.binding-check", 1], ["n.store.lock-acquired", 2], ["n.store.binding-check", 3], ["n.store.lock-acquired", 4])
  expect(busyFreeLockProblems(early)).toEqual(["1 lock(s) during the busy setup attempts"])
})

const watched = (maxBracketMs: number, notAbsent: { atMs: number; endMs: number; result: "present" | "unreadable" }[] = []) =>
  ({ maxBracketMs, notAbsentCount: notAbsent.length, presentCount: notAbsent.filter((item) => item.result === "present").length, notAbsent })

test("a watched not-observed-present negative: any present or unreadable observation fails; a bracket above the resolution is lost", () => {
  expect(neverPresent(watched(30), REGISTRATION_WATCH.resolutionMs)).toEqual({ problems: [], lost: undefined })
  expect(neverPresent(watched(30, [{ atMs: 900, endMs: 901, result: "present" }]), 500).problems).toHaveLength(1)
  expect(neverPresent(watched(30, [{ atMs: 900, endMs: 901, result: "unreadable" }]), 500).problems).toHaveLength(1)
  expect(neverPresent(watched(501), 500)).toMatchObject({ problems: [], lost: expect.stringContaining("501 ms") })
  expect(neverPresent(watched(500), 500).lost).toBeUndefined()
})

test("the watch's control: a present reading inside its own interval catches it; unreadable only, outside, failed or lost do not", () => {
  const made = { type: "made and removed" as const, madeMs: 3_000, removedMs: 3_210 }
  const present = (atMs: number, endMs = atMs + 1) => ({ atMs, endMs, result: "present" as const })
  const unreadable = (atMs: number) => ({ atMs, endMs: atMs + 1, result: "unreadable" as const })
  // Caught: present readings inside the interval, unreadables beside them recorded but not counted.
  expect(controlCaught(watched(40, [present(3_020), present(3_050), unreadable(3_080)]), made, 500)).toEqual([])
  // A read that began before the create and completed after it may have seen it: a catch.
  expect(controlCaught(watched(40, [present(2_990, 3_005)]), made, 500)).toEqual([])
  // The reviewer's case: a control whose only not-absent readings are unreadable saw nothing.
  expect(controlCaught(watched(40, [unreadable(3_020), unreadable(3_050)]), made, 500))
    .toEqual(["no read saw the control present between 3000 and 3210 ms (0 present, 2 unreadable)"])
  // Present, but completed before the create began or begun after the removal ended: not this control's.
  expect(controlCaught(watched(40, [present(2_900, 2_999)]), made, 500)).toEqual([
    "no read saw the control present between 3000 and 3210 ms (1 present, 0 unreadable)",
    "1 present reading(s) outside the control's own interval",
  ])
  expect(controlCaught(watched(40, [present(3_020), present(3_211)]), made, 500))
    .toEqual(["1 present reading(s) outside the control's own interval"])
  // A transient that failed is no control; a caught one under a lost bracket does not calibrate the negative.
  expect(controlCaught(watched(40, [present(3_020)]), { type: "failed", reason: "EEXIST" }, 500))
    .toEqual(["the control transient was not made and removed: EEXIST"])
  expect(controlCaught(watched(551, [present(3_020)]), made, 500)).toEqual([expect.stringContaining("was 551 ms")])
})

test("N1's store-busy cause is the product's own: the busy setup wait, no detail, before the lease", async () => {
  expect(storeBusyCause).toBe(text.off["store-busy"])
  const bootstrap = await source("core/src/acf/interlink/network/bootstrap.ts")
  expect(bootstrap).toContain('fixed: unavailable("store-busy", undefined, controls.clock),')
  expect(bootstrap.indexOf('unavailable("store-busy"')).toBeLessThan(bootstrap.indexOf("export function lease("))
  expect(text.off["store-busy"]).toContain("two-second setup wait")
})
