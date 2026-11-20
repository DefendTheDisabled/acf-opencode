// ACF: CP-ocp-114 (retained authority, lossless writers, descriptive metadata and stopped-helper capability).
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { KeyObject } from "node:crypto"
import { join } from "node:path"
import { tmpdir } from "../../../fixture/tmpdir.js"
import { InterlinkNetworkStore } from "../../../../src/acf/interlink/network/store.js"
import { InterlinkNetworkIdentity } from "../../../../src/acf/interlink/network/identity.js"
import { material } from "./identity.fixtures.js"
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

async function fixture(body: (f: StoreFixture) => Promise<void> | void, options: { peerCutsEnroll?: boolean } = {}) {
  await using root = await tmpdir("peer-write-fixture-")
  const f = await storeFixture(root.path, {}, options)
  try {
    await body(f)
  } finally {
    f.vault.close()
  }
}
async function value(f: StoreFixture, provider = attach(f)) {
  const taken = await Effect.runPromise(provider.validity(f.b.serviceID, f.context))
  if ("type" in taken) return taken
  try {
    return { value: taken.value, contact: taken.registeredContact }
  } finally {
    taken.release()
  }
}
function profileEnd(f: StoreFixture, changes: Record<string, unknown> = {}) {
  return InterlinkNetworkIdentity.signRecord(
    {
      format: 1,
      crit: [],
      scope: f.context,
      type: "profile-end",
      nonce: "t".repeat(21) + "A",
      issuerHostID: f.a.hostID,
      issuerKeyID: f.profile.enroll.keyID,
      issuerRole: "enroll",
      subject: { hostID: f.a.hostID },
      createdAt: "2030-01-01T14:00:00Z",
      data: {
        profileID: f.a.hostID,
        homeGrantIDs: [f.b.data.grantID],
        authorityRecordIDs: [f.b.grant.id],
        admissionIDs: [InterlinkNetworkIdentity.admissionID(f.context, f.b.serviceID, f.b.data.grantID, null)],
        transitionVersion: "1",
        ...changes,
      },
    },
    f.a.enroll.nodePrivate,
  )
}

test("retirement retains its last selection and the writer refuses to forget it", () =>
  fixture(async (f) => {
    const ended = addEnd(f, revoke(f, f.b))
    const selected = { ...f.profile.selected }
    delete selected[f.b.serviceID]
    expect(() =>
      f.vault.publish(f.leaseA, "1", {
        ...ended,
        profiles: {
          ...ended.profiles,
          [f.a.hostID]: { ...(ended.profiles[f.a.hostID] as InterlinkNetworkStore.LocalProfile), selected },
        },
      }),
    ).toThrow("current-or-last")
    publish(f, ended)
    expect(await value(f)).toMatchObject({ value: { type: "ended" } })
  }))

test("same-ServiceID re-enrollment has a fresh admission and ignores a stale old-grant address", () =>
  fixture(async (f) => {
    const provider = attach(f),
      oldAdmission = InterlinkNetworkIdentity.admissionID(f.context, f.b.serviceID, f.b.data.grantID, null)
    const contact = address(f, f.b, "1", 42001)
    publish(
      f,
      candidate(f, (p) => ({
        ...p,
        records: { ...p.records, [contact.id]: contact },
        addresses: { ...p.addresses, [f.b.serviceID]: contact.id },
        issuedHashes: [...p.issuedHashes, contact.id],
      })),
    )
    publish(f, addEnd(f, revoke(f, f.b)))
    expect(await value(f, provider)).toMatchObject({ value: { type: "ended" } })
    const fresh = await material({
      enroll: f.a.enroll,
      home: f.b.home,
      bindingID: f.b.data.bindingID,
      grantID: "grt_" + "u".repeat(21) + "A",
      nonce: "v".repeat(21) + "A",
      homeLabel: f.b.data.homeLabel,
    })
    expect(fresh.serviceID).toBe(f.b.serviceID)
    publish(
      f,
      candidate(f, (p) => ({
        ...p,
        homeGrants: [...p.homeGrants, fresh.grant.id],
        records: { ...p.records, [fresh.grant.id]: fresh.grant },
        selected: { ...p.selected, [f.b.serviceID]: fresh.data.grantID },
        issuedHashes: [...p.issuedHashes, fresh.grant.id],
        certificates: {
          ...p.certificates,
          [fresh.data.grantID]: Buffer.from(fresh.leaf.rawData).toString("base64url"),
        },
      })),
    )
    const admission = InterlinkNetworkIdentity.admissionID(f.context, fresh.serviceID, fresh.data.grantID, null)
    expect(admission).not.toBe(oldAdmission)
    expect(await value(f, provider)).toMatchObject({
      value: { type: "valid", admission, ownAdmission: provider.fact.own.admission },
      contact: { endpoints: [], bootID: null },
    })
    expect(() =>
      f.vault.publish(
        f.leaseA,
        f.registry.generation,
        candidate(f, (p) => ({ ...p, selected: { ...p.selected, [f.b.serviceID]: f.b.data.grantID } })),
      ),
    ).toThrow("fresh grant")
    const reused = await material({
      enroll: f.a.enroll,
      home: f.b.home,
      bindingID: f.b.data.bindingID,
      grantID: f.b.data.grantID,
      nonce: "w".repeat(21) + "A",
    })
    expect(() =>
      f.vault.publish(
        f.leaseA,
        f.registry.generation,
        candidate(f, (p) => ({
          ...p,
          homeGrants: [...p.homeGrants, reused.grant.id],
          records: { ...p.records, [reused.grant.id]: reused.grant },
          issuedHashes: [...p.issuedHashes, reused.grant.id],
        })),
      ),
    ).toThrow("never reissued")
  }))

