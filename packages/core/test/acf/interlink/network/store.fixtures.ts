// ACF: CP-ocp-114 (disposable two-home store, using the same certificate/record fixtures as N-01).
import { mkdir, realpath } from "node:fs/promises"
import { join } from "node:path"
import { randomBytes } from "node:crypto"
import { InterlinkNetworkStore } from "../../../../src/acf/interlink/network/store.js"
import { InterlinkNetworkIdentity } from "../../../../src/acf/interlink/network/identity.js"
import { InterlinkNetworkCodec } from "../../../../src/acf/interlink/network/codec.js"
import { material, now } from "./identity.fixtures.js"
import type { Validity } from "./identity.fixtures.js"

export type Material = Awaited<ReturnType<typeof material>>
export type StoreFixture = Awaited<ReturnType<typeof storeFixture>>
const nonce = () => randomBytes(16).toString("base64url")
export const acquisitionCuts: readonly InterlinkNetworkStore.StoreCut[] = [
  "lock-acquired",
  "guard-acquired",
  "guard-tracked",
  "before-read",
  "after-read",
  "snapshot-ready",
  "validity-return",
]
export const holder = (kind: "helper" | "service" = "helper"): InterlinkNetworkStore.LeaseHolder => ({
  kind,
  pid: process.pid,
  birth: "fixture-process",
  executable: process.execPath,
})

export async function storeFixture(
  root: string,
  controls: InterlinkNetworkStore.BackendControls = {},
  options: { peerCutsEnroll?: boolean; validity?: Validity; clock?: () => number } = {},
) {
  const a = await material({ homeLabel: "Fixture A", validity: options.validity })
  const b = await material({
    enroll: a.enroll,
    grantID: "grt_" + "p".repeat(21) + "A",
    bindingID: "bnd_" + "q".repeat(21) + "A",
    homeLabel: "Fixture B",
    nonce: "r".repeat(21) + "A",
    notNarrowableBy: options.peerCutsEnroll ? [InterlinkNetworkIdentity.keyID(a.enroll.nodePublic)] : [],
    validity: options.validity,
  })
  const folders = (name: string): InterlinkNetworkStore.FolderPaths => ({
    home: join(root, name),
    data: join(root, name, "data", "opencode"),
    state: join(root, name, "state", "opencode"),
  })
  const pathsA = folders("home-a"),
    pathsB = folders("home-b")
  for (const path of [...Object.values(pathsA), ...Object.values(pathsB)]) await mkdir(path, { recursive: true })
  const vault = await InterlinkNetworkStore.open(join(root, "vault"), { create: true, controls })
  const leaseA = vault.lease(pathsA.home, holder()),
    leaseB = vault.lease(pathsB.home, holder())
  if ("type" in leaseA || "type" in leaseB) throw new Error("Fixture lease unexpectedly busy")
  const enroll = vault.writeKey(leaseA, pathsA, a.enroll.nodePrivate)
  const homeA = vault.writeKey(leaseA, pathsA, a.home.nodePrivate),
    homeB = vault.writeKey(leaseB, pathsB, b.home.nodePrivate)
  if ("type" in enroll || "type" in homeA || "type" in homeB)
    throw new Error("Fixture key publication unexpectedly busy")
  const hostProfile = InterlinkNetworkIdentity.signRecord(
    {
      format: 1,
      crit: [],
      scope: `host:${a.hostID}`,
      type: "host-profile",
      nonce: nonce(),
      issuerHostID: a.hostID,
      issuerKeyID: enroll.keyID,
      issuerRole: "enroll",
      subject: { hostID: a.hostID },
      createdAt: "2030-01-01T00:00:00Z",
      data: { deviceLabel: "Fixture device", contextAlias: "Fixture host", version: "1" },
    },
    a.enroll.nodePrivate,
  )
  const profile: InterlinkNetworkStore.LocalProfile = {
    profile: "local-1a-v1",
    hostID: a.hostID,
    state: "active",
    enroll: {
      keyID: enroll.keyID,
      publicKey: InterlinkNetworkIdentity.key(a.enroll.nodePublic),
      certificate: Buffer.from(a.ca.rawData).toString("base64url"),
    },
    certificates: {
      [a.data.grantID]: Buffer.from(a.leaf.rawData).toString("base64url"),
      [b.data.grantID]: Buffer.from(b.leaf.rawData).toString("base64url"),
    },
    homeGrants: [a.grant.id, b.grant.id],
    selected: { [a.serviceID]: a.data.grantID, [b.serviceID]: b.data.grantID },
    records: { [a.grant.id]: a.grant, [b.grant.id]: b.grant, [hostProfile.id]: hostProfile },
    addresses: {},
    counters: {},
    issuedHashes: [a.grant.id, b.grant.id, hostProfile.id],
    endRecordIDs: [],
    requiredFeatures: [],
  }
  const registry: InterlinkNetworkStore.Registry = {
    formatMajor: 1,
    formatMinor: 0,
    generation: "1",
    activeProfileID: a.hostID,
    profiles: { [a.hostID]: profile },
    bindings: { [a.data.bindingID]: vault.bind(pathsA), [b.data.bindingID]: vault.bind(pathsB) },
    keys: { [enroll.keyID]: enroll.reference, [homeA.keyID]: homeA.reference, [homeB.keyID]: homeB.reference },
  }
  const published = vault.publish(leaseA, null, registry)
  if (published.type !== "published") throw new Error("Fixture registry publication failed")
  // As the helper records it: the home's real path, by the helper's own resolver.
  const homeRoot = { [pathsA.home]: await realpath(pathsA.home), [pathsB.home]: await realpath(pathsB.home) }
  const reference = (item: Material, paths: InterlinkNetworkStore.FolderPaths): InterlinkNetworkStore.Reference => ({
    format: 1,
    homeRoot: homeRoot[paths.home]!,
    vault: vault.path,
    bindingID: item.data.bindingID,
    serviceID: item.serviceID,
    homeGrantID: item.data.grantID,
    profileID: a.hostID,
  })
  return {
    root,
    vault,
    a,
    b,
    pathsA,
    pathsB,
    leaseA,
    leaseB,
    registry,
    profile,
    referenceA: reference(a, pathsA),
    referenceB: reference(b, pathsB),
    context: `host:${a.hostID}` as const,
    clock: options.clock ?? (() => now),
  }
}

