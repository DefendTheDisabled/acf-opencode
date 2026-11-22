import { afterAll, beforeAll, expect, test } from "bun:test"
import { type FocusMark, type WindowEffects, type WindowProbe, focusRecordedWatches, focusWatchWindow, validateWatchWindow, watchWindowName } from "./watch-window.ts"
const saved = process.env.OPENCODE_INTERLINK_TEST_MODE
beforeAll(() => { process.env.OPENCODE_INTERLINK_TEST_MODE = "1" })
afterAll(() => { if (saved === undefined) delete process.env.OPENCODE_INTERLINK_TEST_MODE; else process.env.OPENCODE_INTERLINK_TEST_MODE = saved })
function fixture(minimized = false) {
  const dependencyId = "dep_00000000-0000-4000-8000-000000000008"
  const mark: FocusMark = { dependencyId, state: "active", runner: { pid: 8, processStartedAtMs: 80 }, child: { pid: 9, processStartedAtMs: 90 },
    window: { windowName: watchWindowName(dependencyId), windowHandle: 88, terminalPid: 7, terminalStartedAtMs: 70 } }
  const seen: WindowProbe = { valid: true, terminalPid: 7, terminalStartedAtMs: 70, windowClass: "CASCADIA_HOSTING_WINDOW_CLASS", named: true, minimized, foreground: 11 }
  const births = new Map([[8, 80], [9, 90]])
  let clock = 0, calls = 0
  const control = { blocked: false, failed: 0, stuckMinimized: false, onProbe: undefined as (() => void) | undefined }
  const effects: WindowEffects = { probe: () => { control.onProbe?.(); return { ...seen } }, birth: (pid) => births.get(pid),
    raise: async (name) => { expect(name).toBe(mark.window!.windowName); calls++; if (seen.minimized) { if (!control.stuckMinimized) seen.minimized = false }
      else if (!control.blocked) seen.foreground = 88; return control.failed }, now: () => clock, sleep: async (ms) => { clock += ms } }
  return { mark, seen, births, effects, control, calls: () => calls, focus: () => focusWatchWindow(mark, { effects, platform: "win32" }) }
}
test("T008 platform adapter refuses Linux/macOS without invoking Windows effects", async () => {
  const f = fixture()
  for (const platform of ["linux", "darwin", "freebsd"]) {
    expect(await focusWatchWindow(f.mark, { platform, effects: f.effects })).toMatchObject({ state: "unsupported", evidence: `unsupported: ${platform}` })
  }
  expect(f.calls()).toBe(0)
})
test("T008 not-open is distinct from legacy/pending/stale identity, and never dispatches", async () => {
  const f = fixture(), options = { platform: "win32", effects: f.effects }
  expect((await focusWatchWindow(undefined, options)).state).toBe("not-open")
  expect((await focusWatchWindow({ ...f.mark, state: "released" }, options)).state).toBe("not-open")
  for (const missing of ["window", "runner", "child"] as const) {
    expect((await focusWatchWindow({ ...f.mark, [missing]: undefined }, options)).state).toBe("stale-record")
  }
  expect(f.calls()).toBe(0)
})
test("T008 focused requires foreground evidence; minimized uses restore then second dispatch", async () => {
  for (const minimized of [false, true]) {
    const f = fixture(minimized), result = await f.focus()
    expect(result.state).toBe("focused"); expect(f.calls()).toBe(minimized ? 2 : 1)
    expect(result.evidence).toMatchObject({ after: { foreground: 88, minimized: false }, calls: f.calls() })
  }
})
test("T008 stale HWND/class/name/PID/birth/client evidence cannot dispatch", async () => {
  for (const patch of [{ valid: false }, { windowClass: "ConsoleWindowClass" }, { named: false }, { terminalPid: 77 }, { terminalStartedAtMs: 71 }]) {
    const f = fixture(); Object.assign(f.seen, patch)
    expect((await f.focus()).state).toBe("stale-record"); expect(f.calls()).toBe(0)
  }
  for (const pid of [8, 9]) {
    const f = fixture(); f.births.set(pid, 999)
    expect((await f.focus()).state).toBe("stale-record"); expect(f.calls()).toBe(0)
  }
})
test("T008 identity is rechecked before the first and second dispatch, not just on lookup", async () => {
  const f = fixture(); let probes = 0
  f.control.onProbe = () => { if (++probes === 2) f.seen.named = false }
  expect((await f.focus()).state).toBe("stale-record"); expect(f.calls()).toBe(0)
  const g = fixture(true)
  g.control.onProbe = () => { if (g.calls() === 1) g.seen.valid = false }
  expect((await g.focus()).state).toBe("stale-record"); expect(g.calls()).toBe(1)
})
test("T008 restored-but-not-raised and launcher failure never report focused", async () => {
  for (const minimized of [false, true]) {
    const f = fixture(minimized); f.control.blocked = true
    expect((await f.focus()).state).toBe("not-raised"); expect(f.calls()).toBe(minimized ? 2 : 1)
  }
  const f = fixture(); f.control.failed = -1
  const timeout = await f.focus()
  expect(timeout.state).toBe("not-raised"); expect(timeout.evidence).toMatchObject({ exitCode: null, launcher: "timeout-outcome-unknown" }); expect(f.calls()).toBe(1)
  const g = fixture(true); g.control.stuckMinimized = true; g.seen.foreground = 88
  expect((await g.focus()).state).toBe("not-raised") // Windows may retain a minimized HWND as its foreground token.
})
test("T008 proven-closed records are skipped newest-first; unknown or one live process never permits watch fallback", async () => {
  const f = fixture(), closed = { ...f.mark, dependencyId: "dep_11111111-1111-4111-8111-111111111111", runner: { pid: 10, processStartedAtMs: 100 }, child: { pid: 11, processStartedAtMs: 110 }, window: undefined }
  const options = { platform: "win32", effects: f.effects } // Emulate the target platform; never invoke a Windows tool here.
  let reads = 0
  const dead = async () => { reads++; return "dead" as const }
  const live = await focusRecordedWatches([f.mark, closed], dead, options)
  expect(live.state).toBe("focused"); expect(live.dependencyId).toBe(f.mark.dependencyId); expect(live.closedDependencies).toEqual([closed.dependencyId]); expect(reads).toBe(4)
  const absent = await focusRecordedWatches([closed], dead, options)
  expect(absent.state).toBe("not-open"); expect(absent.closedDependencies).toEqual([closed.dependencyId])
  for (const state of ["unknown", "alive-match"] as const) {
    expect((await focusRecordedWatches([f.mark, closed], async (pid) => pid === 10 ? "dead" : state, options)).state).toBe("stale-record")
  }
  let count = 0
  expect((await focusRecordedWatches([closed], async () => ++count === 4 ? "unknown" : "dead", options)).state).toBe("stale-record")
  const refused = await focusRecordedWatches([closed], async () => { throw new Error("unsupported platform reached process proof") }, { ...options, platform: "linux" })
  expect(refused).toMatchObject({ state: "unsupported", closedDependencies: [] })
})
test("T008 name/shape validation rejects shell tokens, unexpected fields and numeric handles", async () => {
  const f = fixture(), window = f.mark.window!
  validateWatchWindow(window, f.mark.dependencyId)
  for (const patch of [{ windowName: "last" }, { windowName: `${window.windowName}&wt` }, { windowHandle: 0 }, { terminalPid: 0 }, { extra: "x" }]) {
    expect(() => validateWatchWindow({ ...window, ...patch }, f.mark.dependencyId)).toThrow()
  }
})
