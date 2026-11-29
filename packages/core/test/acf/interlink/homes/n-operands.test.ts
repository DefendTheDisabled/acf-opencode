// CP-ocp-115 §9.1: the N suites' pure operands, against the product's own texts.
import { expect, test } from "bun:test"
import { link, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { isNSuite, isSuite, nSuites } from "../../../../../cli/script/interlink-homes-suites"
import { registrationLiveness } from "../../../../../client/src/service-liveness"
import { InterlinkPeerStartup } from "../../../../../server/src/interlink-peer-startup"
import { InterlinkNetworkStore } from "../../../../src/acf/interlink/network/store"
import { InterlinkNetworkText as text } from "../../../../src/acf/interlink/network/text"
import { InterlinkText } from "../../../../src/acf/interlink/text"
import { links } from "../peer/h/verdicts"
import { registryPresence } from "./control"
import { canonicalDatabase, registerSecondName, releaseSecondName, type Run } from "./manifest"
import {
  accountIdentityProblem, alreadyPrivate, bindingCause, bindingMismatch, copyBesideCause, copyMismatch, databaseAway, foreignState, freshGrants, hardLinkProblem, holderMismatches, leaseBusy, markerProblems, matchedObservation,
  nativeFolderRefusal, noMatch, nSchedule, outsideRoot, receiptProblems, parseBusy, raceOutcome, readDisabled, refusedWith, registryGrants,
  registrationRefusal, renamedCause, repairRefused, restored, retiredObservation, shapeRefusal, unsafeAncestor, unverifiedMetadata,
  wrongDisabled,
} from "./n-operands"
import { unchanged, unreadIn, vaultFiles } from "./n-suites"
import { vaultVolume } from "./volume"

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

test("the busy line's holder repeats the lease record read just before, field by field; any other record differs", async () => {
  const birth = "2026-11-23T01:02:03.004Z"
  const record = { kind: "service", pid: 4242, birth, executable, home: String.raw`\\?\Volume{0a1b2c3d-0000-1111-2222-333344445555}\x` }
  const start = parseBusy(text.busy(home, `another start, PID 4242, started ${birth}, executable ${JSON.stringify(executable)}`)).holder
  expect(holderMismatches(start, record)).toEqual([])
  const helper = parseBusy(text.busy(home, `an enrollment helper, PID 7, started b, executable ${JSON.stringify(executable)}`)).holder
  expect(holderMismatches(helper, { kind: "helper", pid: 7, birth: "b", executable })).toEqual([])
  // One changed field each: the line no longer repeats that record.
  expect(holderMismatches(start, { ...record, kind: "helper" })).toEqual(["kind"])
  expect(holderMismatches(helper, { kind: "service", pid: 7, birth: "b", executable })).toEqual(["kind"])
  expect(holderMismatches(start, { ...record, pid: 4243 })).toEqual(["pid"])
  expect(holderMismatches(start, { ...record, pid: "4242" })).toEqual(["pid"])
  expect(holderMismatches(start, { ...record, birth: "2026-11-23T01:02:03.005Z" })).toEqual(["birth"])
  expect(holderMismatches(start, { ...record, executable: String.raw`C:\runtime\BUN.exe` })).toEqual(["executable"])
  expect(holderMismatches("unreadable", record)).toEqual(["unreadable"])
  // The rendering compared is N's own (`server/src/interlink-peer.ts:63-67`).
  expect(await source("server/src/interlink-peer.ts")).toContain(
    '`${seen.kind === "helper" ? "an enrollment helper" : "another start"}, PID ${seen.pid}, started ${seen.birth}, executable ${JSON.stringify(seen.executable)}`')
})

test("the busy line: a missing or repeated tag, the ordinary unverified failure, or a changed template is refused", () => {
  const valid = text.busy(home, `another start, PID 1, started b, executable ${JSON.stringify(executable)}`)
  expect(() => parseBusy("The enrolled start failed")).toThrow("exactly one")
  expect(() => parseBusy(`${valid}\n${valid}`)).toThrow("exactly one")
  // CP-ocp-114 row 141's ordinary failures carry no tag: never read as the 75 line, after a held lease was seen or not.
  expect(() => parseBusy(text.unverified(home, "a lease fault", true))).toThrow("exactly one")
  expect(() => parseBusy(text.unverified(home, "a lease fault", false))).toThrow("exactly one")
  expect(() => parseBusy(valid.replace("Registration controls", "Registry controls"))).toThrow("template")
  expect(() => parseBusy(valid.replace("another start, PID", "a stranger, PID"))).toThrow("holder record")
  expect(() => parseBusy(valid.replace("PID 1", "PID 01"))).toThrow("holder record")
})

test("the registration refusal is the product's, for any channel's live or unjudgeable file; a dead one or a confusable name passes", async () => {
  // A gone PID, as the product's own tests make one: a hidden child that has exited and been awaited (so reaped).
  const exited = Bun.spawn([process.execPath, "--version"], { stdout: "ignore", stderr: "ignore", windowsHide: true })
  await exited.exited
  const shaped = (pid: number) => JSON.stringify({ url: "http://127.0.0.1:9", pid })
  const judged = (state: string) => InterlinkPeerStartup.requireNoRegistration(state, ["service-local.json"]).then(
    () => "accepted", (error: Error) => error.message)
  await scratch(async (state) => {
    await writeFile(path.join(state, "services.json"), "{}")
    expect(await judged(state)).toBe("accepted")
    const other = path.join(state, "service-FixtureOther.json")
    // Valid but different (CP-ocp-114 §14.22): another channel's registration whose recorded process is gone passes.
    await writeFile(other, shaped(exited.pid))
    expect(await registrationLiveness(other)).toBe("dead")
    expect(await judged(state)).toBe("accepted")
    // Invalid: the same name recording a live process (this one), or a file the reader cannot judge.
    await writeFile(other, shaped(process.pid))
    expect(await judged(state)).toBe(registrationRefusal(other))
    await writeFile(other, "{}")
    expect(await registrationLiveness(other)).toBe("unknown")
    expect(await judged(state)).toBe(registrationRefusal(other))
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

test("a beside copy's database, checked against its original's home, is the product's away detail; its own home's is not", async () => {
  await scratch(async (root) => {
    const original = path.join(root, "FixtureA")
    const copy = path.join(root, "FixtureCopy")
    for (const home of [original, copy]) {
      await mkdir(path.join(home, "data", "opencode"), { recursive: true })
      await writeFile(path.join(home, "data", "opencode", "Fixture.db"), "")
    }
    const copied = path.join(copy, "data", "opencode", "Fixture.db")
    // The start's home is the reference's (the original's) at 9c6a47fff8: the copy's database is away from it.
    expect(await InterlinkNetworkStore.checkDatabase(original, copied)).toBe(databaseAway)
    // Before N1 the start's home was the copy's own: the same database is accepted there.
    expect(await InterlinkNetworkStore.checkDatabase(copy, copied)).toBeUndefined()
    // Nested inside the original, the copy's database is inside the original's home: accepted, so the binding decides.
    const nested = path.join(original, "FixtureNested", "data", "opencode")
    await mkdir(nested, { recursive: true })
    await writeFile(path.join(nested, "Fixture.db"), "")
    expect(await InterlinkNetworkStore.checkDatabase(original, path.join(nested, "Fixture.db"))).toBeUndefined()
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

test("N5's accountIdentity: created only into a vault with no registry before it, reused otherwise; missing or swapped fails", async () => {
  const receipt = (accountIdentity?: string) => ({ type: "enrolled", reused: false, ...(accountIdentity ? { accountIdentity } : {}) })
  expect(accountIdentityProblem(receipt("created"), "absent")).toBeUndefined()
  expect(accountIdentityProblem(receipt("reused"), "present")).toBeUndefined()
  // A grant's reuse is "reused" too (`local.ts:97`): the field, not `reused`, is judged.
  expect(accountIdentityProblem({ ...receipt("reused"), reused: true }, "present")).toBeUndefined()
  // Swapped, missing (a pre-N5 receipt) or misspelt: each fails, with the expected value named.
  expect(accountIdentityProblem(receipt("reused"), "absent")).toContain('must be "created"')
  expect(accountIdentityProblem(receipt("created"), "present")).toContain('must be "reused"')
  expect(accountIdentityProblem(receipt(), "absent")).toContain("accountIdentity is missing")
  expect(accountIdentityProblem(receipt("Created"), "absent")).toContain('must be "created"')
  expect(accountIdentityProblem(undefined, "present")).toContain("missing")
  // The rule is the product's: no registry file under the lease is the only "no previous", and it alone creates.
  const local = await source("core/src/acf/interlink/network/local.ts")
  expect(local).toContain("const previous = notBusy(vault.helperSnapshot(lease, true))")
  expect(local).toContain('accountIdentity: "reused" as const,')
  expect(local).toContain('accountIdentity: previous ? ("reused" as const) : ("created" as const),')
  const store = await source("core/src/acf/interlink/network/store.ts")
  expect(store).toContain("if (firstEnrollment && lease && error instanceof BackendError && error.code === 2) return null")
  expect(store).toContain('const registryName = "registry.json"')
  // The helper's receipt carries the enroll result's fields as they are.
  expect(await source("server/src/interlink-peer-helper.ts"))
    .toContain('return { type: "enrolled" as const, ...result, bound, lookup: path.join(target.state, startup.lookupName) }')
})

test("the registry's presence before an enroll: none, the vault folder included, is absent; a file is present; a folder fails", async () => {
  await scratch(async (root) => {
    const run = { vault: path.join(root, "Vault") } as unknown as Run
    expect(await registryPresence(run)).toBe("absent")
    await mkdir(run.vault)
    expect(await registryPresence(run)).toBe("absent")
    await writeFile(path.join(run.vault, "registry.json"), "{}")
    expect(await registryPresence(run)).toBe("present")
    await rm(path.join(run.vault, "registry.json"))
    await mkdir(path.join(run.vault, "registry.json"))
    await expect(registryPresence(run)).rejects.toThrow("not a regular file")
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

test("the rename cause: home-mismatch before the lease on every OS, with N's own detail and its renamed remedy", async () => {
  expect(renamedCause).toBe(`${text.off["home-mismatch"]} Observed: ${copyMismatch}`)
  expect(text.off["home-mismatch"]).toContain("If this home was copied, moved or renamed, stop and enroll it under its commission.")
  // N's comparison, thrown as a store error (so its message is shown) inside `prepare`, which runs before `lease`.
  const bootstrap = await source("core/src/acf/interlink/network/bootstrap.ts")
  const thrown = `throw new Store.StoreError("home-mismatch", "${copyMismatch}")`
  expect(bootstrap).toContain(`if (!vault.matches(reference, paths))\n      ${thrown}`)
  expect(bootstrap.indexOf(thrown)).toBeLessThan(bootstrap.indexOf("export function lease("))
  expect(await source("core/src/acf/interlink/network/store.ts")).toContain("realSpelling(paths.home) === reference.homeRoot &&")
})

test("N1's two new pre-lease causes are the product's own details, in prepare's order, before the lease", async () => {
  const bootstrap = await source("core/src/acf/interlink/network/bootstrap.ts")
  const store = await source("core/src/acf/interlink/network/store.ts")
  const peer = await source("server/src/interlink-peer.ts")
  // The start's home is the reference's own (N1), never Global.home.
  expect(peer).toContain("const paths: FolderPaths = { home: reference.homeRoot, data: roots.data, state: roots.state }")
  // The beside copy: matches passes on the reference's home; the database check names the copy's database away.
  expect(store).toContain(`const away = "${databaseAway}"`)
  expect(copyBesideCause).toBe(`${text.off["home-mismatch"]} Observed: ${databaseAway}`)
  const database = bootstrap.indexOf('const problem = vault.databaseProblem(paths.home, database)')
  // The nested copy and a renamed data or state folder: the binding check, after the database check, before the lease.
  const binding = bootstrap.indexOf(`new Store.StoreError("home-mismatch", "${bindingMismatch}")`)
  expect(bindingCause).toBe(`${text.off["home-mismatch"]} Observed: ${bindingMismatch}`)
  const compared = bootstrap.indexOf(`throw new Store.StoreError("home-mismatch", "${copyMismatch}")`)
  expect(compared).toBeGreaterThan(0)
  expect(database).toBeGreaterThan(compared)
  expect(binding).toBeGreaterThan(database)
  expect(binding).toBeLessThan(bootstrap.indexOf("export function lease("))
  // Each is a store error whose own message `unavailable` shows; the four details are distinct.
  expect(bootstrap).toContain("observation: text.failure(known ? error.cause : cause, known && !error.wrapped ? error.message : undefined)")
  expect(new Set([copyMismatch, databaseAway, bindingMismatch, hardLinkProblem]).size).toBe(4)
})

test("K's own links line carries each expected N cause back exactly, and tells it from another", () => {
  const since = Date.UTC(2026, 10, 23, 12, 0)
  // The rename cause beside its confusables: bef854d101's Windows attach reading and detail-free home-mismatch; N1's
  // two pre-lease causes; and the busy setup wait's cause.
  const causes = [renamedCause, text.failure("attach", bindingMismatch), text.failure("home-mismatch"),
    text.failure("home-mismatch", hardLinkProblem), copyBesideCause, bindingCause, text.failure("store-busy")]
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
  expect(() => raceOutcome([fresh, fresh], false)).toThrow("exactly one fresh grant")
  expect(() => raceOutcome([fresh, { ...reused, result: { ...reused.result, reference: { ...reference, homeGrantID: "grt_y" } } }], false))
    .toThrow("neither refused nor reused")
  expect(() => raceOutcome([fresh, { ...busy, stderr: `${outsideRoot}\n` }], false)).toThrow("another reason")
  expect(() => raceOutcome([busy, busy], false)).toThrow("exactly one fresh grant")
})

test("the instrumented race: only the child's structured operator refusal with exactly the lease text is busy", () => {
  const fresh = { code: 0, stdout: "", stderr: "", result: { type: "enrolled", reused: false, reference: { homeGrantID: "grt_x" } } }
  const failed = { code: 1, stdout: "", stderr: "(fail) child\n" }
  // How N refuses at the held lease (`interlink-peer-helper.ts:132`), as the child reports it.
  expect(raceOutcome([fresh, { ...failed, refusal: { operator: true, message: leaseBusy } }], true))
    .toEqual({ winner: 0, loser: "busy" })
  // The reproduced false positive: an unrelated failure whose stderr quotes the lease text is not that refusal.
  const quoting = { ...failed, stderr: `error: ${leaseBusy}\n    at act (helper.ts:132)\n(fail) child` }
  expect(() => raceOutcome([fresh, quoting], true)).toThrow("another reason")
  expect(() => raceOutcome([fresh, { ...quoting, refusal: { operator: true, message: outsideRoot } }], true)).toThrow("another reason")
  // The same words outside N's operator class, or with the cleanup note N appends, are other failures.
  expect(() => raceOutcome([fresh, { ...failed, refusal: { operator: false, message: leaseBusy } }], true)).toThrow("another reason")
  expect(() => raceOutcome([fresh, { ...failed, refusal: { operator: true, message: `${leaseBusy} The private store did not ` +
    "close cleanly; its locks are released when this helper exits." } }], true)).toThrow("another reason")
  expect(() => raceOutcome([fresh, { ...failed, code: 2, refusal: { operator: true, message: leaseBusy } }], true)).toThrow("another reason")
})

test("the stopped registry's home grants: one more after a fresh enrolment, none after a refusal or reuse", async () => {
  const grantRecord = (grantID: string, serviceID: string) => ({ body: { type: "home-grant", data: { grantID, serviceID } } })
  const registry = (grants: Record<string, readonly [string, string]>, extra: Record<string, unknown> = {}) => JSON.stringify({
    formatMajor: 1, generation: 1, activeProfileID: "host", bindings: {}, keys: {},
    profiles: { host: {
      homeGrants: Object.keys(grants),
      records: { ...Object.fromEntries(Object.entries(grants).map(([id, [grant, service]]) => [id, grantRecord(grant, service)])),
        end1: { body: { type: "home-revoke", data: { homeGrantID: "grt_b" } } }, ...extra },
      endRecordIDs: ["end1"],
    } },
  })
  const before = registry({ r1: ["grt_b", "srv_b"] })
  const after = registry({ r1: ["grt_b", "srv_b"], r2: ["grt_a", "srv_a"] })
  expect(freshGrants(before, after)).toEqual([{ profile: "host", record: "r2", grantID: "grt_a", serviceID: "srv_a" }])
  expect(freshGrants(before, registry({ r1: ["grt_b", "srv_b"] }, { addr: { body: { type: "address" } } }))).toEqual([])
  expect(freshGrants(before, registry({ r1: ["grt_b", "srv_b"], r2: ["grt_a", "srv_a"], r3: ["grt_c", "srv_a"] }))).toHaveLength(2)
  // An index naming anything but a home-grant record is not read as a grant.
  const broken = JSON.parse(after)
  broken.profiles.host.homeGrants.push("end1")
  expect(() => registryGrants(JSON.stringify(broken))).toThrow("names no home-grant record")
  expect(() => registryGrants("{}")).toThrow("no profiles")
  // The shape read here is N's own (`network/store.ts`).
  const store = await source("core/src/acf/interlink/network/store.ts")
  expect(store).toContain("homeGrants: Schema.mutable(Schema.Array(scalar.record)),")
  expect(store).toContain(`: raw.body.type !== "home-grant")`)
  expect(store).toContain(`raw.body.data.grantID !== id`)
  expect(store).toContain(`InterlinkNetworkCodec.body(scalar.service, raw.body.data.serviceID)`)
})

test("the Windows repair refusal names a proper ancestor of this vault on its own volume with the unsafe-ancestor problem", () => {
  const vault = String.raw`C:\fx-root\scratch\cp115-run\Vault`
  const refusal = (shown: string, problem = unsafeAncestor) => ({
    code: 1, stdout: "", stderr: `${new InterlinkNetworkStore.RepairRefused(shown, problem).message}\n`,
  })
  const guid = String.raw`\\?\Volume{0a1b2c3d-0000-1111-2222-333344445555}`
  const volume = { drive: "C:", guid: `${guid}\\` }
  expect(repairRefused(refusal(String.raw`${guid}\fx-root\scratch`), vault, volume)).toBe(String.raw`${guid}\fx-root\scratch`)
  expect(repairRefused(refusal(`${guid}\\`), vault, volume)).toBe(`${guid}\\`)
  const upper = String.raw`\\?\Volume{0A1B2C3D-0000-1111-2222-333344445555}\FX-ROOT`
  expect(repairRefused(refusal(upper), vault, volume)).toBe(upper)
  expect(repairRefused(refusal(String.raw`C:\FX-ROOT`), vault, volume)).toBe(String.raw`C:\FX-ROOT`)
  // The reproduced false positive: another drive's same-named folder is not this vault's ancestor.
  expect(repairRefused(refusal(String.raw`D:\fx-root`), vault, volume)).toBeUndefined()
  expect(repairRefused(refusal(String.raw`\\?\D:\fx-root`), vault, volume)).toBeUndefined()
  expect(repairRefused(refusal(String.raw`\\?\Volume{0a1b2c3d-0000-1111-2222-333344445556}\fx-root`), vault, volume)).toBeUndefined()
  expect(repairRefused(refusal(String.raw`${guid}\fx-root\scratch`, "uncertain ancestor ACE"), vault, volume)).toBeUndefined()
  expect(repairRefused(refusal(String.raw`${guid}\fx-root\scratch-other`), vault, volume)).toBeUndefined()
  expect(repairRefused(refusal(String.raw`${guid}\fx-root\scratch\cp115-run\Vault`), vault, volume)).toBeUndefined()
  expect(repairRefused(refusal(String.raw`\\server\share\fx-root`), vault, volume)).toBeUndefined()
  expect(repairRefused({ ...refusal(String.raw`C:\fx-root`), code: 0 }, vault, volume)).toBeUndefined()
  expect(() => repairRefused(refusal(String.raw`C:\fx-root`), vault, { drive: "C:", guid: "C:\\" })).toThrow("not established")
})

test("the raw vault listing sees what a parsed lease record cannot: an added lock name and re-serialised bytes", async () => {
  await scratch(async (root) => {
    const leases = path.join(root, "leases")
    await mkdir(leases)
    await writeFile(path.join(leases, "home.json"), `{"kind":"service","pid":1}\n`)
    const same = await vaultFiles(leases)
    expect(await vaultFiles(leases)).toEqual(same)
    // The same parsed record in other bytes is a change.
    await writeFile(path.join(leases, "home.json"), `{ "kind": "service", "pid": 1 }\n`)
    const reserialised = await vaultFiles(leases)
    expect(reserialised).not.toEqual(same)
    expect(JSON.parse(await Bun.file(path.join(leases, "home.json")).text())).toEqual({ kind: "service", pid: 1 })
    // A new empty lock beside it is a change.
    await writeFile(path.join(leases, "home.lock"), "")
    expect(Object.keys((await vaultFiles(leases))!)).toEqual(["home.json", "home.lock"])
    await mkdir(path.join(leases, "inner"))
    expect((await vaultFiles(leases))!.inner).toBe("folder")
    if (process.platform !== "win32") {
      const { chmod } = await import("node:fs/promises")
      const before = await vaultFiles(leases)
      await chmod(path.join(leases, "home.lock"), 0o644)
      expect(await vaultFiles(leases)).not.toEqual(before)
    }
    expect(await vaultFiles(path.join(root, "absent"))).toBeNull()
  })
})

test("an unread reading is never equal bytes: only a lease lock's bytes may be left unproved; anything else leaves the claim unproved", () => {
  const lease = (bytes: unknown) => ({ leases: { "home.json": { size: 9, bytes: "aa" }, "home.lock": { size: 0, bytes } } })
  // Valid: everything read and equal; a held lock unread on both sides is equal in name and size, its bytes unproved.
  expect(unchanged(lease("bb"), lease("bb"))).toEqual({ equal: true, unproved: [], unread: [] })
  expect(unchanged(lease({ unread: "EBUSY" }), lease({ unread: "EBUSY" })))
    .toEqual({ equal: true, unproved: ["/leases/home.lock/bytes"], unread: [] })
  // Invalid: the same failed reading of a key or diagnostic on both sides proves nothing; a lock read on one side only differs.
  const keys = (bytes: unknown) => ({ keys: { "k.pk8": { size: 32, bytes } } })
  expect(unchanged(keys({ unread: "EACCES" }), keys({ unread: "EACCES" })).unread).toEqual(["/keys/k.pk8/bytes"])
  expect(unchanged({ leases: { "home.json": { unread: "EBUSY" } } }, { leases: { "home.json": { unread: "EBUSY" } } }).unread)
    .toEqual(["/leases/home.json"])
  expect(unchanged(lease({ unread: "EBUSY" }), lease("bb")).equal).toBe(false)
  expect(unreadIn({ a: { unread: "X", other: 1 } })).toEqual([])
  // A lock whose entry itself was unread (no size read) is not exempt: only a lock's bytes are.
  const whole = { leases: { "home.lock": { unread: "EBUSY" } } }
  expect(unchanged(whole, whole)).toEqual({ equal: true, unproved: [], unread: ["/leases/home.lock"] })
  // Named held locks: the named one's bytes are exempt, another lock's unread bytes are not.
  const two = (bytes: unknown) => ({ leases: { "home.lock": { size: 0, bytes }, "other.lock": { size: 0, bytes } } })
  expect(unchanged(two({ unread: "EBUSY" }), two({ unread: "EBUSY" }), ["/leases/home.lock/bytes"]))
    .toEqual({ equal: true, unproved: ["/leases/home.lock/bytes"], unread: ["/leases/other.lock/bytes"] })
  expect(unchanged(lease({ unread: "EBUSY" }), lease({ unread: "EBUSY" }), ["/leases/home.lock/bytes"]).unread).toEqual([])
})

test.skipIf(process.platform !== "win32")("the controller reads a drive's own volume GUID, and refuses a path with no drive", () => {
  const read = vaultVolume(String.raw`${process.env.SystemRoot}\System32`)
  expect(read.drive.toUpperCase()).toBe(`${process.env.SystemRoot!.slice(0, 1).toUpperCase()}:`)
  expect(read.guid).toMatch(/^\\\\\?\\Volume\{[0-9a-fA-F-]{36}\}\\$/)
  expect(vaultVolume(String.raw`${read.drive}\fx-root`)).toEqual(read)
  expect(() => vaultVolume(String.raw`\\server\share\Vault`)).toThrow("drive-letter")
  expect(() => vaultVolume("Vault")).toThrow("drive-letter")
})

test("the native-folder refusal is N's own, for a raw base, another folder or a link to one; native's folder by any spelling passes", async () => {
  await scratch(async (root) => {
    // N's CLI entry, loaded by path so the core typecheck does not follow it; every call below ends in its input
    // refusal, before the helper module loads.
    const { run } = await import(path.resolve(import.meta.dir, "../../../../..", "cli/script/interlink-peer.ts"))
    const home = path.join(root, "Fixture")
    const [data, state, config] = ["data", "state", "config"].map((base) => path.join(home, base, "opencode"))
    for (const folder of [data!, state!, config!, path.join(home, "data", "elsewhere"), path.join(home, "xdg", "opencode")])
      await mkdir(folder, { recursive: true })
    const link = (target: string, at: string) => symlink(target, at, process.platform === "win32" ? "junction" : "dir")
    await link(data!, path.join(home, "data-alias"))
    await link(path.join(home, "data", "elsewhere"), path.join(home, "elsewhere-alias"))
    await mkdir(path.join(home, "linked"))
    await link(data!, path.join(home, "linked", "opencode"))
    const args = (values: Record<string, string>) => ["inspect", ...Object.entries({
      "--home-root": home, "--data-root": data!, "--state-root": state!, "--config-root": config!,
      "--database": path.join(data!, "Fixture.db"), "--vault": path.join(root, "Vault"), "--channel": "local", ...values,
    }).flat()]
    const message = (values: Record<string, string>) => run(args(values)).then(() => "ran", (error: Error) => error.message)
    const rawState = { "--state-root": path.join(home, "state") }
    // Invalid: the data root is refused with exactly the expected text.
    for (const value of [path.join(home, "data"), path.join(home, "data", "elsewhere"), path.join(home, "elsewhere-alias")])
      expect(await message({ ...rawState, "--data-root": value })).toBe(nativeFolderRefusal("--data-root", value))
    // Valid but different data roots pass the rule: the same call then refuses the raw state base instead.
    const variants = [path.join(home, "data-alias"), path.join(home, "linked", "opencode"), path.join(home, "xdg", "opencode"),
      ...(process.platform === "win32" ? [path.join(home, "DATA", "OPENCODE")] : [])]
    for (const value of variants)
      expect(await message({ ...rawState, "--data-root": value })).toBe(nativeFolderRefusal("--state-root", rawState["--state-root"]))
  })
})

test("the escape on a raw state base: no lookup there is unverifiable metadata; a decodable lookup for another home is noMatch", async () => {
  await scratch(async (root) => {
    const { run } = await import(path.resolve(import.meta.dir, "../../../../..", "cli/script/interlink-peer.ts"))
    const home = path.join(root, "Fixture")
    const base = path.join(home, "state")
    await mkdir(path.join(base, "opencode"), { recursive: true })
    const vault = path.join(root, "Vault")
    const disable = () => run(["disable-startup", "--home-root", home, "--state-root", base, "--vault", vault, "--channel", "local",
      "--confirm-stopped"]).then(() => "ran", (error: Error) => error.message)
    // The row's case: the raw base holds no lookup. The CLI does not apply the native-folder rule to the escape.
    expect(await disable()).toBe(unverifiedMetadata)
    expect((await readdir(base)).sort()).toEqual(["opencode"])
    // Undecodable bytes there are the same refusal.
    await writeFile(path.join(base, "interlink-peer.json"), "not metadata")
    expect(await disable()).toBe(unverifiedMetadata)
    // The confusable: a decodable reference naming another home reaches the comparison, so noMatch.
    await writeFile(path.join(base, "interlink-peer.json"), JSON.stringify({ format: 1, homeRoot: path.join(root, "Other"), vault,
      bindingID: "bnd_x", serviceID: "srv_x", homeGrantID: "grt_x", profileID: "prf_x" }))
    expect(await disable()).toBe(noMatch)
  })
  expect(await source("server/src/interlink-peer-startup.ts")).toContain(`throw new OperatorError("${unverifiedMetadata}")`)
})

test("an enroll receipt names its own bound data and state folders and lookup; another home's, or none, differ", async () => {
  const expected = { dataRoot: String.raw`C:\run\FixtureB\data\opencode`, stateRoot: String.raw`C:\run\FixtureB\state\opencode`,
    lookup: String.raw`C:\run\FixtureB\state\opencode\interlink-peer.json` }
  const receipt = { type: "enrolled", reused: false, reference: {}, bound: { dataRoot: expected.dataRoot, stateRoot: expected.stateRoot },
    lookup: expected.lookup }
  expect(receiptProblems(receipt, expected)).toEqual([])
  // A's folders in B's receipt, a lookup beside the wrong folder, or a receipt from before b4deb4ca31.
  expect(receiptProblems({ ...receipt, bound: { ...receipt.bound, dataRoot: String.raw`C:\run\FixtureA\data\opencode` } }, expected))
    .toEqual(["bound.dataRoot"])
  expect(receiptProblems({ ...receipt, bound: { ...receipt.bound, stateRoot: String.raw`C:\run\FixtureB\state` } }, expected))
    .toEqual(["bound.stateRoot"])
  expect(receiptProblems({ ...receipt, lookup: String.raw`C:\run\FixtureB\state\interlink-peer.json` }, expected)).toEqual(["lookup"])
  const { bound: _bound, lookup: _lookup, ...earlier } = receipt
  expect(receiptProblems(earlier, expected)).toEqual(["bound.dataRoot", "bound.stateRoot", "lookup"])
  // The fields read are N's own.
  const helper = await source("server/src/interlink-peer-helper.ts")
  expect(helper).toContain("const bound = { dataRoot: target.data, stateRoot: target.state }")
  expect(helper).toContain(`return { type: "enrolled" as const, ...result, bound, lookup: path.join(target.state, startup.lookupName) }`)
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
