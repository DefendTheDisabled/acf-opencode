// ACF: CP-ocp-114 (N-T-HELPER: the stopped-home helper's lease, publication-uncertainty and result contracts).
// The real store is wrapped by ./fixture/interlink-peer-store (fixture cuts and the labelled Windows walk stub).
import { expect, mock, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import * as fsPromises from "node:fs/promises"
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { peerStore, realOpen } from "./fixture/interlink-peer-store"
import { registrationLiveness } from "@opencode/client/service-liveness"
import { InterlinkNetworkBootstrap as Bootstrap } from "@opencode/core/acf/interlink/network/bootstrap"
import { InterlinkNetworkText as text } from "@opencode/core/acf/interlink/network/text"
import type { Reference } from "@opencode/core/acf/interlink/network/store"
import { Effect } from "effect"

const windows = process.platform === "win32"
/** The refusal of a vault inside the home names 1a's isolated-home requirement and both ways to meet it. */
const insideHome =
  "The vault must be outside the commissioned home and its copy roots. If this home contains the account's vault folder, as an account's profile folder does, networking in 1a needs an isolated home instead: the ACF launcher's home, or OpenCode's XDG config, data and state folders set inside one folder."
/** Windows case twins need an empty folder made case-sensitive (fsutil), a capability reported as a skip when absent. */
const caseSensitiveFolders =
  !windows ||
  (() => {
    // A folder this probe itself created, removed only if it did, and never recursively.
    let probe: string | undefined
    try {
      probe = mkdtempSync(path.join(tmpdir(), "peer-case-capability-"))
      return Bun.spawnSync(["fsutil.exe", "file", "setCaseSensitiveInfo", probe, "enable"]).exitCode === 0
    } catch {
      return false
    } finally {
      if (probe !== undefined) rmdirSync(probe)
    }
  })()

/** Test-only seams on the real file system: a two-party placement barrier, and a one-shot read fault on one file. */
const fsReal = { ...fsPromises }
const fsCuts: {
  barrier?: { lookup: string; waiting: (() => void)[]; arrived: number }
  afterLink?: (to: string) => void
  openFault?: string
  lstatFault?: string
  beforeOpen?: (file: string) => void
  beforeRealpath?: (file: string) => void
  /** One EACCES from realpath of this exact path. */
  realpathFault?: string
  /** Hold the nth listing of one folder until the gate opens: a helper paused at an awaited step. */
  pause?: { folder: string; nth: number; reached: () => void; gate: Promise<void> }
  /** Another creator's move just before the helper makes, or first looks at, this name. */
  beforeMkdir?: (folder: string) => void
  beforeLstat?: (file: string) => void
} = {}
const fault = (code: string) => Promise.reject(Object.assign(new Error("Fixture"), { code }))
mock.module("node:fs/promises", () => ({
  ...fsReal,
  link: async (from: string, to: string) => {
    const barrier = fsCuts.barrier
    if (barrier && to === barrier.lookup && from.includes(".stage-")) {
      barrier.arrived++
      await new Promise<void>((resolve) => {
        // A lone arrival proceeds after a bound, so a broken race fails its assertions rather than hanging.
        const timer = setTimeout(resolve, 10_000)
        barrier.waiting.push(() => {
          clearTimeout(timer)
          resolve()
        })
        if (barrier.waiting.length === 2) for (const release of barrier.waiting) release()
      })
    }
    await fsReal.link(from, to)
    fsCuts.afterLink?.(to)
  },
  open: (file: string, ...rest: unknown[]) => {
    fsCuts.beforeOpen?.(file)
    if (file !== fsCuts.openFault) return (fsReal.open as (...args: unknown[]) => Promise<unknown>)(file, ...rest)
    fsCuts.openFault = undefined
    return fault("EPERM")
  },
  realpath: (file: string, ...rest: unknown[]) => {
    fsCuts.beforeRealpath?.(file)
    if (file === fsCuts.realpathFault) {
      fsCuts.realpathFault = undefined
      return fault("EACCES")
    }
    return (fsReal.realpath as (...args: unknown[]) => Promise<unknown>)(file, ...rest)
  },
  readdir: async (folder: string, ...rest: unknown[]) => {
    const pause = fsCuts.pause
    if (pause && folder === pause.folder && --pause.nth === 0) {
      fsCuts.pause = undefined
      pause.reached()
      await pause.gate
    }
    return (fsReal.readdir as (...args: unknown[]) => Promise<unknown>)(folder, ...rest)
  },
  mkdir: (folder: string, ...rest: unknown[]) => {
    fsCuts.beforeMkdir?.(folder)
    return (fsReal.mkdir as (...args: unknown[]) => Promise<unknown>)(folder, ...rest)
  },
  lstat: (file: string, ...rest: unknown[]) => {
    fsCuts.beforeLstat?.(file)
    if (file !== fsCuts.lstatFault) return (fsReal.lstat as (...args: unknown[]) => Promise<unknown>)(file, ...rest)
    fsCuts.lstatFault = undefined
    return fault("EACCES")
  },
}))
const { run } = await import("../src/interlink-peer-helper")
const { InterlinkPeer } = await import("../src/interlink-peer")
type Target = Parameters<typeof run>[1]
const icacls = (file: string, ...args: string[]) => {
  const child = Bun.spawnSync(["icacls", file, ...args], { stdout: "pipe", stderr: "pipe" })
  if (child.exitCode !== 0) throw new Error(`icacls exited ${child.exitCode}`)
}
const widen = async (file: string) => (windows ? icacls(file, "/grant", "*S-1-5-32-545:(R)") : chmod(file, 0o644))

/** Fault the registry publication only: the writer's guarded replacement, not a key or lease diagnostic write. */
const inPublication = () => (new Error().stack ?? "").includes("commitHeld")

async function home(root: string, label: string): Promise<Target & { lookup: string }> {
  const base = path.join(root, label)
  const dirs = ["state", "data", "config"].map((name) => path.join(base, name, "opencode"))
  for (const dir of dirs) await mkdir(dir, { recursive: true })
  const [state, data, config] = await Promise.all(dirs.map((dir) => realpath(dir)))
  const database = path.join(data, "Fixture.db")
  await writeFile(path.join(config, "service-local.json"), JSON.stringify({ env: { OPENCODE_DB: database } }))
  return {
    home: await realpath(base),
    state,
    data,
    config,
    database,
    vault: path.join(root, "Fixture-vault"),
    channel: "local",
    configFiles: ["service-local.json"],
    registrations: ["service-local.json"],
    lookup: path.join(state, "interlink-peer.json"),
  }
}

function check(name: string, perform: (root: string) => Promise<void>, skip = false) {
  test.skipIf(skip)(name, async () => {
    const root = await mkdtemp(path.join(await realpath(tmpdir()), "Fixture-peer-helper-"))
    // Windows success paths in this file use the labelled test-only walk stub; custody tests turn it off.
    peerStore.stubWalk = true
    try {
      await perform(root)
    } finally {
      peerStore.cut = undefined
      peerStore.stubWalk = false
      fsCuts.barrier = fsCuts.afterLink = fsCuts.openFault = fsCuts.lstatFault = fsCuts.beforeOpen = undefined
      fsCuts.beforeRealpath = fsCuts.pause = fsCuts.realpathFault = fsCuts.beforeMkdir = fsCuts.beforeLstat = undefined
      if (!windows) await chmod(root, 0o700)
      await rm(root, { recursive: true, force: true })
    }
  })
}

/** Windows' chain (the fixture's own folder inheriting scratch) is unsafe; Linux's lane chain is safe. */
const custody = (root: string) =>
  windows
    ? {
        type: "unsafe" as const,
        path: expect.stringMatching(new RegExp(`\\\\${path.basename(root)}$`, "i")) as string,
        problem: unsafe,
      }
    : { type: "safe" as const }
const unsafe = "other accounts can write to the ancestor"

async function refusal(promise: Promise<unknown>) {
  return promise.then(
    (value) => {
      throw new Error(`Expected a refusal, got ${JSON.stringify(value)}`)
    },
    (error: Error) => error.message,
  )
}
const exists = (file: string) =>
  readFile(file).then(
    () => true,
    () => false,
  )
const digest = async (file: string) =>
  createHash("sha256")
    .update(await readFile(file))
    .digest("hex")

check("N-T-HELPER: exact results; receipts claim persistence only, never K completion", async (root) => {
  const a = await home(root, "Fixture-A")
  const enrolled = await run("enroll", a)
  const reference = JSON.parse(await readFile(a.lookup, "utf8"))
  expect(enrolled).toEqual({
    type: "enrolled",
    reference,
    generation: "1",
    reused: false,
    // The vault's first enrollment creates the account's identity; the operator sees which.
    accountIdentity: "created",
    // The folders bound and the file written, resolved, so an operator can check them against the target's launch roots.
    bound: { dataRoot: a.data, stateRoot: a.state },
    lookup: a.lookup,
  })
  expect(reference).toEqual({
    format: 1,
    homeRoot: a.home,
    vault: await realpath(a.vault),
    bindingID: expect.stringMatching(/^bnd_/),
    serviceID: expect.any(String),
    homeGrantID: expect.stringMatching(/^grt_/),
    profileID: expect.any(String),
  })
  const registry = path.join(await realpath(a.vault), "registry.json")
  const leases = path.join(await realpath(a.vault), "leases")
  const before = { registry: await digest(registry), leases: (await readdir(leases)).sort() }
  expect((await run("inspect", a)) as unknown).toEqual({
    type: "inspected",
    target: {
      homeRoot: a.home,
      dataRoot: a.data,
      stateRoot: a.state,
      configRoot: a.config,
      database: a.database,
      vault: a.vault,
      channel: "local",
    },
    databaseObservation:
      "This database path is the one declared here; native startup may resolve another from its saved configuration or launch environment. The peer link does not bind the database.",
    savedDatabase: { type: "consistent" },
    serviceID: reference.serviceID,
    homeGrantID: reference.homeGrantID,
    generation: "1",
    observation: "The reference matches its verified home grant.",
    custody: custody(root),
    reference: "present",
    lookup: a.lookup,
  })
  expect({ registry: await digest(registry), leases: (await readdir(leases)).sort() }).toEqual(before)
  expect(await run("renew", a)).toEqual({
    type: "renewed",
    generation: "2",
    homeGrantID: reference.homeGrantID,
    serviceID: reference.serviceID,
  })
  const retired: unknown = await run("retire", a, reference.homeGrantID)
  expect(retired).toEqual({
    type: "retired",
    serviceID: reference.serviceID,
    homeGrantID: reference.homeGrantID,
    endRecordID: expect.any(String),
    revokedAt: expect.any(Number),
    generation: "3",
    observation: "Signed retirement in the local registry only; no K completion or process state is proved.",
    savedDatabase: { type: "consistent" },
  })
  expect(JSON.parse(await readFile(a.lookup, "utf8"))).toEqual(reference) // K first sees the end at next boot.
  expect((await run("inspect", a)) as object).toMatchObject({
    observation: "The signed end is retained; no K completion or process state is proved.",
  })
})

check("N-T-PUBLISH: a fault before replacement publishes nothing and leaves no reference", async (root) => {
  const a = await home(root, "Fixture-A")
  peerStore.cut = (name) => {
    if (name === "before-replace" && inPublication()) throw new Error("Fixture pre-replace fault")
  }
  expect(await refusal(run("enroll", a))).toBe(
    "The stopped-home helper could not complete the exact target operation. Inspect before retrying.",
  )
  expect(await exists(a.lookup)).toBe(false)
  expect(await exists(path.join(await realpath(a.vault), "registry.json"))).toBe(false)
  peerStore.cut = undefined
  expect(await run("enroll", a)).toMatchObject({ type: "enrolled", generation: "1", reused: false })
})

check(
  "N-T-PUBLISH: after replacement, the observed generation is reported and no reference is installed",
  async (root) => {
    const a = await home(root, "Fixture-A"),
      b = await home(root, "Fixture-B")
    await run("enroll", a)
    peerStore.cut = (name) => {
      if (name === "after-replace" && inPublication()) throw new Error("Fixture post-replace fault")
    }
    expect(await refusal(run("enroll", b))).toBe(
      "Registry publication durability could not be confirmed; observed generation 2. Inspect before retrying.",
    )
    expect(await exists(b.lookup)).toBe(false)
    peerStore.cut = undefined
    // Inspect tells this visible, unreferenced grant apart from a never-enrolled home in the same vault.
    const c = await home(root, "Fixture-C")
    expect(await run("inspect", b)).toMatchObject({
      reference: "absent",
      unreferenced: {
        type: "unreferenced",
        generation: "2",
        observation: expect.stringContaining("Enroll again naming this vault to reuse it"),
      },
    })
    expect(await run("inspect", c)).toMatchObject({
      reference: "absent",
      unreferenced: { type: "none", generation: "2" },
    })
    const d = { ...(await home(root, "Fixture-D")), vault: path.join(root, "Fixture-no-vault") }
    expect(await run("inspect", d)).toMatchObject({ reference: "absent", authority: { type: "absent" } })
    expect(existsSync(d.vault)).toBe(false)
    // The complete visible generation is recovered by reuse, never by a guessed or retried mutation.
    const recovered = await run("enroll", b)
    expect(recovered).toMatchObject({ type: "enrolled", generation: "2", reused: true })
    expect(JSON.parse(await readFile(b.lookup, "utf8"))).toEqual((recovered as { reference: unknown }).reference)
  },
)

check(
  "N-T-PUBLISH: an uncertain retirement keeps its persisted end; a repeat returns that original end",
  async (root) => {
    const a = await home(root, "Fixture-A")
    const { reference } = (await run("enroll", a)) as { reference: { homeGrantID: string } }
    peerStore.cut = (name) => {
      if (name === "after-replace" && inPublication()) throw new Error("Fixture post-replace fault")
    }
    expect(await refusal(run("retire", a, reference.homeGrantID))).toBe(
      "Registry publication durability could not be confirmed; observed generation 2. Inspect before retrying.",
    )
    peerStore.cut = undefined
    const first = await run("retire", a, reference.homeGrantID)
    expect(first).toMatchObject({ type: "retired", generation: "2" })
    expect(await run("retire", a, reference.homeGrantID)).toEqual(first)
  },
)

check(
  "N-T-HELPER: concurrent first enrollments into two vaults leave one reference and a named, retirable orphan",
  async (root) => {
    const a = await home(root, "Fixture-A")
    const other = { ...a, vault: path.join(root, "Fixture-vault-2") }
    const won = (await run("enroll", a)) as { reference: { homeGrantID: string } }
    const winner = await readFile(a.lookup)
    // The race: the loser reads no reference, then the winner's placement lands after the loser's registry write.
    await rm(a.lookup)
    peerStore.cut = (name) => {
      if (name === "after-replace" && inPublication()) writeFileSync(a.lookup, winner)
    }
    const message = await refusal(run("enroll", other))
    peerStore.cut = undefined
    const orphan = /The fresh grant (grt_\S+) in vault/.exec(message)?.[1] ?? "missing"
    expect(message).toBe(
      `Startup metadata changed after the registry write; no new reference was placed. Inspect this home. The fresh grant ${orphan} in vault ${JSON.stringify(await realpath(other.vault))} was never referenced; retire it with retire --grant ${orphan} naming that vault.`,
    )
    expect([await readFile(a.lookup), orphan === won.reference.homeGrantID]).toEqual([winner, false])
    expect(await run("inspect", other)).toMatchObject({
      reference: "names-another-vault",
      unreferenced: {
        type: "unreferenced",
        homeGrantID: orphan,
        observation: expect.stringContaining(`retire it with retire --grant ${orphan} naming this vault`),
      },
    })
    // Neither a new nor an extended identity may use the alternate vault.
    expect(await refusal(run("renew", other))).toContain("names a different vault")
    expect(await run("retire", other, orphan)).toMatchObject({ type: "retired", homeGrantID: orphan })
    expect(await run("inspect", other)).toMatchObject({ unreferenced: { type: "none" } })
    expect(await run("inspect", a)).toMatchObject({
      reference: "present",
      homeGrantID: won.reference.homeGrantID,
      observation: "The reference matches its verified home grant.",
    })
  },
)

check(
  "N-T-HELPER: two real first enrollments into two vaults meet at placement; one wins, the loser names its grant",
  async (root) => {
    const a = await home(root, "Fixture-A")
    const vaults = [path.join(root, "Fixture-vault-1"), path.join(root, "Fixture-vault-2")]
    const barrier = (fsCuts.barrier = { lookup: a.lookup, waiting: [], arrived: 0 })
    const settled = await Promise.allSettled(vaults.map((vault) => run("enroll", { ...a, vault })))
    fsCuts.barrier = undefined
    expect(barrier.arrived).toBe(2) // Both passed the before-check and attempted the exclusive link.
    expect(settled.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"])
    const won = settled.findIndex((result) => result.status === "fulfilled")
    const winner = { ...a, vault: vaults[won] },
      loser = { ...a, vault: vaults[1 - won] }
    const { reference } = (settled[won] as PromiseFulfilledResult<{ reference: { homeGrantID: string } }>).value
    const message = ((settled[1 - won] as PromiseRejectedResult).reason as Error).message
    const orphan = /The fresh grant (grt_\S+) in vault/.exec(message)?.[1] ?? "missing"
    expect(message).toBe(
      `Another reference was placed concurrently; no new reference was placed. The fresh grant ${orphan} in vault ${JSON.stringify(await realpath(loser.vault))} was never referenced; retire it with retire --grant ${orphan} naming that vault.`,
    )
    const lookup = await readFile(a.lookup)
    expect(JSON.parse(lookup.toString("utf8"))).toEqual(reference)
    expect(await run("inspect", loser)).toMatchObject({
      reference: "names-another-vault",
      unreferenced: { type: "unreferenced", homeGrantID: orphan },
    })
    // A reference rewritten between its two reads in one inspection withholds the retirement advice.
    let opens = 0
    fsCuts.beforeOpen = (file) => {
      if (file === a.lookup && ++opens === 2) writeFileSync(a.lookup, JSON.stringify(reference, null, 2) + "\n")
    }
    expect(await run("inspect", loser)).toMatchObject({
      reference: "names-another-vault",
      authority: { type: "unavailable", observation: "The reference changed during this inspection." },
    })
    fsCuts.beforeOpen = undefined
    expect(opens).toBe(2)
    await writeFile(a.lookup, lookup)
    expect(await run("retire", loser, orphan)).toMatchObject({ type: "retired", homeGrantID: orphan })
    expect(await readFile(a.lookup)).toEqual(lookup)
    expect(await run("inspect", winner)).toMatchObject({
      reference: "present",
      homeGrantID: reference.homeGrantID,
      observation: "The reference matches its verified home grant.",
    })
    // Another spelling of the winner's vault is the same vault, never an orphan: the opposite of the loser above.
    const alias = path.join(root, "Fixture-vault-alias")
    await symlink(await realpath(winner.vault), alias, windows ? "junction" : "dir")
    expect(await run("inspect", { ...winner, vault: alias })).toMatchObject({
      reference: "present",
      homeGrantID: reference.homeGrantID,
    })
    expect(await run("renew", { ...winner, vault: alias })).toMatchObject({
      type: "renewed",
      homeGrantID: reference.homeGrantID,
    })
  },
)

check(
  "N-T-HELPER: a placed but unverified reference never directs retirement; a stop before placement does",
  async (root) => {
    const a = await home(root, "Fixture-A")
    // The exclusive placement succeeds, then its readback fails once.
    fsCuts.afterLink = (to) => void (to === a.lookup && (fsCuts.openFault = a.lookup))
    const unverified = await refusal(run("enroll", a))
    fsCuts.afterLink = undefined
    const placed = JSON.parse(await readFile(a.lookup, "utf8")) as { homeGrantID: string }
    expect(unverified).toBe(
      `The new reference was placed but could not be verified. Inspect this home. The fresh grant ${placed.homeGrantID} in vault ${JSON.stringify(await realpath(a.vault))} may be the one the lookup names; inspect this home and that vault before retiring anything.`,
    )
    expect(await run("inspect", a)).toMatchObject({ reference: "present", homeGrantID: placed.homeGrantID })
    // Opposite: a registration appearing after the registry write stops before placement; that grant is retirable.
    const b = await home(root, "Fixture-B")
    const registration = path.join(b.state, "service-local.json")
    peerStore.cut = (name) => {
      if (name === "after-replace" && inPublication()) writeFileSync(registration, "{}")
    }
    const stopped = await refusal(run("enroll", b))
    peerStore.cut = undefined
    const id = /The fresh grant (grt_\S+) in vault/.exec(stopped)?.[1] ?? "missing"
    expect(stopped).toBe(
      `The target's service registration ${JSON.stringify(registration)} is present, and the process it records is not proved gone, so this home is not proved stopped. If its service is running, stop it through its own lifecycle procedure, then retry; this helper stops nothing and removes no registration. A registration it cannot judge (not a regular file, unreadable, not in a registration's shape, naming a process this account may not query, or replaced while it was judged) refuses the same way: check that file and its service by hand. The fresh grant ${id} in vault ${JSON.stringify(await realpath(b.vault))} was never referenced; retire it with retire --grant ${id} naming that vault.`,
    )
    expect(await exists(b.lookup)).toBe(false)
    await rm(registration)
    expect(await run("inspect", b)).toMatchObject({ unreferenced: { type: "unreferenced", homeGrantID: id } })
  },
)

check(
  "N-T-HELPER: a crashed service's registration, whose recorded process is gone, leaves the home stopped; a live one among them refuses",
  async (root) => {
    const a = await home(root, "Fixture-A")
    const named = path.join(a.state, "service-local.json")
    const another = path.join(a.state, "service.json")
    const ended = Bun.spawn([process.execPath, "--version"], { stdout: "ignore", stderr: "ignore", windowsHide: true })
    await ended.exited
    const recorded = (pid: number) => JSON.stringify({ url: "http://127.0.0.1:1", pid })
    const notProved = (file: string) =>
      `The target's service registration ${JSON.stringify(file)} is present, and the process it records is not proved gone`
    // Invalid: the recorded process is alive. Nothing is made.
    await writeFile(named, recorded(process.pid))
    expect(await refusal(run("enroll", a))).toStartWith(notProved(named))
    expect([await exists(a.lookup), await exists(a.vault)]).toEqual([false, false])
    // Valid but different: the service crashed and left its registration, as did another channel's. Enroll, renew and
    // retire proceed (repair-permissions runs the same check), and both registrations are left as they were.
    await writeFile(named, recorded(ended.pid))
    await writeFile(another, recorded(ended.pid))
    expect([await registrationLiveness(named), await registrationLiveness(another)]).toEqual(["dead", "dead"])
    const { reference } = (await run("enroll", a)) as { reference: Reference }
    expect(await run("renew", a)).toMatchObject({ type: "renewed" })
    // Invalid: one live registration among the dead refuses, the other channel's included; nothing changes.
    await writeFile(another, recorded(process.pid))
    const lookup = await readFile(a.lookup)
    expect(await refusal(run("renew", a))).toStartWith(notProved(another))
    expect(await refusal(run("retire", a, reference.homeGrantID))).toStartWith(notProved(another))
    expect((await readFile(a.lookup)).equals(lookup)).toBe(true)
    // Dead again: retirement proceeds.
    await writeFile(another, recorded(ended.pid))
    expect(await registrationLiveness(another)).toBe("dead")
    expect(await run("retire", a, reference.homeGrantID)).toMatchObject({ type: "retired" })
    expect([await readFile(named, "utf8"), await readFile(another, "utf8")]).toEqual([
      recorded(ended.pid),
      recorded(ended.pid),
    ])
  },
)

check("N-T-HELPER: inspect reports each observation alone and never an absence it did not observe", async (root) => {
  const a = await home(root, "Fixture-A"),
    b = await home(root, "Fixture-B")
  const { reference } = (await run("enroll", a)) as { reference: { homeGrantID: string } }
  // A contradicting saved database is reported beside the other observations, not instead of them.
  const config = path.join(a.config, "service-local.json")
  const saved = await readFile(config)
  await writeFile(config, JSON.stringify({ env: { OPENCODE_DB: path.join(a.data, "Other.db") } }))
  expect(await run("inspect", a)).toMatchObject({
    savedDatabase: {
      type: "unavailable",
      observation: "The target's saved configuration does not establish the declared database path",
    },
    reference: "present",
    homeGrantID: reference.homeGrantID,
    custody: custody(root),
  })
  await writeFile(config, saved)
  // An unverifiable reference attributes no grant, either as named or as unreferenced.
  const lookup = await readFile(a.lookup)
  await writeFile(a.lookup, "{")
  expect(await run("inspect", a)).toMatchObject({
    savedDatabase: { type: "consistent" },
    reference: "unverifiable",
    custody: custody(root),
    authority: {
      type: "unavailable",
      observation: "Which grant the reference names is unproved, so no grant here is classified.",
    },
  })
  await writeFile(a.lookup, lookup)
  // A vault whose presence could not be read is unavailable, never reported absent.
  fsCuts.lstatFault = a.vault
  expect(await run("inspect", a)).toMatchObject({ reference: "present", authority: { type: "unavailable" } })
  expect(fsCuts.lstatFault).toBeUndefined()
  // Control: with the registry guard present, a never-enrolled home in this vault has no grant.
  expect(await run("inspect", b)).toMatchObject({
    reference: "absent",
    unreferenced: { type: "none", generation: "1" },
  })
  // Without the guard the registry was not read, so neither absence nor the named grant is reported.
  const guard = path.join(await realpath(a.vault), "registry.lock")
  await rm(guard)
  const missing = { type: "unavailable", observation: expect.stringContaining("registry guard is missing") }
  expect(await run("inspect", b)).toMatchObject({ reference: "absent", authority: missing })
  expect(await run("inspect", a)).toMatchObject({ reference: "present", authority: missing })
  expect(existsSync(guard)).toBe(false) // Inspect creates nothing.
})

check("N-T-HELPER: the vault's location, opened store and locator are one resolved folder", async (root) => {
  const a = await home(root, "Fixture-A"),
    b = await home(root, "Fixture-B")
  const link = (target: string, name: string) => symlinkSync(target, name, windows ? "junction" : "dir")
  // An apparent vault outside the home that resolves inside it is refused before anything is created there.
  const inside = path.join(a.home, "Fixture-inside")
  await mkdir(inside)
  const alias = path.join(root, "Fixture-vault-alias")
  link(inside, alias)
  expect(await refusal(run("enroll", { ...a, vault: alias }))).toBe(insideHome)
  expect([await readdir(inside), await exists(a.lookup)]).toEqual([[], false])
  // An alias retargeted after resolution: the grant and its locator stay with the folder actually opened.
  const first = path.join(root, "Fixture-vault-1"),
    second = path.join(root, "Fixture-vault-2")
  await run("enroll", { ...b, vault: first })
  await mkdir(second)
  unlinkSync(alias)
  link(first, alias)
  let retargeted = false
  peerStore.cut = (name) => {
    if (name !== "vault-resolved" || retargeted) return
    retargeted = true
    unlinkSync(alias)
    link(second, alias)
  }
  const { reference } = (await run("enroll", { ...a, vault: alias })) as {
    reference: { vault: string; homeGrantID: string }
  }
  peerStore.cut = undefined
  expect([retargeted, reference.vault]).toEqual([true, await realpath(first)])
  expect(JSON.parse(await readFile(a.lookup, "utf8"))).toEqual(reference)
  expect(await readdir(second)).toEqual([])
  // Inspect through a parent alias retargeted mid-inspection still matches the reference to the store it opened.
  const parent = path.join(root, "Fixture-parent-alias")
  link(root, parent)
  fsCuts.beforeOpen = (file) => {
    if (file !== a.lookup) return
    fsCuts.beforeOpen = undefined
    unlinkSync(parent)
    link(second, parent)
  }
  expect(await run("inspect", { ...a, vault: path.join(parent, "Fixture-vault-1") })).toMatchObject({
    reference: "present",
    homeGrantID: reference.homeGrantID,
  })
  expect(fsCuts.beforeOpen).toBeUndefined()
  // A vault moved with an alias left at its recorded path is still the same vault, by real path, before it opens.
  const moved = path.join(root, "Fixture-vault-1-moved")
  await fsReal.rename(first, moved)
  link(moved, first)
  expect(await run("renew", { ...b, vault: moved })).toMatchObject({ type: "renewed" })
  // Moved without an alias, the reference names this very grant through a stale locator: not an orphan.
  const c = await home(root, "Fixture-C")
  const old = path.join(root, "Fixture-vault-c"),
    relocated = path.join(root, "Fixture-vault-c-moved")
  await run("enroll", { ...c, vault: old })
  await fsReal.rename(old, relocated)
  expect(await run("inspect", { ...c, vault: relocated })).toMatchObject({
    reference: "names-another-vault",
    authority: { type: "unavailable", observation: expect.stringContaining("Do not retire the grant as unreferenced") },
  })
})

check(
  "N-T-HELPER: a vault parent named in another case is that folder for every action and the start; another parent is not",
  async (root) => {
    const a = await home(root, "Fixture-A")
    const paths = { home: a.home, data: a.data, state: a.state }
    // The shared ACF layout: another program made the folder `ACF\Interlink`; the operator names `ACF\interlink\vault`.
    const shared = path.join(root, "ACF", "Interlink")
    await mkdir(shared, { recursive: true })
    const declared = { ...a, vault: path.join(root, "ACF", "interlink", "vault") }
    // A truly different folder beside it.
    const different = path.join(root, "ACF", "Interlinked")
    await mkdir(different)
    const elsewhere = { ...a, vault: path.join(different, "vault") }
    if (!windows) {
      // Where the namespace keeps case, the declared parent is another folder, and absent: refused with the true
      // reason (`ACF` is not the Linux convention `acf`, so enrollment makes nothing), nothing made.
      expect(await refusal(run("enroll", declared))).toStartWith(
        `The folder ${JSON.stringify(path.join(root, "ACF", "interlink"))} does not exist.`,
      )
      expect([await readdir(shared), existsSync(a.lookup)]).toEqual([[], false])
      return
    }
    const enrolled = (await run("enroll", declared)) as { reference: Reference }
    // The locator is the folder's own spelling on disk, which every later spelling of it resolves to.
    expect(enrolled.reference.vault).toBe(await realpath(path.join(shared, "vault")))
    expect(enrolled.reference.vault.includes(`${path.sep}Interlink${path.sep}`)).toBe(true)
    const started = async () => {
      const prepared = await Bootstrap.prepare(enrolled.reference, paths, a.database)
      if ("vault" in prepared) Bootstrap.abandon(prepared)
      return "vault" in prepared ? "prepared" : (prepared as Bootstrap.Fixed).fact
    }
    expect(await started()).toBe("prepared")
    expect(await run("renew", declared)).toMatchObject({ type: "renewed" })
    expect(await run("inspect", declared)).toMatchObject({
      reference: "present",
      homeGrantID: enrolled.reference.homeGrantID,
    })
    // Opposite: a truly different parent extends nothing and creates nothing.
    for (const action of ["enroll", "renew"] as const)
      expect([action, await refusal(run(action, elsewhere))]).toEqual([
        action,
        "The exact home's existing reference names a different vault, or one not proved to be this one; no alternate lease or identity was accepted",
      ])
    expect(await refusal(run("retire", elsewhere, enrolled.reference.homeGrantID))).toBe(
      "The private store folder could not be resolved",
    )
    expect(await readdir(different)).toEqual([])
    // The startup escape, given the vault as the CLI's recovery target resolves it, disables and restores exactly.
    const startup = await import("../src/interlink-peer-startup")
    const escape = async (action: "disable-startup" | "enable-startup") =>
      startup.recover(
        action,
        {
          home: a.home,
          state: a.state,
          vault: await realpath(declared.vault).catch(() => declared.vault),
          channel: "local",
          registrations: a.registrations,
        },
        true,
      )
    const original = await readFile(a.lookup)
    expect(await escape("disable-startup")).toMatchObject({ kind: "disabled-startup" })
    await escape("enable-startup")
    expect((await readFile(a.lookup)).equals(original)).toBe(true)
    // After enrollment, the shared folder renamed in case only is still this vault to the start and the helper.
    const upper = path.join(root, "ACF", "INTERLINK")
    await rename(shared, `${shared}-step`)
    await rename(`${shared}-step`, upper)
    expect(await started()).toBe("prepared")
    expect(await run("renew", declared)).toMatchObject({ type: "renewed" })
    const current = await readFile(a.lookup)
    expect(await escape("disable-startup")).toMatchObject({ kind: "disabled-startup" })
    await escape("enable-startup")
    expect((await readFile(a.lookup)).equals(current)).toBe(true)
    // Opposite: renamed away, the recorded vault is gone and the start's links are off, the vault fact named.
    const moved = path.join(root, "ACF", "Interlink-moved")
    await rename(upper, moved)
    expect(await refusal(escape("disable-startup"))).toBe(
      "No matching disabled marker or enrollment reference for this action",
    )
    expect((await readFile(a.lookup)).equals(current)).toBe(true)
    expect(await started()).toMatchObject({
      type: "unavailable",
      failure: {
        cause: "vault",
        observation: text.failure("vault", "The private store folder could not be resolved"),
      },
    })
    await rename(moved, shared)
    expect(await run("retire", declared, enrolled.reference.homeGrantID)).toMatchObject({ type: "retired" })
  },
)

check(
  "N-T-HELPER: a reuse proves the home key loads and names the account identity; a lost or unreadable key is not reused",
  async (root) => {
    const a = await home(root, "Fixture-A"),
      b = await home(root, "Fixture-B")
    expect(await run("enroll", a)).toMatchObject({ reused: false, accountIdentity: "created" })
    const keys = path.join(await realpath(a.vault), "keys")
    const before = new Set(await readdir(keys))
    const second = (await run("enroll", b)) as { reference: Reference }
    // The second home's grant is new; the account's identity, the vault's enroll signer, is the one already made.
    expect(second).toMatchObject({ reused: false, accountIdentity: "reused" })
    const added = (await readdir(keys)).filter((name) => !before.has(name))
    expect(added.length).toBe(1)
    const keyB = path.join(keys, added[0])
    // Valid: a lost public reference whose key is present is recovered by reuse, byte for byte.
    const original = await readFile(a.lookup)
    await rm(a.lookup)
    expect(await run("enroll", a)).toMatchObject({ reused: true, accountIdentity: "reused" })
    expect((await readFile(a.lookup)).equals(original)).toBe(true)
    const id = second.reference.homeGrantID
    const lookupB = await readFile(b.lookup)
    const notProved = (observed: string) => {
      expect(observed).toStartWith(`This home's existing grant ${id} could not be proved reusable (`)
      expect(observed).toEndWith(
        `so it was not reused; no grant or public reference was changed. Check the vault (repair-permissions restores damaged permissions), then enroll again. This refusal alone is no reason to retire the grant; retire it with retire --grant ${id}, then enroll again, only when its home key is known to be lost, damaged beyond repair or exposed.`,
      )
    }
    // Not found, but not the key: the registry gone between the snapshot and the reuse's own reread is no lost key, so
    // retirement is not advised; restored, the same grant is reused with its key intact.
    const registry = path.join(await realpath(a.vault), "registry.json")
    let moved = false
    peerStore.cut = (name) => {
      if (name !== "guard-acquired" || moved || !(new Error().stack ?? "").includes("snapshotKey")) return
      moved = true
      renameSync(registry, `${registry}.away`)
    }
    notProved(await refusal(run("enroll", b)))
    peerStore.cut = undefined
    expect(moved).toBe(true)
    renameSync(`${registry}.away`, registry)
    expect(await run("enroll", b)).toMatchObject({ reused: true, accountIdentity: "reused" })
    // Invalid, repairable: a key the start could not load is named, with repair before retirement.
    await widen(keyB)
    notProved(await refusal(run("enroll", b)))
    // Invalid, lost: no reuse claim, no reference change; retirement then a fresh grant is the way back.
    await rm(keyB, { force: true })
    expect(await refusal(run("enroll", b))).toBe(
      `This home's existing grant ${id} has lost its home key, so it was not reused. Retire it with retire --grant ${id}, then enroll again.`,
    )
    expect((await readFile(b.lookup)).equals(lookupB)).toBe(true)
    expect(await run("retire", b, id)).toMatchObject({ type: "retired" })
    const fresh = (await run("enroll", b)) as { reference: Reference }
    expect(fresh).toMatchObject({ reused: false, accountIdentity: "reused" })
    expect(fresh.reference.homeGrantID).not.toBe(id)
  },
)

check("N-T-ESCAPE: a recorded vault that cannot be read refuses, naming it; a readable one proceeds", async (root) => {
  const a = await home(root, "Fixture-A")
  const enrolled = (await run("enroll", a)) as { reference: Reference }
  const startup = await import("../src/interlink-peer-startup")
  const target = {
    home: a.home,
    state: a.state,
    vault: enrolled.reference.vault,
    channel: "local",
    registrations: a.registrations,
  }
  const original = await readFile(a.lookup)
  fsCuts.realpathFault = enrolled.reference.vault
  expect(await refusal(startup.recover("disable-startup", target, true))).toBe(
    `The recorded vault ${JSON.stringify(enrolled.reference.vault)} could not be read to compare with --vault`,
  )
  expect(fsCuts.realpathFault).toBeUndefined()
  expect((await readFile(a.lookup)).equals(original)).toBe(true)
  expect(await startup.recover("disable-startup", target, true)).toMatchObject({ kind: "disabled-startup" })
  await startup.recover("enable-startup", target, true)
  expect((await readFile(a.lookup)).equals(original)).toBe(true)
})

check(
  "N-T-HELPER: enrollment makes a fresh account's missing ACF/interlink tail only, under a safe folder of its own, after every read-only check",
  async (root) => {
    const a = await home(root, "Fixture-A"),
      b = await home(root, "Fixture-B"),
      c = await home(root, "Fixture-C")
    const base = path.join(root, "Fixture-base")
    await mkdir(base)
    const [acf, interlink] = windows ? ["ACF", "interlink"] : ["acf", "interlink"]
    const tail = path.join(base, acf)
    const at = (target: Target, vault: string) => ({ ...target, vault })
    // Read-only refusals come first: a live registration refuses and nothing is made.
    await writeFile(path.join(a.state, "service-local.json"), "{}")
    expect(await refusal(run("enroll", at(a, path.join(tail, interlink, "vault"))))).toContain("registration")
    expect(await readdir(base)).toEqual([])
    await rm(path.join(a.state, "service-local.json"))
    // Not the convention: the true reason, the nearest missing folder named, nothing made.
    for (const [vault, absent] of [
      [path.join(base, "Other", interlink, "vault"), path.join(base, "Other")],
      [path.join(base, acf, "other", "vault"), path.join(base, acf)],
      [path.join(root, "Fixture-missing", acf, interlink, "vault"), path.join(root, "Fixture-missing")],
    ])
      expect(await refusal(run("enroll", at(a, vault)))).toStartWith(
        `The folder ${JSON.stringify(absent)} does not exist.`,
      )
    expect(await readdir(base)).toEqual([])
    // Unsafe nearest folder: refused before anything is made (Linux: group-writable; Windows: the real scratch walk).
    if (windows) peerStore.stubWalk = false
    else await chmod(base, 0o775)
    expect(await refusal(run("enroll", at(a, path.join(tail, interlink, "vault"))))).toContain(
      windows ? "other accounts can write to the ancestor" : "if that group is yours alone, run chmod g-w",
    )
    expect(await readdir(base)).toEqual([])
    if (windows) peerStore.stubWalk = true
    else await chmod(base, 0o755)
    // Valid: the missing tail is made, then the vault, and the grant enrolled there. An ordinary umask, so 0700 is
    // the helper's own choice rather than a restrictive mask's.
    const mask = windows ? undefined : process.umask(0o022)
    const enrolled = (await run("enroll", at(a, path.join(tail, interlink, "vault"))).finally(() => {
      if (mask !== undefined) process.umask(mask)
    })) as { reference: Reference }
    expect(enrolled.reference.vault).toBe(await realpath(path.join(tail, interlink, "vault")))
    if (!windows)
      for (const folder of [tail, path.join(tail, interlink)])
        expect([folder, (await stat(folder)).mode & 0o777]).toEqual([folder, 0o700])
    // Valid, partial: an existing first level (Windows: in another case) is kept as it is; only the rest is made.
    const other = path.join(root, "Fixture-other-base")
    const existing = path.join(other, windows ? "acf" : acf)
    await mkdir(existing, { recursive: true })
    if (!windows) await chmod(existing, 0o755)
    const declared = path.join(other, acf, interlink, "vault")
    const second = (await run("enroll", at(b, declared))) as { reference: Reference }
    expect(second.reference.vault).toBe(path.join(await realpath(existing), interlink, "vault"))
    if (!windows) expect((await stat(existing)).mode & 0o777).toBe(0o755)
    // Linux keeps case: an existing `ACF` is another folder, and `acf` under it is not the convention.
    if (!windows) {
      await mkdir(path.join(root, "Fixture-upper", "ACF"), { recursive: true })
      expect(
        await refusal(run("enroll", at(c, path.join(root, "Fixture-upper", "ACF", interlink, "vault")))),
      ).toStartWith(`The folder ${JSON.stringify(path.join(root, "Fixture-upper", "ACF", interlink))} does not exist.`)
    }
  },
)

check(
  "N-T-HELPER: on Linux enrollment also makes a new account's missing ~/.local/share, this account's own only; any other missing folder is said",
  async (root) => {
    const a = await home(root, "Fixture-A"),
      b = await home(root, "Fixture-B"),
      c = await home(root, "Fixture-C")
    const at = (target: Target, vault: string) => ({ ...target, vault })
    const conventional = (base: string) => path.join(base, ".local", "share", "acf", "interlink", "vault")
    const account = path.join(root, "Fixture-account")
    await mkdir(account)
    if (!windows) await chmod(account, 0o755)
    const saved = process.env.HOME
    // An ordinary umask, so 0700 is the helper's own choice rather than a restrictive mask's.
    const mask = windows ? undefined : process.umask(0o022)
    process.env.HOME = account
    try {
      // Windows keeps its convention (every profile has LOCALAPPDATA): a missing .local is said and nothing is made.
      if (windows) {
        expect(await refusal(run("enroll", at(a, conventional(account))))).toStartWith(
          `The folder ${JSON.stringify(path.join(account, ".local"))} does not exist.`,
        )
        expect(await readdir(account)).toEqual([])
        return
      }
      // Invalid: the same chain under a folder that is not this account's home. Named; nothing made.
      const elsewhere = path.join(root, "Fixture-elsewhere")
      await mkdir(elsewhere)
      await chmod(elsewhere, 0o755)
      expect(await refusal(run("enroll", at(a, conventional(elsewhere))))).toStartWith(
        `The folder ${JSON.stringify(path.join(elsewhere, ".local"))} does not exist.`,
      )
      expect(await readdir(elsewhere)).toEqual([])
      // Invalid: a typing slip in the home's own chain. Named; nothing made.
      const slip = path.join(account, ".lcoal", "share", "acf", "interlink", "vault")
      expect(await refusal(run("enroll", at(a, slip)))).toStartWith(
        `The folder ${JSON.stringify(path.join(account, ".lcoal"))} does not exist.`,
      )
      expect(await readdir(account)).toEqual([])
      // Invalid: share under another existing folder of the home, not its .local. Named; nothing made in it.
      const beside = path.join(account, "Fixture-beside")
      await mkdir(beside)
      await chmod(beside, 0o755)
      const besideRefusal = await refusal(run("enroll", at(a, path.join(beside, "share", "acf", "interlink", "vault"))))
      expect(besideRefusal).toStartWith(`The folder ${JSON.stringify(path.join(beside, "share"))} does not exist.`)
      expect(besideRefusal).not.toContain("leads to another folder")
      expect(await readdir(beside)).toEqual([])
      await rm(beside, { recursive: true })
      // Invalid, confusable: a real .local (not a link) at another base just as safe, share missing. Named as an
      // ordinary missing folder, not a redirect; nothing made in it.
      const base = path.join(root, "Fixture-other-base")
      await mkdir(path.join(base, ".local"), { recursive: true })
      await chmod(base, 0o755)
      await chmod(path.join(base, ".local"), 0o755)
      const baseRefusal = await refusal(run("enroll", at(a, conventional(base))))
      expect(baseRefusal).toStartWith(
        `The folder ${JSON.stringify(path.join(base, ".local", "share"))} does not exist. Create the vault's parent folder`,
      )
      expect(await readdir(path.join(base, ".local"))).toEqual([])
      // Invalid: a HOME that is not an absolute path names no home, even one that leads to this very account, so the
      // chain is only an ordinary missing folder.
      const relative = path.relative(process.cwd(), account)
      expect([path.isAbsolute(relative), await realpath(relative)]).toEqual([false, await realpath(account)])
      process.env.HOME = relative
      expect(await refusal(run("enroll", at(a, conventional(account))))).toStartWith(
        `The folder ${JSON.stringify(path.join(account, ".local"))} does not exist.`,
      )
      expect(await readdir(account)).toEqual([])
      process.env.HOME = account
      // Invalid: the home folder itself is not safe (group-writable). Refused before anything is made.
      await chmod(account, 0o775)
      expect(await refusal(run("enroll", at(a, conventional(account))))).toContain(
        "if that group is yours alone, run chmod g-w",
      )
      expect(await readdir(account)).toEqual([])
      await chmod(account, 0o755)
      // Valid: a new account with no .local. Each missing level is made 0700, then the vault, and the grant enrolled.
      const enrolled = (await run("enroll", at(a, conventional(account)))) as { reference: Reference }
      expect(enrolled.reference.vault).toBe(await realpath(conventional(account)))
      for (const level of [
        [".local"],
        [".local", "share"],
        [".local", "share", "acf"],
        [".local", "share", "acf", "interlink"],
      ]) {
        const folder = path.join(account, ...level)
        expect([folder, (await stat(folder)).mode & 0o777]).toEqual([folder, 0o700])
      }
      // Invalid, confusable: an existing .local that is a link leading out of the home, to a folder just as safe and
      // this account's own. Said as a redirect; nothing is made in its target and no reference is written.
      const third = path.join(root, "Fixture-third-account"),
        outside = path.join(root, "Fixture-outside")
      for (const folder of [third, outside]) {
        await mkdir(folder)
        await chmod(folder, 0o755)
      }
      symlinkSync(outside, path.join(third, ".local"), "dir")
      process.env.HOME = third
      expect(await refusal(run("enroll", at(c, conventional(third))))).toStartWith(
        `The folder ${JSON.stringify(path.join(third, ".local", "share"))} does not exist. ${JSON.stringify(path.join(third, ".local"))} leads to another folder, so enrollment makes no folder through it.`,
      )
      expect(await readdir(outside)).toEqual([])
      expect(existsSync(c.lookup)).toBe(false)
      // Valid but different: .local already exists (another program's, 0755), and HOME names the account through a
      // link while the vault names it directly. Only share and below are made; .local is left as it was.
      const other = path.join(root, "Fixture-other-account")
      await mkdir(path.join(other, ".local", "bin"), { recursive: true })
      await chmod(other, 0o755)
      await chmod(path.join(other, ".local"), 0o755)
      const link = path.join(root, "Fixture-account-link")
      symlinkSync(other, link, "dir")
      process.env.HOME = link
      const second = (await run("enroll", at(b, conventional(other)))) as { reference: Reference }
      expect(second.reference.vault).toBe(await realpath(conventional(other)))
      expect((await stat(path.join(other, ".local"))).mode & 0o777).toBe(0o755)
      expect((await stat(path.join(other, ".local", "share"))).mode & 0o777).toBe(0o700)
    } finally {
      if (saved === undefined) delete process.env.HOME
      else process.env.HOME = saved
      if (mask !== undefined) process.umask(mask)
    }
  },
)

check(
  "N-T-HELPER: a tail level another creator made first is used only once proved this account's own folder, never through a link; read-only refusals make nothing",
  async (root) => {
    const [acf, interlink] = windows ? ["ACF", "interlink"] : ["acf", "interlink"]
    const base = path.join(root, "Fixture-base")
    await mkdir(base)
    if (!windows) await chmod(base, 0o755)
    const at = (target: Target, vault: string) => ({ ...target, vault })
    const planned = path.join(base, acf, interlink)
    const vault = path.join(planned, "vault")
    // When the helper is about to make `interlink`, another creator's object is already there.
    const race = (winner: () => void) => {
      fsCuts.beforeMkdir = (folder) => {
        if (path.basename(folder) !== interlink) return
        fsCuts.beforeMkdir = undefined
        winner()
      }
    }
    const reset = async () => {
      await rm(path.join(base, acf), { recursive: true, force: true })
      expect(await readdir(base)).toEqual([])
    }
    // Invalid: a link to a folder of this account's own. Nothing is made through it; the decoy stays empty.
    const decoy = path.join(root, "Fixture-decoy")
    await mkdir(decoy)
    const a = await home(root, "Fixture-A")
    race(() => symlinkSync(decoy, path.join(base, acf, interlink), windows ? "junction" : "dir"))
    const linked = await refusal(run("enroll", at(a, vault)))
    expect(linked).toContain(
      `The vault's folder chain is not safe at ${JSON.stringify(path.join(base, acf, interlink))}`,
    )
    expect(linked).toEndWith(`Already made here: ${JSON.stringify(path.join(base, acf))}; nothing else.`)
    expect(await readdir(decoy)).toEqual([])
    expect(existsSync(a.lookup)).toBe(false)
    if (windows) rmdirSync(path.join(base, acf, interlink))
    else unlinkSync(path.join(base, acf, interlink))
    await reset()
    // Invalid: a link to a folder inside the very folder just proved, so its parentage alone would pass. The name itself
    // is a link, so nothing is made through it.
    const sibling = path.join(base, acf, "Fixture-sibling")
    race(() => {
      mkdirSync(sibling)
      symlinkSync(sibling, path.join(base, acf, interlink), windows ? "junction" : "dir")
    })
    expect(await refusal(run("enroll", at(a, vault)))).toContain(
      `The vault's folder chain is not safe at ${JSON.stringify(path.join(base, acf, interlink))}`,
    )
    expect(await readdir(sibling)).toEqual([])
    if (windows) rmdirSync(path.join(base, acf, interlink))
    else unlinkSync(path.join(base, acf, interlink))
    await reset()
    // Invalid (root lane): another account's folder won the race. Nothing is made inside it.
    if (process.platform === "linux" && process.geteuid?.() === 0) {
      race(() => {
        mkdirSync(path.join(base, acf, interlink), { mode: 0o755 })
        Bun.spawnSync(["chown", "65534:65534", path.join(base, acf, interlink)])
      })
      expect(await refusal(run("enroll", at(a, vault)))).toContain("the folder is not this account's own")
      expect(await readdir(path.join(base, acf, interlink))).toEqual([])
      await reset()
    }
    // Valid but different: an ordinary folder of this account's own won the race (Windows: in another case). It is
    // used as it is, unchanged, and the vault's locator carries its real spelling.
    const winner = path.join(base, acf, windows ? "INTERLINK" : interlink)
    race(() => (mkdirSync(winner), windows || chmodSync(winner, 0o755)))
    const enrolled = (await run("enroll", at(a, vault))) as { reference: Reference }
    expect(enrolled.reference.vault).toBe(path.join(await realpath(winner), "vault"))
    if (windows) expect(path.basename(path.dirname(enrolled.reference.vault))).toBe("INTERLINK")
    else expect((await stat(winner)).mode & 0o777).toBe(0o755)
    // A proved level swapped for a link before the next is made inside it. Windows: the held level cannot move, so the
    // swap fails and enrollment proceeds in the proved folder. POSIX (no hold; only a trusted mover can do this in a safe
    // chain): the next level, made through the link, is not the proved folder's child, so it is refused before any vault.
    const base4 = path.join(root, "Fixture-base-4")
    await mkdir(base4)
    if (!windows) await chmod(base4, 0o755)
    const decoy4 = path.join(root, "Fixture-decoy-4")
    await mkdir(decoy4)
    if (!windows) await chmod(decoy4, 0o755)
    const g = await home(root, "Fixture-G")
    let swapped: boolean | undefined
    fsCuts.beforeMkdir = (folder) => {
      if (path.basename(folder) !== interlink) return
      fsCuts.beforeMkdir = undefined
      try {
        renameSync(path.join(base4, acf), path.join(base4, `${acf}-moved`))
        symlinkSync(decoy4, path.join(base4, acf), windows ? "junction" : "dir")
        swapped = true
      } catch {
        swapped = false
      }
    }
    const vault4 = path.join(base4, acf, interlink, "vault")
    if (windows) {
      const kept = (await run("enroll", at(g, vault4))) as { reference: Reference }
      expect(swapped).toBe(false)
      expect(kept.reference.vault).toBe(path.join(await realpath(path.join(base4, acf)), interlink, "vault"))
    } else {
      expect(await refusal(run("enroll", at(g, vault4)))).toContain("the folder changed")
      expect(swapped).toBe(true)
      // The level made through the link stays empty: no vault, no lease, no key.
      expect(await readdir(decoy4)).toEqual([interlink])
      expect(await readdir(path.join(decoy4, interlink))).toEqual([])
    }
    expect(existsSync(g.lookup)).toBe(windows)
    // S1 and every read-only refusal at a missing tail make nothing: a disabled marker, a reference naming another
    // vault, a contradicting saved database and a database path the start refuses.
    const tail2 = path.join(root, "Fixture-base-2")
    await mkdir(tail2)
    if (!windows) await chmod(tail2, 0o755)
    const vault2 = path.join(tail2, acf, interlink, "vault")
    const startup = await import("../src/interlink-peer-startup")
    const b = await home(root, "Fixture-B")
    const marked = (await run("enroll", at(b, vault2))) as { reference: Reference }
    await startup.recover(
      "disable-startup",
      { home: b.home, state: b.state, vault: marked.reference.vault, channel: "local", registrations: b.registrations },
      true,
    )
    await rm(path.join(tail2, acf), { recursive: true, force: true })
    expect(await refusal(run("enroll", at(b, vault2)))).toBe(
      "Enable the preserved startup reference before enrolling this home",
    )
    expect(await readdir(tail2)).toEqual([])
    const c = await home(root, "Fixture-C")
    await run("enroll", c) // Its reference names the fixture's default vault, which exists.
    expect(await refusal(run("enroll", at(c, vault2)))).toContain("names a different vault")
    const d = await home(root, "Fixture-D")
    await writeFile(
      path.join(d.config, "service-local.json"),
      JSON.stringify({ env: { OPENCODE_DB: path.join(d.data, "Other.db") } }),
    )
    expect(await refusal(run("enroll", at(d, vault2)))).toContain("database")
    const e = await home(root, "Fixture-E")
    const folderDb = path.join(e.data, "Fixture-folder.db")
    await mkdir(folderDb)
    await writeFile(path.join(e.config, "service-local.json"), JSON.stringify({ env: { OPENCODE_DB: folderDb } }))
    expect(await refusal(run("enroll", { ...at(e, vault2), database: folderDb }))).toContain(
      "names a folder or special file, not a database file",
    )
    expect(await readdir(tail2)).toEqual([])
    // Valid: an ordinary reference whose vault went with its missing tail is enrolled afresh there.
    const f = await home(root, "Fixture-F")
    const vault3 = path.join(root, "Fixture-base-3", acf, interlink, "vault")
    await mkdir(path.join(root, "Fixture-base-3"))
    if (!windows) await chmod(path.join(root, "Fixture-base-3"), 0o755)
    const first = (await run("enroll", at(f, vault3))) as { reference: Reference }
    await rm(path.join(root, "Fixture-base-3", acf), { recursive: true, force: true })
    const again = (await run("enroll", at(f, vault3))) as { reference: Reference; reused: boolean }
    expect(again.reused).toBe(false)
    expect(again.reference.homeGrantID).not.toBe(first.reference.homeGrantID)
  },
)

check(
  "N-T-HELPER: the vault's parent is named plainly when it is not a usable folder; one that appears meanwhile is used as an ordinary parent",
  async (root) => {
    const a = await home(root, "Fixture-A"),
      b = await home(root, "Fixture-B")
    // Invalid: the parent is a link that leads nowhere. Said as such, not a raw resolution failure.
    const dangling = path.join(root, "Fixture-dangling")
    symlinkSync(path.join(root, "Fixture-nowhere"), dangling, windows ? "junction" : "dir")
    expect(await refusal(run("enroll", { ...a, vault: path.join(dangling, "vault") }))).toBe(
      `${JSON.stringify(dangling)} is a link that leads nowhere, so no vault can be placed beneath it.`,
    )
    const [acf, interlink] = windows ? ["ACF", "interlink"] : ["acf", "interlink"]
    // Invalid, and not the same: an ordinary folder removed between its two reads is not called a link.
    const gone = path.join(root, "Fixture-gone")
    await mkdir(gone)
    fsCuts.beforeRealpath = (file) => {
      if (file !== gone) return
      fsCuts.beforeRealpath = undefined
      rmdirSync(gone)
    }
    expect(await refusal(run("enroll", { ...a, vault: path.join(gone, acf, interlink, "vault") }))).toBe(
      `${JSON.stringify(gone)} no longer resolves; it was moved or removed while this was checked. Check it, then retry.`,
    )
    expect(fsCuts.beforeRealpath).toBeUndefined()
    expect(existsSync(gone)).toBe(false)
    // Invalid, and not the same: a real folder that could not be read is named with its error, not as a dangling link.
    const unreadable = path.join(root, "Fixture-unreadable")
    await mkdir(unreadable)
    fsCuts.realpathFault = unreadable
    expect(await refusal(run("enroll", { ...a, vault: path.join(unreadable, acf, interlink, "vault") }))).toBe(
      `The folder ${JSON.stringify(unreadable)} could not be read (EACCES), so no vault can be placed beneath it yet.`,
    )
    expect(fsCuts.realpathFault).toBeUndefined()
    expect(await readdir(unreadable)).toEqual([])
    // Windows: a file where the nearest folder should be is named as one (Linux refuses its path earlier).
    if (windows) {
      const file = path.join(root, "Fixture-file")
      await writeFile(file, "Fixture")
      expect(await refusal(run("enroll", { ...a, vault: path.join(file, acf, interlink, "vault") }))).toBe(
        `${JSON.stringify(file)} is not a folder, so no vault can be placed beneath it.`,
      )
    }
    // Valid but different: the same name as a link to a real folder is an ordinary parent, reached through it.
    const real = path.join(root, "Fixture-real")
    await mkdir(real)
    if (!windows) await chmod(real, 0o755)
    const alias = path.join(root, "Fixture-alias")
    symlinkSync(real, alias, windows ? "junction" : "dir")
    const enrolled = (await run("enroll", { ...a, vault: path.join(alias, "vault") })) as { reference: Reference }
    expect(enrolled.reference.vault).toBe(path.join(await realpath(real), "vault"))
    // Valid: a parent missing at the first look appears before the next (not the ACF convention): the ordinary case.
    const late = path.join(root, "Fixture-late")
    fsCuts.beforeLstat = (file) => {
      if (file !== late) return
      fsCuts.beforeLstat = undefined
      mkdirSync(late)
      if (!windows) chmodSync(late, 0o755)
    }
    const appeared = (await run("enroll", { ...b, vault: path.join(late, "vault") })) as { reference: Reference }
    expect(fsCuts.beforeLstat).toBeUndefined()
    expect(appeared.reference.vault).toBe(path.join(await realpath(late), "vault"))
  },
)

check(
  "N-T-HELPER: a creation mask that keeps the owner's bits makes 0700 folders; one that removes them is refused before anything is made",
  async (root) => {
    const a = await home(root, "Fixture-A")
    const base = path.join(root, "Fixture-base")
    await mkdir(base)
    await chmod(base, 0o755)
    const vault = path.join(base, "acf", "interlink", "vault")
    const under = <T>(mask: number, perform: () => Promise<T>) => {
      const previous = process.umask(mask)
      return perform().finally(() => process.umask(previous))
    }
    const refused = (mask: string) =>
      `This process's file-creation mask (umask ${mask}) removes owner access that the vault's owner-only folders and files need, so they cannot be made as they are verified. Run the helper with a mask that keeps the owner's bits, such as 0077, then retry.`
    // Invalid: the owner's own write bit removed, or (where folders must be made) only its search bit. Named; nothing made.
    for (const [mask, octal] of [
      [0o277, "0277"],
      [0o177, "0177"],
    ] as const) {
      expect(await under(mask, () => refusal(run("enroll", { ...a, vault })))).toBe(refused(octal))
      expect(await readdir(base)).toEqual([])
    }
    // Valid but different: a stricter mask than usual that keeps the owner's bits.
    const enrolled = (await under(0o077, () => run("enroll", { ...a, vault }))) as { reference: Reference }
    expect(enrolled.reference.vault).toBe(path.join(await realpath(base), "acf", "interlink", "vault"))
    for (const folder of [path.join(base, "acf"), path.join(base, "acf", "interlink")])
      expect([folder, (await stat(folder)).mode & 0o777]).toEqual([folder, 0o700])
    // Valid but different: 0177 where every folder exists; reuse makes only files, which need no search bit.
    expect(await under(0o177, () => run("enroll", { ...a, vault }))).toMatchObject({ reused: true })
  },
  windows,
)

check("N-T-HELPER: the store applies the approved existence and location to the folder it resolves", async (root) => {
  const a = await home(root, "Fixture-A"),
    b = await home(root, "Fixture-B"),
    c = await home(root, "Fixture-C")
  const link = (target: string, name: string) => symlinkSync(target, name, windows ? "junction" : "dir")
  // A private vault inside A's home, enrolled by another home for which it lies outside.
  const inside = path.join(a.home, "Fixture-inside-vault")
  await run("enroll", { ...b, vault: inside })
  const leases = path.join(await realpath(inside), "leases")
  const before = (await readdir(leases)).sort()
  const config = path.join(a.config, "service-local.json")
  // Each swap lands between the helper's approval and the store's own resolution (at the saved-config read).
  const swapAtConfig = (swap: () => void) => {
    fsCuts.beforeOpen = (file) => {
      if (file !== config) return
      fsCuts.beforeOpen = undefined
      swap()
    }
  }
  // Approved as a new vault; a junction to that folder appears at the name.
  const fresh = path.join(root, "Fixture-vault-new")
  swapAtConfig(() => link(inside, fresh))
  expect(await refusal(run("enroll", { ...a, vault: fresh }))).toBe(
    "The vault folder changed after it was selected; nothing was written",
  )
  // Approved as an existing vault outside the home; that same vault is moved into the home behind a junction.
  const outer = path.join(root, "Fixture-vault-outer"),
    movedIn = path.join(a.home, "Fixture-moved-in")
  await run("enroll", { ...c, vault: outer })
  const outerBefore = (await readdir(path.join(outer, "leases"))).sort()
  swapAtConfig(() => {
    renameSync(outer, movedIn)
    link(movedIn, outer)
  })
  expect(await refusal(run("enroll", { ...a, vault: outer }))).toBe(
    "The private store must stay outside every enrolled copy root",
  )
  expect((await readdir(path.join(movedIn, "leases"))).sort()).toEqual(outerBefore)
  expect([(await readdir(leases)).sort(), await exists(a.lookup)]).toEqual([before, false])
  // Approved as one existing vault; another qualified vault outside the home takes its name.
  const approvedVault = path.join(root, "Fixture-vault-approved"),
    otherVault = path.join(root, "Fixture-vault-other")
  await run("enroll", { ...(await home(root, "Fixture-D")), vault: approvedVault })
  await run("enroll", { ...(await home(root, "Fixture-E")), vault: otherVault })
  const otherLeases = path.join(otherVault, "leases")
  const otherBefore = (await readdir(otherLeases)).sort()
  swapAtConfig(() => {
    renameSync(approvedVault, `${approvedVault}-moved`)
    renameSync(otherVault, approvedVault)
  })
  expect(await refusal(run("enroll", { ...a, vault: approvedVault }))).toBe(
    "The vault folder changed after it was selected; nothing was written",
  )
  expect((await readdir(path.join(approvedVault, "leases"))).sort()).toEqual(otherBefore)
  // Approved as a new vault in one parent; another folder takes the parent's name.
  const parent = path.join(root, "Fixture-parent")
  await mkdir(parent)
  swapAtConfig(() => {
    renameSync(parent, `${parent}-moved`)
    mkdirSync(parent)
  })
  expect(await refusal(run("enroll", { ...a, vault: path.join(parent, "Fixture-vault") }))).toBe(
    "The vault folder changed after it was selected; nothing was written",
  )
  expect([await readdir(parent), await readdir(`${parent}-moved`), await exists(a.lookup)]).toEqual([[], [], false])
  // The same approved vault relocated to an allowed place, an alias left at its name: the locator would not be real.
  const relocated = path.join(root, "Fixture-vault-relocated")
  swapAtConfig(() => {
    renameSync(approvedVault, relocated)
    link(relocated, approvedVault)
  })
  expect(await refusal(run("enroll", { ...a, vault: approvedVault }))).toBe(
    "The vault folder changed after it was selected; no grant or lease was written",
  )
  expect((await readdir(path.join(relocated, "leases"))).sort()).toEqual(otherBefore)
  // A replacement at the name between the store's first probe and its open of the root.
  const first = path.join(root, "Fixture-vault-first"),
    second = path.join(root, "Fixture-vault-second")
  await run("enroll", { ...(await home(root, "Fixture-F")), vault: first })
  await run("enroll", { ...(await home(root, "Fixture-G")), vault: second })
  const secondBefore = (await readdir(path.join(second, "leases"))).sort()
  let replaced = false
  peerStore.cut = (name) => {
    if (name !== "vault-resolved" || replaced) return
    replaced = true
    renameSync(first, `${first}-moved`)
    renameSync(second, first)
  }
  expect(await refusal(run("enroll", { ...a, vault: first }))).toBe(
    "The vault folder changed after it was selected; nothing was written",
  )
  peerStore.cut = undefined
  expect([replaced, (await readdir(path.join(first, "leases"))).sort()]).toEqual([true, secondBefore])
  // A same-named real folder substituted after the store opened, before the helper's locator check: by object.
  const third = path.join(root, "Fixture-vault-third"),
    fourth = path.join(root, "Fixture-vault-fourth")
  await run("enroll", { ...(await home(root, "Fixture-H")), vault: third })
  await run("enroll", { ...(await home(root, "Fixture-I")), vault: fourth })
  let opened = false
  peerStore.cut = (name) => void (name === "vault-resolved" && (opened = true))
  fsCuts.beforeRealpath = (file) => {
    if (!opened || file !== third) return
    fsCuts.beforeRealpath = undefined
    renameSync(third, `${third}-moved`)
    renameSync(fourth, third)
  }
  expect(await refusal(run("enroll", { ...a, vault: third }))).toBe(
    "The vault folder changed after it was selected; no grant or lease was written",
  )
  peerStore.cut = undefined
  expect(fsCuts.beforeRealpath).toBeUndefined()
  expect(await exists(a.lookup)).toBe(false)
  // Moved after the grant is committed and the reference placed. On Windows the held home lease inside the vault
  // refuses the move; on Linux the move succeeds and the receipt says the locator no longer reaches the grant.
  const fifth = path.join(root, "Fixture-vault-fifth")
  const moves: string[] = []
  fsCuts.afterLink = (to) => {
    if (to !== a.lookup) return
    fsCuts.afterLink = undefined
    try {
      renameSync(fifth, `${fifth}-moved`)
      moves.push("moved")
    } catch (error) {
      moves.push((error as NodeJS.ErrnoException).code ?? "unknown")
    }
  }
  const outcome = await run("enroll", { ...a, vault: fifth }).then(
    () => "enrolled",
    (error: Error) => error.message,
  )
  const placed = JSON.parse(await readFile(a.lookup, "utf8")) as { homeGrantID: string; vault: string }
  expect(placed.vault).toBe(fifth)
  if (windows) expect([moves, outcome]).toEqual([[expect.stringMatching(/^(EBUSY|EPERM|EACCES)$/)], "enrolled"])
  else {
    expect([moves, outcome.includes(`The grant ${placed.homeGrantID} is committed`)]).toEqual([["moved"], true])
    expect(outcome).toContain("Do not retry or retire; restore the vault to that path, then inspect.")
    await fsReal.rename(`${fifth}-moved`, fifth)
  }
  expect(await run("inspect", { ...a, vault: fifth })).toMatchObject({
    reference: "present",
    homeGrantID: placed.homeGrantID,
  })
  await rm(a.lookup)
  // An unresolvable path names its exact folder; repair keeps the manual-owner remedy.
  const lost = path.join(root, "Fixture-no-parent", "Fixture-vault")
  const unresolved = await refusal(run("repair-permissions", { ...a, vault: lost }))
  expect([unresolved.includes(JSON.stringify(path.dirname(lost))), unresolved.includes("by hand")]).toEqual([
    true,
    true,
  ])
  // A path that exists but is not a directory is not an absent vault; repair keeps its manual-owner remedy.
  const file = path.join(root, "Fixture-not-a-folder")
  await writeFile(file, "")
  expect(await refusal(run("enroll", { ...a, vault: file }))).toContain("could not be opened as a qualified directory")
  const repaired = await refusal(run("repair-permissions", { ...a, vault: file }))
  expect([repaired.includes("qualified directory"), repaired.includes("must correct custody by hand")]).toEqual([
    true,
    true,
  ])
  expect([fsCuts.beforeOpen, await exists(a.lookup)]).toEqual([undefined, false])
})

check("N-T-PUBLISH: an unreadable visible generation is reported unknown, never guessed", async (root) => {
  const a = await home(root, "Fixture-A"),
    b = await home(root, "Fixture-B")
  await run("enroll", a)
  const registry = path.join(await realpath(a.vault), "registry.json")
  peerStore.cut = (name) => {
    if (name !== "after-replace" || !inPublication()) return
    // An independent tool widens the just-visible generation, so every guarded reread fails its private readback.
    if (windows) icacls(registry, "/grant", "*S-1-5-32-545:(R)")
    else chmodSync(registry, 0o644)
    throw new Error("Fixture post-replace fault")
  }
  expect(await refusal(run("enroll", b))).toBe(
    "Registry publication durability could not be confirmed; current generation unknown. Inspect before retrying.",
  )
  expect(await exists(b.lookup)).toBe(false)
})

check("N-T-HELPER: the held lease excludes a start and an aliased home for the whole mutation", async (root) => {
  const a = await home(root, "Fixture-A")
  const { reference } = (await run("enroll", a)) as { reference: { homeGrantID: string } }
  const alias = path.join(root, "Fixture-alias")
  await symlink(a.home, alias, windows ? "junction" : "dir")
  const other = await realOpen(await realpath(a.vault))
  const holder = { kind: "service" as const, pid: process.pid, birth: "fixture", executable: process.execPath }
  const seen: unknown[] = []
  try {
    peerStore.cut = (name) => {
      if (name !== "before-replace" || !inPublication()) return
      for (const attempt of [a.home, alias]) seen.push(other.lease(attempt, holder))
    }
    expect(await run("renew", a)).toMatchObject({ type: "renewed", homeGrantID: reference.homeGrantID })
    expect(seen).toEqual([expect.objectContaining({ type: "busy" }), expect.objectContaining({ type: "busy" })])
    peerStore.cut = undefined
    const after = other.lease(a.home, holder)
    expect(after).not.toHaveProperty("type")
  } finally {
    other.close()
  }
})

check(
  "N-T-HELPER: a helper holding the lease makes a second helper busy and a start busy naming it; both act after",
  async (root) => {
    const a = await home(root, "Fixture-A")
    const first = (await run("enroll", a)) as { reference: Reference }
    // Retiring G makes the next enrollment mint G2 and replace the reference: an awaited step under the held lease.
    await run("retire", a, first.reference.homeGrantID)
    let reached!: () => void
    let open!: () => void
    const paused = new Promise<void>((resolve) => (reached = resolve))
    // The enrollment's third listing of the state folder is its last stopped check: the lease is held, its holder
    // record and the registry are written, and the new reference is not yet placed.
    fsCuts.pause = { folder: a.state, nth: 3, reached, gate: new Promise<void>((resolve) => (open = resolve)) }
    const holding = run("enroll", a)
    let timer: ReturnType<typeof setTimeout> | undefined
    let second: { reference: Reference }
    try {
      // Bounded, inside the release below: an enrollment that finishes or fails before its pause, or does not reach it
      // well within the test's own timeout, fails here rather than hanging or outliving the fixture.
      await Promise.race([
        paused,
        holding.then(
          () => Promise.reject(new Error("The enrollment finished without reaching its pause")),
          (error: Error) => Promise.reject(new Error(`The enrollment failed before its pause: ${error.message}`)),
        ),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("The enrollment did not reach its pause")), 3_000)
        }),
      ])
      const registry = path.join(await realpath(a.vault), "registry.json")
      const before = [await digest(registry), await digest(a.lookup)]
      for (const [action, grant] of [
        ["enroll", undefined],
        ["renew", undefined],
        ["retire", first.reference.homeGrantID],
      ] as const)
        expect([action, await refusal(run(action, a, grant))]).toEqual([
          action,
          "The exact home lease is busy; no mutation was attempted",
        ])
      let deadline: number | undefined
      const started = await Effect.runPromise(
        Effect.scoped(
          InterlinkPeer.enrolled(
            first.reference,
            { data: a.data, state: a.state },
            {
              database: a.database,
              incumbent: Effect.succeed(false),
              window: () => (deadline ??= performance.now() + 300),
            },
          ),
        ),
      )
      expect(started.type).toBe("busy")
      if (started.type === "busy")
        expect(started.message).toContain(`an enrollment helper, PID ${process.pid}, started `)
      expect([await digest(registry), await digest(a.lookup)]).toEqual(before)
    } finally {
      // Whatever failed above, the held enrollment is released and settled before the fixture is removed.
      clearTimeout(timer)
      open()
      second = (await holding.catch((error: unknown) => ({ error }))) as { reference: Reference }
    }
    expect(second).toMatchObject({ type: "enrolled", reused: false })
    // Released, the contender acts: the same enrollment reuses G2.
    expect(await run("enroll", a)).toMatchObject({ type: "enrolled", reused: true, reference: second.reference })
  },
)

