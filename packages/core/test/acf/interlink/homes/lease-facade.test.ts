// CP-ocp-115 §9.1: H-NO-TEST-HOME's lease instrument (the carrier's `home-lease` role) on a real scratch store: a probe
// tells held from free and creates or describes nothing; a hold is a helper-kind holder of this process, released
// exactly. The carrier opens the run's vault with its parent walk; here a scratch vault is opened without it.
import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { holdFixtureHomeLease, probeFixtureHomeLease } from "../../../../../server/test/fixture/interlink-homes-lease"
import { InterlinkNetworkStore } from "../../../../src/acf/interlink/network/store"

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

test("the lease instrument refuses the other platform's ancestry lane", async () => {
  await scratch(async ({ vault, home }) => {
    await expect(probeFixtureHomeLease(vault, home, !windows, open)).rejects.toThrow("ancestry lane")
    await expect(holdFixtureHomeLease(vault, home, !windows, false, open)).rejects.toThrow("ancestry lane")
  })
})
