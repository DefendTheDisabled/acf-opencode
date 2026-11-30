// ACF: CP-ocp-114 (the running home has one narrow address writer, sharing the guarded publication engine).
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { X509Certificate } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, writeFileSync } from "node:fs"
import { mkdir, rename } from "node:fs/promises"
import { join } from "node:path"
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

const fixtureVault = (f: StoreFixture) => join(f.root, "vault")
const registryFile = (f: StoreFixture) => join(fixtureVault(f), "registry.json")
const stages = (f: StoreFixture) => readdirSync(fixtureVault(f)).filter((name) => name.startsWith("registry.json.tmp."))

function siblingWrite(f: StoreFixture, update: (current: InterlinkNetworkStore.Registry) => unknown) {
  const current = read(f)
  expect(f.vault.publish(f.leaseB, current.generation, update(current))).toMatchObject({ type: "published" })
}

describe("running-home address publication", () => {
  test("one guarded generation publishes the own address, counter and hash without changing sibling authority", () =>
    fixture(async (f) => {
      const unknown = { ...f.registry, fixtureUnknown: { retained: ["opaque", 7] } }
      publish(f, { ...unknown, generation: "2" })
      const provider = running(f)
      const first = await provider.publishAddress("https://127.0.0.1:42001/peer/v1", boot)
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
      const second = await provider.publishAddress("https://127.0.0.1:42002/peer/v1", nextBoot)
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
    fixture(async (f) => {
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
      await expect(
        f.vault.publishAddress(
          f.referenceA,
          f.pathsA,
          f.leaseA,
          f.b.home.nodePrivate,
          Buffer.from(credential.chain[0]).toString("base64url"),
          "https://127.0.0.1:42001/peer/v1",
          boot,
          f.clock,
        ),
      ).rejects.toThrow("running credential")
      expect(read(f).generation).toBe("1")
      expect((await provider.publishAddress("https://127.0.0.1:42001/peer/v1", boot)).type).toBe("published")
    }))

  test("address publication couples the privately held lease to its reference, home and vault in both directions", () =>
    fixture(async (f) => {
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
          f.clock,
        )
      }
      // The public lease's descriptive home is not the held lease proof.
      const publicHome = structuredClone(f.leaseA.home)
      Object.assign(f.leaseA.home, b.home)
      await expect(direct("b", f.leaseA)).rejects.toThrow("leased home and vault")
      Object.assign(f.leaseA.home, publicHome)
      await expect(direct("a", b)).rejects.toThrow("leased home and vault")
      await expect(direct("a", f.leaseA, { homeRoot: f.pathsB.home })).rejects.toThrow("leased home and vault")
      await expect(direct("a", f.leaseA, { vault: f.pathsB.home })).rejects.toThrow("leased home and vault")
      expect(read(f).generation).toBe("1")
      expect(await direct("a", f.leaseA)).toMatchObject({ addressVersion: "1" })
      expect(await direct("b", b)).toMatchObject({ addressVersion: "1" })
    }))

  test.skipIf(process.platform === "win32")(
    "Linux: publication's vault locator is checked by object: a new folder at the vault's exact name is refused before any write",
    () =>
      fixture(async (f) => {
        const provider = running(f)
        const path = f.vault.path
        // The opened root moves away and an empty folder takes its exact name: the same spelling, another object.
        renameSync(path, `${path}-moved`)
        mkdirSync(path, { mode: 0o700 })
        try {
          await expect(provider.publishAddress(endpoint, boot)).rejects.toThrow("leased home and vault")
          expect(readdirSync(path)).toEqual([]) // Nothing staged or written there.
        } finally {
          rmdirSync(path)
          renameSync(`${path}-moved`, path)
        }
        // Opposite: the root back at its name is the opened object again, and publication proceeds.
        expect(await provider.publishAddress(endpoint, boot)).toMatchObject({ type: "published", addressVersion: "1" })
      }),
  )

  test("an equivocation refuses publication at the highest contact version, not below a clean contact", () => {
    let replacements = 0
    return fixture(
      async (f) => {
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
        await expect(provider.publishAddress(endpoint, boot)).rejects.toThrow(
          "The local address has conflicting signed versions",
        )
        expect(replacements).toBe(beforeWrites)
        expect(read(f)).toEqual(before)

        expect(f.vault.publish(f.leaseB, before.generation, withAddresses(clean)).type).toBe("published")
        const withoutTopConflict = replacements
        expect(await provider.publishAddress(endpoint, boot)).toMatchObject({ type: "published", addressVersion: "3" })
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
    fixture(async (f) => {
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
      await expect(provider.publishAddress(endpoint, boot)).rejects.toThrow("lacks a retained issuance ID")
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
      expect(await provider.publishAddress(endpoint, boot)).toMatchObject({ addressVersion: "8" })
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
    fixture(async (f) => {
      const provider = running(f)
      const first = await provider.publishAddress(endpoint, boot)
      if (first.type !== "published") throw new Error("Fixture publication is busy")
      const stale = profile(read(f), f).records[first.recordID]
      const second = await provider.publishAddress(endpoint, nextBoot)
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
    fixture(async (f) => {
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
        const result = await provider.publishAddress(endpoint, bootID)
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
      async (f) => {
        const provider = running(f)
        const held = f.vault.read()
        if ("type" in held) throw new Error("Fixture guard is busy")
        const before = reads
        try {
          expect(await provider.publishAddress("https://127.0.0.1:42001/peer/v1", boot)).toEqual({
            type: "busy",
            observation: expect.any(String),
          })
          expect(reads).toBe(before)
        } finally {
          held.release()
        }
        expect(read(f).generation).toBe("1")
        expect((await provider.publishAddress("https://127.0.0.1:42001/peer/v1", boot)).type).toBe("published")
      },
      {
        cut: (name) => {
          if (name === "before-read") reads++
        },
      },
    )
  })

  test("snapshot read guard gives a sibling Busy rather than a native replacement fault", () => {
    let atRead: (() => void) | undefined
    return fixture(
      async (f) => {
        const provider = running(f)
        let concurrent: unknown
        const unchanged = candidate(f, (p) => p)
        atRead = () => {
          try {
            concurrent = f.vault.publish(f.leaseB, "1", unchanged)
          } catch (cause) {
            concurrent = cause
          }
        }
        expect(await provider.publishAddress(endpoint, boot)).toMatchObject({ type: "published", generation: "2" })
        if (concurrent instanceof Error) throw concurrent
        expect(concurrent).toMatchObject({ type: "busy" })
        siblingWrite(f, (current) => ({ ...current, generation: "3", fixtureSibling: "after read close" }))
        expect(read(f)).toMatchObject({ generation: "3", fixtureSibling: "after read close" })
      },
      {
        cut: (name) => {
          if (name !== "after-read") return
          const sibling = atRead
          atRead = undefined
          // At the actual native live-file cut, the read descriptor has not closed yet.
          sibling?.()
        },
      },
    )
  })

  test("address setup can use its existing asynchronous budget when the first guard is briefly held", () =>
    fixture(async (f) => {
      const provider = running(f)
      const held = f.vault.read()
      if ("type" in held) throw new Error("Fixture guard is busy")
      let released = false
      const pending = provider.publishAddress(endpoint, boot, { guardWaitMs: 400 })
      setImmediate(() => {
        held.release()
        released = true
      })
      const result = await pending
      expect(released).toBe(true)
      expect(result).toMatchObject({ type: "published", generation: "2" })
    }))

  test("a sibling can replace the newly published registry as soon as the final guard is free", () => {
    let sibling!: () => void
    return fixture(
      async (f) => {
        const provider = running(f)
        let observed: unknown
        sibling = () => {
          const current = read(f)
          try {
            observed = f.vault.publish(f.leaseB, current.generation, {
              ...current,
              generation: "3",
              fixtureSibling: true,
            })
          } catch (cause) {
            observed = cause
          }
        }
        expect(await provider.publishAddress(endpoint, boot)).toMatchObject({ type: "published", generation: "2" })
        if (observed instanceof Error) throw observed
        expect(observed).toMatchObject({ type: "published", generation: "3" })
        expect(read(f)).toMatchObject({ generation: "3", fixtureSibling: true })
      },
      { address: { replaced: () => sibling() } },
    )
  })

  test("a binding replacement or non-loopback endpoint cannot publish even with the retained key", () =>
    fixture(async (f) => {
      const provider = running(f)
      await expect(provider.publishAddress("https://localhost:42001/peer/v1", boot)).rejects.toThrow()
      await expect(provider.publishAddress("https://127.0.0.2:42001/peer/v1", boot)).rejects.toThrow()
      await expect(provider.publishAddress("https://127.0.0.1:42001", boot)).rejects.toThrow()
      await rename(f.pathsA.state, `${f.pathsA.state}-old`)
      await mkdir(f.pathsA.state)
      await expect(provider.publishAddress("https://127.0.0.1:42001/peer/v1", boot)).rejects.toThrow("home folders")
      expect(read(f).generation).toBe("1")
    }))

  test("a freshly signed own end prevents publication without turning the fixed active fact into absent", () =>
    fixture(async (f) => {
      const provider = running(f)
      // A privileged fixture injects the signed end; stopped-helper commissioning is N-07's separate gate.
      const next = addEnd(f, revoke(f, f.a))
      expect(f.vault.publish(f.leaseB, "1", next).type).toBe("published")
      expect(provider.fact.type).toBe("active")
      await expect(provider.publishAddress("https://127.0.0.1:42001/peer/v1", boot)).rejects.toThrow(
        "not currently active",
      )
      expect(read(f).generation).toBe("2")
    }))

  test("the counter advances beyond retained signed versions, and uint64 exhaustion publishes nothing", () =>
    fixture(async (f) => {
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
      await expect(provider.publishAddress("https://127.0.0.1:42001/peer/v1", boot)).rejects.toThrow()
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
      expect(await provider.publishAddress("https://127.0.0.1:42001/peer/v1", boot)).toMatchObject({
        addressVersion: "8",
      })
    }))

  test("pre-replacement keeps the old body; post-replacement keeps the new body and pruning despite uncertainty", () => {
    let cut: InterlinkNetworkStore.StoreCut | undefined
    return fixture(
      async (f) => {
        const provider = running(f)
        const first = await provider.publishAddress(endpoint, boot)
        if (first.type !== "published") throw new Error("Fixture publication is busy")
        const before = read(f)
        cut = "before-replace"
        await expect(provider.publishAddress(endpoint, nextBoot)).rejects.toThrow()
        expect(read(f)).toEqual(before)
        cut = "after-replace"
        let failure: unknown
        try {
          await provider.publishAddress(endpoint, nextBoot)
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
        expect(await provider.publishAddress("https://127.0.0.1:42002/peer/v1", nextBoot)).toMatchObject({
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

  test("exact-image check accepts identical bytes but reprepares on a same-generation byte change", async () => {
    for (const change of [false, true]) {
      let f!: StoreFixture
      let attempts = 0
      await fixture(
        async (value) => {
          f = value
          expect(await running(f).publishAddress(endpoint, boot)).toMatchObject({
            generation: "2",
            addressVersion: "1",
          })
          expect(attempts).toBe(change ? 2 : 1)
          expect(read(f).fixtureSibling).toBe(change ? "same generation, new bytes" : undefined)
          expect(stages(f)).toEqual([])
        },
        {
          address: {
            staged: () => {
              if (++attempts !== 1) return
              const original = readFileSync(registryFile(f))
              const bytes = change
                ? InterlinkNetworkCodec.canonical({ ...read(f), fixtureSibling: "same generation, new bytes" })
                : original
              // Deliberate same-generation edit in the private fixture; ordinary helper writes increment it.
              const held = f.vault.read()
              if ("type" in held) throw new Error("Preparation unexpectedly holds the authority guard")
              try {
                writeFileSync(registryFile(f), bytes)
              } finally {
                held.release()
              }
            },
          },
        },
      )
    }
  })

  test("a retirement that wins after staging is never overwritten by a stale prepared address", () => {
    let change!: () => void
    let refreshes = 0
    return fixture(
      async (f) => {
        const provider = running(f)
        const record = revoke(f, f.a)
        change = () => expect(f.vault.publish(f.leaseB, "1", addEnd(f, record))).toMatchObject({ type: "published" })
        await expect(provider.publishAddress(endpoint, boot)).rejects.toThrow("not currently active")
        expect(read(f).generation).toBe("2")
        expect(profile(read(f), f).endRecordIDs).toContain(record.id)
        expect(profile(read(f), f).addresses).toEqual({})
        expect(refreshes).toBe(1)
        expect(stages(f)).toEqual([])
      },
      {
        address: {
          staged: () => {
            if (++refreshes === 1) change()
          },
        },
      },
    )
  })

  test("one legitimate competing write is retained by a retry; two return Busy with no stale replace", async () => {
    for (const competitors of [1, 2]) {
      let change!: (attempt: number) => void
      let attempts = 0
      await fixture(
        async (f) => {
          const provider = running(f)
          change = (index) =>
            siblingWrite(f, (current) => ({
              ...current,
              generation: String(index + 1),
              [`fixtureSibling${index}`]: index,
            }))
          const result = await provider.publishAddress(endpoint, boot)
          expect(attempts).toBe(2)
          expect(read(f)).toMatchObject({ generation: "3", fixtureSibling1: 1 })
          expect(read(f).fixtureSibling2).toBe(competitors === 2 ? 2 : undefined)
          expect(result.type).toBe(competitors === 1 ? "published" : "busy")
          expect(Object.keys(profile(read(f), f).addresses)).toHaveLength(competitors === 1 ? 1 : 0)
          expect(stages(f)).toEqual([])
        },
        {
          address: {
            staged: () => {
              if (++attempts <= competitors) change(attempts)
            },
          },
        },
      )
    }
  })

  test("a different staged file with identical bytes is refused and never deleted by name", () => {
    let substitute!: () => void
    return fixture(
      async (f) => {
        const provider = running(f)
        let foreign = ""
        let identical!: Uint8Array
        substitute = () => {
          const [stage] = stages(f)
          foreign = join(fixtureVault(f), stage)
          // Win32's witness denies writes, but shares DELETE for an atomic rename. This is an owned fixture only.
          identical = readFileSync(foreign)
          renameSync(foreign, join(fixtureVault(f), "fixture-original-stage"))
          writeFileSync(foreign, identical, { mode: 0o600, flag: "wx" })
        }
        await expect(provider.publishAddress(endpoint, boot)).rejects.toThrow("stage-identity")
        expect(read(f).generation).toBe("1")
        expect(Buffer.compare(readFileSync(foreign), identical)).toBe(0)
      },
      { address: { staged: () => substitute() } },
    )
  })

  test("the verified certificate window is still required at the synchronous replace cut", () => {
    let expired = false
    return fixture(
      async (f) => {
        const deadline = Date.parse(new X509Certificate(new Uint8Array(f.a.leaf.rawData)).validTo)
        expect(deadline).toBeGreaterThan(f.clock())
        const time = () => (expired ? deadline + 1 : f.clock())
        running(f)
        const provider = f.vault.attach(f.referenceA, f.pathsA, f.leaseA, time)
        if ("type" in provider) throw new Error("Fixture attach is busy")
        await expect(provider.publishAddress(endpoint, boot)).rejects.toThrow("expired during address publication")
        expect(provider.fact.type).toBe("active")
        expect(read(f).generation).toBe("1")
        expect(stages(f)).toEqual([])
      },
      {
        address: {
          staged: () => {
            expired = true
          },
        },
      },
    )
  })

  test("retained preparation leaves short service turns and guard CPU spans", () => {
    let guardStart: NodeJS.CpuUsage | undefined
    let maxGuardCPU = 0
    let measure = false
    const milliseconds = (usage: NodeJS.CpuUsage) => (usage.user + usage.system) / 1_000
    return fixture(
      async (f) => {
        // The previous check is a cheap guard cut, not a second A11. Seed outside measured turns.
        const records = Array.from({ length: 1_201 }, (_, i) =>
          address(f, f.a, String(Math.floor(i / 2) + 1), 42001 + i),
        )
        publish(
          f,
          candidate(f, (p) => ({
            ...p,
            records: { ...p.records, ...Object.fromEntries(records.map((record) => [record.id, record])) },
            issuedHashes: [...p.issuedHashes, ...records.map((record) => record.id)],
          })),
        )
        const provider = running(f)
        let previous = process.threadCpuUsage()
        let maxTurnCPU = 0
        let ticks = 0
        let heartbeat: ReturnType<typeof setImmediate>
        const sample = () => {
          const cpu = process.threadCpuUsage()
          maxTurnCPU = Math.max(
            maxTurnCPU,
            milliseconds({ user: cpu.user - previous.user, system: cpu.system - previous.system }),
          )
          previous = cpu
          ticks++
          heartbeat = setImmediate(sample)
        }
        await new Promise<void>((resolve) => setImmediate(resolve))
        previous = process.threadCpuUsage()
        heartbeat = setImmediate(sample)
        measure = true
        try {
          expect(await provider.publishAddress(endpoint, boot)).toMatchObject({
            type: "published",
            addressVersion: "602",
          })
          await new Promise<void>((resolve) => setImmediate(resolve))
        } finally {
          clearImmediate(heartbeat)
          measure = false
        }
        // CPU excludes unrelated host descheduling. The admitted quiet probe separately gates actual wall spans.
        expect(maxTurnCPU).toBeLessThan(100)
        expect(maxGuardCPU).toBeLessThan(40)
        expect(ticks).toBeGreaterThan(2)
      },
      {
        cut: (name) => {
          if (!measure) return
          if (name === "guard-tracked") guardStart = process.threadCpuUsage()
          if (name === "before-replace" && guardStart) maxGuardCPU = milliseconds(process.threadCpuUsage(guardStart))
        },
      },
    )
  }, 15_000)
})