check(
  "N-T-HELPER: repair-permissions refuses an unsafe vault ancestry or tightens exactly registry and key",
  async (root) => {
    const a = await home(root, "Fixture-A")
    const { reference } = (await run("enroll", a)) as {
      reference: { homeGrantID: string; serviceID: string }
    }
    const vault = await realpath(a.vault)
    const registry = path.join(vault, "registry.json")
    const keys = (await readdir(path.join(vault, "keys"))).filter((name) => name.endsWith(".pk8"))
    await widen(registry)
    for (const key of keys) await widen(path.join(vault, "keys", key))
    const leases = (await readdir(path.join(vault, "leases"))).sort()
    const diagnostics = await Promise.all(
      leases.filter((name) => name.endsWith(".json")).map((name) => readFile(path.join(vault, "leases", name), "utf8")),
    )
    if (windows) {
      // Authorized scratch grants Authenticated Users Modify: a positive refusal, before any lease or change.
      const message = await refusal(run("repair-permissions", a))
      expect(message).toContain("other accounts can write to the ancestor")
      // Still widened, so the strict read refuses: nothing was tightened by the refused repair.
      expect(await run("inspect", a)).toMatchObject({
        reference: "present",
        authority: { type: "unavailable", observation: expect.stringContaining("could not complete") },
      })
    } else {
      const result = await run("repair-permissions", a)
      expect(result).toEqual({
        type: "permissions-checked",
        registryTightened: true,
        keyTightened: true,
        observation:
          "The home key's permissions did not match owner-only custody and were tightened, so its past secrecy cannot be assured. Use commissioned retirement of the original grant, then enroll with a fresh key. The host's shared enrollment signer key is outside this repair and was not inspected; its custody is the vault owner's to verify by hand.",
      })
      expect(await run("inspect", a)).toMatchObject({ homeGrantID: reference.homeGrantID, generation: "1" })
      // The enroll anchor is the host signer, not this home's key: it stays as found.
      const modes = await Promise.all(
        keys.map(async (key) => (await Bun.file(path.join(vault, "keys", key)).stat()).mode & 0o777),
      )
      expect(modes.sort()).toEqual([0o600, 0o644])
    }
    expect((await readdir(path.join(vault, "leases"))).sort()).toEqual(leases)
    expect(
      await Promise.all(
        leases
          .filter((name) => name.endsWith(".json"))
          .map((name) => readFile(path.join(vault, "leases", name), "utf8")),
      ),
    ).toEqual(diagnostics)
  },
)

