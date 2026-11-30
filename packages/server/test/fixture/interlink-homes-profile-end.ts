// ACF: CP-ocp-115. Co-owner check 1's stopped store state: N signs, writes and reads; never a registry file edit.
import { InterlinkNetworkCodec as Codec } from "@opencode/core/acf/interlink/network/codec"
import { InterlinkNetworkIdentity as Identity } from "@opencode/core/acf/interlink/network/identity"
import { InterlinkNetworkStore as Store } from "@opencode/core/acf/interlink/network/store"
import { generateKeyPairSync, KeyObject, randomBytes } from "node:crypto"
import { lstat, realpath } from "node:fs/promises"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { InterlinkPeerStartup as Startup } from "../../src/interlink-peer-startup"

/** The exact enrolled reference of the home whose grant the record ends (check 1: FixtureA). */
export type ProfileEndPlan = {
  readonly publisher: "FixtureA"
  readonly service: string
  readonly grant: string
  readonly binding: string
  readonly profile: string
}
const next = (generation: string) => (BigInt(generation) + 1n).toString()

/**
 * K's `later-profile-end` (`peer/h/plans.ts` n-fixture): one `profile-end` terminal record from the host's enroll
 * signer naming exactly this home's grant, its authority record and its admission, transitionVersion "1", and a later
 * profile's host ID that is never made active. Returns undefined only for a busy or stale read before any commit.
 */
function propose(store: Store.Vault, lease: Store.HomeLease, paths: Store.FolderPaths, ref: Store.Reference) {
  const read = store.read()
  if ("type" in read) return undefined
  const registry = read.registry
  read.release()
  const { profile, value, own, end } = Store.exactGrant(registry, store.bind(paths), ref.profileID, ref.homeGrantID)
  const active = Store.helperProfile(registry)
  if (end || active.hostID !== profile.hostID || registry.activeProfileID !== ref.profileID ||
      profile.selected[ref.serviceID] !== ref.homeGrantID || value.serviceID !== ref.serviceID ||
      value.grant.bindingID !== ref.bindingID || value.grant.notNarrowableBy.length)
    throw new Error("Check 1's record needs the exact current, non-ended grant on the active local profile")
  const signer = store.enrollKey(lease, paths)
  if (!(signer instanceof KeyObject)) return undefined
  const pinned = Identity.readKey(profile.enroll.publicKey)
  if (Identity.keyID(signer) !== profile.enroll.keyID || Identity.keyID(pinned) !== profile.enroll.keyID)
    throw new Error("The vault's enroll signer is not this profile's pinned enroll key")
  const context = `host:${ref.profileID}` as const
  const admission = Identity.admissionID(context, ref.serviceID, ref.homeGrantID, null)
  if (admission !== own.admission) throw new Error("The grant's admission is not N's own admission for it")
  // A later profile's host ID, by N's own derivation from a fresh key that is discarded: named, never made active.
  const later = Identity.hostID(generateKeyPairSync("ed25519").privateKey)
  if (later === ref.profileID || Object.hasOwn(registry.profiles, later)) throw new Error("The later profile ID is not new")
  const record = Identity.verifyRecord(Identity.signRecord({
    format: 1,
    crit: [],
    scope: context,
    type: "profile-end",
    nonce: randomBytes(16).toString("base64url"),
    issuerHostID: ref.profileID,
    issuerKeyID: profile.enroll.keyID,
    issuerRole: "enroll",
    subject: { hostID: ref.profileID },
    createdAt: Codec.stamp(Date.now()),
    data: {
      profileID: ref.profileID,
      homeGrantIDs: [ref.homeGrantID],
      authorityRecordIDs: [value.proof.id],
      admissionIDs: [admission],
      transitionVersion: "1",
      newProfileID: later,
    },
  }, signer), pinned)
  if (profile.issuedHashes.includes(record.id) || profile.endRecordIDs.includes(record.id))
    throw new Error("The profile end was not newly signed")
  const published = store.publish(lease, registry.generation, {
    ...registry,
    generation: next(registry.generation),
    profiles: { ...registry.profiles, [ref.profileID]: {
      ...profile,
      records: { ...profile.records, [record.id]: record },
      endRecordIDs: [...profile.endRecordIDs, record.id],
      issuedHashes: [...profile.issuedHashes, record.id],
    } },
  })
  if (published.type !== "published") return undefined // Busy / stale, no committed candidate. Unconfirmed writes throw.
  return { record: record.id, later, admission, authority: value.proof.id, generation: published.generation,
    publishedAt: Date.now() }
}

