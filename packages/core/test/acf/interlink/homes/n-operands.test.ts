// CP-ocp-115 §9.1: the N suites' pure operands, against the product's own texts.
import { expect, test } from "bun:test"
import { link, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { isNSuite, isSuite, nSuites } from "../../../../../cli/script/interlink-homes-suites"
import { InterlinkPeerStartup } from "../../../../../server/src/interlink-peer-startup"
import { InterlinkNetworkStore } from "../../../../src/acf/interlink/network/store"
import { InterlinkNetworkText as text } from "../../../../src/acf/interlink/network/text"
import { InterlinkText } from "../../../../src/acf/interlink/text"
import { links } from "../peer/h/verdicts"
import { canonicalDatabase, registerSecondName, releaseSecondName } from "./manifest"
import {
  alreadyPrivate, bindingMismatch, foreignState, hardLinkProblem, leaseBusy, markerProblems, matchedObservation, noMatch,
  nSchedule, outsideRoot, parseBusy, raceOutcome, readDisabled, refusedWith, registrationRefusal, renamedCause,
  repairRefused, restored, retiredObservation, shapeRefusal, unsafeAncestor, wrongDisabled,
} from "./n-operands"

const source = async (file: string) =>
  (await Bun.file(path.resolve(import.meta.dir, "../../../../..", file)).text()).replace(/\r\n/g, "\n")
async function scratch<T>(use: (root: string) => Promise<T>) {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), "Fixture-n-operands-"))
  try {
    return await use(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const home = String.raw`C:\Fixture runs\cp115\FixtureA`
const executable = String.raw`C:\runtime\bun.exe`

test("each N suite is a commissioned standalone suite with distinct cases on both platforms", () => {
  const wrapper = /^(?:smoke|corpus(?:-unrecorded)?|h-[a-z0-9]+(?:-[a-z0-9]+)*)$/
  for (const suite of nSuites) {
    expect(isSuite(suite) && isNSuite(suite) && wrapper.test(suite)).toBe(true)
    for (const windows of [true, false]) {
      const ids = nSchedule(suite, windows).map((row) => row.id)
      expect(new Set(ids).size).toBe(ids.length)
    }
  }
  expect(isNSuite("h-smoke") || isNSuite("n-registry-control")).toBe(false)
})

test("the busy line: the product's own rendering parses for a start or a helper, or an unreadable record", () => {
  const start = parseBusy(`noise\n${text.busy(home, `another start, PID 4242, started 2026-11-23T01:02:03.004Z, executable ${JSON.stringify(executable)}`)}\r\n`)
  expect(start).toEqual({ home, holder: { kind: "start", pid: 4242, birth: "2026-11-23T01:02:03.004Z", executable } })
  const helper = parseBusy(text.busy(home, `an enrollment helper, PID 7, started fixture-birth, executable ${JSON.stringify(executable)}`))
  expect(helper.holder).toEqual({ kind: "helper", pid: 7, birth: "fixture-birth", executable })
  expect(parseBusy(text.busy(home, "unreadable"))).toEqual({ home, holder: "unreadable" })
})

test("the busy line: a missing or repeated tag, the ordinary unverified failure, or a changed template is refused", () => {
  const valid = text.busy(home, `another start, PID 1, started b, executable ${JSON.stringify(executable)}`)
  expect(() => parseBusy("The enrolled start failed")).toThrow("exactly one")
  expect(() => parseBusy(`${valid}\n${valid}`)).toThrow("exactly one")
  // CP-ocp-114 row 141's ordinary failure carries no tag: never read as the 75 line.
  expect(() => parseBusy(text.unverified(home, "a lease fault"))).toThrow("exactly one")
  expect(() => parseBusy(valid.replace("Registration controls", "Registry controls"))).toThrow("template")
  expect(() => parseBusy(valid.replace("another start, PID", "a stranger, PID"))).toThrow("holder record")
  expect(() => parseBusy(valid.replace("PID 1", "PID 01"))).toThrow("holder record")
})

test("the registration refusal is the product's, for any channel's file; a confusable state file is not one", async () => {
  await scratch(async (state) => {
    await writeFile(path.join(state, "services.json"), "{}")
    await InterlinkPeerStartup.requireNoRegistration(state, ["service-local.json"])
    const other = path.join(state, "service-FixtureOther.json")
    await writeFile(other, "{}")
    const message = await InterlinkPeerStartup.requireNoRegistration(state, ["service-local.json"]).then(
      () => "accepted", (error: Error) => error.message)
    expect(message).toBe(registrationRefusal(other))
  })
})

test("the second-name problem is the product's own database check; one name is accepted", async () => {
  await scratch(async (home) => {
    const data = path.join(home, "data", "opencode")
    await mkdir(data, { recursive: true })
    const database = path.join(data, "Fixture.db")
    await writeFile(database, "")
    expect(await InterlinkNetworkStore.checkDatabase(home, database)).toBeUndefined()
    await link(database, path.join(data, "Fixture-second.db"))
    expect(await InterlinkNetworkStore.checkDatabase(home, database)).toBe(hardLinkProblem)
  })
})

test("the harness binding accepts only the one registered second name of a fixture database", async () => {
  await scratch(async (root) => {
    const database = path.join(root, "Fixture.db")
    const second = path.join(root, "Fixture-second.db")
    await writeFile(database, "")
    expect(await canonicalDatabase(database)).toBe(database)
    await link(database, second)
    // Unregistered, the second name is refused as before.
    await expect(canonicalDatabase(database)).rejects.toThrow("one link")
    await expect(registerSecondName(database, path.join(root, "other", "Fixture-second.db"))).rejects.toThrow("second name")
    await registerSecondName(database, second)
    try {
      expect(await canonicalDatabase(database)).toBe(database)
      await link(database, path.join(root, "Fixture-third.db"))
      await expect(canonicalDatabase(database)).rejects.toThrow("not intact")
    } finally {
      releaseSecondName(database)
    }
    await expect(canonicalDatabase(database)).rejects.toThrow("one link")
  })
})

test("the helper and CLI literals are pinned to their product source", async () => {
  const cli = await source("cli/script/interlink-peer.ts")
  const helper = await source("server/src/interlink-peer-helper.ts")
  expect(cli).toContain(`new InputError("${outsideRoot}")`)
  expect(helper).toContain(`new startup.OperatorError("${leaseBusy}")`)
  expect(helper).toContain('`${problem}. An enrolled start would turn this home\'s links off, so nothing was ${action === "enroll" ? "enrolled" : "renewed"}.`')
  expect(shapeRefusal("P", "enroll")).toBe("P. An enrolled start would turn this home's links off, so nothing was enrolled.")
  expect(shapeRefusal("P", "renew")).toBe("P. An enrolled start would turn this home's links off, so nothing was renewed.")
})

test("the rename causes: attach after a case-only rename, a detail-free home-mismatch when the old home is gone", async () => {
  expect(renamedCause(true)).toBe(text.failure("attach", bindingMismatch))
  expect(renamedCause(false)).toBe(text.off["home-mismatch"])
  expect(renamedCause(false).includes("Observed:")).toBe(false)
  expect(await source("core/src/acf/interlink/network/store.ts")).toContain(`new StoreError("home-mismatch", "${bindingMismatch}")`)
  // The attach-time folder mismatch is reported as attach, not as an early copy refusal.
  expect(await source("core/src/acf/interlink/network/bootstrap.ts")).toContain(
    'if (error instanceof Store.StoreError && error.cause === "home-mismatch")\n            throw new Store.StoreError("attach", error.message, error.wrapped)')
})

test("K's own links line carries each expected N cause back exactly, and tells it from another", () => {
  const since = Date.UTC(2026, 10, 23, 12, 0)
  const causes = [renamedCause(true), renamedCause(false), text.failure("home-mismatch", hardLinkProblem)]
  for (const cause of causes) {
    const read = links(`Other line\n${InterlinkText.peer.status.links({ type: "links-off", since, cause })}`)
    expect(read).toEqual({ type: "links-off", cause })
    for (const other of causes.filter((item) => item !== cause)) expect(read).not.toEqual({ type: "links-off", cause: other })
  }
  expect(links(InterlinkText.peer.status.links(undefined))).toEqual({ type: "on" })
})

test("the own view's three readings stay apart: the marker's diagnostic, links on, and no links line at all", () => {
  const since = Date.UTC(2026, 10, 23, 12, 0)
  const diagnostic = text.disabled(since, home)
  // K's own view renders the marker's diagnostic in place of the links line (`peer/status.ts:62-69`).
  const marker = links(`Open tasks you hold: none\n${InterlinkText.peer.status.disabled(since, diagnostic)}`)
  expect(marker).toEqual({ type: "disabled", diagnostic })
  expect(readDisabled((marker as { diagnostic: string }).diagnostic).target).toBe(home)
  // The active control and the never-enrolled control: neither is a marker.
  expect(links(`Open tasks you hold: none\n${InterlinkText.peer.status.links(undefined)}`)).toEqual({ type: "on" })
  expect(links("Open tasks you hold: none\nRecently finished: none")).toBeUndefined()
  // The views the rows require: only the marker's reading is `disabled`, only the active one is `on`.
  const settledDisabled = (read: ReturnType<typeof links> | null) => read !== null && read !== undefined && read.type !== "starting"
  expect(settledDisabled(links(InterlinkText.peer.status.links({ type: "starting", since })) ?? null)).toBe(false)
  expect(settledDisabled(marker ?? null)).toBe(true)
})

test("the first-enrolment race: one fresh grant and a busy or reusing other; anything else fails", () => {
  const reference = { serviceID: "srv_x", homeGrantID: "grt_x" }
  const fresh = { code: 0, stdout: "", stderr: "", result: { type: "enrolled", reused: false, reference } }
  const reused = { code: 0, stdout: "", stderr: "", result: { type: "enrolled", reused: true, reference } }
  const busy = { code: 1, stdout: "", stderr: `${leaseBusy}\n` }
  expect(raceOutcome([fresh, busy], false)).toEqual({ winner: 0, loser: "busy" })
  expect(raceOutcome([reused, fresh], false)).toEqual({ winner: 1, loser: "reused" })
  // The Windows fixture child's refusal is its failing test's stderr.
  expect(raceOutcome([fresh, { ...busy, stderr: `error: ${leaseBusy}\n    at act (helper.ts:132)\n(fail) child` }], true))
    .toEqual({ winner: 0, loser: "busy" })
  expect(() => raceOutcome([fresh, fresh], false)).toThrow("exactly one fresh grant")
  expect(() => raceOutcome([fresh, { ...reused, result: { ...reused.result, reference: { ...reference, homeGrantID: "grt_y" } } }], false))
    .toThrow("neither refused nor reused")
  expect(() => raceOutcome([fresh, { ...busy, stderr: `${outsideRoot}\n` }], false)).toThrow("another reason")
  expect(() => raceOutcome([busy, busy], false)).toThrow("exactly one fresh grant")
})

test("the Windows repair refusal names an ancestor of this vault with the unsafe-ancestor problem only", () => {
  const vault = String.raw`C:\fx-root\scratch\cp115-run\Vault`
  const refusal = (shown: string, problem = unsafeAncestor) => ({
    code: 1, stdout: "", stderr: `${new InterlinkNetworkStore.RepairRefused(shown, problem).message}\n`,
  })
  const volume = String.raw`\\?\Volume{0a1b2c3d-0000-1111-2222-333344445555}`
  expect(repairRefused(refusal(String.raw`${volume}\fx-root\scratch`), vault)).toBe(String.raw`${volume}\fx-root\scratch`)
  expect(repairRefused(refusal(String.raw`C:\FX-ROOT`), vault)).toBe(String.raw`C:\FX-ROOT`)
  expect(repairRefused(refusal(String.raw`${volume}\fx-root\scratch`, "uncertain ancestor ACE"), vault)).toBeUndefined()
  expect(repairRefused(refusal(String.raw`${volume}\fx-root\scratch-other`), vault)).toBeUndefined()
  expect(repairRefused(refusal(String.raw`${volume}\fx-root\scratch\cp115-run\Vault`), vault)).toBeUndefined()
  expect(repairRefused({ ...refusal(String.raw`C:\fx-root`), code: 0 }, vault)).toBeUndefined()
})

test("the retirement, inspect, repair and ancestor texts are pinned to their product source", async () => {
  const local = await source("core/src/acf/interlink/network/local.ts")
  expect(local).toContain(`observation: "${retiredObservation}"`)
  expect(local).toContain(`: "${matchedObservation}"`)
  expect(local).toContain(`"${alreadyPrivate.slice(0, alreadyPrivate.indexOf(" The host"))}"`)
  expect(local).toContain(`"${alreadyPrivate.slice(alreadyPrivate.indexOf(" The host"))}"`)
  expect(await source("core/src/acf/interlink/network/store.win32.ts")).toContain(`"${unsafeAncestor}"`)
})

test("the escape's refusal and restore texts are pinned to their product source", async () => {
  const startup = await source("server/src/interlink-peer-startup.ts")
  for (const literal of [foreignState, noMatch, wrongDisabled, restored]) expect(startup).toContain(`"${literal}"`)
})

test("the disable marker: this home, channel, call window and original hash; any other is named", () => {
  const sha256 = "a".repeat(64)
  const marker = {
    format: 1, kind: "disabled-startup", homeRoot: home, channel: "cp115", disabledAt: 1_000,
    reference: { basename: "interlink-peer.quarantine-0123abcd-0123-4567-89ab-0123456789ab.json", sha256 },
  }
  const expected = { home, channel: "cp115", from: 900, to: 1_100, sha256 }
  expect(markerProblems(marker, expected)).toEqual([])
  expect(markerProblems({ ...marker, homeRoot: `${home}-copy` }, expected)).toEqual(["another home"])
  expect(markerProblems({ ...marker, disabledAt: 1_200 }, expected)).toEqual(["a time outside the call"])
  expect(markerProblems({ ...marker, reference: { ...marker.reference, sha256: "b".repeat(64) } }, expected)).toEqual(["another original"])
  expect(markerProblems({ ...marker, reference: { ...marker.reference, basename: "interlink-peer.json" } }, expected)).toEqual(["no quarantine name"])
  expect(markerProblems({ ...marker, failed: true }, expected)).toEqual(["extra fields"])
  expect(markerProblems(undefined, expected).length).toBeGreaterThan(1)
})

test("the disabled diagnostic gives its target and minute in whatever zone the service rendered it", () => {
  const at = Date.UTC(2026, 10, 23, 13, 47, 31)
  expect(readDisabled(text.disabled(at, home))).toEqual({ minute: Date.UTC(2026, 10, 23, 13, 47), target: home })
  // The same instant rendered by a UTC process, as the fixture child's test runner may: the same minute.
  const local = text.localTime(at)
  const utc = text.disabled(at, home).replace(local, "2026-11-23 13:47 +00:00")
  expect(readDisabled(utc)).toEqual({ minute: Date.UTC(2026, 10, 23, 13, 47), target: home })
  expect(readDisabled(utc.replace("13:47 +00:00", "07:47 -06:00")).minute).toBe(Date.UTC(2026, 10, 23, 13, 47))
  expect(readDisabled(utc.replace("13:47 +00:00", "13:48 +00:00")).minute).not.toBe(Date.UTC(2026, 10, 23, 13, 47))
  expect(() => readDisabled(utc.replace("disabled at startup", "failed at startup"))).toThrow("Not N's disabled diagnostic")
  expect(() => readDisabled(utc.replace("2026-11-23 13:47 +00:00", "yesterday"))).toThrow("rendered local time")
})

test("a refusal is exit 1, an empty stdout and the exact last stderr line; anything else is not that refusal", () => {
  const exact = { code: 1, stdout: "", stderr: `bun warning\n${outsideRoot}\r\n` }
  expect(refusedWith(exact, outsideRoot)).toBe(true)
  expect(refusedWith({ ...exact, code: 0 }, outsideRoot)).toBe(false)
  expect(refusedWith({ ...exact, code: 75 }, outsideRoot)).toBe(false)
  expect(refusedWith({ ...exact, stdout: "{}" }, outsideRoot)).toBe(false)
  expect(refusedWith({ ...exact, stderr: `${outsideRoot} More.` }, outsideRoot)).toBe(false)
  expect(refusedWith({ ...exact, stderr: `${outsideRoot}\nlater line` }, outsideRoot)).toBe(false)
  expect(refusedWith(exact, leaseBusy)).toBe(false)
})