check(
  "N-T-HELPER custody: enroll and renew refuse an unsafe vault ancestry before any write; retire is never blocked",
  async (root) => {
    const a = await home(root, "Fixture-A")
    // Windows: the real walk meets the fixture's own inherited-Modify folder. Linux: that folder is made writable.
    const exposed = async (on: boolean) => {
      if (windows) peerStore.stubWalk = !on
      else await chmod(root, on ? 0o757 : 0o700)
    }
    await exposed(true)
    const refused = await refusal(run("enroll", a))
    expect(refused).toContain("The vault's folder chain is not safe at")
    expect(refused).toContain(unsafe)
    expect(refused).toContain("Move the vault beneath folders no other account can change")
    if (windows) expect(refused).toMatch(new RegExp(`\\\\${path.basename(root)}": `, "i"))
    else expect(refused).toContain(JSON.stringify(await realpath(root)))
    expect([existsSync(a.vault), existsSync(a.lookup)]).toEqual([false, false])

    await exposed(false) // Windows: the test-only stub. Linux: the actual walk over the lane's safe chain.
    const { reference } = (await run("enroll", a)) as { reference: { homeGrantID: string } }
    const registry = path.join(await realpath(a.vault), "registry.json")
    const before = await digest(registry)
    await exposed(true)
    expect(await refusal(run("renew", a))).toContain(unsafe)
    expect(await run("inspect", a)).toMatchObject({ generation: "1", custody: { type: "unsafe", problem: unsafe } })
    expect(await digest(registry)).toBe(before)

    await exposed(false)
    expect(await run("inspect", a)).toMatchObject({ custody: custody(root) })
    expect(await run("renew", a)).toMatchObject({ type: "renewed", generation: "2" })
    await exposed(true)
    expect(await run("retire", a, reference.homeGrantID)).toMatchObject({ type: "retired", generation: "3" })
  },
)

