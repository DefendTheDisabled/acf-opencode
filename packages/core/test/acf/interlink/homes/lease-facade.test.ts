// CP-ocp-115 §9.1: H-NO-TEST-HOME's lease instrument (the carrier's `home-lease` role) on a real scratch store: a probe
// tells held from free and creates or describes nothing; a hold is a helper-kind holder of this process, released
// exactly. The carrier opens the run's vault with its parent walk; here a scratch vault is opened without it.
import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { holdFixtureHomeLease, probeFixtureHomeLease } from "../../../../../server/test/fixture/interlink-homes-lease"
import { InterlinkNetworkStore } from "../../../../src/acf/interlink/network/store"
import { storeFixture } from "../network/store.fixtures"

const windows = process.platform === "win32"

async function scratch(use: (made: { vault: string; home: string; other: string }) => Promise<void>) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "cp115-lease-")))
  try {
    const vault = path.join(root, "Vault")
    const home = path.join(root, "FixtureA")
    const other = path.join(root, "FixtureB")
    for (const folder of [home, other]) await mkdir(folder)
    ;(await InterlinkNetworkStore.open(vault, { create: true })).close()
    await use({ vault, home, other })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
const open = (vault: string) => InterlinkNetworkStore.open(vault)
const leaseFiles = async (vault: string) => (await readdir(path.join(vault, "leases")).catch(() => [])).sort()

test("a held lease probes held and the free one free; the holder is a helper of this process; release frees it", async () => {
  await scratch(async ({ vault, home, other }) => {
    const held = await holdFixtureHomeLease(vault, home, windows, false, open)
    if (held === "busy") throw new Error("Expected the scratch lease")
    expect(held.holder).toMatchObject({ kind: "helper", pid: process.pid, executable: process.execPath })
    expect(held.guard).toBe(false)
    // Another store's view, as the run's start would read it: the diagnostic names this helper.
    const reader = await open(vault)
    expect(reader.holder(home)).toEqual(held.holder)
    reader.close()
    expect(await probeFixtureHomeLease(vault, home, windows, open)).toBe("held")
    // A second hold of the same home is busy, and keeps nothing.
    expect(await holdFixtureHomeLease(vault, home, windows, false, open)).toBe("busy")
    held.release()
    expect(await probeFixtureHomeLease(vault, home, windows, open)).toBe("free")
    // A home whose lease never existed: the probe creates nothing, so it fails instead of answering free.
    const before = await leaseFiles(vault)
    await expect(probeFixtureHomeLease(vault, other, windows, open)).rejects.toThrow()
    expect(await leaseFiles(vault)).toEqual(before)
  })
})

test("a hold that cannot also take the guard keeps nothing: its lease is free again", async () => {
  await scratch(async ({ vault, home }) => {
    // The scratch vault has no registry, so the guarded read fails after the lease was taken.
    await expect(holdFixtureHomeLease(vault, home, windows, true, open)).rejects.toThrow()
    expect(await probeFixtureHomeLease(vault, home, windows, open)).toBe("free")
  })
})

test("with a registry, a guarded hold takes both locks: the lease and the registry guard, each busy to another; release frees both", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "cp115-lease-guard-")))
  // A published registry and two fixture leases held by the fixture's own store (CP-ocp-114's store fixture).
  const f = await storeFixture(root)
  const vault = path.join(root, "vault")
  const other = await open(vault)
  try {
    const home = path.join(root, "home-c")
    await mkdir(home)
    const held = await holdFixtureHomeLease(vault, home, windows, true, open)
    if (held === "busy") throw new Error("Expected the scratch lease and guard")
    expect([held.guard, held.holder.kind]).toEqual([true, "helper"])
    // Both taken: the lease probes held, and another store's registry read is busy on the guard.
    expect(await probeFixtureHomeLease(vault, home, windows, open)).toBe("held")
    expect(other.read()).toMatchObject({ type: "busy" })
    held.release()
    expect(await probeFixtureHomeLease(vault, home, windows, open)).toBe("free")
    const read = other.read()
    if ("type" in read) throw new Error("The guard was not let go")
    // The confusable: the guard already held elsewhere, so the guarded hold is busy and keeps nothing, lease included.
    expect(await holdFixtureHomeLease(vault, home, windows, true, open)).toBe("busy")
    expect(await probeFixtureHomeLease(vault, home, windows, open)).toBe("free")
    read.release()
  } finally {
    other.close()
    f.vault.close()
    await rm(root, { recursive: true, force: true })
  }
})

test("the lease instrument refuses the other platform's ancestry lane", async () => {
  await scratch(async ({ vault, home }) => {
    await expect(probeFixtureHomeLease(vault, home, !windows, open)).rejects.toThrow("ancestry lane")
    await expect(holdFixtureHomeLease(vault, home, !windows, false, open)).rejects.toThrow("ancestry lane")
  })
})
