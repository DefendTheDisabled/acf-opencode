// ACF: CP-ocp-114 (descriptive service-label lookup, never routing or fresh authority).
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { join } from "node:path"
import { tmpdir } from "../../../fixture/tmpdir.js"
import { InterlinkNetworkStore } from "../../../../src/acf/interlink/network/store.js"
import { InterlinkNetworkIdentity } from "../../../../src/acf/interlink/network/identity.js"
import {
  addEnd,
  address,
  attach,
  candidate,
  futureGeneration,
  holder,
  publish,
  revoke,
  storeFixture,
} from "./store.fixtures.js"
import type { StoreFixture } from "./store.fixtures.js"
import type { LabelSnapshot, ServiceID } from "../../../../src/acf/interlink/network/contract.js"

async function withStore(
  body: (fixture: StoreFixture) => Promise<void> | void,
  controls: InterlinkNetworkStore.BackendControls = {},
) {
  await using dir = await tmpdir("peer-label-fixture-")
  const fixture = await storeFixture(dir.path, controls)
  try {
    await body(fixture)
  } finally {
    fixture.vault.close()
  }
}

function sample(provider: InterlinkNetworkStore.Provider, fixture: StoreFixture, service: ServiceID) {
  const value = Effect.runSync(provider.validity(service, fixture.context))
  if ("type" in value) throw new Error(value.observation)
  return { ...value, [Symbol.dispose]: value.release }
}

function namedAddresses(fixture: StoreFixture, a: string, b: string) {
  const records = [address(fixture, fixture.a, "1", 43101, a), address(fixture, fixture.b, "1", 43102, b)]
  publish(
    fixture,
    candidate(fixture, (profile) => ({
      ...profile,
      records: { ...profile.records, ...Object.fromEntries(records.map((record) => [record.id, record])) },
      addresses: { [fixture.a.serviceID]: records[0].id, [fixture.b.serviceID]: records[1].id },
      issuedHashes: [...profile.issuedHashes, ...records.map((record) => record.id)],
    })),
  )
}