check(
  "N-T-HELPER retirement: a saved database setting that contradicts, or cannot be read, is reported, never required",
  async (root) => {
    const a = await home(root, "Fixture-A")
    const b = await home(root, "Fixture-B") // Another home in the same vault: its grant is the lookalike.
    const first = (await run("enroll", a)) as { reference: { homeGrantID: string } }
    const other = (await run("enroll", b)) as { reference: { homeGrantID: string } }
    const config = path.join(a.config, "service-local.json")
    const contradict = () =>
      writeFile(config, JSON.stringify({ env: { OPENCODE_DB: path.join(a.data, "Fixture-other.db") } }))
    await contradict()
    const mismatch = "The target's saved configuration does not establish the declared database path"
    // Actions that establish or extend authority still refuse it.
    for (const action of ["enroll", "renew"] as const) expect(await refusal(run(action, a))).toBe(mismatch)
    // The same contradiction does not make another home's grant this home's to end.
    expect(await refusal(run("retire", a, other.reference.homeGrantID))).toContain(
      "The original grant does not bind these actual folders",
    )
    const ended = (await run("retire", a, first.reference.homeGrantID)) as Record<string, unknown>
    expect(ended).toMatchObject({
      type: "retired",
      homeGrantID: first.reference.homeGrantID,
      savedDatabase: { type: "unavailable", observation: mismatch },
    })
    // A successor grant: retiring the original again returns only its original end, and the successor stays current.
    await writeFile(config, JSON.stringify({ env: { OPENCODE_DB: a.database } }))
    const fresh = (await run("enroll", a)) as { reference: { homeGrantID: string } }
    await contradict()
    expect(await run("retire", a, first.reference.homeGrantID)).toMatchObject({
      homeGrantID: first.reference.homeGrantID,
      endRecordID: ended.endRecordID,
      revokedAt: ended.revokedAt,
    })
    expect(await run("inspect", a)).toMatchObject({
      homeGrantID: fresh.reference.homeGrantID,
      observation: "The reference matches its verified home grant.",
    })
    // The config folder moved aside entirely: its setting is unread, and retirement still ends the exact grant.
    await rename(a.config, `${a.config}-aside`)
    expect(await run("retire", a, fresh.reference.homeGrantID)).toMatchObject({
      type: "retired",
      homeGrantID: fresh.reference.homeGrantID,
      savedDatabase: {
        type: "unavailable",
        observation: "The target's config folder is not available, so its saved database setting was not read.",
      },
    })
    expect(await run("inspect", b)).toMatchObject({
      homeGrantID: other.reference.homeGrantID,
      observation: "The reference matches its verified home grant.",
    })
  },
)

