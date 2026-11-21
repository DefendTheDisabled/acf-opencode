// CP-int-008: viewer-only window identity/focus. No server, ledger, close or process-termination action.
import type { Pointer } from "bun:ffi"
export type WatchWindow = { windowName: string; windowHandle: number; terminalPid: number; terminalStartedAtMs: number }
type Stamp = { pid: number; processStartedAtMs: number }
export type FocusMark = { dependencyId: string; state: string; window?: WatchWindow; runner?: Stamp | null; child?: Stamp | null }
export type WindowProbe = { valid: boolean; terminalPid: number; terminalStartedAtMs?: number; windowClass: string;
  named: boolean; minimized: boolean; foreground: number }
export type WindowEffects = { probe: (window: WatchWindow) => WindowProbe; birth: (pid: number) => number | undefined;
  raise: (name: string) => Promise<number>; now: () => number; sleep: (ms: number) => Promise<void> }
type DeathProbe = (pid: number, start: number) => Promise<"dead" | "alive-match" | "alive-mismatch" | "unknown">
type FocusOptions = { platform?: string; effects?: WindowEffects; processProbe?: DeathProbe; terminal?: string }
export const watchWindowName = (dependency: string) => `interlink-${dependency}`
export function flashWindowInfo(handle: number) { const info = Buffer.alloc(32); info.writeUInt32LE(32); info.writeBigUInt64LE(BigInt(handle), 8); info.writeUInt32LE(14, 16); info.writeUInt32LE(0xffffffff, 20); return info }
const testing = () => process.env.OPENCODE_INTERLINK_TEST_MODE === "1" || process.env.OPENCODE_INTERLINK_V2_TEST_MODE === "1"
export function validateWatchWindow(value: unknown, dependency: string): asserts value is WatchWindow {
  const item = value as WatchWindow | undefined
  if (!item || item.windowName !== watchWindowName(dependency) || !/^dep_[a-f0-9-]+$/.test(dependency) ||
    ![item.windowHandle, item.terminalPid, item.terminalStartedAtMs].every((v) => Number.isSafeInteger(v) && v > 0) ||
    Object.keys(item).sort().join() !== "terminalPid,terminalStartedAtMs,windowHandle,windowName") throw new Error("invalid watch window identity")
}
export async function windows(terminal = Bun.which("wt.exe") ?? `${process.env.LOCALAPPDATA}\\Microsoft\\WindowsApps\\wt.exe`) {
  const { dlopen, ptr } = await import("bun:ffi")
  const user = dlopen("user32.dll", {
    IsWindow: { args: ["ptr"], returns: "bool" }, IsIconic: { args: ["ptr"], returns: "bool" },
    GetForegroundWindow: { args: [], returns: "ptr" }, GetAncestor: { args: ["ptr", "u32"], returns: "ptr" },
    GetWindowThreadProcessId: { args: ["ptr", "ptr"], returns: "u32" }, GetClassNameW: { args: ["ptr", "ptr", "i32"], returns: "i32" },
    SetPropW: { args: ["ptr", "ptr", "ptr"], returns: "bool" }, GetPropW: { args: ["ptr", "ptr"], returns: "ptr" },
    FlashWindowEx: { args: ["ptr"], returns: "bool" },
  })
  const kernel = dlopen("kernel32.dll", {
    GlobalAddAtomW: { args: ["ptr"], returns: "u16" }, GlobalFindAtomW: { args: ["ptr"], returns: "u16" },
    GetConsoleWindow: { args: [], returns: "ptr" }, OpenProcess: { args: ["u32", "bool", "u32"], returns: "ptr" },
    GetProcessTimes: { args: ["ptr", "ptr", "ptr", "ptr", "ptr"], returns: "bool" }, CloseHandle: { args: ["ptr"], returns: "bool" },
  })
  const u = user.symbols, k = kernel.symbols
  const birth = (pid: number): number | undefined => {
    const handle = k.OpenProcess(0x1000, false, pid)
    if (!handle) return undefined
    const times = [Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8)]
    try { return k.GetProcessTimes(handle, ptr(times[0]!), ptr(times[1]!), ptr(times[2]!), ptr(times[3]!))
      ? Number(times[0]!.readBigUInt64LE() / 10_000n - 11_644_473_600_000n) : undefined } finally { k.CloseHandle(handle) }
  }
  const wide = (value: string) => Buffer.from(`${value}\0`, "utf16le")
  const probe = (window: WatchWindow): WindowProbe => {
    const pid = Buffer.alloc(4), name = Buffer.alloc(512), key = wide(window.windowName)
    const handle = window.windowHandle as Pointer // HWND is an opaque numeric token, not memory read by JavaScript.
    u.GetWindowThreadProcessId(handle, ptr(pid)); u.GetClassNameW(handle, ptr(name), 256)
    return { valid: u.IsWindow(handle), terminalPid: pid.readUInt32LE(), terminalStartedAtMs: birth(pid.readUInt32LE()),
      windowClass: name.toString("utf16le").split("\0")[0]!, named: Number(u.GetPropW(handle, ptr(key))) === 1,
      minimized: u.IsIconic(handle), foreground: Number(u.GetForegroundWindow()) }
  }
  return { probe, birth, own: () => Number(u.GetAncestor(k.GetConsoleWindow(), 3)),
    console: () => Number(k.GetConsoleWindow()), owner: (handle: number) => Number(u.GetAncestor(handle as Pointer, 3)),
    flash: (window: WatchWindow) => { const info = flashWindowInfo(window.windowHandle), previousActive = u.FlashWindowEx(ptr(info));
      return { cbSize: info.readUInt32LE(0), flags: info.readUInt32LE(16), count: info.readUInt32LE(20), timeout: info.readUInt32LE(24), previousActive } },
    tag: (window: WatchWindow) => { const key = wide(window.windowName); return u.SetPropW(window.windowHandle as Pointer, ptr(key), 1 as Pointer) },
    nameTag: (window: WatchWindow, bind = false) => {
      const handle = window.windowHandle as Pointer, slot = wide("InterlinkDailyWindowName"), name = wide(window.windowName)
      const current = Number(u.GetPropW(handle, ptr(slot))), atom = k.GlobalFindAtomW(ptr(name))
      if (current) return !!atom && current === atom && Number(u.GetPropW(handle, ptr(name))) === 1
      if (!bind) return false
      const added = k.GlobalAddAtomW(ptr(name))
      return !!added && u.SetPropW(handle, ptr(slot), added as Pointer) && u.SetPropW(handle, ptr(name), 1 as Pointer)
    },
    close: () => { user.close(); kernel.close() }, now: () => performance.now(), sleep: (ms: number) => Bun.sleep(ms),
    raise: async (name: string) => {
      const child = Bun.spawn(["cmd.exe", "/d", "/c", terminal, "-w", name, "focus-tab", "-t", "0"],
        { windowsHide: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" })
      child.unref()
      let timer: ReturnType<typeof setTimeout> | undefined
      try { return await Promise.race([child.exited, new Promise<number>((done) => { timer = setTimeout(() => done(-1), 2_000) })]) }
      finally { clearTimeout(timer) } // Never terminate a terminal process, including on an unknown launcher outcome.
    } }
}
export async function captureWatchWindow(dependency: string): Promise<WatchWindow | undefined> {
  if (process.platform !== "win32" || testing()) return undefined
  const api = await windows()
  try {
    const seed = { windowName: watchWindowName(dependency), windowHandle: api.own(), terminalPid: 1, terminalStartedAtMs: 1 }
    const seen = api.probe(seed)
    if (!seen.valid || seen.windowClass !== "CASCADIA_HOSTING_WINDOW_CLASS" || !seen.terminalStartedAtMs) return undefined
    const window = { ...seed, terminalPid: seen.terminalPid, terminalStartedAtMs: seen.terminalStartedAtMs }
    validateWatchWindow(window, dependency)
    return api.tag(window) ? window : undefined
  } finally { api.close() }
}
export async function focusWatchWindow(mark?: FocusMark, options: FocusOptions = {}) {
  const platform = options.platform ?? process.platform
  const base = { dependencyId: mark?.dependencyId ?? null, dependencyState: mark?.state ?? null, window: mark?.window ?? null }
  const receipt = (state: "focused" | "not-open" | "stale-record" | "not-raised" | "unsupported", evidence: unknown) => ({ state, ...base, evidence })
  if (platform !== "win32") return receipt("unsupported", `unsupported: ${platform}`)
  if (!mark || mark.state === "released") return receipt("not-open", "no nonreleased managed watch for this exact target/session")
  if (!mark.window || !mark.runner || !mark.child) return receipt("stale-record", { cause: mark.state === "pending" ? "starting" : "no-focusable-window", calls: 0 })
  try { validateWatchWindow(mark.window, mark.dependencyId) } catch { return receipt("stale-record", "malformed window identity") }
  if (options.effects && !testing()) throw new Error("window effects are test-only")
  if (!options.effects && testing()) throw new Error("TEST SAFETY: injected window effects required")
  let api: Awaited<ReturnType<typeof windows>> | undefined
  try {
    const effects = options.effects ?? (api = await windows(options.terminal)), window = mark.window
    const matches = (seen: WindowProbe) => seen.valid && seen.windowClass === "CASCADIA_HOSTING_WINDOW_CLASS" && seen.named &&
      seen.terminalPid === window.terminalPid && seen.terminalStartedAtMs === window.terminalStartedAtMs &&
      effects.birth(mark.runner!.pid) === mark.runner!.processStartedAtMs && effects.birth(mark.child!.pid) === mark.child!.processStartedAtMs
    const before = effects.probe(window)
    if (!matches(before)) return receipt("stale-record", { before, calls: 0 })
    let after = before, calls = 0, exitCode = 0
    const trace = () => ({ before, after, calls, exitCode: exitCode < 0 ? null : exitCode,
      launcher: exitCode < 0 ? "timeout-outcome-unknown" : "exited", replacementPossible: calls > 0 && !after.valid })
    for (let attempt = 0; attempt < (before.minimized ? 2 : 1); attempt++) {
      after = effects.probe(window) // Recheck immediately before EACH named-window dispatch.
      if (!matches(after)) return receipt("stale-record", trace())
      exitCode = await effects.raise(window.windowName); calls++
      if (exitCode !== 0) return receipt("not-raised", trace())
      const deadline = effects.now() + (before.minimized && attempt === 0 ? 500 : 1_000)
      do {
        await effects.sleep(25); after = effects.probe(window)
        if (!matches(after)) return receipt("stale-record", trace())
        if (before.minimized && attempt === 0 ? !after.minimized : after.foreground === window.windowHandle) break
      } while (effects.now() < deadline)
      if (after.minimized) break
    }
    return receipt(!after.minimized && after.foreground === window.windowHandle ? "focused" : "not-raised", trace())
  } catch (error) { return receipt("not-raised", { diagnostic: error instanceof Error ? error.message : "window observation unavailable" }) }
  finally { api?.close() }
}
export async function focusRecordedWatches(marks: FocusMark[], probe: DeathProbe, options: FocusOptions = {}) {
  if ((options.effects || options.processProbe) && !testing()) throw new Error("focus proof/effects are test-only")
  const closedDependencies: string[] = [], prove = options.processProbe ?? probe
  for (const mark of [...marks].filter((item) => item.state !== "released").reverse()) {
    const result = await focusWatchWindow(mark, options)
    const attempted = typeof result.evidence === "object" && result.evidence !== null && "calls" in result.evidence && Number(result.evidence.calls) > 0
    if (result.state !== "stale-record" || attempted || !mark.runner || !mark.child) return { ...result, closedDependencies }
    const gone = async () => ["dead", "alive-mismatch"].includes(await prove(mark.runner!.pid, mark.runner!.processStartedAtMs)) &&
      ["dead", "alive-mismatch"].includes(await prove(mark.child!.pid, mark.child!.processStartedAtMs))
    if (!await gone() || !await gone()) return { ...result, closedDependencies } // Unknown is never absence; both identities, twice.
    closedDependencies.push(mark.dependencyId)
  }
  const result = await focusWatchWindow(undefined, options)
  return { ...result, closedDependencies, ...(closedDependencies.length ? { evidence: { cause: "recorded-clients-closed", proof: "both-identities-dead-or-reused-twice" } } : {}) }
}
