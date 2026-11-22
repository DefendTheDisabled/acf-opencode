// ACF: CP-ocp-114 (N-T-HELPER: the stopped-home helper's lease, publication-uncertainty and result contracts).
// The real store is wrapped by ./fixture/interlink-peer-store (fixture cuts and the labelled Windows walk stub).
import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, writeFileSync } from "node:fs"
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { peerStore, realOpen } from "./fixture/interlink-peer-store"

const windows = process.platform === "win32"
const { run } = await import("../src/interlink-peer-helper")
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

function check(name: string, perform: (root: string) => Promise<void>) {
  test(name, async () => {
    const root = await mkdtemp(path.join(await realpath(tmpdir()), "Fixture-peer-helper-"))
    // Windows success paths in this file use the labelled test-only walk stub; custody tests turn it off.
    peerStore.stubWalk = true
    try {
      await perform(root)
    } finally {
      peerStore.cut = undefined
      peerStore.stubWalk = false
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
  expect(enrolled).toEqual({ type: "enrolled", reference, generation: "1", reused: false })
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
