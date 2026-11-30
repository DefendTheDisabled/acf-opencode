// CP-ocp-115 §9.1: the bounded presence watch on a real temporary folder: a transient create-and-remove is caught, a
// path never made is absent throughout, a dangling link and an unreadable reading are not absent, and a stalled read is
// a lost observation.
import { expect, test } from "bun:test"
import { mkdtemp, rm, rmdir, symlink, unlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { controlCaught, neverPresent, REGISTRATION_WATCH } from "./nh-operands"
import { presenceOf, watchPresence } from "./presence"

const windows = process.platform === "win32"

async function using(use: (folder: string) => Promise<void>) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "cp115-presence-"))
  try {
    await use(folder)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

test("a transient file, made and removed in about 200 ms during the watch, is caught; the same watch with none is absent throughout", async () => {
  await using(async (folder) => {
    const file = path.join(folder, "service-local.json")
    const caught = watchPresence(file, REGISTRATION_WATCH.intervalMs)
    await Bun.sleep(150)
    const madeMs = Math.floor(performance.now() - caught.began)
    await writeFile(file, "{}", { flag: "wx" })
    await Bun.sleep(200)
    await unlink(file)
    const removedMs = Math.ceil(performance.now() - caught.began)
    await Bun.sleep(150)
    const seen = await caught.stop()
    expect(seen.notAbsentCount).toBeGreaterThan(0)
    expect(seen.presentCount).toBe(seen.notAbsentCount)
    expect(seen.notAbsent.every((item) => item.result === "present")).toBe(true)
    expect(neverPresent(seen, REGISTRATION_WATCH.resolutionMs).problems).toHaveLength(1)
    // The same readings as a control: caught inside its own interval; against an interval before it, not caught.
    expect(controlCaught(seen, { type: "made and removed", madeMs, removedMs }, REGISTRATION_WATCH.resolutionMs)).toEqual([])
    expect(controlCaught(seen, { type: "made and removed", madeMs: 0, removedMs: Math.max(0, madeMs - 100) },
      REGISTRATION_WATCH.resolutionMs)[0]).toContain("no read saw the control present")
    const quiet = watchPresence(file, REGISTRATION_WATCH.intervalMs)
    await Bun.sleep(500)
    const none = await quiet.stop()
    expect(none.observations).toBeGreaterThan(5)
    expect(neverPresent(none, REGISTRATION_WATCH.resolutionMs)).toEqual({ problems: [], lost: undefined })
  })
})

test("never absent: a dangling link at the path, or a reading that fails other than not-found; a stalled read is lost", async () => {
  await using(async (folder) => {
    const file = path.join(folder, "service-local.json")
    // A link whose target does not exist: `lstat` sees the link itself, so it is present, not absent.
    await symlink(path.join(folder, "missing"), file, windows ? "junction" : "file")
    expect(await presenceOf(file)).toBe("present")
    await (windows ? rmdir(file) : unlink(file))
    expect(await presenceOf(file)).toBe("absent")
    // A reading that fails for any reason but not-found, or throws, is unreadable: never absent.
    const failing = watchPresence(file, 10, async () => {
      throw Object.assign(new Error("denied"), { code: "EACCES" })
    })
    await Bun.sleep(50)
    const unreadable = await failing.stop()
    expect(unreadable.notAbsent[0]?.result).toBe("unreadable")
    expect(neverPresent(unreadable, REGISTRATION_WATCH.resolutionMs).problems).toHaveLength(1)
    // A read that stalls past the resolution: the watch reports the gap, and the negative is lost, not proved.
    let calls = 0
    const stalled = watchPresence(file, 10, async () => {
      if (++calls === 2) await Bun.sleep(REGISTRATION_WATCH.resolutionMs + 100)
      return "absent"
    })
    await Bun.sleep(REGISTRATION_WATCH.resolutionMs + 200)
    const lost = neverPresent(await stalled.stop(), REGISTRATION_WATCH.resolutionMs)
    expect(lost.problems).toEqual([])
    expect(lost.lost).toContain("above the 500 ms resolution")
  })
})

test("a delayed final read: the poll-start interval stays small, but the bracket to its completion is lost", async () => {
  // The reviewer's case: the last read begins at once after stop is asked and completes 550 ms later. Its observation
  // instant may be anywhere in that read, so the gap between observations is bounded only by the bracket.
  // Reads one and two are prompt; read three waits on a gate while `stop` is asked, so the loop ends after it; read four,
  // the final one, takes 550 ms.
  let calls = 0
  let entered!: () => void
  const third = new Promise<void>((resolve) => (entered = resolve))
  let open!: () => void
  const gate = new Promise<void>((resolve) => (open = resolve))
  const delayed = watchPresence("unused", 25, async () => {
    const call = ++calls
    if (call === 3) {
      entered()
      await gate
    }
    if (call >= 4) await Bun.sleep(550)
    return "absent"
  })
  await third
  const stopped = delayed.stop()
  open()
  const watch = await stopped
  expect(calls).toBe(4)
  expect(watch.maxStartIntervalMs).toBeLessThan(200)
  expect(watch.maxBracketMs).toBeGreaterThanOrEqual(550)
  expect(neverPresent(watch, REGISTRATION_WATCH.resolutionMs).lost).toContain("above the 500 ms resolution")
  // The same watch with every read prompt: bracket within the resolution, the negative holds at it.
  const prompt = watchPresence("unused", 25, async () => "absent")
  await Bun.sleep(200)
  const fine = await prompt.stop()
  expect(fine.maxBracketMs).toBeLessThan(REGISTRATION_WATCH.resolutionMs)
  expect(neverPresent(fine, REGISTRATION_WATCH.resolutionMs)).toEqual({ problems: [], lost: undefined })
})

test("a control watch whose only readings were unreadable during the transient did not catch it", async () => {
  await using(async (folder) => {
    const file = path.join(folder, "control.tmp")
    // Every read during the transient fails other than not-found: nothing was seen, so it is no catch.
    let blind = false
    // Judged at the read's completion, so a read in flight across the switch can never report the file present.
    const watch = watchPresence(file, 10, async (name) => {
      const result = await presenceOf(name)
      return blind ? "unreadable" : result
    })
    await Bun.sleep(60)
    const madeMs = Math.floor(performance.now() - watch.began)
    blind = true
    await writeFile(file, "{}", { flag: "wx" })
    await Bun.sleep(120)
    await unlink(file)
    blind = false
    const removedMs = Math.ceil(performance.now() - watch.began)
    await Bun.sleep(60)
    const seen = await watch.stop()
    expect(seen.unreadableCount).toBeGreaterThan(0)
    expect(seen.presentCount).toBe(0)
    expect(controlCaught(seen, { type: "made and removed", madeMs, removedMs }, REGISTRATION_WATCH.resolutionMs)[0])
      .toContain("no read saw the control present")
  })
})
