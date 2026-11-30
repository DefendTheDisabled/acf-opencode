// CP-ocp-115: the L-75 lease holder's pure parts and its command's checks, on disposable folders; no managed home runs.
import { describe, expect, test } from "bun:test"
import { link, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  checkParent, excludedFolders, existingFolders, parentPurpose, parseOptions, physicalFolders, prepareParent, qualified, within,
} from "../../../../../cli/script/interlink-lease-holder"
import { acknowledgement, awaitSignal, doneKind, holderRun, limits, parseLimits, signal } from "./lease-holder"

async function scratch() {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "cp115-lease-holder-")))
  return { base, [Symbol.asyncDispose]: () => rm(base, { recursive: true, force: true }) }
}

/** Every name under `base`, with its kind and (for files) its bytes: the same before and after means no effect. */
async function snapshot(base: string) {
  const out: string[] = []
  for (const item of (await readdir(base, { withFileTypes: true, recursive: true })).sort((x, y) =>
    path.join(x.parentPath, x.name).localeCompare(path.join(y.parentPath, y.name)))) {
    const name = path.relative(base, path.join(item.parentPath, item.name))
    out.push(item.isFile() ? `${name}=${await readFile(path.join(base, name), "utf8")}` : `${name}/${item.isSymbolicLink() ? "link" : "dir"}`)
  }
  return out
}

test("hold and teardown limits: defaults, whole seconds within their maximum, nothing else", () => {
  expect(parseLimits([])).toEqual({ holdSeconds: limits.hold.default, teardownSeconds: limits.teardown.default })
  expect(parseLimits(["--hold-seconds=60", "--teardown-seconds=90"])).toEqual({ holdSeconds: 60, teardownSeconds: 90 })
  expect(parseLimits([`--hold-seconds=${limits.hold.max}`]).holdSeconds).toBe(limits.hold.max)
  expect(() => parseLimits([`--hold-seconds=${limits.hold.max + 1}`])).toThrow("at most")
  expect(() => parseLimits(["--hold-seconds=0"])).toThrow("Unknown holder option")
  expect(() => parseLimits(["--hold-seconds=1.5"])).toThrow("Unknown holder option")
  expect(() => parseLimits(["--release-now"])).toThrow("Unknown holder option")
})

test("a signal file appears once, complete, by rename; a second write of it refuses and leaves it", async () => {
  await using s = await scratch()
  await signal(s.base, "lease-held.json", { kind: "held", n: 1 })
  expect(JSON.parse(await readFile(path.join(s.base, "lease-held.json"), "utf8"))).toEqual({ kind: "held", n: 1 })
  await expect(signal(s.base, "lease-held.json", { kind: "again" })).rejects.toThrow("already exists")
  expect(JSON.parse(await readFile(path.join(s.base, "lease-held.json"), "utf8"))).toEqual({ kind: "held", n: 1 })
  expect(await readdir(s.base)).toEqual(["lease-held.json"])
})

test("a wait ends on the signal's entry, its monotonic deadline or an interrupt, whichever is first", async () => {
  await using s = await scratch()
  const soon = setTimeout(() => void writeFile(path.join(s.base, "release"), ""), 150)
  expect(await awaitSignal(s.base, "release", performance.now() + 5_000, () => false, 20)).toBe("signal")
  clearTimeout(soon)
  await mkdir(path.join(s.base, "done"))
  expect(await awaitSignal(s.base, "done", performance.now() + 5_000, () => false, 20)).toBe("signal")
  await writeFile(path.join(s.base, "released"), "")
  const from = performance.now()
  expect(await awaitSignal(s.base, "other", performance.now() + 200, () => false, 20)).toBe("timeout")
  expect(performance.now() - from).toBeGreaterThanOrEqual(190)
  expect(await awaitSignal(s.base, "other", performance.now() + 5_000, () => true, 20)).toBe("interrupted")
  // At acceptance: an entry seen once the deadline has passed is a timeout, and one seen with an interrupt observed
  // (before or during the read) is an interrupt; neither is a signal.
  await writeFile(path.join(s.base, "late"), "")
  expect(await awaitSignal(s.base, "late", performance.now() - 1, () => false, 20)).toBe("timeout")
  expect(await awaitSignal(s.base, "late", performance.now() + 5_000, () => true, 20)).toBe("interrupted")
  let reads = 0
  expect(await awaitSignal(s.base, "late", performance.now() + 5_000, () => reads++ > 0, 20)).toBe("interrupted")
  // A wall-clock deadline is not this wait's clock: a Date.now() value is far in its future, so the entry is a signal.
  expect(await awaitSignal(s.base, "late", Date.now(), () => false, 20)).toBe("signal")
})