test.each(["record-delete", "record-change", "binding-delete", "end-delete", "grant-delete", "issued-delete"])(
  "the writer refuses %s of retained authority",
  (change) =>
    fixture((f) => {
      publish(f, addEnd(f, revoke(f, f.b)))
      const next = candidate(f, (p) => {
        if (change === "record-delete") {
          const records = { ...p.records }
          delete records[f.b.grant.id]
          return { ...p, records }
        }
        if (change === "record-change")
          return { ...p, records: { ...p.records, [f.b.grant.id]: { ...f.b.grant, signature: "bad" } } }
        if (change === "end-delete") return { ...p, endRecordIDs: [] }
        if (change === "grant-delete") return { ...p, homeGrants: p.homeGrants.filter((id) => id !== f.b.grant.id) }
        if (change === "issued-delete") return { ...p, issuedHashes: [] }
        return p
      })
      const bindings = { ...next.bindings }
      if (change === "binding-delete") delete bindings[f.b.data.bindingID]
      expect(() => f.vault.publish(f.leaseA, f.registry.generation, { ...next, bindings })).toThrow()
      const read = f.vault.read()
      if ("type" in read) throw new Error("Unexpected busy")
      expect(read.registry.generation).toBe("2")
      read.release()
    }),
)

test.each(["unindexed", "dangling"])("the writer refuses a %s terminal record", (kind) =>
  fixture((f) => {
    const end = revoke(f, f.b)
    const next = candidate(f, (p) =>
      kind === "unindexed" ? { ...p, records: { ...p.records, [end.id]: end } } : { ...p, endRecordIDs: [end.id] },
    )
    expect(() => f.vault.publish(f.leaseA, "1", next)).toThrow()
  }),
)

test("unknown envelope data cannot be omitted or changed by a typed-only writer", () =>
  fixture(async (f) => {
    const future = { ...f.registry, generation: "2", localOperations: { fixture: { retained: true } } }
    await futureGeneration(f, future)
    const omitted = { ...f.registry, generation: "3" }
    expect(() => f.vault.publish(f.leaseA, "2", omitted)).toThrow("Unknown envelope")
    expect(() => f.vault.publish(f.leaseA, "2", { ...future, generation: "3", localOperations: {} })).toThrow(
      "Unknown envelope",
    )
    expect(f.vault.publish(f.leaseA, "2", { ...future, generation: "3" })).toMatchObject({ type: "published" })
  }))

test("a future previous generation cannot be downgraded by a supported-shaped candidate", () =>
  fixture(async (f) => {
    await futureGeneration(f, { ...f.registry, formatMinor: 1, generation: "2" })
    expect(() => f.vault.publish(f.leaseA, "2", { ...f.registry, generation: "3" })).toThrow("read-only")
  }))

