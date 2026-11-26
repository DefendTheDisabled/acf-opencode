// ACF: CP-ocp-114. Stopped-home membership acts over the same lease, guard and lossless writer as the service.
import { generateKeyPairSync, randomBytes } from "node:crypto"
import { basename } from "node:path"
import type { Busy, HostID, ServiceID } from "./contract.js"
import { InterlinkNetworkIdentity as ID } from "./identity.js"
import { issueAnchor, issueHome } from "./issue.js"
import {
  BackendError,
  exactGrant,
  existingGrant,
  helperProfile,
  KeyMissing,
  RepairIncomplete,
  RepairRefused,
  unissuedOwnAddress,
  PublicationUnconfirmed,
  StoreError,
  type FolderPaths,
  type HomeLease,
  type LocalProfile,
  type Reference,
  type Registry,
  type Vault,
} from "./store.js"

const nonce = () => randomBytes(16).toString("base64url")
const freshKey = () => generateKeyPairSync("ed25519").privateKey
const unissued =
  "A signed address from this home's key is missing its issuance record. Keep the evidence; use commissioned retirement of the original grant, then enroll with a fresh key."

function notBusy<T>(value: T): Exclude<T, Busy> {
  if (typeof value === "object" && value !== null && "type" in value && value.type === "busy")
    throw new StoreError("vault", "The host registry is busy; no new result was recorded")
  return value as Exclude<T, Busy>
}

function update(previous: Registry, profile: LocalProfile): Registry {
  return {
    ...previous,
    generation: (BigInt(previous.generation) + 1n).toString(),
    profiles: { ...previous.profiles, [profile.hostID]: profile },
  }
}

function publish(vault: Vault, lease: HomeLease, previous: Registry | null, next: Registry) {
  try {
    const result = notBusy(vault.publish(lease, previous?.generation ?? null, next))
    if (result.type !== "published") throw new StoreError("vault", "The registry changed; no new result was recorded")
    return result.generation
  } catch (error) {
    if (!(error instanceof PublicationUnconfirmed)) throw error
    // The writer sampled visibility under its guard. Inspect again and never treat a rename or an attempted
    // generation as completion. In particular do not write a new reference or retry the mutation here.
    let visible: string | null = null
    try {
      visible = notBusy(vault.helperSnapshot(lease))?.generation ?? null
    } catch {
      /* unconfirmed */
    }
    throw new StoreError(
      "vault",
      visible === null
        ? "Registry publication durability could not be confirmed; current generation unknown. Inspect before retrying."
        : `Registry publication durability could not be confirmed; observed generation ${visible}. Inspect before retrying.`,
    )
  }
}