describe("the caller's completion acknowledgement", () => {
  const run = "lease-holder-l75", id = "6f0b2c1e-0000-4000-8000-000000000001"
  const valid = { kind: doneKind, run, fixtureRun: id, joined: true, detachedStopped: true }
  test("exactly this run's acknowledgement is one", async () => {
    await using s = await scratch()
    const file = path.join(s.base, "done")
    await writeFile(file, JSON.stringify(valid))
    expect(await acknowledgement(file, run, id, 10)).toEqual({ ok: true })
  })
  test("confusables are not: missing, a folder, empty, partial, other run or fixture, unacknowledged, an extra field", async () => {
    await using s = await scratch()
    const file = path.join(s.base, "done")
    expect(await acknowledgement(file, run, id, 10)).toMatchObject({ ok: false, reason: "no acknowledgement" })
    await mkdir(file)
    expect(await acknowledgement(file, run, id, 10)).toMatchObject({ ok: false, reason: "the acknowledgement is not a plain file" })
    await rm(file, { recursive: true })
    for (const [content, reason] of [
      ["", "the acknowledgement does not parse"],
      [JSON.stringify(valid).slice(0, 20), "the acknowledgement does not parse"],
      [JSON.stringify({ ...valid, run: "lease-holder-other" }), "the acknowledgement is not this run's"],
      [JSON.stringify({ ...valid, fixtureRun: "another" }), "the acknowledgement is not this run's"],
      [JSON.stringify({ ...valid, kind: "done" }), "the acknowledgement is not this run's"],
      [JSON.stringify({ ...valid, extra: 1 }), "the acknowledgement is not this run's"],
      [JSON.stringify([valid]), "the acknowledgement is not this run's"],
      [JSON.stringify({ ...valid, joined: false }), "the caller did not acknowledge"],
      [JSON.stringify({ ...valid, detachedStopped: "yes" }), "the caller did not acknowledge"],
    ] as const) {
      await writeFile(file, content)
      const read = await acknowledgement(file, run, id, 10)
      expect(read.ok).toBe(false)
      expect(read.ok ? "" : read.reason).toStartWith(reason)
    }
  })
  test("a partial write completed before the reread counts", async () => {
    await using s = await scratch()
    const file = path.join(s.base, "done")
    await writeFile(file, JSON.stringify(valid).slice(0, 10))
    setTimeout(() => void writeFile(file, JSON.stringify(valid)), 30)
    expect(await acknowledgement(file, run, id, 200)).toEqual({ ok: true })
  })
})

test("the holder's run names: lease-holder-<lowercase name>, and nothing that only resembles it", () => {
  for (const name of ["lease-holder-l75", "lease-holder-l75-01", "lease-holder-0"]) expect(holderRun.test(name)).toBe(true)
  for (const name of ["lease-holder-", "lease-holder-L75", "lease-holder-a_b", "win-smoke-ordinary-01", "lease-holderx-a",
    `lease-holder-${"a".repeat(41)}`]) expect(holderRun.test(name)).toBe(false)
})

test("fully qualified local folders, and containment by Windows' spelling rules", () => {
  expect(qualified(String.raw`C:\fixture\parent`, "x")).toBe(String.raw`C:\fixture\parent`)
  for (const bad of ["relative", "C:\\fixture\\parent\\", String.raw`C:\fixture\..\parent`, String.raw`C:\fixture\.\p`,
    String.raw`\\server\share\p`, String.raw`\\?\C:\p`, "C:\\", String.raw`C:\p.`, String.raw`C:\p `, "C:/fixture/parent", String.raw`C:\a\\b`])
    expect(() => qualified(bad, "x")).toThrow("fully qualified")
  expect(within(String.raw`C:\Homes\Daily`, String.raw`c:\homes\daily\share`)).toBe(true)
  expect(within(String.raw`C:\Homes\Daily`, String.raw`C:\Homes\Daily`)).toBe(true)
  expect(within(String.raw`C:\Homes\Daily`, String.raw`C:\Homes\Daily-two`)).toBe(false)
  expect(within(String.raw`C:\Homes\Daily`, String.raw`C:\Homes`)).toBe(false)
  expect(within(String.raw`C:\Homes\Daily`, String.raw`C:\Homes\..foo`)).toBe(false)
})

