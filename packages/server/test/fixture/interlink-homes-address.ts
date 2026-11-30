// ACF: CP-ocp-115. Exact stopped fixture publisher only; N signs, writes and reads, never a registry file edit.
import { InterlinkNetworkCodec as Codec } from "@opencode/core/acf/interlink/network/codec"
import { InterlinkNetworkIdentity as Identity } from "@opencode/core/acf/interlink/network/identity"
import { InterlinkNetworkStore as Store } from "@opencode/core/acf/interlink/network/store"
import { KeyObject, randomBytes } from "node:crypto"
import { lstat, realpath } from "node:fs/promises"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { InterlinkPeerStartup as Startup } from "../../src/interlink-peer-startup"

export type AddressStep = "conflict-below" | "conflict-top" | "restore-higher"
type Conflict = { readonly pointer: string; readonly revision: string; readonly records: readonly string[] }
export type AddressPlan = {
  readonly publisher: "FixtureA" | "FixtureB"
  readonly service: string
  readonly grant: string
  readonly binding: string
  readonly profile: string
  readonly bootStartedAt: number
} & (
  | { readonly step: "conflict-below" | "conflict-top" }
  | { readonly step: "restore-higher"; readonly conflict: Conflict }
)
const same = (a: unknown, b: unknown) => Codec.canonical(a) === Codec.canonical(b)
const ids = (values: readonly string[]) => [...values].sort()
const next = (generation: string) => (BigInt(generation) + 1n).toString()

function sample(store: Store.Vault, lease: Store.HomeLease, paths: Store.FolderPaths, ref: Store.Reference) {
  const context = `host:${ref.profileID}` as const
  const admission = Identity.admissionID(context, ref.serviceID, ref.homeGrantID, null)
  const read = store.sample(ref, paths, lease, ref.serviceID, context, Date.now())
  if ("type" in read) return undefined
  try {
    const { value, viewRevision, registeredContact } = read.snapshot
    if (value.type === "valid" && value.admission === admission && value.ownAdmission === admission)
      return { state: "valid" as const, generation: viewRevision, contact: registeredContact, records: [] as string[], admission }
    if (value.type === "held" && value.evidence.reason === "key-conflict" &&
        same(value.evidence.affectedAdmissionIDs, [admission]) && value.evidence.viewRevision === viewRevision)
      return { state: "held" as const, generation: viewRevision, contact: registeredContact,
        records: ids(value.evidence.recordIDs), admission }
    throw new Error("Fixture address sample is neither this verified admission nor its exact signed conflict")
  } finally {
    read.snapshot.release()
  }
}