export async function enroll(
  vault: Vault,
  lease: HomeLease,
  paths: FolderPaths,
  locator: { homeRoot: string; vault: string },
) {
  const at = Date.now()
  const timestamp = new Date(at).toISOString()
  const binding = vault.bind(paths)
  const previous = notBusy(vault.helperSnapshot(lease, true))
  if (previous) {
    const found = existingGrant(previous, binding, at)
    if (found) {
      if (unissuedOwnAddress(helperProfile(previous), found)) throw new StoreError("identity", unissued)
      // A reuse claims a working identity: the grant's home key must load as the start will load it.
      notBusy(reusable(vault, lease, paths, previous, found))
      return {
        reference: {
          format: 1,
          ...locator,
          bindingID: found.grant.bindingID,
          serviceID: found.serviceID,
          homeGrantID: found.grant.grantID,
          profileID: found.hostID,
        } satisfies Reference,
        generation: previous.generation,
        reused: true,
        // The account's identity, the vault's enroll signer, is the one this vault already held.
        accountIdentity: "reused" as const,
      }
    }
  }
  const anchor = previous ? notBusy(vault.enrollKey(lease, paths)) : freshKey()
  const hostID = ID.hostID(anchor)
  const enrollKeyID = ID.keyID(anchor)
  const anchorCertificate = previous ? helperProfile(previous).enroll.certificate : await issueAnchor(anchor, at)
  if (typeof anchorCertificate !== "string")
    throw new StoreError("identity", "The local enrollment anchor is unavailable")
  const context = `host:${hostID}` as const
  const profile: LocalProfile = previous
    ? asWritable(previous)
    : {
        profile: "local-1a-v1",
        hostID,
        state: "active",
        enroll: { keyID: enrollKeyID, publicKey: ID.key(anchor), certificate: anchorCertificate },
        certificates: {},
        homeGrants: [],
        selected: {},
        records: {},
        addresses: {},
        counters: {},
        issuedHashes: [],
        endRecordIDs: [],
        requiredFeatures: [],
      }
  const home = freshKey()
  const serviceID = ID.serviceID(home)
  const homeGrantID = `grt_${nonce()}`
  const bindingID = `bnd_${nonce()}`
  const data = {
    profile: "local-1a-v1",
    role: "home",
    hostID,
    enrollKeyID,
    serviceID,
    homePublicKey: ID.key(home),
    grantID: homeGrantID,
    bindingID,
    homeLabel: cleanLabel(basename(locator.homeRoot)),
    issuedAt: timestamp,
    notNarrowableBy: [],
  } satisfies ID.HomeGrantData
  const grant = ID.signRecord(
    {
      format: 1,
      crit: ["notNarrowableBy"],
      scope: context,
      type: "home-grant",
      nonce: nonce(),
      issuerHostID: hostID,
      issuerKeyID: enrollKeyID,
      issuerRole: "enroll",
      subject: { hostID, serviceID },
      createdAt: timestamp,
      data,
    },
    anchor,
  )
  const leaf = await issueHome(anchor, anchorCertificate, home, at)
  verifyLeaf(leaf, anchorCertificate, grant, anchor, serviceID, at)
  let publishedProfile: LocalProfile = {
    ...profile,
    records: { ...profile.records, [grant.id]: grant },
    homeGrants: [...profile.homeGrants, grant.id],
    selected: { ...profile.selected, [serviceID]: homeGrantID },
    certificates: { ...profile.certificates, [homeGrantID]: leaf },
    issuedHashes: [...profile.issuedHashes, grant.id],
  }
  if (!previous) {
    const host = ID.signRecord(
      {
        format: 1,
        crit: [],
        scope: context,
        type: "host-profile",
        nonce: nonce(),
        issuerHostID: hostID,
        issuerKeyID: enrollKeyID,
        issuerRole: "enroll",
        subject: { hostID },
        createdAt: timestamp,
        data: { deviceLabel: "Local device", contextAlias: "Local homes", version: "1" },
      },
      anchor,
    )
    publishedProfile = {
      ...publishedProfile,
      records: { ...publishedProfile.records, [host.id]: host },
      issuedHashes: [...publishedProfile.issuedHashes, host.id],
    }
  }
  const keys = { ...previous?.keys }
  if (!previous) keys[enrollKeyID] = notBusy(vault.writeKey(lease, paths, anchor)).reference
  const newKey = notBusy(vault.writeKey(lease, paths, home))
  keys[newKey.keyID] = newKey.reference
  const next = {
    ...previous,
    formatMajor: 1 as const,
    formatMinor: 0,
    generation: previous ? (BigInt(previous.generation) + 1n).toString() : "1",
    activeProfileID: hostID,
    profiles: { ...previous?.profiles, [hostID]: publishedProfile },
    bindings: { ...previous?.bindings, [bindingID]: binding },
    keys,
  }
  return {
    reference: { format: 1, ...locator, bindingID, serviceID, homeGrantID, profileID: hostID } satisfies Reference,
    generation: publish(vault, lease, previous, next),
    reused: false,
    // A first enrollment into this vault creates the account's identity; any later one reuses it.
    accountIdentity: previous ? ("reused" as const) : ("created" as const),
  }
}