test("the command's options: each once, a qualified parent, a holder run, a project, at least one exclude", () => {
  const parent = String.raw`C:\fixture\parent`
  const base = ["--run", "lease-holder-l75-01", "--port", "46600", "--project", "opencode-pr", "--exclude", String.raw`D:\homes\daily`]
  expect(parseOptions(["--parent", parent, ...base, "--hold-seconds=90"])).toMatchObject({ parent, run: "lease-holder-l75-01", port: 46600,
    project: "opencode-pr", productPin: "e33b0d97a91e0ef1f7b3fb0220749e9d9c15db78", limits: ["--hold-seconds=90"], exclude: [String.raw`D:\homes\daily`] })
  expect(() => parseOptions(["--parent", "relative", ...base])).toThrow("--parent")
  expect(() => parseOptions(["--parent", "C:\\fixture\\parent\\", ...base])).toThrow("--parent")
  expect(() => parseOptions(["--parent", String.raw`C:\fixture\..\parent`, ...base])).toThrow("--parent")
  expect(() => parseOptions(["--parent", parent, "--run", "lease-holder-l75-01", "--port", "46600", "--project", "p"])).toThrow("--exclude")
  expect(() => parseOptions(["--parent", parent, "--run", "lease-holder-l75-01", "--port", "46600", "--exclude", String.raw`D:\h`])).toThrow("--project")
  expect(() => parseOptions(["--parent", parent, ...base, "--exclude", "relative"])).toThrow("--exclude")
  expect(() => parseOptions(["--parent", parent, "--run", "L75", "--port", "46600", "--project", "p", "--exclude", String.raw`D:\h`])).toThrow("--run")
  expect(() => parseOptions(["--parent", parent, ...base.slice(0, 2), "--port", "65534", ...base.slice(4)])).toThrow("--port")
  expect(() => parseOptions(["--parent", parent, ...base, "--run", "lease-holder-x"])).toThrow("repeated")
  expect(() => parseOptions(["--parent", parent, ...base, "--product-pin", "e33b0d97a9"])).toThrow("full commit")
  expect(() => parseOptions(["--parent", parent, ...base, "--vault", "x"])).toThrow("Unknown")
})

test("the excluded folders: each named one, plus the caller's own home as its environment names it, the test home included", () => {
  const env = {
    XDG_CONFIG_HOME: String.raw`D:\daily\config`, XDG_DATA_HOME: String.raw`D:\daily\share`, XDG_STATE_HOME: String.raw`D:\daily\state`,
    XDG_CACHE_HOME: String.raw`D:\daily\cache`, OPENCODE_CONFIG_DIR: String.raw`D:\daily\config\opencode`, OPENCODE_TEST_HOME: String.raw`D:\testhome`,
    OPENCODE_DB: String.raw`D:\daily\share\opencode\opencode-v2.db`,
  }
  expect(excludedFolders(env, [String.raw`D:\homes\standing`])).toEqual([String.raw`D:\daily`, String.raw`D:\daily\config`,
    String.raw`D:\daily\share`, String.raw`D:\daily\state`, String.raw`D:\daily\cache`, String.raw`D:\daily\config\opencode`,
    String.raw`D:\testhome`, String.raw`D:\daily\share\opencode`, String.raw`D:\homes\standing`])
  expect(excludedFolders({ XDG_DATA_HOME: "relative" }, [])).toEqual([])
})