async function retry<T>(work: () => T | undefined): Promise<T> {
  for (let attempt = 0; attempt < 25; attempt++) {
    const result = work()
    if (result !== undefined) return result
    await setTimeout(40)
  }
  throw new Error("The exact fixture registry did not return a current snapshot within its bound")
}

/** Reread after commit through N's own reader: the grant now ends by exactly this record; the profile stays active. */
function attest(store: Store.Vault, paths: Store.FolderPaths, ref: Store.Reference, candidate: NonNullable<ReturnType<typeof propose>>) {
  const current = store.read()
  if ("type" in current) return undefined
  try {
    const { registry } = current
    const { end } = Store.exactGrant(registry, store.bind(paths), ref.profileID, ref.homeGrantID)
    const active = Store.helperProfile(registry)
    if (registry.generation !== candidate.generation || registry.activeProfileID !== ref.profileID ||
        active.hostID !== ref.profileID || Object.hasOwn(registry.profiles, candidate.later) || end?.type !== "ended" ||
        end.evidence.endRecordIDs.length !== 1 || end.evidence.endRecordIDs[0] !== candidate.record ||
        end.evidence.decidedBy.operation !== "profile-end" || end.evidence.affectedAdmissionIDs[0] !== candidate.admission ||
        end.evidence.affectedAdmissionIDs.length !== 1)
      throw new Error("N's reread did not end the exact grant by the published profile end alone")
    return { evidence: end.evidence }
  } finally {
    current.release()
  }
}

/** The child entry supplies only its fixed owned paths; the controller has proved every fixture home stopped. */
export async function useLaterProfileEnd(target: Startup.RecoveryTarget & Store.FolderPaths & { vault: string }, plan: ProfileEndPlan) {
  if (!plan || plan.publisher !== "FixtureA" || path.basename(target.home) !== plan.publisher ||
      !Startup.samePath(target.state, path.join(target.home, "state", "opencode")) ||
      !Startup.samePath(target.data, path.join(target.home, "data", "opencode")) ||
      !Startup.samePath(target.vault, path.join(path.dirname(target.home), "Vault")))
    throw new Error("Not the commissioned stopped-fixture profile end")
  const stopped = () => Startup.requireNoRegistration(target.state, target.registrations)
  const matches = async () => {
    const seen = await Startup.helperReference(target)
    const ref = seen?.reference
    if (!ref || seen.disabled || ref.serviceID !== plan.service || ref.homeGrantID !== plan.grant ||
        ref.bindingID !== plan.binding || ref.profileID !== plan.profile || !Startup.samePath(target.home, ref.homeRoot) ||
        !Startup.samePath(target.vault, ref.vault)) throw new Error("Profile end refused a different reference")
    return ref
  }
  await stopped()
  await matches()
  const approved = await Store.identify(target.vault)
  const registry = await lstat(path.join(target.vault, "registry.json"))
  if (!approved.existed || !registry.isFile() || registry.nlink !== 1 ||
      !Startup.samePath(target.vault, await realpath(target.vault))) throw new Error("Expected the already-enrolled fixture vault")
  const store = await Store.open(target.vault, { approved, outside: [target.home, target.data, target.state], ancestors: true })
  try {
    if (!store.locates(target.vault)) throw new Error("Fixture vault identity changed")
    const lease = store.lease(target.home, {
      kind: "helper", pid: process.pid, executable: process.execPath,
      birth: new Date(performance.timeOrigin).toISOString(),
    }, true, false)
    if ("type" in lease) throw new Error("The exact fixture helper lease is not free")
    try {
      await stopped()
      const ref = await matches()
      const published = await retry(() => propose(store, lease, target, ref))
      const after = await retry(() => attest(store, target, ref, published)) // Read only after commit; never reissue.
      return { ...published, after, at: Date.now() }
    } finally {
      lease.release()
    }
  } finally {
    store.close()
  }
}

export type ProfileEndReceipt = Awaited<ReturnType<typeof useLaterProfileEnd>>