export function attach(fixture: StoreFixture, which: "a" | "b" = "a") {
  const value =
    which === "a"
      ? fixture.vault.attach(fixture.referenceA, fixture.pathsA, fixture.leaseA, fixture.clock)
      : fixture.vault.attach(fixture.referenceB, fixture.pathsB, fixture.leaseB, fixture.clock)
  if ("type" in value) throw new Error("Fixture attach unexpectedly busy")
  return value
}

export function candidate(
  fixture: StoreFixture,
  update: (profile: InterlinkNetworkStore.LocalProfile) => InterlinkNetworkStore.LocalProfile,
): InterlinkNetworkStore.Registry {
  return {
    ...fixture.registry,
    generation: (BigInt(fixture.registry.generation) + 1n).toString(),
    profiles: { ...fixture.registry.profiles, [fixture.a.hostID]: update(fixture.profile) },
  }
}
export function publish(fixture: StoreFixture, next: InterlinkNetworkStore.Registry) {
  const result = fixture.vault.publish(fixture.leaseA, fixture.registry.generation, next)
  if (result.type !== "published") throw new Error(`Fixture publish did not advance: ${result.type}`)
  fixture.registry = next
  const profile = next.profiles[fixture.a.hostID]
  // Candidates come from typed builders; the real attachment, not a second fixture validator, checks authority.
  if (typeof profile !== "object" || profile === null || !Object.hasOwn(profile, "profile"))
    throw new Error("Missing fixture profile")
  fixture.profile = { ...fixture.profile, ...profile }
}
export function revoke(
  fixture: StoreFixture,
  item: Material,
  options: { unknownCritical?: boolean; reason?: string } = {},
) {
  return InterlinkNetworkIdentity.signRecord(
    {
      format: 1,
      crit: options.unknownCritical ? ["future-end-restriction"] : [],
      scope: fixture.context,
      type: "home-revoke",
      nonce: nonce(),
      issuerHostID: fixture.a.hostID,
      issuerKeyID: fixture.profile.enroll.keyID,
      issuerRole: "enroll",
      subject: { hostID: fixture.a.hostID, serviceID: item.serviceID },
      createdAt: "2030-01-01T12:00:00Z",
      data: {
        homeGrantID: item.data.grantID,
        authorityRecordID: item.grant.id,
        reason: options.reason ?? "Fixture retirement",
      },
    },
    fixture.a.enroll.nodePrivate,
  )
}
export function addEnd(fixture: StoreFixture, end: InterlinkNetworkIdentity.SignedRecord) {
  return candidate(fixture, (profile) => ({
    ...profile,
    records: { ...profile.records, [end.id]: end },
    endRecordIDs: [...profile.endRecordIDs, end.id],
    issuedHashes: [...profile.issuedHashes, end.id],
  }))
}
export function address(fixture: StoreFixture, item: Material, version: string, port: number, homeLabel?: string) {
  return InterlinkNetworkIdentity.signRecord(
    {
      format: 1,
      crit: [],
      scope: fixture.context,
      type: "address",
      nonce: nonce(),
      issuerHostID: fixture.a.hostID,
      issuerServiceID: item.serviceID,
      issuerKeyID: InterlinkNetworkIdentity.keyID(item.home.nodePublic),
      issuerRole: "home",
      subject: { hostID: fixture.a.hostID, serviceID: item.serviceID },
      createdAt: "2030-01-01T13:00:00Z",
      data: {
        hostID: fixture.a.hostID,
        serviceID: item.serviceID,
        homeGrantID: item.data.grantID,
        addressVersion: version,
        bootID: nonce(),
        homeLabel: homeLabel ?? `${item.data.homeLabel} address`,
        hostProfileID: fixture.a.hostID,
        endpoints: [{ kind: "direct-tls", url: `https://127.0.0.1:${port}/peer/v1`, scope: "host" }],
        issuedAt: "2030-01-01T13:00:00Z",
        refreshAfter: "2030-01-01T14:00:00Z",
        protocolMajors: [1],
        capabilities: [],
        certificate: Buffer.from(item.leaf.rawData).toString("base64url"),
      },
    },
    item.home.nodePrivate,
  )
}

/** A fixture of a future writer's bytes, published with the same real native guard/IO, never a 1b interpreter. */
export async function futureGeneration(fixture: StoreFixture, registry: unknown) {
  const backend =
    process.platform === "win32"
      ? (await import("../../../../src/acf/interlink/network/store.win32.js")).InterlinkNetworkStoreWin32.make()
      : (await import("../../../../src/acf/interlink/network/store.posix.js")).InterlinkNetworkStorePosix.make()
  backend.directory(fixture.vault.path, false)
  const release = backend.lock(join(fixture.vault.path, "registry.lock"))
  if (!release) throw new Error("Future fixture writer unexpectedly busy")
  try {
    backend.write(
      join(fixture.vault.path, "registry.json"),
      new TextEncoder().encode(InterlinkNetworkCodec.canonical(registry)),
      true,
    )
  } finally {
    release()
    backend.close()
  }
}