describe("verified service-label resolution", () => {
  test("a cold first label uses attachment's existing registry/key reads; lookup is a value copy with no IO or guard", () => {
    let reads = 0,
      guards = 0
    return withStore(
      (f) => {
        const beforeAttach = { reads, guards }
        const provider = attach(f)
        expect(reads - beforeAttach.reads).toBe(2)
        expect(guards - beforeAttach.guards).toBe(1)
        expect(provider.resolve("fixture device:fixture b", f.context)).toEqual([f.b.serviceID])
        expect(provider.resolve("Fixture device:Fixture A")).toEqual([f.a.serviceID])
        using snapshot = sample(provider, f, f.b.serviceID)
        expect(snapshot.value.type).toBe("valid")
        const before = { reads, guards }
        const first = provider.resolve("Fixture device:Fixture B", f.context)
        expect(provider.resolve("Fixture%20device:Fixture%20B")).toEqual(first)
        expect(provider.resolve("FIXTURE DEVICE:FIXTURE B")).not.toBe(first)
        expect(provider.resolve("Fixture device:missing")).toEqual([])
        const foreign = `host:${InterlinkNetworkIdentity.hostID(f.b.home.nodePublic)}` as const
        expect(provider.resolve("Fixture device:Fixture B", foreign)).toEqual([])
        expect({ reads, guards }).toEqual(before)
        expect(f.vault.read()).toMatchObject({ type: "busy" })
        expect(Object.isFrozen(first)).toBe(true)
      },
      {
        cut: (name) => {
          if (name === "before-read") reads++
          if (name === "guard-acquired") guards++
        },
      },
    )
  })

  test("the real backend counter sees every IO method and even failed nonblocking guard attempts", () =>
    withStore(async (f) => {
      const root = f.vault.path
      f.vault.close()
      const raw =
        process.platform === "win32"
          ? (await import("../../../../src/acf/interlink/network/store.win32.js")).InterlinkNetworkStoreWin32.make()
          : (await import("../../../../src/acf/interlink/network/store.posix.js")).InterlinkNetworkStorePosix.make()
      // POSIX private IO needs each parent held, as Store.open holds them; Windows needs only the root.
      for (const dir of [root, join(root, "keys"), join(root, "leases")]) raw.directory(dir, false)
      const counts = {
        canonical: 0,
        directory: 0,
        read: 0,
        write: 0,
        lock: 0,
        checkAncestors: 0,
        repairFile: 0,
        holdParent: 0,
        ownedByUser: 0,
      }
      const backend: InterlinkNetworkStore.Backend = {
        canonical: (path) => {
          counts.canonical++
          return raw.canonical(path)
        },
        directory: (path, create) => {
          counts.directory++
          raw.directory(path, create)
        },
        read: (path, max) => {
          counts.read++
          return raw.read(path, max)
        },
        write: (path, bytes, replace) => {
          counts.write++
          raw.write(path, bytes, replace)
        },
        lock: (path, create) => {
          counts.lock++
          return raw.lock(path, create)
        },
        checkAncestors: (path) => {
          counts.checkAncestors++
          raw.checkAncestors(path)
        },
        repairFile: (path) => {
          counts.repairFile++
          return raw.repairFile(path)
        },
        holdParent: (path) => {
          counts.holdParent++
          return raw.holdParent(path)
        },
        ownedByUser: (path) => {
          counts.ownedByUser++
          return raw.ownedByUser(path)
        },
        stageAddress: (path) => raw.stageAddress(path),
        close: () => raw.close(),
      }
      // As `Store.open` does: the opened root's object, which attach compares the vault locator with.
      const vault = new InterlinkNetworkStore.Vault(root, backend, {}, raw.canonical(root).platformObjectIdentity)
      try {
        const lease = vault.lease(f.pathsA.home, holder("service"))
        if ("type" in lease) throw new Error("Unexpected fixture lease contention")
        for (const key of Object.keys(counts) as (keyof typeof counts)[]) counts[key] = 0
        const provider = vault.attach(f.referenceA, f.pathsA, lease, f.clock)
        if ("type" in provider) throw new Error("Unexpected fixture attach contention")
        // Existing attach: six canonical folder/reference checks, one registry and one key read, one guard.
        expect(counts).toEqual({
          canonical: 6,
          directory: 2,
          read: 2,
          write: 0,
          lock: 1,
          checkAncestors: 0,
          repairFile: 0,
          holdParent: 0,
          ownedByUser: 0,
        })
        const before = { ...counts }
        expect(provider.resolve("Fixture device:Fixture B")).toEqual([f.b.serviceID])
        expect(counts).toEqual(before)
        using snapshot = sample(provider, f, f.b.serviceID)
        const held = { ...counts }
        expect(provider.resolve("Fixture device:Fixture B", f.context)).toEqual([f.b.serviceID])
        expect(counts).toEqual(held)
        expect(vault.read()).toMatchObject({ type: "busy" })
        expect(counts.lock).toBe(held.lock + 1)
        expect(counts.read).toBe(held.read)
        snapshot.release()
        const read = vault.read()
        if ("type" in read) throw new Error("Released fixture guard stayed busy")
        read.release()
        expect(counts.read).toBe(held.read + 1)
      } finally {
        vault.close()
      }
    }))

  test("case-folded Linux home and Home remain several matches, not a chosen service", () =>
    withStore((f) => {
      namedAddresses(f, "home", "Home")
      const provider = attach(f)
      expect(provider.resolve("fixture device:HOME")).toEqual([f.a.serviceID, f.b.serviceID].sort())
      // The home label alone folds the same way: several matches, never one chosen.
      expect(provider.resolve("HOME")).toEqual([f.a.serviceID, f.b.serviceID].sort())
    }))

  test("a home label alone names this computer's home of that label, and never one outside this host's own context", () =>
    withStore((f) => {
      const provider = attach(f)
      // Valid but different: the bare label reaches the service its full form names, by the same normalization.
      expect(provider.resolve("Fixture B")).toEqual(provider.resolve("Fixture device:Fixture B"))
      expect(provider.resolve("Fixture B")).toEqual([f.b.serviceID])
      expect(provider.resolve("fixture%20b", f.context)).toEqual([f.b.serviceID])
      // Invalid: unknown, empty, and asked in another context.
      expect(provider.resolve("missing")).toEqual([])
      expect(provider.resolve("")).toEqual([])
      const foreign = `host:${InterlinkNetworkIdentity.hostID(f.b.home.nodePublic)}` as const
      expect(provider.resolve("Fixture B", foreign)).toEqual([])
      // Invalid, confusable: verified, matchable entries outside this host's own context (a network's, and another
      // host's), placed test-only because 1a makes none. Each is reached by its full label, never by its label alone.
      type Entry = { hostID: string; serviceID: ServiceID; contextID: string; value: LabelSnapshot; matchable: boolean }
      const labels = (provider as unknown as { labels: Map<string, Entry> }).labels
      const own = [...labels.values()].find((entry) => entry.serviceID === f.b.serviceID)!
      const placed = (key: string, contextID: string, ownContext: boolean, server: string) =>
        labels.set(key, {
          ...own,
          contextID,
          value: { ...structuredClone(own.value), ownContext, server: { ...own.value.server, value: server } },
        })
      placed("Fixture-network", "net:Fixture", true, "Fixture C")
      placed("Fixture-other-host", foreign, false, "Fixture D")
      expect(provider.resolve("Fixture device:Fixture C")).toEqual([f.b.serviceID])
      expect(provider.resolve("Fixture device:Fixture D")).toEqual([f.b.serviceID])
      expect(provider.resolve("Fixture C")).toEqual([])
      expect(provider.resolve("Fixture D")).toEqual([])
    }))

  test("Unicode full uppercase expansion makes straße and STRASSE ambiguous", () =>
    withStore((f) => {
      namedAddresses(f, "straße", "STRASSE")
      const provider = attach(f)
      expect(provider.resolve("Fixture device:stra%C3%9Fe")).toEqual([f.a.serviceID, f.b.serviceID].sort())
    }))

  test("percent escapes decode exactly once and cannot retarget a literal percent label", () =>
    withStore((f) => {
      namedAddresses(f, "%41", "A")
      const provider = attach(f)
      expect(provider.resolve("Fixture device:%2541")).toEqual([f.a.serviceID])
      expect(provider.resolve("Fixture device:%41")).toEqual([f.b.serviceID])
      expect(provider.resolve("Fixture device:A")).toEqual([f.b.serviceID])
      expect(provider.resolve("Fixture device:%252541")).toEqual([])
    }))

  test("a seeded old label persists only until a verified sample replaces that service's view", () =>
    withStore((f) => {
      const provider = attach(f)
      expect(provider.resolve("Fixture device:Fixture B")).toEqual([f.b.serviceID])
      namedAddresses(f, "Fixture A", "Renamed B")
      expect(provider.resolve("Fixture device:Fixture B")).toEqual([f.b.serviceID])
      expect(provider.resolve("Fixture device:Renamed B")).toEqual([])
      using snapshot = sample(provider, f, f.b.serviceID)
      expect(snapshot.value.type).toBe("valid")
      expect(provider.resolve("Fixture device:Fixture B")).toEqual([])
      expect(provider.resolve("Fixture device:Renamed B")).toEqual([f.b.serviceID])
      expect(provider.resolve("Fixture device:Fixture A")).toEqual([f.a.serviceID])
    }))

  test("an unverified device record is not seeded and never becomes a label or authority failure", () =>
    withStore(async (f) => {
      const original = InterlinkNetworkIdentity.verifyRecord(
        f.profile.records[f.profile.issuedHashes[2]],
        f.a.enroll.nodePublic,
      )
      const tampered = {
        ...original,
        body: { ...original.body, data: { ...original.body.data, deviceLabel: "Unverified device" } },
      }
      await futureGeneration(
        f,
        candidate(f, (profile) => ({ ...profile, records: { ...profile.records, [original.id]: tampered } })),
      )
      const provider = attach(f)
      expect(provider.resolve("Unverified device:Fixture B")).toEqual([])
      expect(provider.resolve("Fixture device:Fixture B")).toEqual([])
      using snapshot = sample(provider, f, f.b.serviceID)
      expect(snapshot.value.type).toBe("valid")
      expect(provider.labelSnapshot(f.a.hostID, f.b.serviceID, f.context).device).toEqual({
        value: null,
        source: "unknown",
        revision: null,
      })
      expect(provider.resolve("unknown device:Fixture B")).toEqual([])
    }))

  test("a malformed peer grant is not seeded, without erasing other verified entries", () =>
    withStore(async (f) => {
      const tampered = {
        ...f.b.grant,
        body: { ...f.b.grant.body, data: { ...f.b.grant.body.data, homeLabel: "Forged B" } },
      }
      await futureGeneration(
        f,
        candidate(f, (profile) => ({ ...profile, records: { ...profile.records, [f.b.grant.id]: tampered } })),
      )
      const provider = attach(f)
      expect(provider.fact.type).toBe("active")
      expect(provider.resolve("Fixture device:Forged B")).toEqual([])
      expect(provider.resolve("Fixture device:Fixture B")).toEqual([])
      expect(provider.resolve("Fixture device:Fixture A")).toEqual([f.a.serviceID])
    }))

  test("a credential-off active home still seeds its own and peer labels", () =>
    withStore((f) => {
      publish(
        f,
        candidate(f, (profile) => ({
          ...profile,
          certificates: { ...profile.certificates, [f.a.data.grantID]: "invalid-fixture-certificate" },
        })),
      )
      const provider = attach(f)
      expect(provider.fact.type).toBe("active")
      expect(provider.credentials()).toMatchObject({ type: "off", failure: { cause: "identity" } })
      expect(provider.resolve("Fixture device:Fixture A")).toEqual([f.a.serviceID])
      expect(provider.resolve("Fixture device:Fixture B")).toEqual([f.b.serviceID])
    }))

  test("a peer already ended at boot is not seeded", () =>
    withStore((f) => {
      publish(f, addEnd(f, revoke(f, f.b)))
      const provider = attach(f)
      expect(provider.resolve("Fixture device:Fixture B")).toEqual([])
      expect(provider.resolve("Fixture device:Fixture A")).toEqual([f.a.serviceID])
    }))

  test("a verified end removes matchability, preserves descriptive facts and cannot cause a false label collision", () =>
    withStore((f) => {
      const provider = attach(f)
      expect(provider.resolve("Fixture device:Fixture B")).toEqual([f.b.serviceID])
      publish(f, addEnd(f, revoke(f, f.b)))
      {
        using ended = sample(provider, f, f.b.serviceID)
        expect(ended.value.type).toBe("ended")
      }
      expect(provider.resolve("Fixture device:Fixture B")).toEqual([])
      expect(provider.labelSnapshot(f.a.hostID, f.b.serviceID, f.context).server.value).toBe("Fixture B")
      namedAddresses(f, "Fixture B", "Fixture B")
      using current = sample(provider, f, f.a.serviceID)
      expect(current.value.type).toBe("valid")
      expect(provider.resolve("Fixture device:Fixture B")).toEqual([f.a.serviceID])
    }))

  test("conflicting signed addresses are neither seeded nor made matchable by a held sample", () =>
    withStore((f) => {
      const provider = attach(f)
      const records = [address(f, f.b, "1", 43101, "first"), address(f, f.b, "1", 43102, "second")]
      publish(
        f,
        candidate(f, (profile) => ({
          ...profile,
          records: { ...profile.records, ...Object.fromEntries(records.map((record) => [record.id, record])) },
          addresses: { [f.b.serviceID]: records[0].id },
          issuedHashes: [...profile.issuedHashes, ...records.map((record) => record.id)],
        })),
      )
      const cold = attach(f)
      for (const label of ["Fixture B", "first", "second"]) expect(cold.resolve(`Fixture device:${label}`)).toEqual([])
      using held = sample(provider, f, f.b.serviceID)
      expect(held.value.type).toBe("held")
      for (const label of ["Fixture B", "first", "second"])
        expect(provider.resolve(`Fixture device:${label}`)).toEqual([])
    }))
})