function reusable(
  vault: Vault,
  lease: HomeLease,
  paths: FolderPaths,
  previous: Registry,
  found: NonNullable<ReturnType<typeof existingGrant>>,
) {
  const id = found.grant.grantID
  try {
    return vault.reusedKey(lease, paths, previous, found)
  } catch (error) {
    // Only the key file itself, positively absent, cannot come back: retire and enroll afresh. Any other failure on the
    // way to it (the binding, the guard, the registry, the key folder, the key's content) proves nothing about the key.
    if (error instanceof KeyMissing)
      throw new StoreError(
        "identity",
        `This home's existing grant ${id} has lost its home key, so it was not reused. Retire it with retire --grant ${id}, then enroll again.`,
      )
    const reason = error instanceof StoreError || error instanceof BackendError ? error.message.replace(/\.$/, "") : ""
    throw new StoreError(
      "identity",
      `This home's existing grant ${id} could not be proved reusable${reason ? ` (${reason})` : ""}, so it was not reused; no grant or public reference was changed. Check the vault (repair-permissions restores damaged permissions), then enroll again. This refusal alone is no reason to retire the grant; retire it with retire --grant ${id}, then enroll again, only when its home key is known to be lost, damaged beyond repair or exposed.`,
    )
  }
}

function asWritable(registry: Registry): LocalProfile {
  const profile = helperProfile(registry)
  if (
    typeof profile.enroll.certificate !== "string" ||
    typeof profile.certificates !== "object" ||
    !profile.certificates
  )
    throw new StoreError("identity", "The local certificate attachment table could not be verified")
  return profile as LocalProfile // The existing writer validates its candidate; this does not grant identity.
}

function cleanLabel(value: string) {
  const safe = value.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim() || "Local home"
  let result = ""
  for (const character of safe) {
    if (Buffer.byteLength(result + character) > 128) break
    result += character
  }
  return result
}

function verifyLeaf(
  leaf: string,
  certificate: string,
  grant: ID.SignedRecord,
  anchor: ReturnType<typeof freshKey>,
  serviceID: ServiceID,
  at: number,
) {
  ID.verifyLocalProfile({
    profile: "local-1a-v1",
    chain: [Buffer.from(leaf, "base64url"), Buffer.from(certificate, "base64url")],
    grant,
    pinnedAnchor: ID.key(anchor),
    expectedServiceID: serviceID,
    now: at,
  })
}

export async function renew(vault: Vault, lease: HomeLease, paths: FolderPaths, ref: Reference) {
  const at = Date.now()
  const registry = notBusy(vault.helperSnapshot(lease))!
  const profile = asWritable(registry)
  const { value } = exactGrant(registry, vault.bind(paths), ref.profileID, ref.homeGrantID, at)
  const home = notBusy(vault.renewalKey(lease, paths, registry, ref, at))
  const key = notBusy(vault.enrollKey(lease, paths))
  const certificate = await issueHome(key, profile.enroll.certificate, home, at)
  verifyLeaf(certificate, profile.enroll.certificate, value.proof, key, value.serviceID, at)
  const next = update(registry, {
    ...profile,
    certificates: { ...profile.certificates, [ref.homeGrantID]: certificate },
  })
  return {
    type: "renewed",
    generation: publish(vault, lease, registry, next),
    homeGrantID: ref.homeGrantID,
    serviceID: ref.serviceID,
  }
}

