// CP-ocp-115: the L-75 lease holder's pure parts and its command's options, on disposable folders; no process runs.
import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { excludedFolders, markedParent, parentPurpose, parseOptions } from "../../../../../cli/script/interlink-lease-holder"
import { awaitSignal, holderRun, limits, parseLimits, signal } from "./lease-holder"

async function scratch() {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "cp115-lease-holder-")))
  return { base, [Symbol.asyncDispose]: () => rm(base, { recursive: true, force: true }) }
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
  // No temporary name is left behind.
  expect(await readdir(s.base)).toEqual(["lease-held.json"])
})

test("a wait ends on the signal's entry (a file or a folder), its deadline or an interrupt, whichever is first", async () => {
  await using s = await scratch()
  const soon = setTimeout(() => void writeFile(path.join(s.base, "release"), ""), 150)
  expect(await awaitSignal(s.base, "release", Date.now() + 5_000, () => false, 20)).toBe("signal")
  clearTimeout(soon)
  await mkdir(path.join(s.base, "done"))
  expect(await awaitSignal(s.base, "done", Date.now() + 5_000, () => false, 20)).toBe("signal")
  // The confusables: another name, or nothing, until the deadline; an interrupt ends it at once.
  await writeFile(path.join(s.base, "released"), "")
  const from = Date.now()
  expect(await awaitSignal(s.base, "other", Date.now() + 200, () => false, 20)).toBe("timeout")
  expect(Date.now() - from).toBeGreaterThanOrEqual(190)
  expect(await awaitSignal(s.base, "other", Date.now() + 5_000, () => true, 20)).toBe("interrupted")
})

test("the holder's run names: lease-holder-<lowercase name>, and nothing that only resembles it", () => {
  for (const name of ["lease-holder-l75", "lease-holder-l75-01", "lease-holder-0"]) expect(holderRun.test(name)).toBe(true)
  for (const name of ["lease-holder-", "lease-holder-L75", "lease-holder-a_b", "win-smoke-ordinary-01", "lease-holderx-a",
    `lease-holder-${"a".repeat(41)}`]) expect(holderRun.test(name)).toBe(false)
})

test("the command's options: each once, an absolute parent, a holder run name and a port with two after it", () => {
  const parent = String.raw`C:\fixture\parent`
  const valid = parseOptions(["--parent", parent, "--run", "lease-holder-l75-01", "--port", "46600", "--hold-seconds=90"])
  expect(valid).toMatchObject({ parent, run: "lease-holder-l75-01", port: 46600, productPin: "e33b0d97a91e0ef1f7b3fb0220749e9d9c15db78",
    limits: ["--hold-seconds=90"] })
  const base = ["--run", "lease-holder-l75-01", "--port", "46600"]
  expect(() => parseOptions(["--parent", "relative", ...base])).toThrow("--parent")
  expect(() => parseOptions(["--parent", "C:\\fixture\\parent\\", ...base])).toThrow("--parent")
  expect(() => parseOptions(["--parent", String.raw`C:\fixture\..\parent`, ...base])).toThrow("--parent")
  expect(() => parseOptions(["--parent", parent, "--run", "L75", "--port", "46600"])).toThrow("--run")
  expect(() => parseOptions(["--parent", parent, "--run", "lease-holder-l75", "--port", "65534"])).toThrow("--port")
  expect(() => parseOptions(["--parent", parent, "--run", "lease-holder-l75", "--port", "80"])).toThrow("--port")
  expect(() => parseOptions(["--parent", parent, ...base, "--run", "lease-holder-x"])).toThrow("repeated")
  expect(() => parseOptions(["--parent", parent, ...base, "--product-pin", "e33b0d97a9"])).toThrow("full commit")
  expect(() => parseOptions(["--parent", parent, ...base, "--vault", "x"])).toThrow("Unknown")
  // `--exclude` repeats; each must be a normalized absolute folder.
  expect(parseOptions(["--parent", parent, ...base, "--exclude", String.raw`D:\homes\one`, "--exclude", String.raw`D:\homes\two`]).exclude)
    .toEqual([String.raw`D:\homes\one`, String.raw`D:\homes\two`])
  expect(() => parseOptions(["--parent", parent, ...base, "--exclude", "relative"])).toThrow("--exclude")
})

test("the excluded folders: the caller's own home as its environment names it, plus each named one", () => {
  const env = {
    XDG_CONFIG_HOME: String.raw`D:\daily\config`, XDG_DATA_HOME: String.raw`D:\daily\share`, XDG_STATE_HOME: String.raw`D:\daily\state`,
    XDG_CACHE_HOME: String.raw`D:\daily\cache`, OPENCODE_CONFIG_DIR: String.raw`D:\daily\config\opencode`,
    OPENCODE_DB: String.raw`D:\daily\share\opencode\opencode-v2.db`,
  }
  expect(excludedFolders(env, [String.raw`D:\homes\standing`])).toEqual([String.raw`D:\daily`, String.raw`D:\daily\config`,
    String.raw`D:\daily\share`, String.raw`D:\daily\state`, String.raw`D:\daily\cache`, String.raw`D:\daily\config\opencode`,
    String.raw`D:\daily\share\opencode`, String.raw`D:\homes\standing`])
  // Nothing named, or only relative values: only the explicit folders.
  expect(excludedFolders({ XDG_DATA_HOME: "relative" }, [])).toEqual([])
})

test("a new parent is marked for the calling session and project; an existing one must already be marked", async () => {
  await using s = await scratch()
  const fresh = path.join(s.base, "fresh")
  await expect(markedParent(fresh, undefined, "opencode-pr")).rejects.toThrow("needs the calling session")
  await expect(markedParent(fresh, "ses_abc", undefined)).rejects.toThrow("needs the calling session")
  expect(await markedParent(fresh, "ses_abc", "opencode-pr")).toMatchObject({ session: "ses_abc", project: "opencode-pr",
    purpose: parentPurpose, credentials: true })
  // Marked now: reused as it is, whoever calls.
  expect(await markedParent(fresh, undefined, undefined)).toMatchObject({ session: "ses_abc", project: "opencode-pr" })
  const other = path.join(s.base, "other")
  await mkdir(other)
  await writeFile(path.join(other, "owner.json"), JSON.stringify({ session: "ses_x", project: "p", purpose: "something else", credentials: true }))
  await expect(markedParent(other, "ses_abc", "opencode-pr")).rejects.toThrow("purpose")
  await writeFile(path.join(other, "owner.json"), JSON.stringify({ session: "ses_x", project: "p", purpose: parentPurpose, credentials: false }))
  await expect(markedParent(other, "ses_abc", "opencode-pr")).rejects.toThrow("credentials")
})