function propose(store: Store.Vault, lease: Store.HomeLease, paths: Store.FolderPaths, ref: Store.Reference, plan: AddressPlan) {
  const read = store.read()
  if ("type" in read) return undefined
  const registry = read.registry
  read.release()
  const before = sample(store, lease, paths, ref)
  if (!before || before.generation !== registry.generation) return undefined
  const { profile, value, end } = Store.exactGrant(registry, store.bind(paths), ref.profileID, ref.homeGrantID)
  if (end || Store.helperProfile(registry).hostID !== profile.hostID || profile.selected[ref.serviceID] !== ref.homeGrantID ||
      value.serviceID !== ref.serviceID || value.grant.bindingID !== ref.bindingID)
    throw new Error("Fixture address role needs the exact current, non-ended grant")
  const key = Identity.readKey(value.grant.homePublicKey)
  const pointer = profile.addresses[ref.serviceID]
  const original = Identity.verifyRecord(profile.records[pointer], key)
  const data = original.body.data
  const version = before.contact.addressVersion
  const counter = Codec.canonical(["address", Identity.keyID(key), ref.homeGrantID, `host:${ref.profileID}`])
  const endpoints = data.endpoints
  const endpoint = Array.isArray(endpoints) && endpoints.length === 1 ? endpoints[0] : undefined
  const url = endpoint && typeof endpoint === "object" && !Array.isArray(endpoint) ? endpoint.url : undefined
  const stamp = typeof data.issuedAt === "string" ? Date.parse(data.issuedAt) : Number.NaN
  if (!version || !profile.issuedHashes.includes(pointer) || original.id !== pointer || original.body.type !== "address" ||
      original.body.issuerRole !== "home" || original.body.issuerHostID !== ref.profileID ||
      original.body.issuerServiceID !== ref.serviceID || original.body.scope !== `host:${ref.profileID}` ||
      original.body.subject.hostID !== ref.profileID || original.body.subject.serviceID !== ref.serviceID ||
      data.hostID !== ref.profileID || data.hostProfileID !== ref.profileID || data.serviceID !== ref.serviceID ||
      data.homeGrantID !== ref.homeGrantID || data.addressVersion !== version || profile.counters[counter] !== version ||
      data.bootID !== before.contact.bootID || typeof url !== "string" ||
      !Number.isFinite(stamp) || stamp < plan.bootStartedAt || stamp > Date.now() ||
      !same(before.contact.endpoints, [Codec.localEndpoint(url).url]))
    throw new Error("No verified, retained address from this fixture's managed boot")
  if (plan.step === "restore-higher") {
    if (before.state !== "held" || before.records.length !== 2 || plan.conflict.pointer !== pointer ||
        plan.conflict.revision !== version || !same(before.records, ids(plan.conflict.records)))
      throw new Error("Refusing to restore anything but the exact published top pair")
  } else if (before.state !== "valid") throw new Error("Address injection requires a clean highest version")

  const issuedVersion = plan.step === "conflict-below" ? (BigInt(version) - 1n).toString()
    : plan.step === "restore-higher" ? next(version) : version
  Codec.body(Codec.Scalars.revision, issuedVersion)
  const signer = store.renewalKey(lease, paths, registry, ref, Date.now())
  if (!(signer instanceof KeyObject)) return undefined
  const now = Codec.stamp(Date.now())
  const issued = Array.from({ length: plan.step === "conflict-below" ? 2 : 1 }, () =>
    Identity.verifyRecord(Identity.signRecord({
      ...original.body,
      nonce: randomBytes(16).toString("base64url"),
      createdAt: now,
      data: { ...data, addressVersion: issuedVersion, issuedAt: now, refreshAfter: now },
    }, signer), key))
  const added = issued.map((record) => record.id)
  if (new Set(added).size !== added.length || added.some((id) => profile.issuedHashes.includes(id)))
    throw new Error("Fixture address sibling was not newly signed")
  const restore = plan.step === "restore-higher"
  const published = store.publish(lease, registry.generation, {
    ...registry,
    generation: next(registry.generation),
    profiles: { ...registry.profiles, [ref.profileID]: {
      ...profile,
      records: { ...profile.records, ...Object.fromEntries(issued.map((record) => [record.id, record])) },
      issuedHashes: [...profile.issuedHashes, ...added],
      addresses: restore ? { ...profile.addresses, [ref.serviceID]: added[0] } : profile.addresses,
      counters: restore ? { ...profile.counters, [counter]: issuedVersion } : profile.counters,
    } },
  })
  if (published.type !== "published") return undefined // Busy / stale, no committed candidate. Unconfirmed writes throw.
  return { before, pointer, top: restore ? added[0] : pointer, added, issuedVersion, generation: published.generation,
    publishedAt: Date.now() } // N's successful publication receipt, before independent readback.
}

async function retry<T>(work: () => T | undefined): Promise<T> {
  for (let attempt = 0; attempt < 25; attempt++) {
    const result = work()
    if (result !== undefined) return result
    await setTimeout(40)
  }
  throw new Error("The exact fixture registry did not return a current snapshot within its bound")
}