/** `profileID` comes from a reference naming this vault; an unreferenced grant is looked up in the active profile. */
export function retire(
  vault: Vault,
  lease: HomeLease,
  paths: FolderPaths,
  profileID: HostID | undefined,
  originalGrant: string,
) {
  const at = Date.now()
  const registry = notBusy(vault.helperSnapshot(lease))!
  const { value, own, end } = exactGrant(
    registry,
    vault.bind(paths),
    profileID ?? registry.activeProfileID,
    originalGrant,
    at,
  )
  if (end?.type === "held") throw new StoreError("identity", "The original grant's end cannot be verified")
  const receipt = (endRecordID: string, revokedAt: number, generation: string) => ({
    type: "retired" as const,
    serviceID: value.serviceID,
    homeGrantID: originalGrant,
    endRecordID,
    revokedAt,
    generation,
    observation: "Signed retirement in the local registry only; no K completion or process state is proved.",
  })
  if (end) return receipt(end.evidence.endRecordIDs[0], Date.parse(end.evidence.observedAt), registry.generation)
  const profile = asWritable(registry)
  if (profile.hostID !== own.hostID || profile.selected[own.serviceID] !== originalGrant)
    throw new StoreError("identity", "The original grant is not current and has no verifiable end")
  const anchor = notBusy(vault.enrollKey(lease, paths))
  const record = ID.signRecord(
    {
      format: 1,
      crit: [],
      scope: own.context,
      type: "home-revoke",
      nonce: nonce(),
      issuerHostID: own.hostID,
      issuerKeyID: profile.enroll.keyID,
      issuerRole: "enroll",
      subject: { hostID: own.hostID, serviceID: own.serviceID },
      createdAt: new Date(at).toISOString(),
      data: { homeGrantID: originalGrant, authorityRecordID: value.proof.id, reason: "Stopped-home retirement" },
    },
    anchor,
  )
  const { [originalGrant]: _, ...certificates } = profile.certificates
  const next = update(registry, {
    ...profile,
    certificates,
    records: { ...profile.records, [record.id]: record },
    endRecordIDs: [...profile.endRecordIDs, record.id],
    issuedHashes: [...profile.issuedHashes, record.id],
  })
  return receipt(record.id, at, publish(vault, lease, registry, next))
}

export function inspect(vault: Vault, paths: FolderPaths, ref: Reference) {
  const registry = notBusy(vault.helperSnapshot(undefined))!
  const { value, profile, end } = exactGrant(registry, vault.bind(paths), ref.profileID, ref.homeGrantID)
  if (value.serviceID !== ref.serviceID || value.grant.bindingID !== ref.bindingID)
    throw new StoreError("identity", "The reference and proved home grant disagree")
  return {
    type: "inspected",
    serviceID: value.serviceID,
    homeGrantID: ref.homeGrantID,
    generation: registry.generation,
    observation:
      end?.type === "ended"
        ? "The signed end is retained; no K completion or process state is proved."
        : end
          ? "Terminal authority is unverified."
          : unissuedOwnAddress(profile, value)
            ? unissued
            : "The reference matches its verified home grant.",
  }
}

/**
 * Read-only: a current grant for these exact folders in this vault that no reference names here — an uncertain or
 * lost first enrollment, or the losing side of two concurrent first enrollments into different vaults.
 */
export function unreferenced(vault: Vault, paths: FolderPaths) {
  let registry: Registry | null
  try {
    registry = notBusy(vault.helperSnapshot(undefined))
  } catch (error) {
    // Only a read under the existing guard that finds no registry proves there is none.
    if (error instanceof BackendError && error.code === 2) return { type: "none" as const, generation: null }
    throw error
  }
  if (!registry) return { type: "none" as const, generation: null }
  const found = existingGrant(registry, vault.bind(paths), Date.now())
  return found
    ? {
        type: "unreferenced" as const,
        homeGrantID: found.grant.grantID,
        serviceID: found.serviceID,
        generation: registry.generation,
      }
    : { type: "none" as const, generation: registry.generation }
}

export function repair(vault: Vault, lease: HomeLease, paths: FolderPaths, ref: Reference) {
  const result = notBusy(vault.repairPermissions(lease, paths, ref))
  return {
    type: "permissions-checked" as const,
    registryTightened: result.registryTightened,
    keyTightened: result.keyTightened,
    observation:
      (result.keyTightened
        ? "The home key's permissions did not match owner-only custody and were tightened, so its past secrecy cannot be assured. Use commissioned retirement of the original grant, then enroll with a fresh key."
        : result.registryTightened
          ? "The shared registry's permissions are private now; the home key was already private. Past exposure was not checked."
          : "The shared registry and the home key were already private; nothing was changed.") + signerNote,
  }
}
const signerNote =
  " The host's shared enrollment signer key is outside this repair and was not inspected; its custody is the vault owner's to verify by hand."

export function safeFailure(error: unknown) {
  return error instanceof StoreError || error instanceof RepairRefused || error instanceof RepairIncomplete
    ? error.message
    : "The stopped-home helper could not complete the exact target operation. Inspect before retrying."
}