check(
  "N-T-HELPER/M5: the saved database setting must name the declared file exactly; its case twin is another file",
  async (root) => {
    const a = await home(root, "Fixture-A")
    // The data folder is empty here; on Windows it becomes case-sensitive so the twins can both exist.
    if (windows) {
      const enabled = Bun.spawnSync(["fsutil.exe", "file", "setCaseSensitiveInfo", a.data, "enable"])
      if (enabled.exitCode !== 0) throw new Error("Per-folder case sensitivity could not be enabled")
    }
    const twin = path.join(a.data, "fixture.db") // The declared database is Fixture.db.
    await writeFile(a.database, "fixture")
    await writeFile(path.join(a.data, "Fixture-other.db"), "fixture")
    await link(path.join(a.data, "Fixture-other.db"), twin) // The twin has two names; the declared file has one.
    const config = path.join(a.config, "service-local.json")
    await writeFile(config, JSON.stringify({ env: { OPENCODE_DB: twin } }))
    expect(await refusal(run("enroll", a))).toBe(
      "The target's saved configuration does not establish the declared database path",
    )
    expect([existsSync(a.vault), existsSync(a.lookup)]).toEqual([false, false])
    // Opposite: the saved setting names the declared file itself, which the helper then enrolls.
    await writeFile(config, JSON.stringify({ env: { OPENCODE_DB: a.database } }))
    expect(await run("enroll", a)).toMatchObject({ type: "enrolled", reused: false })
    // Valid but different: another home's saved setting names its declared file by another spelling of the same
    // file (relative to the data folder; on Windows also in another case, in an ordinary folder), and it enrolls.
    const b = await home(root, "Fixture-B")
    const spelling = windows ? path.basename(b.database).toUpperCase() : path.basename(b.database)
    await writeFile(path.join(b.config, "service-local.json"), JSON.stringify({ env: { OPENCODE_DB: spelling } }))
    // Until the file exists no alias can be proved, so on Windows the two spellings must then agree exactly.
    if (windows)
      expect(await refusal(run("enroll", b))).toBe(
        "The target's saved configuration does not establish the declared database path",
      )
    await writeFile(b.database, "fixture")
    expect(await run("enroll", b)).toMatchObject({ type: "enrolled", reused: false })
  },
  !caseSensitiveFolders,
)