function attestPublication(store: Store.Vault, paths: Store.FolderPaths, ref: Store.Reference,
    candidate: NonNullable<ReturnType<typeof propose>>, retained: readonly string[]) {
  const current = store.read()
  if ("type" in current) return undefined
  try {
    const { registry } = current
    const { profile, value, end } = Store.exactGrant(registry, store.bind(paths), ref.profileID, ref.homeGrantID)
    const key = Identity.readKey(value.grant.homePublicKey)
    if (end || registry.generation !== candidate.generation || profile.addresses[ref.serviceID] !== candidate.top)
      throw new Error("Fixture address publication did not leave the exact expected pointer/generation")
    for (const id of new Set([...candidate.added, candidate.pointer, ...retained])) {
      const record = Identity.verifyRecord(profile.records[id], key)
      if (record.id !== id || !profile.issuedHashes.includes(id) || record.body.type !== "address" ||
          record.body.data.homeGrantID !== ref.homeGrantID ||
          (candidate.added.includes(id) && record.body.data.addressVersion !== candidate.issuedVersion))
        throw new Error("Expected the added and retained genuine fixture address records on disk")
    }
    return true
  } finally {
    current.release()
  }
}

/** The child entry supplies only its fixed owned paths, and the controller proves the exact stopped boot. */
export async function useFixtureAddress(target: Startup.RecoveryTarget & Store.FolderPaths & { vault: string }, plan: AddressPlan) {
  if (!plan || path.basename(target.home) !== plan.publisher ||
      (plan.publisher === "FixtureB" ? !["conflict-below", "conflict-top", "restore-higher"].includes(plan.step)
        : plan.publisher !== "FixtureA" || (plan.step !== "conflict-top" && plan.step !== "restore-higher")) ||
      !Startup.samePath(target.state, path.join(target.home, "state", "opencode")) ||
      !Startup.samePath(target.data, path.join(target.home, "data", "opencode")) ||
      !Startup.samePath(target.vault, path.join(path.dirname(target.home), "Vault")) ||
      !Number.isSafeInteger(plan.bootStartedAt) || plan.bootStartedAt <= 0)
    throw new Error("Not a commissioned stopped-fixture address action")
  const stopped = () => Startup.requireNoRegistration(target.state, target.registrations)
  const matches = async () => {
    const seen = await Startup.helperReference(target)
    const ref = seen?.reference
    if (!ref || seen.disabled || ref.serviceID !== plan.service || ref.homeGrantID !== plan.grant ||
        ref.bindingID !== plan.binding || ref.profileID !== plan.profile || !Startup.samePath(target.home, ref.homeRoot) ||
        !Startup.samePath(target.vault, ref.vault)) throw new Error("Fixture address action refused a different reference")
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
    if ("type" in lease) throw new Error("The exact fixture publisher lease is not free")
    try {
      await stopped()
      const ref = await matches()
      const published = await retry(() => propose(store, lease, target, ref, plan))
      // An ignored lower pair is a confusable negative only if both signatures really survived publication.
      await retry(() => attestPublication(store, target, ref, published, plan.step === "restore-higher" ? plan.conflict.records : []))
      const after = await retry(() => sample(store, lease, target, ref)) // Read only after commit; never reissue.
      const expected = plan.step === "conflict-top" ? ids([published.pointer, ...published.added]) : []
      const restored = plan.step === "restore-higher"
      if (after.generation !== published.generation || after.admission !== published.before.admission ||
          after.state !== (expected.length ? "held" : "valid") || !same(after.records, expected) ||
          !same(after.contact.endpoints, published.before.contact.endpoints) ||
          after.contact.bootID !== published.before.contact.bootID ||
          after.contact.addressVersion !== (restored ? published.issuedVersion : published.before.contact.addressVersion))
        throw new Error("Actual fixture address reread did not yield the commissioned transition")
      return { step: plan.step, ...published, after, at: Date.now() }
    } finally {
      lease.release()
    }
  } finally {
    store.close()
  }
}

export type AddressReceipt = Awaited<ReturnType<typeof useFixtureAddress>>