describe.skipIf(process.platform !== "win32")("the run's parent: every check before any effect", () => {
  const session = "ses_abc"
  const project = "opencode-pr"
  const run = "lease-holder-l75"
  const check = (parent: string, excluded: string[] = [], apartFrom: string[] = [], who = session) =>
    checkParent({ parent, run, session: who, project, excluded, apartFrom })

  test("a new parent beside the caller's own folders is made and marked for the caller; reused when marked so", async () => {
    await using s = await scratch()
    await mkdir(path.join(s.base, "homes", "daily"), { recursive: true })
    const parent = path.join(s.base, "fixtures")
    const checked = await check(parent, [path.join(s.base, "homes", "daily")])
    expect(checked).toMatchObject({ parent, exists: false, owner: { session, project } })
    const made = await prepareParent(checked, run)
    expect(made.envelope).toBe(path.join(parent, `${run}-launcher`))
    expect(JSON.parse(await readFile(path.join(parent, "owner.json"), "utf8"))).toMatchObject({ session, project, purpose: parentPurpose, credentials: true })
    expect(await readFile(path.join(made.envelope, "owner.json"), "utf8")).toBe(await readFile(path.join(parent, "owner.json"), "utf8"))
    // Marked for this caller: reused for another run; this run's names are now taken.
    expect(await checkParent({ parent, run: "lease-holder-l75-02", session, project, excluded: [], apartFrom: [] })).toMatchObject({ exists: true })
    await expect(check(parent)).rejects.toThrow("already exists")
  })

  test("refusals have no filesystem effect: an excluded child, a redirected ancestor, another owner and the rest", async () => {
    await using s = await scratch()
    const daily = path.join(s.base, "homes", "daily")
    await mkdir(daily, { recursive: true })
    await mkdir(path.join(s.base, "real"))
    await symlink(path.join(s.base, "real"), path.join(s.base, "redirect"), "junction")
    const others = path.join(s.base, "others")
    await mkdir(others)
    await writeFile(path.join(others, "owner.json"), JSON.stringify({ session: "ses_other", project, purpose: parentPurpose, credentials: true }))
    const unmarked = path.join(s.base, "unmarked")
    await mkdir(unmarked)
    await writeFile(path.join(unmarked, "owner.json"), JSON.stringify({ session, project, purpose: "something else", credentials: true }))
    const linked = path.join(s.base, "linked")
    await mkdir(linked)
    await writeFile(path.join(s.base, "marker-original.json"), JSON.stringify({ session, project, purpose: parentPurpose, credentials: true }))
    await link(path.join(s.base, "marker-original.json"), path.join(linked, "owner.json"))
    await mkdir(path.join(s.base, "repo", ".git"), { recursive: true })
    const build = path.join(s.base, "build")
    await mkdir(build)
    const before = await snapshot(s.base)
    for (const [parent, excluded, apartFrom, who, message] of [
      [path.join(daily, "fixtures"), [daily], [], session, "overlaps an excluded folder"],
      [path.join(s.base, "homes"), [daily], [], session, "overlaps an excluded folder"],
      [path.join(s.base, "redirect", "fixtures"), [], [], session, "Not a plain folder"],
      [others, [], [], session, "another session or project"],
      [unmarked, [], [], session, "purpose"],
      [linked, [], [], session, "one name"],
      [path.join(s.base, "missing", "fixtures"), [], [], session, "own parent folder must exist"],
      [path.join(s.base, "repo", "fixtures"), [], [], session, "outside Git"],
      [path.join(build, "fixtures"), [], [build], session, "overlaps the build"],
      [path.join(s.base, "fresh"), [], [], undefined, "calling session"],
    ] as const) {
      await expect(checkParent({ parent, run, session: who, project, excluded: [...excluded], apartFrom: [...apartFrom] })).rejects.toThrow(message)
    }
    expect(await snapshot(s.base)).toEqual(before)
  })

  test("an excluded home is protected at the folder it physically is, named directly or through a junction", async () => {
    await using s = await scratch()
    const home = path.join(s.base, "homes", "standing")
    await mkdir(home, { recursive: true })
    await symlink(home, path.join(s.base, "standing-alias"), "junction")
    const alias = path.join(s.base, "standing-alias")
    expect((await physicalFolders([alias])).sort()).toEqual([home, alias].sort())
    expect(await physicalFolders([path.join(s.base, "absent")])).toEqual([path.join(s.base, "absent")])
    const before = await snapshot(s.base)
    // The pair: the same protected home excluded by its own name and through the alias; both refuse a parent inside it.
    for (const excluded of [home, alias])
      await expect(check(path.join(home, "fixtures"), [excluded])).rejects.toThrow("overlaps an excluded folder")
    // And a parent beside it, under the same exclusions, is accepted (no effect is made by the check).
    for (const excluded of [home, alias]) expect(await check(path.join(s.base, "fixtures"), [excluded])).toMatchObject({ exists: false })
    expect(await snapshot(s.base)).toEqual(before)
  })

  test("each named exclusion must exist as a folder (through a junction is fine), so its physical folder is known", async () => {
    await using s = await scratch()
    const home = path.join(s.base, "home")
    await mkdir(home)
    await symlink(home, path.join(s.base, "alias"), "junction")
    await writeFile(path.join(s.base, "file"), "")
    await existingFolders([home, path.join(s.base, "alias")])
    await expect(existingFolders([path.join(s.base, "missing")])).rejects.toThrow("existing folder")
    await expect(existingFolders([path.join(s.base, "file")])).rejects.toThrow("existing folder")
  })
})
