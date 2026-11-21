// ACF: CP-ocp-114 (real native store, exact terminal authority and replaceable GrantID-keyed certificates).
import { describe, expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { cp, mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "../../../fixture/tmpdir.js"
import { InterlinkNetworkStore } from "../../../../src/acf/interlink/network/store.js"
import { InterlinkNetworkIdentity } from "../../../../src/acf/interlink/network/identity.js"
import { InterlinkNetworkCodec } from "../../../../src/acf/interlink/network/codec.js"
import type { ContextID, ServiceID } from "../../../../src/acf/interlink/network/contract.js"
import { material, now } from "./identity.fixtures.js"
import {
  addEnd,
  acquisitionCuts,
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

async function withStore(
  body: (fixture: StoreFixture) => Promise<void> | void,
  controls: InterlinkNetworkStore.BackendControls = {},
) {
  await using dir = await tmpdir("peer-store-fixture-")
  const fixture = await storeFixture(dir.path, controls)
  try {
    await body(fixture)
  } finally {
    fixture.vault.close()
  }
}
async function take(provider: InterlinkNetworkStore.Provider, service: ServiceID, context: ContextID) {
  const value = await Effect.runPromise(provider.validity(service, context))
  if ("type" in value) throw new Error(value.observation)
  return { ...value, [Symbol.dispose]: value.release }
}

describe("the private local registry", () => {
  test("real contention stays plain Busy without a verification failure", () =>
    withStore(async (f) => {
      const provider = attach(f)
      using snapshot = await take(provider, f.b.serviceID, f.context)
      const contended = await Effect.runPromise(provider.validity(f.b.serviceID, f.context))
      expect(contended).toEqual({ type: "busy", observation: expect.any(String) })
      expect(Object.hasOwn(contended, "failure")).toBe(false)
      snapshot.release()
      using next = await take(provider, f.b.serviceID, f.context)
      expect(next.value.type).toBe("valid")
    }))

  test("a lasting authority failure reports its typed safe cause without retaining the guard", () =>
    withStore(async (f) => {
      const provider = attach(f)
      expect(
        await Effect.runPromise(
          provider.validity(f.b.serviceID, `host:${InterlinkNetworkIdentity.hostID(f.b.home.nodePublic)}`),
        ),
      ).toMatchObject({
        type: "busy",
        failure: { cause: "identity", observation: "This provider has no authority in that context" },
      })
      expect(
        await Effect.runPromise(
          provider.validity(InterlinkNetworkIdentity.serviceID(f.a.enroll.nodePublic), f.context),
        ),
      ).toMatchObject({
        type: "busy",
        failure: { cause: "identity", observation: "No verified selected home grant is known" },
      })
      using next = await take(provider, f.b.serviceID, f.context)
      expect(next.value.type).toBe("valid")
    }))

  test("a changed folder stays closed with a typed home-mismatch diagnostic", () =>
    withStore(async (f) => {
      const provider = attach(f)
      await rename(f.pathsA.state, `${f.pathsA.state}-old`)
      await mkdir(f.pathsA.state)
      expect(await Effect.runPromise(provider.validity(f.b.serviceID, f.context))).toMatchObject({
        type: "busy",
        failure: { cause: "home-mismatch", observation: "The actual home folders no longer match their binding" },
      })
      const read = f.vault.read()
      expect("registry" in read).toBe(true)
      if ("registry" in read) read.release()
    }))

  test.each(
    [
      { name: "unknown", error: new Error("fixture-private-error-detail") },
      { name: "backend", error: new InterlinkNetworkStore.BackendError("fixture-private-error-detail", 5) },
      { name: "codec", error: new InterlinkNetworkCodec.CodecError("json", "fixture-private-error-detail") },
    ].flatMap((entry) => (["before-read", "snapshot-ready"] as const).map((cut) => ({ ...entry, cut }))),
  )("$name error text never leaks into a validity failure at $cut", ({ error, cut }) => {
    let fault: Error | undefined
    return withStore(
      async (f) => {
        const provider = attach(f)
        fault = error
        const failure = await Effect.runPromise(provider.validity(f.b.serviceID, f.context))
        expect(failure).toEqual({
          type: "busy",
          observation: "The current local admission could not be verified",
          failure: { cause: "vault", observation: "The current local admission could not be verified" },
        })
        expect(JSON.stringify(failure)).not.toContain("fixture-private-error-detail")
        fault = undefined
        using next = await take(provider, f.b.serviceID, f.context)
        expect(next.value.type).toBe("valid")
      },
      {
        cut: (name) => {
          if (name === cut && fault) throw fault
        },
      },
    )
  })

  test("loads the exact GrantID certificate and owns the guard until release", () =>
    withStore(async (f) => {
      const provider = attach(f)
      expect(provider.fact).toMatchObject({ type: "active", own: { serviceID: f.a.serviceID, profile: "local-1a-v1" } })
      const credentials = provider.credentials()
      expect(credentials.type).toBe("ready")
      if (credentials.type === "ready") expect(credentials.key.type).toBe("private")
      using snapshot = await take(provider, f.b.serviceID, f.context)
      expect(snapshot.value).toEqual({
        type: "valid",
        admission: InterlinkNetworkIdentity.admissionID(f.context, f.b.serviceID, f.b.data.grantID, null),
        ownAdmission: provider.fact.own.admission,
      })
      expect(f.vault.read()).toMatchObject({ type: "busy" })
      expect(() => f.vault.close()).toThrow("still owns")
      snapshot.release()
      const next = f.vault.read()
      expect("registry" in next).toBe(true)
      if ("registry" in next) next.release()
    }))

  test("the same-CA, correct-role certificate for another grant fails by SPKI", () =>
    withStore((f) => {
      expect(attach(f).fact.type).toBe("active")
      publish(
        f,
        candidate(f, (profile) => ({
          ...profile,
          certificates: { ...profile.certificates, [f.a.data.grantID]: profile.certificates[f.b.data.grantID] },
        })),
      )
      const provider = attach(f)
      expect(provider.fact.type).toBe("active")
      expect(provider.credentials()).toMatchObject({ type: "off", failure: { cause: "identity" } })
    }))

  test("a missing certificate never falls back to a ServiceID entry", () =>
    withStore((f) => {
      const certificates = { ...f.profile.certificates }
      delete certificates[f.a.data.grantID]
      certificates[f.a.serviceID] = Buffer.from(f.a.leaf.rawData).toString("base64url")
      publish(
        f,
        candidate(f, (profile) => ({ ...profile, certificates })),
      )
      const provider = attach(f)
      expect(provider.fact.type).toBe("active")
      expect(provider.credentials()).toMatchObject({
        type: "off",
        failure: { cause: "identity", observation: expect.stringContaining("no certificate") },
      })
    }))

  test("manual renewal changes the attachment, not the grant, key or admission", () =>
    withStore(async (f) => {
      const original = attach(f)
      const renewed = await material({
        enroll: f.a.enroll,
        home: f.a.home,
        grantID: f.a.data.grantID,
        bindingID: f.a.data.bindingID,
        serialNumber: "03",
        homeNotBefore: new Date("2030-01-01T12:00:00Z"),
      })
      publish(
        f,
        candidate(f, (profile) => ({
          ...profile,
          certificates: {
            ...profile.certificates,
            [f.a.data.grantID]: Buffer.from(renewed.leaf.rawData).toString("base64url"),
          },
        })),
      )
      const current = attach(f)
      expect(current.fact).toEqual(original.fact)
      const first = original.credentials(),
        second = current.credentials()
      if (first.type !== "ready" || second.type !== "ready") throw new Error("Renewal credential unexpectedly off")
      expect(second.chain[0]).not.toEqual(first.chain[0])
      expect(InterlinkNetworkIdentity.key(second.key)).toEqual(InterlinkNetworkIdentity.key(first.key))
    }))

  test("PKI expiry closes new TLS loading, not unchanged local grant authority", () =>
    withStore(async (f) => {
      let clock = now
      const provider = f.vault.attach(f.referenceA, f.pathsA, f.leaseA, () => clock)
      if ("type" in provider) throw new Error("Unexpected busy")
      clock = Date.parse("2041-01-01T00:00:00Z")
      using snapshot = await take(provider, f.b.serviceID, f.context)
      expect(snapshot.value.type).toBe("valid")
      snapshot.release()
      expect(provider.credentials()).toMatchObject({ type: "off", failure: { cause: "identity" } })
      const expired = f.vault.attach(f.referenceA, f.pathsA, f.leaseA, () => clock)
      if ("type" in expired) throw new Error("Expired TLS must not erase the verified active fact")
      expect(expired.fact.type).toBe("active")
      expect(expired.credentials()).toMatchObject({ type: "off", failure: { cause: "identity" } })
      publish(f, addEnd(f, revoke(f, f.b)))
      using ended = await take(provider, f.b.serviceID, f.context)
      expect(ended.value.type).toBe("ended")
    }))

  test("retirement remains exact and readable after its certificate is removed", () =>
    withStore(async (f) => {
      const provider = attach(f)
      const end = revoke(f, f.b)
      const certificates = { ...f.profile.certificates }
      delete certificates[f.b.data.grantID]
      const next = candidate(f, (profile) => ({
        ...profile,
        records: { ...f.profile.records, [end.id]: end },
        endRecordIDs: [end.id],
        certificates,
      }))
      publish(f, next)
      using snapshot = await take(provider, f.b.serviceID, f.context)
      expect(snapshot.value).toMatchObject({
        type: "ended",
        stable: true,
        evidence: {
          affectedAdmissionIDs: [
            InterlinkNetworkIdentity.admissionID(f.context, f.b.serviceID, f.b.data.grantID, null),
          ],
          endRecordIDs: [end.id],
          peerDecided: false,
        },
      })
      snapshot.release()
      expect(attach(f, "b").fact).toMatchObject({
        type: "retired",
        endRecordID: end.id,
        revokedAt: Date.parse(end.body.createdAt),
      })
      const otherContext = await Effect.runPromise(
        provider.validity(f.b.serviceID, `host:${InterlinkNetworkIdentity.hostID(f.b.home.nodePublic)}`),
      )
      expect(otherContext).toMatchObject({ type: "busy" })
    }))

  test("unknown critical ends hold, but known ends dominate regardless of insertion order", () =>
    withStore(async (f) => {
      const provider = attach(f)
      publish(f, addEnd(f, revoke(f, f.b, { unknownCritical: true })))
      using held = await take(provider, f.b.serviceID, f.context)
      expect(held.value).toMatchObject({ type: "held", evidence: { reason: "unknown-critical-end" } })
      held.release()
      const end = revoke(f, f.b)
      publish(f, addEnd(f, end))
      using ended = await take(provider, f.b.serviceID, f.context)
      expect(ended.value).toMatchObject({ type: "ended", evidence: { endRecordIDs: [end.id] } })
    }))

  test("a known peer end dominates an unknown own end", () =>
    withStore(async (f) => {
      const provider = attach(f)
      const unknown = revoke(f, f.a, { unknownCritical: true }),
        end = revoke(f, f.b)
      publish(
        f,
        candidate(f, (profile) => ({
          ...profile,
          records: { ...profile.records, [unknown.id]: unknown, [end.id]: end },
          endRecordIDs: [unknown.id, end.id],
        })),
      )
      using snapshot = await take(provider, f.b.serviceID, f.context)
      expect(snapshot.value).toMatchObject({ type: "ended", evidence: { endRecordIDs: [end.id] } })
    }))

  test("a stale candidate loses and unsupported inactive bytes survive unchanged", () =>
    withStore((f) => {
      const foreign = InterlinkNetworkIdentity.hostID(f.a.home.nodePublic)
      const opaque = {
        profile: "future-fixture-profile",
        requiredFeatures: ["unimplemented"],
        future: { bytes: "Fixture opaque bytes", values: [null, true, 42] },
      }
      const base = candidate(f, (profile) => profile)
      const next = { ...base, profiles: { ...base.profiles, [foreign]: opaque }, futureEnvelope: { kept: true } }
      publish(f, next)
      const stale = f.vault.publish(
        f.leaseA,
        "1",
        candidate(f, (profile) => profile),
      )
      expect(stale).toEqual({ type: "stale", generation: "2" })
      publish(
        f,
        candidate(f, (profile) => ({ ...profile, counters: { ...profile.counters, fixture: "1" } })),
      )
      expect(f.registry.profiles[foreign]).toEqual(opaque)
      const { [foreign]: removed, ...remaining } = f.registry.profiles
      expect(removed).toEqual(opaque)
      const dropped = { ...candidate(f, (profile) => profile), profiles: remaining }
      expect(() => f.vault.publish(f.leaseA, f.registry.generation, dropped)).toThrow()
      const read = f.vault.read()
      if ("type" in read) throw new Error("Unexpected busy")
      try {
        expect(read.registry.profiles[foreign]).toEqual(opaque)
        expect(read.registry.futureEnvelope).toEqual({ kept: true })
      } finally {
        read.release()
      }
    }))

  test("terminal old-profile reads need no active-profile interpreter, certificate or private key", () =>
    withStore(async (f) => {
      const admissions = [f.a, f.b].map((item) =>
        InterlinkNetworkIdentity.admissionID(f.context, item.serviceID, item.data.grantID, null),
      )
      const end = InterlinkNetworkIdentity.signRecord(
        {
          ...f.a.grant.body,
          crit: [],
          type: "profile-end",
          subject: { hostID: f.a.hostID },
          data: {
            profileID: f.a.hostID,
            homeGrantIDs: [f.a.data.grantID, f.b.data.grantID],
            authorityRecordIDs: [f.b.grant.id, f.a.grant.id],
            admissionIDs: admissions,
            transitionVersion: "1",
          },
        },
        f.a.enroll.nodePrivate,
      )
      const foreign = InterlinkNetworkIdentity.hostID(f.a.home.nodePublic)
      const base = candidate(f, (profile) => ({
        ...profile,
        state: "retired",
        certificates: {},
        records: { ...profile.records, [end.id]: end },
        endRecordIDs: [end.id],
      }))
      const next = {
        ...base,
        activeProfileID: foreign,
        formatMinor: 1,
        profiles: {
          ...base.profiles,
          [foreign]: { profile: "network-1b-v1", requiredFeatures: ["future-fixture-authority"] },
        },
      }
      await futureGeneration(f, next)
      await rename(join(f.vault.path, "keys"), join(f.vault.path, "fixture-keys-unavailable"))
      const provider = attach(f)
      expect(provider.fact.type).toBe("retired")
      expect(provider.credentials()).toMatchObject({ type: "off", failure: { cause: "not-active" } })
      using snapshot = await take(provider, f.b.serviceID, f.context)
      expect(snapshot.value).toMatchObject({
        type: "ended",
        evidence: { affectedAdmissionIDs: expect.arrayContaining(admissions) },
      })
      snapshot.release()
      expect(() => f.vault.publish(f.leaseA, next.generation, { ...next, generation: "3" })).toThrow()
    }))

  test("labels are verified value copies and do not reacquire an already-held guard", () =>
    withStore(async (f) => {
      const provider = attach(f)
      expect(provider.labelSnapshot(f.a.hostID, f.b.serviceID, f.context)).toMatchObject({
        device: { value: "Fixture device", source: "host-profile", revision: "1" },
      })
      using snapshot = await take(provider, f.b.serviceID, f.context)
      const frozen = provider.labelSnapshot(f.a.hostID, f.b.serviceID, f.context)
      expect(frozen).toMatchObject({
        device: { value: "Fixture device", source: "host-profile", revision: "1" },
        server: { value: "Fixture B", source: "home-grant" },
        contextAlias: "Fixture host",
        ownContext: true,
      })
      frozen.server.value = "Fixture caller edit"
      expect(provider.labelSnapshot(f.a.hostID, f.b.serviceID, f.context).server.value).toBe("Fixture B")
      expect(f.vault.read()).toMatchObject({ type: "busy" })
      snapshot.release()
      const route = address(f, f.b, "1", 42001)
      publish(
        f,
        candidate(f, (profile) => ({
          ...profile,
          addresses: { [f.b.serviceID]: route.id },
          records: { ...profile.records, [route.id]: route },
          issuedHashes: [...profile.issuedHashes, route.id],
        })),
      )
      using current = await take(provider, f.b.serviceID, f.context)
      expect(current.value.type).toBe("valid")
      expect(provider.labelSnapshot(f.a.hostID, f.b.serviceID, f.context).server).toMatchObject({
        value: "Fixture B address",
        source: "address",
      })
      expect(frozen.server.value).toBe("Fixture caller edit")
    }))

  test("largest valid address wins; equal-version contradictory signed facts hold", () =>
    withStore(async (f) => {
      const provider = attach(f)
      const old = address(f, f.b, "1", 42001),
        current = address(f, f.b, "2", 42002)
      publish(
        f,
        candidate(f, (profile) => ({
          ...profile,
          addresses: { [f.b.serviceID]: old.id },
          records: { ...profile.records, [old.id]: old, [current.id]: current },
          issuedHashes: [...profile.issuedHashes, old.id, current.id],
        })),
      )
      using first = await take(provider, f.b.serviceID, f.context)
      expect(first.registeredContact).toMatchObject({
        addressVersion: "2",
        endpoints: ["https://127.0.0.1:42002/peer/v1"],
      })
      first.release()
      const conflict = address(f, f.b, "2", 42003)
      publish(
        f,
        candidate(f, (profile) => ({ ...profile, records: { ...profile.records, [conflict.id]: conflict } })),
      )
      using second = await take(provider, f.b.serviceID, f.context)
      expect(second.value).toMatchObject({
        type: "held",
        evidence: { reason: "key-conflict", recordIDs: expect.arrayContaining([current.id, conflict.id]) },
      })
    }))
})

describe("binding, one-shot acquisition and publication outcomes", () => {
  test.each(acquisitionCuts)("an interrupt at N's %s cannot strand the native guard", async (cut) => {
    let armed = false
    let interrupt = () => {}
    await withStore(
      async (f) => {
        const provider = attach(f)
        const effect = Effect.withFiber((fiber) => {
          interrupt = () => fiber.interruptUnsafe()
          armed = true
          return provider.validity(f.b.serviceID, f.context)
        })
        const exit = await Effect.runPromiseExit(effect)
        expect(Exit.hasInterrupts(exit)).toBe(true)
        const available = f.vault.read()
        if ("type" in available) throw new Error("Interrupted acquisition leaked its native guard")
        available.release()
      },
      {
        cut: (name) => {
          if (armed && name === cut) {
            armed = false
            interrupt()
          }
        },
      },
    )
  })

  test.each(acquisitionCuts)("an exception at N's %s closes every partially acquired handle", async (cut) => {
    let armed = false
    await withStore(
      async (f) => {
        const provider = attach(f)
        armed = true
        expect(await Effect.runPromise(provider.validity(f.b.serviceID, f.context))).toMatchObject({ type: "busy" })
        const available = f.vault.read()
        if ("type" in available) throw new Error("Failed acquisition leaked its native guard")
        available.release()
      },
      {
        cut: (name) => {
          if (armed && name === cut) {
            armed = false
            throw new Error("Fixture acquisition fault")
          }
        },
      },
    )
  })

  test("validity is lazy and its uncontended span contains no asynchronous wait", () =>
    withStore((f) => {
      const provider = attach(f)
      const effect = provider.validity(f.b.serviceID, f.context)
      const before = f.vault.read()
      if ("type" in before) throw new Error("Constructing validity eagerly took the guard")
      before.release()
      const exit = Effect.runSyncExit(effect)
      if (!Exit.isSuccess(exit) || "type" in exit.value)
        throw new Error("Uncontended validity was not a synchronous snapshot")
      exit.value.release()
    }))

  test("aliases agree; a moved or replaced folder fails before any private-key read", async () => {
    let reads = 0
    await withStore(
      async (f) => {
        reads = 0
        attach(f)
        expect(reads).toBe(2)
        const alias = join(f.root, "home-a-alias")
        await symlink(f.pathsA.home, alias, process.platform === "win32" ? "junction" : "dir")
        expect(f.vault.bind({ ...f.pathsA, home: alias })).toEqual(f.vault.bind(f.pathsA))
        reads = 0
        await rename(f.pathsA.data, `${f.pathsA.data}-old`)
        await mkdir(f.pathsA.data)
        expect(() => attach(f)).toThrow("folder")
        expect(reads).toBe(1)
      },
      {
        cut: (name) => {
          if (name === "before-read") reads++
        },
      },
    )
  })

  test("a copied home cannot open the original key, while DB-only byte replacement changes no folder", async () => {
    let reads = 0
    await withStore(
      async (f) => {
        const db = join(f.pathsA.data, "fixture.db")
        await writeFile(db, "Fixture old DB bytes")
        expect(attach(f).fact.type).toBe("active")
        await writeFile(db, "Fixture restored DB bytes")
        expect(attach(f).fact.type).toBe("active")
        const copied = join(f.root, "home-copy")
        await cp(f.pathsA.home, copied, { recursive: true })
        const lease = f.vault.lease(copied, holder())
        if ("type" in lease) throw new Error("Unexpected busy")
        try {
          reads = 0
          expect(() =>
            f.vault.attach(
              { ...f.referenceA, homeRoot: copied },
              { home: copied, data: join(copied, "data", "opencode"), state: join(copied, "state", "opencode") },
              lease,
              f.clock,
            ),
          ).toThrow("folder")
          expect(reads).toBe(1)
        } finally {
          lease.release()
        }
      },
      {
        cut: (name) => {
          if (name === "before-read") reads++
        },
      },
    )
  })

  test("Busy performs no registry/orphan read, and released ownership permits the next acquisition", async () => {
    let reads = 0
    await withStore(
      (f) => {
        const held = f.vault.read()
        if ("type" in held) throw new Error("Unexpected busy")
        try {
          reads = 0
          expect(f.vault.read()).toMatchObject({ type: "busy" })
          expect(reads).toBe(0)
        } finally {
          held.release()
        }
        const next = f.vault.read()
        if ("type" in next) throw new Error("Unexpected busy")
        next.release()
        next.release()
      },
      {
        cut: (name) => {
          if (name === "before-read") reads++
        },
      },
    )
  })

  test("pre-replacement failure keeps the old generation; post-replacement error never retracts an end", async () => {
    let fault: "before-replace" | "after-replace" | null = null
    await withStore(
      async (f) => {
        const provider = attach(f),
          end = revoke(f, f.b),
          next = addEnd(f, end)
        fault = "before-replace"
        expect(() => f.vault.publish(f.leaseA, "1", next)).toThrow("Fixture publication fault")
        const old = f.vault.read()
        if ("type" in old) throw new Error("Unexpected busy")
        try {
          expect(old.registry.generation).toBe("1")
        } finally {
          old.release()
        }
        fault = "after-replace"
        try {
          f.vault.publish(f.leaseA, "1", next)
          throw new Error("Missing uncertain-publication error")
        } catch (error) {
          expect(error).toBeInstanceOf(InterlinkNetworkStore.PublicationUnconfirmed)
          if (error instanceof InterlinkNetworkStore.PublicationUnconfirmed) {
            expect(error.visibleGeneration).toBe("2")
            expect(error.attemptedGeneration).toBe("2")
          }
        }
        const visible = f.vault.read()
        if ("type" in visible) throw new Error("Unexpected busy")
        try {
          expect(visible.registry.generation).toBe("2")
        } finally {
          visible.release()
        }
        using snapshot = await take(provider, f.b.serviceID, f.context)
        expect(snapshot.value).toMatchObject({ type: "ended", evidence: { endRecordIDs: [end.id] } })
        expect(await readFile(join(f.vault.path, "registry.json"), "utf8")).toContain(end.id)
      },
      {
        cut: (name) => {
          if (name === fault) {
            fault = null
            throw new Error("Fixture publication fault")
          }
        },
      },
    )
  })
})