check(
  "N-T-HELPER/M5: a saved database spelling the driver would trim is refused before resolution can erase it",
  async (root) => {
    const a = await home(root, "Fixture-A")
    await writeFile(a.database, "fixture")
    const config = path.join(a.config, "service-local.json")
    // Windows path resolution drops the trailing space, naming the clean file; the start keeps it and refuses.
    await writeFile(config, JSON.stringify({ env: { OPENCODE_DB: `${a.database} ` } }))
    expect(await refusal(run("enroll", a))).toBe(
      "The saved database setting begins or ends with spaces, which the database driver would trim to another name; an enrolled start would refuse it",
    )
    expect([existsSync(a.vault), existsSync(a.lookup)]).toEqual([false, false])
    // Opposite: the same file saved without the space enrolls.
    await writeFile(config, JSON.stringify({ env: { OPENCODE_DB: a.database } }))
    expect(await run("enroll", a)).toMatchObject({ type: "enrolled", reused: false })
  },
)

check("N-T-HELPER: the database shape is checked again under the held lease", async (root) => {
  const a = await home(root, "Fixture-A")
  await writeFile(a.database, "fixture")
  const second = path.join(a.data, "Fixture-second.db")
  // After the read-only preflight passed and before the lease is taken, the database gains a second name.
  peerStore.cut = (name) => {
    if (name === "vault-resolved" && !existsSync(second)) linkSync(a.database, second)
  }
  expect(await refusal(run("enroll", a))).toBe(
    "The service database file has other names (hard links). In 1a the database must be one regular file under one name inside this home. An enrolled start would turn this home's links off, so nothing was enrolled.",
  )
  peerStore.cut = undefined
  expect(await exists(a.lookup)).toBe(false)
  // Opposite: one name again, and it enrolls.
  unlinkSync(second)
  expect(await run("enroll", a)).toMatchObject({ type: "enrolled", reused: false })
})

