// ACF: CP-ocp-114 (the running home has one narrow address writer, sharing the guarded publication engine).
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdir, rename } from "node:fs/promises"
import { tmpdir } from "../../../fixture/tmpdir.js"
import { InterlinkNetworkStore } from "../../../../src/acf/interlink/network/store.js"
import { InterlinkNetworkIdentity } from "../../../../src/acf/interlink/network/identity.js"
import { InterlinkNetworkCodec } from "../../../../src/acf/interlink/network/codec.js"
import { InterlinkNetworkProtocol } from "../../../../src/acf/interlink/network/protocol.js"
import { address, addEnd, attach, candidate, holder, publish, revoke, storeFixture } from "./store.fixtures.js"
import type { StoreFixture } from "./store.fixtures.js"

const boot = "a".repeat(21) + "A"
const nextBoot = "b".repeat(21) + "A"
const endpoint = "https://127.0.0.1:42001/peer/v1"

async function fixture(
  body: (f: StoreFixture) => Promise<void> | void,
  controls: InterlinkNetworkStore.BackendControls = {},
) {
  await using root = await tmpdir("peer-address-fixture-")
  const f = await storeFixture(root.path, controls)
  try {
    await body(f)
  } finally {
    f.vault.close()
  }
}

function running(f: StoreFixture) {
  f.leaseA.release()
  const lease = f.vault.lease(f.pathsA.home, holder("service"))
  if ("type" in lease) throw new Error("Fixture service lease is busy")
  f.leaseA = lease
  return attach(f)
}

function read(f: StoreFixture) {
  const taken = f.vault.read()
  if ("type" in taken) throw new Error("Fixture read is busy")
  try {
    return taken.registry
  } finally {
    taken.release()
  }
}

function profile(registry: InterlinkNetworkStore.Registry, f: StoreFixture) {
  return registry.profiles[f.a.hostID] as InterlinkNetworkStore.LocalProfile
}

