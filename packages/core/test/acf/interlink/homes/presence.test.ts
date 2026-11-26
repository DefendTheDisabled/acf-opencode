// CP-ocp-115 §9.1: the bounded presence watch on a real temporary folder: a transient create-and-remove is caught, a
// path never made is absent throughout, a dangling link and an unreadable reading are not absent, and a stalled read is
// a lost observation.
import { expect, test } from "bun:test"
import { mkdtemp, rm, rmdir, symlink, unlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { neverPresent, REGISTRATION_WATCH } from "./nh-operands"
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
    await writeFile(file, "{}", { flag: "wx" })
    await Bun.sleep(200)
    await unlink(file)
    await Bun.sleep(150)
    const seen = await caught.stop()
    expect(seen.notAbsentCount).toBeGreaterThan(0)
    expect(seen.notAbsent.every((item) => item.result === "present")).toBe(true)
    expect(neverPresent(seen, REGISTRATION_WATCH.resolutionMs).problems).toHaveLength(1)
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