check(
  "N-T-HELPER/M3: a vault in a case-twin of the home is a separate tree and is accepted; inside the home is not",
  async (root) => {
    // Windows: the twins need a case-sensitive folder; Linux names are case-sensitive everywhere.
    const folder = path.join(root, "twins")
    await mkdir(folder)
    if (windows) {
      const enabled = Bun.spawnSync(["fsutil.exe", "file", "setCaseSensitiveInfo", folder, "enable"])
      if (enabled.exitCode !== 0) throw new Error("Per-folder case sensitivity could not be enabled")
    }
    const a = await home(folder, "Fixture-twin")
    const inside = { ...a, vault: path.join(a.home, "Fixture-vault") }
    expect(await refusal(run("enroll", inside))).toBe(insideHome)
    // Opposite: the twin's tree is another folder, so a vault there is outside this home.
    await mkdir(path.join(folder, "fixture-twin"))
    const twin = { ...a, vault: path.join(folder, "fixture-twin", "Fixture-vault") }
    expect(await run("enroll", twin)).toMatchObject({ type: "enrolled", reused: false })
  },
  !caseSensitiveFolders,
)

check(
  "N-T-HELPER/N-T-REFERENCE parity: the helper refuses a database shape an enrolled start turns off, for the same reason",
  async (root) => {
    const a = await home(root, "Fixture-A")
    const paths = { home: a.home, data: a.data, state: a.state }
    const history = path.join(a.data, "Fixture-history.db")
    await writeFile(history, "fixture")
    const unsupported = "In 1a the database must be one regular file under one name inside this home"
    const shapes: [string, (to: string) => Promise<void>][] = [
      [`The service database file has other names (hard links). ${unsupported}`, (to) => link(history, to)],
      ...(windows
        ? []
        : ([
            [
              `The service database path is a link. ${unsupported}; a link is not supported`,
              (to) => symlink(history, to),
            ],
          ] as [string, (to: string) => Promise<void>][])),
    ]
    // Before enrollment: the helper refuses, before any vault or reference exists.
    for (const [reason, make] of shapes) {
      await make(a.database)
      expect(await refusal(run("enroll", a))).toBe(
        `${reason}. An enrolled start would turn this home's links off, so nothing was enrolled.`,
      )
      expect([existsSync(a.vault), existsSync(a.lookup)]).toEqual([false, false])
      await unlink(a.database)
    }
    // Opposite: the database's one name (here positively absent), which the helper enrolls and the start prepares.
    await run("enroll", a)
    const reference = JSON.parse(await readFile(a.lookup, "utf8"))
    const prepared = await Bootstrap.prepare(reference, paths, a.database)
    expect("vault" in prepared).toBe(true)
    if ("vault" in prepared) Bootstrap.abandon(prepared)
    // The same shapes after enrollment: renewal refuses, and the start turns links off, each for that reason.
    for (const [reason, make] of shapes) {
      await make(a.database)
      expect(await refusal(run("renew", a))).toBe(
        `${reason}. An enrolled start would turn this home's links off, so nothing was renewed.`,
      )
      const off = (await Bootstrap.prepare(reference, paths, a.database)) as Bootstrap.Fixed
      expect(off.fact).toMatchObject({
        type: "unavailable",
        failure: { cause: "home-mismatch", observation: text.failure("home-mismatch", reason) },
      })
      await unlink(a.database)
    }
  },
)

test.skipIf(windows)("N-T-HELPER: repair while a start holds the home lease is Busy and changes nothing", async () => {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), "Fixture-peer-helper-"))
  try {
    const a = await home(root, "Fixture-A")
    await run("enroll", a)
    const vault = await realpath(a.vault)
    const registry = path.join(vault, "registry.json")
    await chmod(registry, 0o644)
    const other = await realOpen(vault)
    try {
      const start = other.lease(a.home, { kind: "service", pid: process.pid, birth: "fixture", executable: "fixture" })
      if ("type" in start) throw new Error("Unexpected busy")
      expect(await refusal(run("repair-permissions", a))).toBe(
        "The exact home lease is busy; no mutation was attempted",
      )
      expect((await Bun.file(registry).stat()).mode & 0o777).toBe(0o644)
      start.release()
    } finally {
      other.close()
    }
    expect(await run("repair-permissions", a)).toMatchObject({ registryTightened: true, keyTightened: false })
    expect((await Bun.file(registry).stat()).mode & 0o777).toBe(0o600)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