describe("running-home address publication", () => {
  test("one guarded generation publishes the own address, counter and hash without changing sibling authority", () =>
    fixture(async (f) => {
      const unknown = { ...f.registry, fixtureUnknown: { retained: ["opaque", 7] } }
      publish(f, { ...unknown, generation: "2" })
      const provider = running(f)
      const first = provider.publishAddress("https://127.0.0.1:42001/peer/v1", boot)
      expect(first).toMatchObject({ type: "published", generation: "3", addressVersion: "1" })
      if (first.type !== "published") throw new Error("Fixture publication is busy")
      const stored = read(f)
      const own = profile(stored, f)
      const signed = InterlinkNetworkIdentity.verifyRecord(own.records[first.recordID], f.a.home.nodePublic)
      expect(signed.body.data).toMatchObject({
        serviceID: f.a.serviceID,
        homeGrantID: f.a.data.grantID,
        addressVersion: "1",
        bootID: boot,
        endpoints: [{ kind: "direct-tls", url: "https://127.0.0.1:42001/peer/v1", scope: "host" }],
        protocolMajors: [1],
        capabilities: [...InterlinkNetworkProtocol.capabilities],
        certificate: f.profile.certificates[f.a.data.grantID],
      })
      expect(own.addresses[f.a.serviceID]).toBe(first.recordID)
      expect(Object.values(own.counters)).toEqual(["1"])
      expect(own.issuedHashes).toContain(first.recordID)
      expect(stored.fixtureUnknown).toEqual({ retained: ["opaque", 7] })
      expect(own.selected).toEqual(f.profile.selected)
      expect(own.records[f.b.grant.id]).toEqual(f.b.grant)
      expect(stored.bindings).toEqual(f.registry.bindings)
      const second = provider.publishAddress("https://127.0.0.1:42002/peer/v1", nextBoot)
      expect(second).toMatchObject({ type: "published", generation: "4", addressVersion: "2" })
      const peer = attach(f, "b")
      const snapshot = await Effect.runPromise(peer.validity(f.a.serviceID, f.context))
      if ("type" in snapshot) throw new Error("Fixture validity is busy")
      try {
        expect(snapshot.value.type).toBe("valid")
        expect(snapshot.registeredContact).toEqual({
          endpoints: ["https://127.0.0.1:42002/peer/v1"],
          bootID: nextBoot,
          addressVersion: "2",
        })
      } finally {
        snapshot.release()
      }
    }))

  test("the service address capability does not permit generic registry, key or enroll-signer access", () =>
    fixture((f) => {
      const provider = running(f)
      expect(() =>
        f.vault.publish(
          f.leaseA,
          "1",
          candidate(f, (p) => p),
        ),
      ).toThrow("stopped helper")
      expect(() => f.vault.writeKey(f.leaseA, f.pathsA, f.a.home.nodePrivate)).toThrow("stopped helper")
      expect(() => f.vault.enrollKey(f.leaseA, f.pathsA)).toThrow("stopped helper")
      const credential = provider.credentials()
      if (credential.type !== "ready") throw new Error("Fixture credential is off")
      expect(() =>
        f.vault.publishAddress(
          f.referenceA,
          f.pathsA,
          f.leaseA,
          f.b.home.nodePrivate,
          Buffer.from(credential.chain[0]).toString("base64url"),
          "https://127.0.0.1:42001/peer/v1",
          boot,
          f.clock(),
        ),
      ).toThrow("running credential")
      expect(read(f).generation).toBe("1")
      expect(provider.publishAddress("https://127.0.0.1:42001/peer/v1", boot).type).toBe("published")
    }))

  test("address publication couples the privately held lease to its reference, home and vault in both directions", () =>
    fixture((f) => {
      running(f)
      f.leaseB.release()
      const b = f.vault.lease(f.pathsB.home, holder("service"))
      if ("type" in b) throw new Error("Fixture service lease is busy")
      const direct = (side: "a" | "b", lease: InterlinkNetworkStore.HomeLease, override = {}) => {
        const ref = side === "a" ? f.referenceA : f.referenceB
        const paths = side === "a" ? f.pathsA : f.pathsB
        const key = f[side].home.nodePrivate
        return f.vault.publishAddress(
          { ...ref, ...override },
          paths,
          lease,
          key,
          String(f.profile.certificates[ref.homeGrantID]),
          endpoint,
          boot,
          f.clock(),
        )
      }
      // The public lease's descriptive home is not the held lease proof.
      const publicHome = structuredClone(f.leaseA.home)
      Object.assign(f.leaseA.home, b.home)
      expect(() => direct("b", f.leaseA)).toThrow("leased home and vault")
      Object.assign(f.leaseA.home, publicHome)
      expect(() => direct("a", b)).toThrow("leased home and vault")
      expect(() => direct("a", f.leaseA, { homeRoot: f.pathsB.home })).toThrow("leased home and vault")
      expect(() => direct("a", f.leaseA, { vault: f.pathsB.home })).toThrow("leased home and vault")
      expect(read(f).generation).toBe("1")
      expect(direct("a", f.leaseA)).toMatchObject({ addressVersion: "1" })
      expect(direct("b", b)).toMatchObject({ addressVersion: "1" })
    }))

  test("an equivocation refuses publication at the highest contact version, not below a clean contact", () => {
    let replacements = 0
    return fixture(
      (f) => {
        const left = address(f, f.a, "1", 42001)
        const right = address(f, f.a, "1", 42002)
        const clean = address(f, f.a, "2", 42003)
        const withAddresses = (...bodies: (typeof left)[]) =>
          candidate(f, (p) => ({
            ...p,
            records: { ...p.records, ...Object.fromEntries(bodies.map((body) => [body.id, body])) },
            addresses: { ...p.addresses, [f.a.serviceID]: bodies[0].id },
            issuedHashes: [...p.issuedHashes, ...bodies.map((body) => body.id)],
          }))
        publish(f, withAddresses(left, right))
        const provider = running(f)
        const before = read(f)
        const beforeWrites = replacements
        expect(() => provider.publishAddress(endpoint, boot)).toThrow(
          "The local address has conflicting signed versions",
        )
        expect(replacements).toBe(beforeWrites)
        expect(read(f)).toEqual(before)

        expect(f.vault.publish(f.leaseB, before.generation, withAddresses(clean)).type).toBe("published")
        const withoutTopConflict = replacements
        expect(provider.publishAddress(endpoint, boot)).toMatchObject({ type: "published", addressVersion: "3" })
        expect(replacements).toBe(withoutTopConflict + 1)
        const stored = profile(read(f), f)
        expect(stored.records[left.id]).toEqual(left)
        expect(stored.records[right.id]).toEqual(right)
        expect(stored.records[clean.id]).toBeUndefined()
      },
      {
        cut: (name) => {
          if (name === "before-replace") replacements++
        },
      },
    )
  })

  test("pruning keeps old equivocations, other grants, services and contexts, and unverified bodies", () =>
    fixture((f) => {
      const removable = address(f, f.a, "3", 42003)
      const older = address(f, f.a, "2", 42002)
      const conflictA = address(f, f.a, "1", 42001)
      const conflictB = address(f, f.a, "1", 42002)
      const confirmed = address(f, f.a, "0", 42000)
      const uninterpretable = InterlinkNetworkIdentity.signRecord(
        { ...confirmed.body, crit: ["fixture-address-restriction"] },
        f.a.home.nodePrivate,
      )
      const beyond = InterlinkNetworkIdentity.signRecord(
        { ...uninterpretable.body, data: { ...uninterpretable.body.data, addressVersion: "7" } },
        f.a.home.nodePrivate,
      )
      const sibling = address(f, f.b, "2", 42102)
      const otherGrant = InterlinkNetworkIdentity.signRecord(
        { ...removable.body, data: { ...removable.body.data, homeGrantID: f.b.data.grantID } },
        f.a.home.nodePrivate,
      )
      const otherContext = InterlinkNetworkIdentity.signRecord(
        { ...removable.body, scope: `net:${"net_" + "a".repeat(52)}` },
        f.a.home.nodePrivate,
      )
      const broken = address(f, f.a, "0", 42204)
      const unverified = { ...broken, signature: conflictA.signature }
      const keep = [
        conflictA,
        conflictB,
        confirmed,
        uninterpretable,
        beyond,
        sibling,
        otherGrant,
        otherContext,
        unverified,
      ]
      const records = [removable, older, ...keep]
      publish(
        f,
        candidate(f, (p) => ({
          ...p,
          records: { ...p.records, ...Object.fromEntries(records.map((value) => [value.id, value])) },
          addresses: { [f.a.serviceID]: removable.id, [f.b.serviceID]: sibling.id },
          issuedHashes: [
            ...p.issuedHashes,
            ...records.filter((value) => value !== unverified && value !== uninterpretable).map((value) => value.id),
          ],
        })),
      )
      const provider = running(f)
      const planted = read(f)
      expect(() => provider.publishAddress(endpoint, boot)).toThrow("lacks a retained issuance ID")
      expect(read(f)).toEqual(planted)
      // Supply its issuance proof in the fixture only; this is not an operator repair route.
      expect(
        f.vault.publish(
          f.leaseB,
          planted.generation,
          candidate(f, (p) => ({
            ...p,
            issuedHashes: [...p.issuedHashes, uninterpretable.id],
          })),
        ),
      ).toMatchObject({ type: "published" })
      expect(provider.publishAddress(endpoint, boot)).toMatchObject({ addressVersion: "8" })
      const stored = profile(read(f), f)
      expect(stored.records[removable.id]).toBeUndefined()
      expect(stored.issuedHashes).toContain(removable.id)
      expect(stored.records[older.id]).toBeUndefined()
      expect(stored.issuedHashes).toContain(older.id)
      for (const value of keep) expect(stored.records[value.id]).toEqual(value)
      expect(stored.addresses[f.b.serviceID]).toBe(sibling.id)
      expect(stored.homeGrants).toEqual(f.profile.homeGrants)
    }))

  test("a replay cannot put a pruned issue ID's signed body back, but the current body can be retained unchanged", () =>
    fixture((f) => {
      const provider = running(f)
      const first = provider.publishAddress(endpoint, boot)
      if (first.type !== "published") throw new Error("Fixture publication is busy")
      const stale = profile(read(f), f).records[first.recordID]
      const second = provider.publishAddress(endpoint, nextBoot)
      if (second.type !== "published") throw new Error("Fixture publication is busy")
      const before = read(f)
      const active = profile(before, f)
      expect(active.issuedHashes).toContain(first.recordID)
      expect(active.records[first.recordID]).toBeUndefined()
      const next = { ...before, generation: String(Number(before.generation) + 1) }
      expect(() =>
        f.vault.publish(f.leaseB, before.generation, {
          ...next,
          profiles: {
            ...next.profiles,
            [f.a.hostID]: {
              ...active,
              addresses: { ...active.addresses, [f.a.serviceID]: first.recordID },
              records: { ...active.records, [first.recordID]: stale },
            },
          },
        }),
      ).toThrow("superseded signed body")
      expect(read(f)).toEqual(before)
      expect(f.vault.publish(f.leaseB, before.generation, next)).toMatchObject({ type: "published" })
      expect(profile(read(f), f).addresses[f.a.serviceID]).toBe(second.recordID)
    }))

  test("with 5,000 boots' worth of issuance IDs, rollover keeps one own body and retirement still fits", () =>
    fixture((f) => {
      // Seed compact issuance history, then exercise four real guarded publication generations at this size.
      const prefix = Array.from(
        { length: 4_996 },
        (_, index) => `rec_${InterlinkNetworkCodec.domainHash("fixture-address-history", Buffer.from(String(index)))}`,
      )
      const counter = InterlinkNetworkCodec.canonical([
        "address",
        InterlinkNetworkIdentity.keyID(f.a.home.nodePrivate),
        f.a.data.grantID,
        f.context,
      ])
      publish(
        f,
        candidate(f, (p) => ({
          ...p,
          counters: { [counter]: "4996" },
          issuedHashes: [...p.issuedHashes, ...prefix],
        })),
      )
      const provider = running(f)
      const issued: string[] = []
      for (let version = 4997; version <= 5000; version++) {
        const bootID = Buffer.from(String(version).padStart(16, "0")).toString("base64url")
        const result = provider.publishAddress(endpoint, bootID)
        if (result.type !== "published") throw new Error("Fixture publication is busy")
        issued.push(result.recordID)
        expect(result.addressVersion).toBe(String(version))
        const active = profile(read(f), f)
        expect(Object.keys(active.records).sort()).toEqual([...Object.keys(f.profile.records), result.recordID].sort())
        expect(active.issuedHashes).toEqual([...f.profile.issuedHashes, ...issued])
        expect(active.counters[counter]).toBe(String(version))
      }
      const current = read(f)
      const active = profile(current, f)
      expect(Buffer.byteLength(InterlinkNetworkCodec.canonical(current))).toBeLessThan(350_000)
      const retired = revoke(f, f.a)
      const { [f.a.data.grantID]: _removed, ...certificates } = active.certificates
      f.leaseA.release()
      const helper = f.vault.lease(f.pathsA.home, holder("helper"))
      if ("type" in helper) throw new Error("Fixture helper lease is busy")
      f.leaseA = helper
      expect(
        f.vault.publish(helper, current.generation, {
          ...current,
          generation: String(Number(current.generation) + 1),
          profiles: {
            ...current.profiles,
            [f.a.hostID]: {
              ...active,
              certificates,
              records: { ...active.records, [retired.id]: retired },
              endRecordIDs: [...active.endRecordIDs, retired.id],
              issuedHashes: [...active.issuedHashes, retired.id],
            },
          },
        }),
      ).toMatchObject({ type: "published" })
      expect(attach(f).fact).toMatchObject({ type: "retired", endRecordID: retired.id })
    }))

  test("contention reads and writes nothing, then the same operation can acquire normally", () => {
    let reads = 0
    return fixture(
      (f) => {
        const provider = running(f)
        const held = f.vault.read()
        if ("type" in held) throw new Error("Fixture guard is busy")
        const before = reads
        try {
          expect(provider.publishAddress("https://127.0.0.1:42001/peer/v1", boot)).toEqual({
            type: "busy",
            observation: expect.any(String),
          })
          expect(reads).toBe(before)
        } finally {
          held.release()
        }
        expect(read(f).generation).toBe("1")
        expect(provider.publishAddress("https://127.0.0.1:42001/peer/v1", boot).type).toBe("published")
      },
      {
        cut: (name) => {
          if (name === "before-read") reads++
        },
      },
    )
  })

  test("a binding replacement or non-loopback endpoint cannot publish even with the retained key", () =>
    fixture(async (f) => {
      const provider = running(f)
      expect(() => provider.publishAddress("https://localhost:42001/peer/v1", boot)).toThrow()
      expect(() => provider.publishAddress("https://127.0.0.2:42001/peer/v1", boot)).toThrow()
      expect(() => provider.publishAddress("https://127.0.0.1:42001", boot)).toThrow()
      await rename(f.pathsA.state, `${f.pathsA.state}-old`)
      await mkdir(f.pathsA.state)
      expect(() => provider.publishAddress("https://127.0.0.1:42001/peer/v1", boot)).toThrow("home folders")
      expect(read(f).generation).toBe("1")
    }))

  test("a freshly signed own end prevents publication without turning the fixed active fact into absent", () =>
    fixture((f) => {
      const provider = running(f)
      // A privileged fixture injects the signed end; stopped-helper commissioning is N-07's separate gate.
      const next = addEnd(f, revoke(f, f.a))
      expect(f.vault.publish(f.leaseB, "1", next).type).toBe("published")
      expect(provider.fact.type).toBe("active")
      expect(() => provider.publishAddress("https://127.0.0.1:42001/peer/v1", boot)).toThrow("not currently active")
      expect(read(f).generation).toBe("2")
    }))

  test("the counter advances beyond retained signed versions, and uint64 exhaustion publishes nothing", () =>
    fixture((f) => {
      const old = address(f, f.a, "7", 42007)
      const counter = InterlinkNetworkCodec.canonical([
        "address",
        InterlinkNetworkIdentity.keyID(f.a.home.nodePrivate),
        f.a.data.grantID,
        f.context,
      ])
      publish(
        f,
        candidate(f, (p) => ({
          ...p,
          records: { ...p.records, [old.id]: old },
          addresses: { ...p.addresses, [f.a.serviceID]: old.id },
          counters: { ...p.counters, [counter]: "18446744073709551615" },
          issuedHashes: [...p.issuedHashes, old.id],
        })),
      )
      const provider = running(f)
      expect(() => provider.publishAddress("https://127.0.0.1:42001/peer/v1", boot)).toThrow()
      expect(read(f).generation).toBe("2")
      const current = read(f)
      const own = profile(current, f)
      const next = {
        ...current,
        generation: "3",
        profiles: {
          ...current.profiles,
          [f.a.hostID]: {
            ...own,
            counters: { ...own.counters, [counter]: "2" },
          },
        },
      }
      expect(f.vault.publish(f.leaseB, "2", next).type).toBe("published")
      expect(provider.publishAddress("https://127.0.0.1:42001/peer/v1", boot)).toMatchObject({ addressVersion: "8" })
    }))

  test("pre-replacement keeps the old body; post-replacement keeps the new body and pruning despite uncertainty", () => {
    let cut: InterlinkNetworkStore.StoreCut | undefined
    return fixture(
      (f) => {
        const provider = running(f)
        const first = provider.publishAddress(endpoint, boot)
        if (first.type !== "published") throw new Error("Fixture publication is busy")
        const before = read(f)
        cut = "before-replace"
        expect(() => provider.publishAddress(endpoint, nextBoot)).toThrow()
        expect(read(f)).toEqual(before)
        cut = "after-replace"
        let failure: unknown
        try {
          provider.publishAddress(endpoint, nextBoot)
        } catch (cause) {
          failure = cause
        } finally {
          cut = undefined
        }
        expect(failure).toBeInstanceOf(InterlinkNetworkStore.PublicationUnconfirmed)
        expect(failure).toMatchObject({ visibleGeneration: "3", attemptedGeneration: "3" })
        const stored = read(f)
        const own = profile(stored, f)
        expect(stored.generation).toBe("3")
        expect(own.addresses[f.a.serviceID]).not.toBe(first.recordID)
        expect(own.issuedHashes).toContain(first.recordID)
        expect(own.records[first.recordID]).toBeUndefined()
        expect(provider.publishAddress("https://127.0.0.1:42002/peer/v1", nextBoot)).toMatchObject({
          addressVersion: "3",
        })
      },
      {
        cut: (name) => {
          if (name === cut) throw new Error("Fixture flush failure")
        },
      },
    )
  })
})