test.each(["schema", "oversize"])("setup distinguishes a %s verification fault from actual guard contention", (kind) =>
  fixture(async (f) => {
    const provider = attach(f)
    const held = f.vault.read()
    if ("type" in held) throw new Error("Unexpected busy")
    expect(f.vault.attach(f.referenceA, f.pathsA, f.leaseA, f.clock)).toMatchObject({ type: "busy" })
    held.release()
    await futureGeneration(
      f,
      kind === "schema"
        ? { ...f.registry, generation: "2", profiles: null }
        : { ...f.registry, generation: "2", fixturePadding: "p".repeat(InterlinkNetworkStore.MAX_REGISTRY_BYTES) },
    )
    try {
      f.vault.attach(f.referenceA, f.pathsA, f.leaseA, f.clock)
      throw new Error("Unverified setup unexpectedly attached")
    } catch (error) {
      expect(error).toBeInstanceOf(InterlinkNetworkStore.StoreError)
      expect(error).toMatchObject({ cause: "vault" })
    }
    expect(await value(f, provider)).toMatchObject({ type: "busy" })
  }),
)

test.each(["signature", "critical", "schema"])("a bad descriptive %s never turns current authority Busy", (kind) =>
  fixture(async (f) => {
    const body: InterlinkNetworkIdentity.RecordBody = {
      format: 1,
      crit: kind === "critical" ? ["future-label"] : [],
      scope: f.context,
      type: "host-profile",
      nonce: "x".repeat(21) + "A",
      issuerHostID: f.a.hostID,
      issuerKeyID: f.profile.enroll.keyID,
      issuerRole: "enroll",
      subject: { hostID: f.a.hostID },
      createdAt: "2030-01-01T15:00:00Z",
      data: {
        deviceLabel: "Unverified device",
        contextAlias: "Unverified host",
        version: "2",
        ...(kind === "schema" ? { extra: true } : {}),
      },
    }
    const record = InterlinkNetworkIdentity.signRecord(body, f.a.enroll.nodePrivate)
    const raw = kind === "signature" ? { ...record, signature: "A".repeat(86) } : record
    publish(
      f,
      candidate(f, (p) => ({
        ...p,
        records: { ...p.records, [record.id]: raw },
        issuedHashes: [...p.issuedHashes, record.id],
      })),
    )
    const provider = attach(f)
    expect(await value(f, provider)).toMatchObject({ value: { type: "valid" } })
    expect(provider.labelSnapshot(f.a.hostID, f.b.serviceID, f.context).device.value).toBe("Fixture device")
  }),
)

test("a malformed eligible home-revoke cannot be skipped as if it targeted another grant", () =>
  fixture(async (f) => {
    const original = revoke(f, f.b)
    const malformed = InterlinkNetworkIdentity.signRecord(
      {
        ...original.body,
        data: { authorityRecordID: f.b.grant.id, renamedGrantID: f.b.data.grantID, reason: "Fixture" },
      },
      f.a.enroll.nodePrivate,
    )
    const provider = attach(f)
    const next = addEnd(f, malformed)
    expect(() => f.vault.publish(f.leaseA, f.registry.generation, next)).toThrow()
    await futureGeneration(f, next) // Corruption control: a supported writer never persists this permanent poison.
    expect(await value(f, provider)).toMatchObject({ type: "busy" })
  }))

test.each(["home-revoke", "profile-end"])("an excluded enroll key cannot narrow a grant with %s", (kind) =>
  fixture(
    async (f) => {
      publish(f, addEnd(f, kind === "home-revoke" ? revoke(f, f.b) : profileEnd(f)))
      expect(await value(f)).toMatchObject({ value: { type: "valid" } })
    },
    { peerCutsEnroll: true },
  ),
)

test.each(["duplicate", "foreign-authority", "wrong-admission"])("a profile-end refuses its %s proof", (kind) =>
  fixture(async (f) => {
    const changes =
      kind === "duplicate"
        ? { homeGrantIDs: [f.b.data.grantID, f.b.data.grantID] }
        : kind === "foreign-authority"
          ? { authorityRecordIDs: ["rec_" + "b".repeat(51) + "a"] }
          : { admissionIDs: [InterlinkNetworkIdentity.admissionID(f.context, f.a.serviceID, f.a.data.grantID, null)] }
    const next = addEnd(f, profileEnd(f, changes))
    expect(() => f.vault.publish(f.leaseA, f.registry.generation, next)).toThrow()
    await futureGeneration(f, next)
    expect(await value(f)).toMatchObject({ type: "busy" })
  }),
)

test("a foreign profile ID cannot end this profile's admission", () =>
  fixture(async (f) => {
    publish(f, addEnd(f, profileEnd(f, { profileID: `host_${"b".repeat(51)}a` })))
    expect(await value(f)).toMatchObject({ value: { type: "valid" } })
  }))

test("new non-selected home grants are verified before append-only publication", () =>
  fixture((f) => {
    const signed = InterlinkNetworkIdentity.signRecord(
      { ...f.b.grant.body, nonce: "y".repeat(21) + "A", data: { ...f.b.data, grantID: "grt_" + "z".repeat(21) + "A" } },
      f.a.enroll.nodePrivate,
    )
    const invalid = { ...signed, signature: "A".repeat(86) }
    const next = candidate(f, (p) => ({
      ...p,
      homeGrants: [...p.homeGrants, signed.id],
      records: { ...p.records, [signed.id]: invalid },
      issuedHashes: [...p.issuedHashes, signed.id],
    }))
    expect(() => f.vault.publish(f.leaseA, f.registry.generation, next)).toThrow()
    const read = f.vault.read()
    if ("type" in read) throw new Error("Unexpected busy")
    expect(read.registry.generation).toBe("1")
    read.release()
  }))

test("earlier ends for every home cannot hide a newly appended malformed end", () =>
  fixture((f) => {
    publish(f, addEnd(f, revoke(f, f.b)))
    publish(f, addEnd(f, revoke(f, f.a)))
    const original = revoke(f, f.b)
    const malformed = InterlinkNetworkIdentity.signRecord(
      { ...original.body, data: { authorityRecordID: f.b.grant.id, reason: "Fixture missing target" } },
      f.a.enroll.nodePrivate,
    )
    expect(() => f.vault.publish(f.leaseA, f.registry.generation, addEnd(f, malformed))).toThrow()
    const read = f.vault.read()
    if ("type" in read) throw new Error("Unexpected busy")
    expect(read.registry.generation).toBe("3")
    read.release()
  }))

test("an initial profile cannot acquire permanent terminal poison before any home grant exists", () =>
  fixture(async (f) => {
    const vault = await InterlinkNetworkStore.open(join(f.root, "initial-vault"), { create: true })
    try {
      const lease = vault.lease(f.pathsA.home, holder())
      if ("type" in lease) throw new Error("Unexpected busy")
      const original = revoke(f, f.b)
      const malformed = InterlinkNetworkIdentity.signRecord(
        { ...original.body, data: { reason: "Fixture missing target" } },
        f.a.enroll.nodePrivate,
      )
      const profile = {
        ...f.profile,
        homeGrants: [],
        selected: {},
        records: { [malformed.id]: malformed },
        endRecordIDs: [malformed.id],
        issuedHashes: [malformed.id],
        certificates: {},
      }
      expect(() => vault.publish(lease, null, { ...f.registry, profiles: { [f.a.hostID]: profile } })).toThrow(
        "requires retained home grants",
      )
    } finally {
      vault.close()
    }
  }))

test("the guarded helper signer reuses the expected key and service holders have no mutation capability", () =>
  fixture((f) => {
    const key = f.vault.enrollKey(f.leaseA, f.pathsA)
    expect(key).toBeInstanceOf(KeyObject)
    if (key instanceof KeyObject)
      expect(InterlinkNetworkIdentity.key(key)).toEqual(InterlinkNetworkIdentity.key(f.a.enroll.nodePublic))
    const read = f.vault.read()
    if ("type" in read) throw new Error("Unexpected busy")
    expect(f.vault.enrollKey(f.leaseA, f.pathsA)).toMatchObject({ type: "busy" })
    read.release()
    f.leaseA.release()
    const service = f.vault.lease(f.pathsA.home, holder("service"))
    if ("type" in service) throw new Error("Unexpected busy")
    expect(() =>
      f.vault.publish(
        service,
        "1",
        candidate(f, (p) => p),
      ),
    ).toThrow("stopped helper")
    expect(() => f.vault.writeKey(service, f.pathsA, f.a.home.nodePrivate)).toThrow("stopped helper")
    expect(() => f.vault.enrollKey(service, f.pathsA)).toThrow("stopped helper")
  }))

test("actual containing folders are rejected before key use and by a publication candidate", () =>
  fixture((f) => {
    const parent = f.vault.lease(f.root, holder())
    if ("type" in parent) throw new Error("Unexpected busy")
    expect(() => f.vault.bind({ ...f.pathsA, data: f.root })).toThrow("outside")
    expect(() => f.vault.writeKey(f.leaseA, { ...f.pathsA, data: f.root }, f.a.home.nodePrivate)).toThrow("outside")
    expect(() =>
      f.vault.publish(f.leaseA, "1", {
        ...candidate(f, (p) => p),
        bindings: { ...f.registry.bindings, fixture: { home: f.leaseA.home, data: parent.home, state: f.leaseA.home } },
      }),
    ).toThrow("outside")
    parent.release()
  }))
