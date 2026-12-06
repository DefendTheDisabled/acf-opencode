// ACF: CP-ocp-114 (one private registry, native guards and folder-only binding).
export * as InterlinkNetworkStore from "./store.js"

import { Effect, Exit, Schema } from "effect"
import { createHash, createPrivateKey, KeyObject, randomBytes, X509Certificate } from "node:crypto"
import { lstatSync, realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, sep } from "node:path"
import { InterlinkNetworkCodec } from "./codec.js"
import { InterlinkNetworkFormat } from "./format.js"
import { InterlinkNetworkIdentity } from "./identity.js"
import { InterlinkNetworkProtocol } from "./protocol.js"
import { inspectInWorker, prepareInWorker, type WorkControls } from "./store-address-job.js"
import { InterlinkNetworkSetup } from "./setup.js"
import type {
  Busy,
  ContextID,
  Ended,
  EnrollmentFact,
  HostID,
  LabelSnapshot,
  OpaqueLocalRegistryView,
  OwnHomeIdentity,
  DispatchOpenResult,
  PeerSetupFailure,
  RegisteredContact,
  ServiceID,
  ServiceMatches,
  ValidatedSnapshot,
  Validity,
} from "./contract.js"

/**
 * A folder as resolved through its own handle. `canonicalPath` is the handle's final path in its own spelling (each
 * name as stored), so aliases agree and distinct names stay distinct; it is both compared and opened, never re-cased.
 */
export type BoundObject = {
  canonicalPath: string
  platformObjectIdentity:
    | { platform: "win32"; volume: string; fileID: string; birth: string }
    | { platform: "linux"; filesystem: string; inode: string; generation: string; birth: string }
}
export type HomeBinding = { home: BoundObject; data: BoundObject; state: BoundObject }
export type Release = () => void
export type StoreCut =
  | "before-read"
  | "after-read"
  | "before-replace"
  | "after-replace"
  | "lock-acquired"
  | "guard-acquired"
  | "guard-tracked"
  | "snapshot-ready"
  | "validity-return"
  | "repair-held"
  | "vault-parent-held"
  | "binding-check"
  | "binding-checked"
  | "vault-resolved"
export type BackendControls = {
  readonly cut?: (name: StoreCut) => void
  /** Internal fixture controls; neither startup config nor K supplies these. */
  readonly address?: WorkControls & { staged?: () => void; replaced?: () => void; spanClock?: () => number }
}

/** Native errors contain an operation/code, never key bytes. Uncertain replacement is never assumed rolled back. */
export class BackendError extends Error {
  constructor(
    readonly operation: string,
    readonly code: number | string,
    readonly phase: "before" | "uncertain" = "before",
  ) {
    super(`Private store ${operation} failed (${code})`)
  }
}

export interface Backend {
  canonical(path: string): BoundObject
  directory(path: string, create: boolean): void
  read(path: string, maxBytes: number): Uint8Array
  write(path: string, bytes: Uint8Array, replace: boolean): void
  stageAddress(path: string): AddressStage
  lock(path: string, create?: boolean): Release | null
  /** Read-only: refuse unless only trusted principals can rename, replace or reconfigure each ancestor. */
  checkAncestors(path: string): void
  /** Tighten one exact owner-held regular file's private metadata, then read it back; true when it changed. */
  repairFile(path: string): boolean
  /** Keep an existing folder from becoming a reparse point until the release, while a new vault is created in it. */
  holdParent(path: string): Release
  /** Read-only: whether this exact folder, not a link to one, is owned by this account itself. */
  ownedByUser(path: string): boolean
  close(): void
}

/** The service owns every descriptor. The worker may write/flush only the borrowed stage handle. */
export interface AddressStage {
  readonly handle: number | bigint
  seal(size: number): void
  replace(): void
  flushDirectory(): Promise<void>
  dispose(): void
}

export const MAX_REGISTRY_BYTES = 8 * 1024 * 1024
const registryName = "registry.json"
const scalar = InterlinkNetworkCodec.Scalars
const map = Schema.Record(Schema.String, Schema.Unknown)
const envelope = Schema.Struct({
  formatMajor: Schema.Literal(1),
  formatMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  generation: scalar.revision,
  activeProfileID: scalar.host,
  profiles: map,
  bindings: map,
  keys: map,
})
export type Registry = typeof envelope.Type & Record<string, unknown>
const localShape = Schema.Struct({
  profile: Schema.Literal("local-1a-v1"),
  hostID: scalar.host,
  state: Schema.Literals(["active", "retired"]),
  enroll: Schema.Struct({
    keyID: scalar.text,
    publicKey: Schema.Unknown,
    certificate: Schema.optionalKey(Schema.Unknown),
  }),
  certificates: Schema.optionalKey(Schema.Unknown),
  homeGrants: Schema.mutable(Schema.Array(scalar.record)),
  selected: Schema.Record(Schema.String, scalar.text),
  records: map,
  addresses: Schema.Record(Schema.String, scalar.record),
  counters: Schema.Record(Schema.String, scalar.revision),
  issuedHashes: Schema.mutable(Schema.Array(scalar.record)),
  endRecordIDs: Schema.mutable(Schema.Array(scalar.record)),
  requiredFeatures: Schema.mutable(Schema.Array(scalar.label)),
})
type LoadedProfile = typeof localShape.Type
export type LocalProfile = Omit<LoadedProfile, "enroll" | "certificates"> & {
  enroll: LoadedProfile["enroll"] & { certificate: string }
  certificates: Record<string, string>
}
const windowsObject = Schema.Struct({
  platform: Schema.Literal("win32"),
  volume: scalar.text,
  fileID: scalar.text,
  birth: scalar.text,
})
const linuxObject = Schema.Struct({
  platform: Schema.Literal("linux"),
  filesystem: scalar.text,
  inode: scalar.text,
  generation: scalar.text,
  birth: scalar.text,
})
const boundObject = Schema.Struct({
  canonicalPath: Schema.String,
  platformObjectIdentity: Schema.Union([windowsObject, linuxObject]),
})
const bindingShape = Schema.Struct({ home: boundObject, data: boundObject, state: boundObject })
const keyReference = Schema.Struct({
  relativeFile: scalar.text,
  publicKey: Schema.Unknown,
  kind: Schema.Literals(["online-pkcs8", "sealed-root"]),
})
export type FolderPaths = { home: string; data: string; state: string }
export type Reference = {
  format: 1
  homeRoot: string
  vault: string
  bindingID: string
  serviceID: ServiceID
  homeGrantID: string
  profileID: HostID
}
export type LeaseHolder = { kind: "helper" | "service"; pid: number; birth: string; executable: string }
export type HomeLease = { readonly home: BoundObject; readonly holder: LeaseHolder; readonly release: Release }
type HeldLease = { home: BoundObject; released: boolean; diagnostic: string; publishing?: Promise<void> }
export type AddressPublication = { type: "published"; generation: string; addressVersion: string; recordID: string }
interface AddressOptions {
  readonly signal?: AbortSignal
  readonly guardWaitMs?: number
  readonly onSlow?: (phase: string, durationMs: number) => void
}
type Publication = { type: "published"; generation: string } | { type: "stale"; generation: string | null }

export class StoreError extends Error {
  constructor(
    override readonly cause: "vault" | "home-mismatch" | "identity" | "attach",
    message: string,
    readonly wrapped = false,
  ) {
    super(message)
  }
}

/** An exact path quoted for an operator, with bidirectional formatting characters escaped so it reads as it is. */
export const display = (path: string) =>
  JSON.stringify(path).replace(
    /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  )

/** Operator-only: the exact refused vault object and observed problem; never file contents. */
export class RepairRefused extends Error {
  constructor(
    readonly path: string,
    readonly problem: string,
    /** True only when this object's permissions were already changed before the refusal. */
    readonly changed = false,
    /** The refused object is this home's key: its custody, hence its secrecy, is unverified. */
    key = false,
  ) {
    super(
      `Cannot repair ${display(path)}: ${problem}. The vault owner must correct custody by hand before retrying.` +
        (key
          ? " This home key's custody could not be verified, so its secrecy cannot be assured; if exposure cannot be ruled out, use commissioned retirement of the original grant, then enroll with a fresh key."
          : ""),
    )
  }
}

/** A vault folder another account could rename or replace. The service maps it to its fixed vault fact; the helper shows the path. */
export class CustodyRefused extends StoreError {
  constructor(
    readonly path: string,
    readonly problem: string,
  ) {
    super(
      "vault",
      `The vault's folder chain is not safe at ${display(path)}: ${problem}. Move the vault beneath folders no other account can change, or have that folder's owner restrict it, then retry.`,
    )
  }
}
export type Custody = { type: "safe" } | { type: "unsafe"; path: string; problem: string }

/** A home key's own file, positively absent once its key folder opened: the one not-found that proves the key lost. */
export class KeyMissing extends Error {
  constructor(readonly file: string) {
    super("The home key file does not exist")
  }
}

/** A later refusal after earlier tightening: report exactly what changed, and nothing else. */
export class RepairIncomplete extends Error {
  constructor(
    readonly tightened: readonly string[],
    reason: string,
    keyTightened: boolean,
  ) {
    super(
      `${reason} Permissions already tightened before this stop: ${tightened.map(display).join(", ")}. No other object was changed.` +
        (keyTightened
          ? " The home key was among them, so its past secrecy cannot be assured; use commissioned retirement of the original grant, then enroll with a fresh key."
          : ""),
    )
  }
}
export class PublicationUnconfirmed extends Error {
  constructor(
    readonly visibleGeneration: string | null,
    readonly attemptedGeneration: string,
  ) {
    super("publication observed, durability unconfirmed")
  }
}
const busy = (observation: string): Busy => ({ type: "busy", observation })

function decodeRegistry(value: unknown): Registry {
  const raw = Schema.decodeUnknownSync(map)(value)
  // Preserve unknown envelope/inactive-profile data. Interpret only known fields; never reconstruct a lossy writer.
  return Object.assign(raw, Schema.decodeUnknownSync(envelope)(raw))
}
function localProfile(registry: Registry, id: HostID): LoadedProfile {
  const value = Schema.decodeUnknownSync(localShape, { onExcessProperty: "error" })(registry.profiles[id])
  if (
    value.hostID !== id ||
    value.enroll.keyID !== InterlinkNetworkIdentity.keyID(InterlinkNetworkIdentity.readKey(value.enroll.publicKey))
  )
    throw new StoreError("identity", "Local profile does not bind its enroll key")
  if (InterlinkNetworkIdentity.hostID(InterlinkNetworkIdentity.readKey(value.enroll.publicKey)) !== id)
    throw new StoreError("identity", "Local profile does not bind its HostID")
  checkIndexes(value)
  return value
}
function checkIndexes(profile: LoadedProfile): void {
  const ends = new Set(profile.endRecordIDs),
    grants = new Set(profile.homeGrants)
  const grantIDs = new Set<string>()
  if (ends.size && !grants.size) throw new StoreError("identity", "Terminal authority requires retained home grants")
  if (ends.size !== profile.endRecordIDs.length || grants.size !== profile.homeGrants.length)
    throw new StoreError("identity", "The local authority indexes contain duplicate record IDs")
  for (const id of [...ends, ...grants]) {
    const raw = profile.records[id]
    if (
      !isObject(raw) ||
      !isObject(raw.body) ||
      (ends.has(id)
        ? raw.body.type !== "home-revoke" && raw.body.type !== "profile-end"
        : raw.body.type !== "home-grant")
    )
      throw new StoreError("identity", "An authority index does not name its retained record")
    if (grants.has(id)) {
      if (!isObject(raw.body.data) || typeof raw.body.data.grantID !== "string" || grantIDs.has(raw.body.data.grantID))
        throw new StoreError("identity", "Home grant IDs are unique and never reissued")
      grantIDs.add(raw.body.data.grantID)
    }
  }
  for (const id of Object.keys(profile.records)) {
    const raw = profile.records[id]
    if (!isObject(raw) || !isObject(raw.body)) continue
    if (
      ((raw.body.type === "home-revoke" || raw.body.type === "profile-end") && !ends.has(id)) ||
      (raw.body.type === "home-grant" && !grants.has(id))
    )
      throw new StoreError("identity", "A retained authority record is missing from its index")
  }
}
/** issuedHashes/end indexes contain RecordIDs; reserve their grants, never reinterpret a RecordID as a GrantID. */
function issuedGrants(profile: LoadedProfile): Set<string> {
  const result = new Set<string>()
  for (const id of new Set([...profile.homeGrants, ...profile.issuedHashes, ...profile.endRecordIDs])) {
    const raw = profile.records[id]
    if (!isObject(raw) || !isObject(raw.body) || !isObject(raw.body.data)) continue
    const data = raw.body.data
    if (raw.body.type === "home-grant" && typeof data.grantID === "string") result.add(data.grantID)
    if (raw.body.type === "home-revoke" && typeof data.homeGrantID === "string") result.add(data.homeGrantID)
    if (raw.body.type === "profile-end" && Array.isArray(data.homeGrantIDs))
      for (const grantID of data.homeGrantIDs) if (typeof grantID === "string") result.add(grantID)
  }
  return result
}
function preserveMap(
  previous: Record<string, unknown>,
  next: Record<string, unknown>,
  component: string,
  pruned?: ReadonlySet<string>,
): void {
  for (const id of Object.keys(previous)) {
    if (pruned?.has(id) && !Object.hasOwn(next, id)) continue
    if (!Object.hasOwn(next, id) || !same(previous[id], next[id]))
      throw new StoreError("vault", `Prior ${component} must be retained unchanged`)
  }
}
function preserveIDs(previous: readonly string[], next: readonly string[]): void {
  const retained = new Set(next)
  if (previous.some((id) => !retained.has(id))) throw new StoreError("vault", "Signed history indexes are append-only")
}
function certificate(value: string): Uint8Array {
  if (
    value.length > Math.ceil((InterlinkNetworkIdentity.MAX_CERTIFICATE_BYTES * 4) / 3) ||
    !InterlinkNetworkIdentity.isBytes(value)
  )
    throw new StoreError("identity", "Invalid or oversized certificate encoding")
  const bytes = Buffer.from(value, "base64url")
  if (bytes.byteLength > InterlinkNetworkIdentity.MAX_CERTIFICATE_BYTES)
    throw new StoreError("identity", "Oversized certificate")
  return bytes
}
function same(left: unknown, right: unknown): boolean {
  return InterlinkNetworkCodec.canonical(left) === InterlinkNetworkCodec.canonical(right)
}
/** Attach's binding predicate, shared with the start's check before its lease: the grant binds exactly these folders. */
function boundTo(registry: Registry, own: Grant, reference: Reference, actual: HomeBinding): boolean {
  return (
    own.grant.bindingID === reference.bindingID &&
    same(actual, InterlinkNetworkCodec.body(bindingShape, registry.bindings[reference.bindingID]))
  )
}
/** Containment by exact whole components of resolved paths; no second case rule (such as `path.relative`'s). */
function outside(vault: string, root: string): boolean {
  return vault !== root && !vault.startsWith(root.endsWith(sep) ? root : root + sep)
}

export const parseRegistry = (bytes: Uint8Array): Registry =>
  decodeRegistry(InterlinkNetworkCodec.parse(bytes, MAX_REGISTRY_BYTES))
export const registryDigest = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

/** The helper and the address worker share the writer's lossless candidate checks and canonical encoding. */
function encodePublication(vault: string, previous: Registry | null, candidate: unknown, pruned?: ReadonlySet<string>) {
  const next = decodeRegistry(candidate)
  if (next.generation !== (BigInt(previous?.generation ?? "0") + 1n).toString())
    throw new StoreError("vault", "Registry generation must advance once")
  if (next.formatMinor !== 0) throw new StoreError("vault", "Unsupported registry format is read-only")
  const active = localProfile(next, next.activeProfileID)
  Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String))(active.certificates)
  if (typeof active.enroll.certificate !== "string")
    throw new StoreError("vault", "The stored enroll certificate must be encoded bytes")
  if (active.requiredFeatures.length || active.state !== "active")
    throw new StoreError("vault", "Unsupported active profile is read-only")
  const old = previous ? localProfile(previous, previous.activeProfileID) : null
  const reserved = old ? issuedGrants(old) : null
  if (previous && old && reserved) {
    if (
      previous.formatMinor !== 0 ||
      old.state !== "active" ||
      old.requiredFeatures.length ||
      previous.activeProfileID !== next.activeProfileID
    )
      throw new StoreError("vault", "Unsupported active profile or cutover is read-only")
    for (const [id, profile] of Object.entries(previous.profiles)) {
      if (id !== previous.activeProfileID && !same(profile, next.profiles[id]))
        throw new StoreError("vault", "Inactive profiles must be preserved without interpretation")
    }
    const known = new Set([
      "formatMajor",
      "formatMinor",
      "generation",
      "activeProfileID",
      "profiles",
      "bindings",
      "keys",
    ])
    for (const key of Object.keys(previous))
      if (!known.has(key) && (!Object.hasOwn(next, key) || !same(previous[key], next[key])))
        throw new StoreError("vault", "Unknown envelope fields must be preserved without interpretation")
    preserveMap(previous.bindings, next.bindings, "folder bindings")
    preserveMap(previous.keys, next.keys, "write-once key references")
    preserveMap(old.records, active.records, "signed records", pruned)
    preserveIDs(old.homeGrants, active.homeGrants)
    preserveIDs(old.endRecordIDs, active.endRecordIDs)
    preserveIDs(old.issuedHashes, active.issuedHashes)
    // A retained issuance ID is not an invitation to put a superseded body back.
    for (const id of old.issuedHashes)
      if (!Object.hasOwn(old.records, id) && Object.hasOwn(active.records, id))
        throw new StoreError("vault", "A superseded signed body cannot be published again")
    for (const id of active.homeGrants) {
      const raw = active.records[id]
      if (
        !Object.hasOwn(old.records, id) &&
        isObject(raw) &&
        isObject(raw.body) &&
        isObject(raw.body.data) &&
        typeof raw.body.data.grantID === "string" &&
        reserved.has(raw.body.data.grantID)
      )
        throw new StoreError("vault", "A previously issued or ended grant ID cannot be reissued")
    }
    for (const service of Object.keys(old.selected))
      if (!Object.hasOwn(active.selected, service))
        throw new StoreError("vault", "The current-or-last home selection is retained for terminal readers")
  }
  for (const [service, id] of Object.entries(active.selected)) {
    const selected = grant(active, id, service)
    if (!Object.hasOwn(next.bindings, selected.grant.bindingID))
      throw new StoreError("vault", "A selected grant requires its retained folder binding")
    if (old && reserved) {
      if (old.selected[service] !== id && reserved.has(id))
        throw new StoreError("vault", "A home selection may advance only to a fresh grant")
    }
  }
  // Append-only authority must be readable before it becomes permanent. Reuse the reader, not a second validator.
  const pinned = InterlinkNetworkIdentity.readKey(active.enroll.publicKey)
  const now = Date.now()
  const previousEnds = new Set(old?.endRecordIDs ?? [])
  const newEnds = active.endRecordIDs.filter((id) => !previousEnds.has(id))
  for (const id of active.homeGrants) {
    const home = InterlinkNetworkIdentity.verifyLocalGrant(active.records[id], pinned)
    if (home.proof.id !== id || home.hostID !== active.hostID)
      throw new StoreError("vault", "A retained home grant does not bind its profile and index")
    const context: ContextID = `host:${active.hostID}`
    const admission = InterlinkNetworkIdentity.admissionID(context, home.serviceID, home.grant.grantID, null)
    ended(active, home, admission, now)
    // An earlier known end must not hide a newly appended malformed end from the write check.
    for (const endID of newEnds) ended({ ...active, endRecordIDs: [endID] }, home, admission, now)
  }
  for (const raw of Object.values(next.bindings)) {
    const binding = InterlinkNetworkCodec.body(bindingShape, raw)
    if ([binding.home, binding.data, binding.state].some((folder) => !outside(vault, folder.canonicalPath)))
      throw new StoreError("vault", "The private store must stay outside every enrolled copy root")
  }
  const encoded = new TextEncoder().encode(InterlinkNetworkCodec.canonical(next))
  if (encoded.byteLength > MAX_REGISTRY_BYTES) throw new StoreError("vault", "The new registry exceeds its byte bound")
  return { generation: next.generation, encoded }
}

export interface AddressRequest {
  readonly vault: string
  readonly ref: Reference
  readonly actual: HomeBinding
  readonly publicKey: InterlinkNetworkIdentity.PublicKey
  readonly leaf: string
  readonly url: string
  readonly bootID: string
  readonly now: number
  readonly nonce: string
}

/** The parent constructs only its own address, not a generic signing service for the worker. */
function addressBody(request: AddressRequest, version: string, label: string): InterlinkNetworkIdentity.RecordBody {
  const { ref, bootID, leaf, nonce, url } = request
  const issuedAt = InterlinkNetworkCodec.stamp(request.now)
  return {
    format: 1,
    crit: [],
    scope: `host:${ref.profileID}`,
    type: "address",
    nonce,
    issuerHostID: ref.profileID,
    issuerServiceID: ref.serviceID,
    issuerKeyID: InterlinkNetworkIdentity.keyID(InterlinkNetworkIdentity.readKey(request.publicKey)),
    issuerRole: "home",
    subject: { hostID: ref.profileID, serviceID: ref.serviceID },
    createdAt: issuedAt,
    data: {
      hostID: ref.profileID,
      serviceID: ref.serviceID,
      homeGrantID: ref.homeGrantID,
      addressVersion: InterlinkNetworkCodec.body(scalar.revision, version),
      bootID,
      homeLabel: InterlinkNetworkCodec.body(scalar.label, label),
      hostProfileID: ref.profileID,
      endpoints: [{ kind: "direct-tls", url, scope: "host" }],
      issuedAt,
      // A registration is a hint, not a time lease; no periodic refresh or authority expiry is implied.
      refreshAfter: issuedAt,
      protocolMajors: [1],
      capabilities: [...InterlinkNetworkProtocol.capabilities],
      certificate: leaf,
    },
  }
}

/** Off-loop: parse, verify authority/history, determine one's next version, then validate/encode the signed candidate. */
export function prepareAddress(request: AddressRequest, bytes: Uint8Array) {
  const { ref, actual, leaf, now } = request
  const registry = (() => {
    try {
      return parseRegistry(bytes)
    } catch {
      throw new StoreError("vault", "The current host registry could not be verified", true)
    }
  })()
  const profile = localProfile(registry, ref.profileID)
  const own = grant(profile, ref.homeGrantID, ref.serviceID)
  requireActive(registry, profile, own)
  const context: ContextID = `host:${profile.hostID}`
  const admission = InterlinkNetworkIdentity.admissionID(context, own.serviceID, own.grant.grantID, null)
  if (ended(profile, own, admission, now))
    throw new StoreError("identity", "The local home admission is not currently active")
  if (
    own.grant.bindingID !== ref.bindingID ||
    !same(actual, InterlinkNetworkCodec.body(bindingShape, registry.bindings[ref.bindingID]))
  )
    throw new StoreError("home-mismatch", "The actual home folders no longer match their binding")
  const credential = verifyCertificate(profile, own, now)
  if (
    !same(request.publicKey, own.grant.homePublicKey) ||
    Buffer.from(credential.chain[0]).toString("base64url") !== leaf
  )
    throw new StoreError("identity", "The running credential no longer matches its current home grant")
  const chain = credential.chain.map((value) => new X509Certificate(value))
  const notBefore = Math.max(...chain.map((value) => Date.parse(value.validFrom)))
  const notAfter = Math.min(...chain.map((value) => Date.parse(value.validTo)))
  const history: AddressHistory = {
    issued: new Set(profile.issuedHashes),
    versions: new Map(),
    floor: 0n,
    unissued: false,
  }
  const current = registeredAddress(profile, own, history)
  if (history.unissued) throw new StoreError("identity", "A signed own address lacks a retained issuance ID")
  if (current.conflict) throw new StoreError("identity", "The local address has conflicting signed versions")
  const pub = InterlinkNetworkIdentity.readKey(request.publicKey)
  const counter = InterlinkNetworkCodec.canonical([
    "address",
    InterlinkNetworkIdentity.keyID(pub),
    own.grant.grantID,
    context,
  ])
  const previousVersion = BigInt(profile.counters[counter] ?? "0")
  const version = InterlinkNetworkCodec.body(
    scalar.revision,
    ((previousVersion > history.floor ? previousVersion : history.floor) + 1n).toString(),
  )
  const label = current.label ?? own.grant.homeLabel
  const preimage = registryDigest(bytes)
  return {
    version,
    label,
    finish(signed: InterlinkNetworkIdentity.SignedRecord) {
      const record = InterlinkNetworkIdentity.verifyRecord(signed, pub)
      if (!same(record.body, addressBody(request, version, label)))
        throw new StoreError("identity", "The staged signature is not this address")
      // Removing a uniquely issued predecessor never removes a version with equivocation evidence.
      const records = { ...profile.records, [record.id]: record }
      const pruned = new Set<string>()
      for (const id of history.versions.values()) {
        if (id === null) continue
        pruned.add(id)
        delete records[id]
      }
      const { generation, encoded } = encodePublication(
        request.vault,
        registry,
        {
          ...registry,
          generation: (BigInt(registry.generation) + 1n).toString(),
          profiles: {
            ...registry.profiles,
            [profile.hostID]: {
              ...profile,
              records,
              addresses: { ...profile.addresses, [own.serviceID]: record.id },
              counters: { ...profile.counters, [counter]: version },
              issuedHashes: [...profile.issuedHashes, record.id],
            },
          },
        },
        pruned,
      )
      return {
        encoded,
        preimage,
        image: registryDigest(encoded),
        notBefore,
        notAfter,
        size: encoded.byteLength,
        publication: {
          type: "published",
          generation,
          addressVersion: version,
          recordID: record.id,
        } satisfies AddressPublication,
      }
    },
  }
}

/** Explicit vault path only; platform preparation happens before any K transaction or private-key access. */
export async function open(
  path: string,
  options: {
    create?: boolean
    leaseOnly?: boolean
    repair?: boolean
    /** Refuse before any write unless only trusted accounts can rename or replace the vault's parent folders. */
    ancestors?: boolean
    /** The folder the caller approved (`identify`): the same vault object, or a new vault in the same parent object. */
    approved?: Approval
    /** Folders the resolved vault must lie outside, and not contain, checked before any write. */
    outside?: readonly string[]
    /**
     * Only the start's recorded home: the same rule, except that a folder positively missing is skipped. A moved home
     * holds no object to overlap, and the start then reports the move itself (C-4). Every other caller stays strict.
     */
    outsideIfPresent?: string
    controls?: BackendControls
  } = {},
): Promise<Vault> {
  const backend = await platformBackend(path, options.controls)
  // Repair keeps its own refusal; every other mode reports a custody fault, the service's fixed vault fact.
  const refusal = (error: unknown) =>
    !options.repair && error instanceof RepairRefused ? new CustodyRefused(error.path, error.problem) : error
  const changed = () => new StoreError("vault", "The vault folder changed after it was selected; nothing was written")
  let hold: Release | undefined
  let held: BoundObject | undefined
  try {
    // The real chain (volume GUID / procfs path), so a drive substitution or junction cannot hide an ancestor.
    const first = resolvedObject(backend, path)
    let real = first?.canonicalPath
    const existed = first !== undefined
    const approved = options.approved
    // An existing vault's object is compared once its root is opened, still before any write.
    if (approved && approved.existed !== existed) throw changed()
    if (real === undefined && options.create) {
      // A new vault: hold its real parent first, so the folder walked is the one the vault is created in.
      const parent = resolved(backend, dirname(path))
      if (parent !== undefined) {
        try {
          hold = backend.holdParent(parent)
          // Windows' hold refuses delete sharing, so this name keeps naming the held folder until the release.
          held = backend.canonical(parent)
        } catch (error) {
          throw refusal(error)
        }
        if (approved && !same(held.platformObjectIdentity, approved.identity)) throw changed()
        options.controls?.cut?.("vault-parent-held")
        if (resolved(backend, dirname(path)) !== parent) throw refusal(new RepairRefused(parent, "the folder changed"))
        real = join(parent, basename(path))
      }
    }
    // The parent the vault is created in must be the very folder that was held and walked, before and after creation.
    const stable = (folder: string) => {
      if (!held) return
      let now: BoundObject | undefined
      try {
        now = backend.canonical(folder)
      } catch {}
      if (!now || !same(now.platformObjectIdentity, held.platformObjectIdentity))
        throw refusal(new RepairRefused(held.canonicalPath, "the folder changed"))
    }
    if (options.repair || options.ancestors) {
      if (real === undefined) throw refusal(new RepairRefused(path, "the vault folder could not be resolved"))
      try {
        backend.checkAncestors(real)
      } catch (error) {
        throw refusal(error)
      }
    }
    options.controls?.cut?.("vault-resolved")
    const directory = (selected: string, create: boolean) => {
      try {
        backend.directory(selected, create)
      } catch (error) {
        if (options.repair) throw new RepairRefused(selected, "private directory custody could not be verified")
        throw error
      }
    }
    // Location policy applies to the folder actually resolved here, before anything is written.
    const outsideOf = [...(options.outside ?? []), ...(options.outsideIfPresent ? [options.outsideIfPresent] : [])]
    if (outsideOf.length) {
      if (real === undefined) throw new StoreError("vault", "The private store folder could not be resolved")
      for (const folder of outsideOf) {
        let other: string
        try {
          other = backend.canonical(folder).canonicalPath
        } catch (error) {
          // Only the recorded home may be positively missing (above); any other failure to resolve it still refuses.
          if (folder === options.outsideIfPresent && missing(error)) continue
          throw error
        }
        if (!outside(real, other) || !outside(other, real))
          throw new StoreError("vault", "The private store must stay outside every enrolled copy root")
      }
    }
    // All I/O goes to the object that was resolved and walked, never back through the operand's name, which an
    // unsafe parent could repoint or empty after the walk. An existing vault that has gone is not recreated.
    if (real !== undefined) stable(dirname(real))
    directory(real ?? path, options.create === true && !existed)
    const root = resolvedObject(backend, real ?? path)
    if (root === undefined) throw new StoreError("vault", "The private store folder could not be resolved")
    if (real !== undefined && dirname(root.canonicalPath) !== dirname(real))
      throw refusal(new RepairRefused(path, "the folder changed after its parent folders were checked"))
    // The root actually opened is the approved vault object, not a replacement at the same path.
    if (approved?.existed && !same(root.platformObjectIdentity, approved.identity)) throw changed()
    stable(dirname(root.canonicalPath))
    directory(root.canonicalPath, false)
    if (!options.leaseOnly) directory(join(root.canonicalPath, "keys"), options.create === true)
    directory(join(root.canonicalPath, "leases"), options.create === true)
    return new Vault(root.canonicalPath, backend, options.controls, root.platformObjectIdentity)
  } catch (cause) {
    backend.close()
    throw refusal(cause)
  } finally {
    hold?.()
  }
}

/** An approved vault folder: the existing vault's object, or for a new vault the object of the parent it goes in. */
export type Approval = { readonly existed: boolean; readonly identity: unknown }

/** Read-only: the object a vault path names now, for a caller to approve and then require at `open`. */
export async function identify(path: string, options: { repair?: boolean } = {}): Promise<Approval> {
  const backend = await platformBackend(path)
  try {
    const vault = resolvedObject(backend, path)
    if (vault) return { existed: true, identity: vault.platformObjectIdentity }
    const parent = resolvedObject(backend, dirname(path))
    if (!parent) throw new StoreError("vault", `The vault's parent folder ${display(dirname(path))} does not exist`)
    return { existed: false, identity: parent.platformObjectIdentity }
  } catch (error) {
    // As in `open`: repair keeps the manual-owner refusal; other actions report the custody fault.
    throw !options.repair && error instanceof RepairRefused ? new CustodyRefused(error.path, error.problem) : error
  } finally {
    backend.close()
  }
}

/** Read-only: the same parent-folder walk enroll, renew and start apply, for inspect. Creates and holds nothing. */
export async function custody(path: string): Promise<Custody> {
  const backend = await platformBackend(path)
  try {
    let real = resolved(backend, path)
    if (real === undefined) {
      const parent = resolved(backend, dirname(path))
      if (parent === undefined) return { type: "unsafe", path, problem: "the vault folder could not be resolved" }
      real = join(parent, basename(path))
    }
    backend.checkAncestors(real)
    return { type: "safe" }
  } catch (error) {
    if (error instanceof RepairRefused || error instanceof CustodyRefused)
      return { type: "unsafe", path: error.path, problem: error.problem }
    throw error
  } finally {
    backend.close()
  }
}

/** Enrollment's held proof of a fresh account's conventional vault parents (CP-ocp-114 8.2, N3). */
export interface TailHold {
  /**
   * Holds this folder (Windows: write and delete sharing refused, so an empty one can neither become a junction nor
   * move), then proves it this account's own folder, not a link, the very child of the folder last proved, with a chain
   * passing the walk the vault's does. Throws `CustodyRefused` naming the folder.
   */
  prove(folder: string): void
  /** Releases every hold, once the vault exists inside the last folder proved. */
  release(): void
}

/**
 * Starts the held proof of a tail. `ancestors: false` only for the test-only Windows stub, as with `open`; the hold,
 * ownership and parentage checks always run. A POSIX hold is a no-op: a chain no other account can write already keeps
 * a proved folder in place, against all but the trusted movers of 14.15.
 */
export async function holdTail(start: string, options: { ancestors?: boolean } = {}): Promise<TailHold> {
  const backend = await platformBackend(start)
  const holds: Release[] = []
  let last: string | undefined
  return {
    prove(folder) {
      try {
        holds.push(backend.holdParent(folder))
        // The name itself, not only what it leads to: a link or junction standing there is refused, never made through.
        if (!backend.ownedByUser(folder)) throw new CustodyRefused(folder, "the folder is not this account's own")
        const real = resolved(backend, folder)
        if (real === undefined) throw new CustodyRefused(folder, "the folder could not be resolved")
        if (last !== undefined && dirname(real) !== last) throw new CustodyRefused(folder, "the folder changed")
        if (options.ancestors !== false) backend.checkAncestors(join(real, "child"))
        last = real
      } catch (error) {
        if (error instanceof RepairRefused) throw new CustodyRefused(error.path, error.problem)
        throw error
      }
    },
    release() {
      for (const hold of holds.splice(0).reverse()) hold()
      backend.close()
    },
  }
}
/** Read-only, for the enrollment helper: the start's own database-path check, with no vault opened. */
export async function checkDatabase(homeRoot: string, file: string): Promise<string | undefined> {
  const backend = await platformBackend(homeRoot)
  try {
    return databaseProblem(backend, homeRoot, file)
  } finally {
    backend.close()
  }
}

/**
 * CP-ocp-114 2.2 step 2's path sanity, shared by the start and the enrollment helper: the leaf positively absent, or
 * one regular file under one name, never a link or a linked object; and its parent folder inside the home's, both
 * qualified by the resolved-path round trip. Anything unreadable is refused. No DB-file identity binding. The Bun
 * driver trims the filename it is given, so a spelling that trimming would change is refused: it could name another
 * leaf than the one checked here. Returns the observed reason, or undefined when the path is usable.
 */
function databaseProblem(backend: Backend, homeRoot: string, file: string): string | undefined {
  const unsupported = "In 1a the database must be one regular file under one name inside this home"
  if (!isAbsolute(file)) return "The service database path is not absolute"
  if (file !== file.trim())
    return "The service database path begins or ends with spaces, which the database driver would trim to another name"
  try {
    const leaf = lstatSync(file)
    if (leaf.isSymbolicLink()) return `The service database path is a link. ${unsupported}; a link is not supported`
    if (!leaf.isFile()) return "The service database path names a folder or special file, not a database file"
    if (leaf.nlink !== 1) return `The service database file has other names (hard links). ${unsupported}`
  } catch (error) {
    if ((error as { code?: unknown }).code !== "ENOENT") return "The service database path could not be checked"
  }
  const away = "The service database is not inside this home's folder"
  try {
    const parent = resolvedObject(backend, dirname(file))
    const home = resolvedObject(backend, homeRoot)
    return parent !== undefined && home !== undefined && !outside(parent.canonicalPath, home.canonicalPath)
      ? undefined
      : away
  } catch {
    return away
  }
}

/** Whether this process can run a private-store adapter at all: Bun on x64 Windows or Linux. */
export const runtimeSupported = () =>
  typeof Bun !== "undefined" && process.arch === "x64" && (process.platform === "win32" || process.platform === "linux")

async function platformBackend(path: string, controls?: BackendControls): Promise<Backend> {
  if (typeof Bun === "undefined" || process.arch !== "x64" || !isAbsolute(path))
    throw new StoreError("vault", "Unsupported runtime or vault path")
  const backend =
    process.platform === "win32"
      ? (await import("./store.win32.js")).InterlinkNetworkStoreWin32.make(controls)
      : process.platform === "linux"
        ? (await import("./store.posix.js")).InterlinkNetworkStorePosix.make(controls)
        : null
  if (!backend) throw new StoreError("vault", "Unsupported private-store platform")
  return backend
}

/** The folder's real path in its handle's own spelling, or undefined when it is proved missing. */
function resolved(backend: Backend, folder: string): string | undefined {
  return resolvedObject(backend, folder)?.canonicalPath
}
/**
 * A folder's real path as the helper's `realpath` records it: on-disk spelling, links and substituted drives resolved.
 * The JavaScript `realpathSync` keeps a caller's case and drive on Windows; only `.native` agrees with the helper.
 * Unreadable is a fault of its own, never a proved rename.
 */
function realSpelling(folder: string) {
  try {
    return realpathSync.native(folder)
  } catch {
    throw new StoreError(
      "home-mismatch",
      "This home folder's real path could not be read to compare with its enrollment",
    )
  }
}
/** Not-found from the adapter's initial path open itself (Windows `open`, Linux `binding-open`), never a later query. */
const missing = (error: unknown) =>
  error instanceof BackendError &&
  ((error.operation === "open" && (error.code === 2 || error.code === 3)) ||
    (error.operation === "binding-open" && error.code === 2))
/**
 * Undefined only when the folder is proved missing; any other failure to open it is not absence. Its resolved path must
 * reopen the very same object before anything walks or opens through it.
 */
function resolvedObject(backend: Backend, folder: string): BoundObject | undefined {
  let bound: BoundObject
  try {
    bound = backend.canonical(folder)
  } catch (error) {
    if (missing(error)) return undefined
    // Linux's procfs suffix for an unlinked folder is also a legal name: report it as unproved, never as deleted.
    if (error instanceof BackendError && error.code === "not-proved-current")
      throw new RepairRefused(folder, "the folder could not be proved current")
    throw new RepairRefused(folder, "it could not be opened as a qualified directory")
  }
  let again: BoundObject | undefined
  try {
    again = backend.canonical(bound.canonicalPath)
  } catch {}
  if (!again || !same(again.platformObjectIdentity, bound.platformObjectIdentity))
    throw new RepairRefused(folder, "its resolved path names another folder or none")
  return bound
}

export class Vault {
  private readonly leases = new Map<HomeLease, HeldLease>()
  private readonly guards = new Set<Release>()
  private closed = false
  constructor(
    readonly path: string,
    private readonly backend: Backend,
    private readonly controls: BackendControls = {},
    /** The opened root's object identity, so a locator is matched by object, never by folded spelling. */
    private readonly identity?: unknown,
  ) {}

  close(): void {
    if (this.closed) return
    if (this.guards.size) throw new StoreError("vault", "A validated read still owns the registry guard")
    if ([...this.leases.values()].some((held) => held.publishing))
      throw new StoreError("vault", "Address publication still owns a home lease")
    for (const lease of this.leases.keys()) lease.release()
    this.backend.close()
    this.closed = true
  }
  /** Whether a locator names this opened vault, by object: true or false, or undefined when that is unproved. */
  locates(path: string): boolean | undefined {
    if (this.identity === undefined) return undefined
    try {
      return same(this.backend.canonical(path).platformObjectIdentity, this.identity)
    } catch (error) {
      return missing(error) ? false : undefined
    }
  }
  bind(paths: FolderPaths): HomeBinding {
    const result = {
      home: this.backend.canonical(paths.home),
      data: this.backend.canonical(paths.data),
      state: this.backend.canonical(paths.state),
    }
    if (Object.values(result).some((folder) => !outside(this.path, folder.canonicalPath)))
      throw new StoreError("vault", "The private store must stay outside every enrolled copy root")
    return result
  }
  /**
   * A start's check before its lease (CP-ocp-114 2.2 step 3): the reference names these actual folders, by object and in
   * their current spelling, and this vault. The helper records the home's real path, so a copy, a move and a rename
   * (case-only included) are the same links-off fact here on every OS, before any lease; an alias still matches.
   */
  matches(reference: Reference, paths: FolderPaths): boolean {
    let named: BoundObject
    try {
      named = this.backend.canonical(reference.homeRoot)
    } catch (error) {
      if (missing(error)) return false
      throw error
    }
    return (
      same(named, this.bind(paths).home) &&
      realSpelling(paths.home) === reference.homeRoot &&
      this.locates(reference.vault) === true
    )
  }
  /**
   * The start's binding check before its lease (CP-ocp-114 2.2 step 3, N1): attach's own predicate, so a copy anywhere,
   * one nested inside its original included, is links off here and never contends for the original's lease. One
   * existing-only guard and registry read, released before return; Busy is the guard's contention.
   */
  bindsBeforeLease(reference: Reference, paths: FolderPaths): boolean | Busy {
    this.controls.cut?.("binding-check")
    const release = this.guard(true)
    if (!release) return busy("The host registry is busy")
    try {
      const registry = this.readHeld()
      const own = grant(localProfile(registry, reference.profileID), reference.homeGrantID, reference.serviceID)
      return boundTo(registry, own, reference, this.bind(paths))
    } finally {
      release()
      this.controls.cut?.("binding-checked")
    }
  }
  /**
   * The late check at attach and address publication: the reference's home locator names this actual home by path and
   * object, and its vault locator names the opened root by object, not merely by spelling. One resolution each; a
   * failure to resolve propagates as before.
   */
  private names(reference: Reference, home: BoundObject): boolean {
    return (
      same(this.backend.canonical(reference.homeRoot), home) &&
      this.identity !== undefined &&
      same(this.backend.canonical(reference.vault).platformObjectIdentity, this.identity)
    )
  }
  private leaseName(homeRoot: string) {
    const home = this.backend.canonical(homeRoot)
    const name = createHash("sha256")
      .update("opencode-interlink-home-lease-v1\0")
      .update(home.canonicalPath)
      .digest("hex")
    return { home, base: join(this.path, "leases", name) }
  }
  /** Why the start's database path is not usable for this home, or undefined when it is (see `databaseProblem`). */
  databaseProblem(homeRoot: string, file: string): string | undefined {
    return databaseProblem(this.backend, homeRoot, file)
  }
  /**
   * The holder diagnostic a lease's owner wrote, for a refused start's message: never ownership or stop authority.
   * Any field in doubt makes the whole diagnostic unreadable.
   */
  holder(homeRoot: string): LeaseHolder | undefined {
    const text = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 1024
    try {
      const target = this.leaseName(homeRoot)
      const value: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(this.backend.read(`${target.base}.json`, 4096)),
      )
      if (typeof value !== "object" || value === null) return undefined
      const { kind, pid, birth, executable, home } = value as Record<string, unknown>
      if ((kind !== "helper" && kind !== "service") || !Number.isSafeInteger(pid) || (pid as number) <= 0)
        return undefined
      // A sidecar written for another home's lease names no holder of this one.
      if (!text(birth) || !text(executable) || home !== target.home.canonicalPath) return undefined
      return { kind, pid: pid as number, birth: birth as string, executable: executable as string }
    } catch {
      return undefined
    }
  }
  /** `describe: false` defers the holder diagnostic, so a caller can recheck its target before writing anything more. */
  lease(homeRoot: string, holder: LeaseHolder, existingOnly = false, describe = !existingOnly): HomeLease | Busy {
    if (this.closed) throw new StoreError("vault", "The private store is closed")
    const { home, base } = this.leaseName(homeRoot)
    const leasePath = `${base}.lock`
    let releaseHandle: Release | null
    try {
      releaseHandle = this.backend.lock(leasePath, !existingOnly)
    } catch (error) {
      if (existingOnly) throw new RepairRefused(leasePath, "healthy existing home lease could not be secured")
      throw error
    }
    if (!releaseHandle) return busy("The enrolled home lease is held by another start or helper")
    const held: HeldLease = {
      home: structuredClone(home),
      released: false,
      diagnostic: `${base}.json`,
    }
    const lease: HomeLease = Object.freeze({
      home: structuredClone(home),
      holder: Object.freeze({ ...holder }),
      release: () => {
        if (held.released) return
        if (held.publishing) throw new StoreError("vault", "Address publication still owns this home lease")
        releaseHandle()
        held.released = true
        this.leases.delete(lease)
      },
    })
    this.leases.set(lease, held)
    try {
      if (describe) this.writeDiagnostic(held, lease.holder)
    } catch (cause) {
      lease.release()
      throw cause
    }
    return lease
  }
  /** Write the deferred holder diagnostic for a lease this vault still holds. */
  describe(lease: HomeLease) {
    this.writeDiagnostic(this.requireLease(lease), lease.holder)
  }
  private writeDiagnostic(held: HeldLease, holder: LeaseHolder) {
    // Diagnostic metadata is not ownership authority; the lock is never renamed or deleted.
    this.backend.write(
      held.diagnostic,
      new TextEncoder().encode(InterlinkNetworkCodec.canonical({ ...holder, home: held.home.canonicalPath })),
      true,
    )
  }
  private requireLease(lease: HomeLease): HeldLease {
    const held = this.leases.get(lease)
    if (!held || held.released || !same(held.home, this.backend.canonical(held.home.canonicalPath)))
      throw new StoreError("home-mismatch", "The commissioned home lease is unavailable or its folder changed")
    return held
  }
  addressSettled(lease: HomeLease): Promise<void> {
    return this.leases.get(lease)?.publishing ?? Promise.resolve()
  }
  private guard(existingOnly = false): Release | null {
    if (this.closed) throw new StoreError("vault", "The private store is closed")
    const native = this.backend.lock(join(this.path, "registry.lock"), !existingOnly)
    if (!native) return null
    try {
      this.controls.cut?.("guard-acquired")
    } catch (cause) {
      native()
      throw cause
    }
    let released = false
    const release = () => {
      if (released) return
      native()
      released = true
      this.guards.delete(release)
    }
    try {
      this.guards.add(release)
      this.controls.cut?.("guard-tracked")
      return release
    } catch (cause) {
      release()
      throw cause
    }
  }
  private readHeld(): Registry {
    return parseRegistry(this.rawRegistry())
  }
  private rawRegistry(): Uint8Array {
    this.backend.directory(this.path, false)
    return this.backend.read(join(this.path, registryName), MAX_REGISTRY_BYTES)
  }
  private addressImage(): Uint8Array | Busy {
    this.backend.directory(this.path, false)
    const release = this.guard()
    if (!release) return busy("The host registry is busy")
    try {
      // Even an unparsed open can prevent native Windows replacement. Close it under the common guard.
      return this.backend.read(join(this.path, registryName), MAX_REGISTRY_BYTES)
    } catch (cause) {
      throw new StoreError(
        "vault",
        cause instanceof BackendError ? cause.message : "The current host registry could not be read",
        true,
      )
    } finally {
      release()
    }
  }
  /** Strict helper/setup read: only NB contention is Busy; unreadable/unverified bytes throw a vault fault. */
  read(): { registry: Registry; release: Release } | Busy {
    const release = this.guard()
    if (!release) return busy("The host registry is busy")
    try {
      return { registry: this.readHeld(), release }
    } catch (cause) {
      release()
      throw new StoreError(
        "vault",
        cause instanceof BackendError ? cause.message : "The current host registry could not be verified",
        true,
      )
    }
  }

  /** Copy one observed generation. Inspect never creates a guard or a directory. */
  helperSnapshot(lease: HomeLease | undefined, firstEnrollment = false): Registry | Busy | null {
    if (lease) this.requireHelper(lease)
    let release: Release | null
    try {
      release = this.guard(lease === undefined)
    } catch (error) {
      // Inspect creates no guard; without one the registry was not read, so nothing about it is proved absent.
      if (lease || !(error instanceof BackendError)) throw error
      throw new StoreError("vault", "The registry guard is missing or unreadable, so the registry's state is unknown")
    }
    if (!release) return busy("The host registry is busy")
    try {
      try {
        this.backend.directory(this.path, false)
      } catch {
        // Only a missing registry file under the guard, never a missing or moved folder, proves there is none.
        throw new StoreError(
          "vault",
          "The private store folder could not be reopened, so the registry's state is unknown",
        )
      }
      return parseRegistry(this.backend.read(join(this.path, registryName), MAX_REGISTRY_BYTES))
    } catch (error) {
      if (firstEnrollment && lease && error instanceof BackendError && error.code === 2) return null
      throw error
    } finally {
      release()
    }
  }

  prepareKeys(lease: HomeLease, create: boolean) {
    this.requireHelper(lease)
    this.backend.directory(join(this.path, "keys"), create)
  }

  private requireHelper(lease: HomeLease) {
    const held = this.requireLease(lease)
    if (lease.holder.kind !== "helper")
      throw new StoreError("vault", "This operation requires the stopped-home helper lease")
    return held
  }

  /** Repair only ACL metadata on the shared registry and this exact home's verified key, not a directory tree. */
  repairPermissions(lease: HomeLease, paths: FolderPaths, reference: Reference) {
    const actual = this.bind(paths)
    if (!same(actual.home, this.requireHelper(lease).home))
      throw new StoreError("home-mismatch", "The repair target is not the leased home")
    const guardPath = join(this.path, "registry.lock")
    let release: Release | null
    try {
      release = this.guard(true)
    } catch {
      throw new RepairRefused(guardPath, "healthy existing registry guard could not be secured")
    }
    if (!release) return busy("The host registry is busy")
    const tightened: string[] = []
    let keyPath: string | undefined
    const repair = (file: string) => {
      try {
        const changed = this.backend.repairFile(file)
        if (changed) tightened.push(file)
        return changed
      } catch (cause) {
        if (cause instanceof RepairRefused && cause.changed) tightened.push(file)
        throw cause
      }
    }
    let outcome: { registryTightened: boolean; keyTightened: boolean } | undefined
    let failure: { cause: unknown } | undefined
    try {
      const registryTightened = repair(join(this.path, registryName))
      const snapshot = this.readHeld()
      const { value } = exactGrant(snapshot, actual, reference.profileID, reference.homeGrantID)
      if (value.serviceID !== reference.serviceID || value.grant.bindingID !== reference.bindingID)
        throw new StoreError("identity", "The enrollment reference does not match the repair target")
      const id = InterlinkNetworkIdentity.keyID(InterlinkNetworkIdentity.readKey(value.grant.homePublicKey))
      const stored = InterlinkNetworkCodec.body(keyReference, snapshot.keys[id])
      if (
        stored.kind !== "online-pkcs8" ||
        stored.relativeFile !== `keys/${id}.pk8` ||
        !same(stored.publicKey, value.grant.homePublicKey)
      )
        throw new StoreError("identity", "The target's exact key reference could not be verified")
      keyPath = join(this.path, stored.relativeFile)
      let keyTightened: boolean
      try {
        keyTightened = repair(keyPath)
      } catch (cause) {
        // Any failure on the exact key leaves its custody, hence its secrecy, unverified.
        if (cause instanceof RepairRefused) throw new RepairRefused(cause.path, cause.problem, cause.changed, true)
        throw new RepairRefused(keyPath, "its permissions could not be read or tightened", false, true)
      }
      outcome = { registryTightened, keyTightened }
    } catch (cause) {
      failure = { cause }
    }
    let unreleased = false
    try {
      release()
    } catch (cause) {
      if (!failure && !tightened.length) throw cause
      unreleased = true
    }
    if (!failure && !unreleased) return outcome!
    if (!tightened.length) throw failure!.cause
    // Cleanup failure is reported beside the primary reason; neither erases the record of what was tightened.
    const cause = failure?.cause
    const reason = [
      failure &&
        (cause instanceof StoreError || cause instanceof RepairRefused || cause instanceof BackendError
          ? cause.message
          : "Permission repair stopped before completion."),
      unreleased && "The registry guard could not be released cleanly.",
    ]
      .filter(Boolean)
      .join(" ")
    throw new RepairIncomplete(tightened, reason, keyPath !== undefined && tightened.includes(keyPath))
  }
  publish(lease: HomeLease, expected: string | null, candidate: unknown): Publication | Busy {
    this.requireLease(lease)
    if (lease.holder.kind !== "helper")
      throw new StoreError("vault", "Membership and certificate publication requires a stopped helper")
    const release = this.guard()
    if (!release) return busy("The host registry is busy")
    try {
      let previous: Registry | null = null
      try {
        previous = this.readHeld()
      } catch (cause) {
        if (!(expected === null && cause instanceof BackendError && cause.code === 2)) throw cause
      }
      return this.commitHeld(previous, expected, candidate)
    } finally {
      release()
    }
  }

  /** Helpers still validate and publish synchronously under the existing guard. */
  private commitHeld(previous: Registry | null, expected: string | null, candidate: unknown): Publication {
    if ((previous?.generation ?? null) !== expected) return { type: "stale", generation: previous?.generation ?? null }
    const { generation, encoded } = encodePublication(this.path, previous, candidate)
    try {
      this.backend.write(join(this.path, registryName), encoded, true)
    } catch (cause) {
      if (!(cause instanceof BackendError) || cause.phase !== "uncertain") throw cause
      let visible: string | null = null
      try {
        visible = this.readHeld().generation
      } catch {
        /* Unknown is not the attempted generation by guess. */
      }
      throw new PublicationUnconfirmed(visible, generation)
    }
    return { type: "published", generation }
  }

  /** Only a running home's own signed address, never an arbitrary service-role registry publication. */
  async publishAddress(
    reference: Reference,
    paths: FolderPaths,
    lease: HomeLease,
    key: KeyObject,
    leaf: string,
    endpoint: string,
    bootID: string,
    clock: () => number,
    options: AddressOptions = {},
  ): Promise<AddressPublication | Busy> {
    const controls = this.controls.address
    const spanClock = controls?.spanClock ?? (() => performance.now())
    let warned = false
    // Only synchronous cuts, not worker/flush/backoff elapsed. The native guard is entirely inside its cut;
    // by the time this finally runs, the cut's own finally has discharged it.
    const span = <A>(phase: string, run: () => A): A => {
      const started = spanClock()
      try {
        return run()
      } finally {
        const durationMs = spanClock() - started
        if (durationMs >= 1_000 && !warned) {
          warned = true
          try {
            options.onSlow?.(phase, durationMs)
          } catch {
            // A diagnostic cannot change the outcome or discard an in-flight worker promise.
          }
        }
      }
    }
    const binding = span("check-home", () => {
      const held = this.requireLease(lease)
      if (lease.holder.kind !== "service")
        throw new StoreError("vault", "Only the leased running home publishes its address")
      if (held.publishing) return busy("The home address publication is in progress")
      const actual = this.bind(paths)
      if (!same(actual.home, held.home) || !this.names(reference, actual.home))
        throw new StoreError("home-mismatch", "The enrollment reference does not name the leased home and vault")
      const url = InterlinkNetworkCodec.localEndpoint(endpoint).url
      InterlinkNetworkCodec.body(scalar.correlation, bootID)
      return { held, actual, url, publicKey: InterlinkNetworkIdentity.key(key) }
    })
    if ("type" in binding) return binding
    const { held, actual, url, publicKey } = binding
    // Freeze the caller's metadata before the first asynchronous boundary.
    const ref = { ...reference }
    const boundPaths = { ...paths }
    const path = join(this.path, registryName)
    const signal = options.signal
    const stopped = () => signal?.aborted === true
    const deadline = performance.now() + (controls?.budgetMs ?? 10_000)
    let guardWait = options.guardWaitMs ?? 0
    const take = async <A>(phase: string, attempt: () => A | Busy): Promise<A | Busy> => {
      if (stopped()) throw new BackendError("address-publication", "stopped")
      const tryOnce = () => span(phase, attempt)
      if (guardWait <= 0) return tryOnce()
      const start = performance.now()
      try {
        return await Effect.runPromise(InterlinkNetworkSetup.acquire(tryOnce, { budgetMs: guardWait, stopped }))
      } finally {
        guardWait = Math.max(0, guardWait - (performance.now() - start))
      }
    }
    const drained = Promise.withResolvers<void>()
    const timedOut = Promise.withResolvers<never>()
    held.publishing = drained.promise
    const operation = (async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        // These bytes are preparation input, not a current K authority read. The worker starts after release.
        const bytes = await take("registry-read", () => this.addressImage())
        if ("type" in bytes) return bytes
        const request: AddressRequest = {
          vault: this.path,
          ref,
          actual,
          publicKey,
          leaf,
          url,
          bootID,
          now: clock(),
          nonce: randomBytes(16).toString("base64url"),
        }
        const stage = span("create-stage", () => this.backend.stageAddress(path))
        try {
          const prepared = await span("start-worker", () =>
            prepareInWorker(
              request,
              bytes,
              stage.handle,
              deadline,
              signal,
              (version, label) =>
                span("sign-address", () =>
                  InterlinkNetworkIdentity.signRecord(addressBody(request, version, label), key),
                ),
              controls,
              timedOut.reject,
            ),
          )
          span("seal-stage", () => {
            stage.seal(prepared.size)
            controls?.staged?.()
          })
          let uncertainImage: Uint8Array | null = null
          const committed = await take("registry-replace", () => {
            // A retry after Busy checks paths again. The guarded section contains no preparation or await.
            this.requireLease(lease)
            if (!same(actual, this.bind(boundPaths)))
              throw new StoreError("home-mismatch", "The home folders changed during address publication")
            this.backend.directory(this.path, false)
            const release = this.guard()
            if (!release) return busy("The host registry is busy")
            try {
              if (stopped() || this.leases.get(lease) !== held || held.released)
                throw new StoreError("home-mismatch", "The home lease no longer authorizes publication")
              const now = clock()
              if (!(prepared.notBefore <= now && now <= prepared.notAfter))
                throw new StoreError("identity", "The local certificate expired during address publication")
              if (registryDigest(this.backend.read(path, MAX_REGISTRY_BYTES)) !== prepared.preimage) return "changed"
              stage.replace()
              return "replaced"
            } catch (cause) {
              if (!(cause instanceof BackendError) || cause.phase !== "uncertain") throw cause
              // No sibling can substitute its generation before this uncertain native replace is observed.
              try {
                uncertainImage = this.backend.read(path, MAX_REGISTRY_BYTES)
              } catch {
                /* The same-guard read failed; the generation is unknown. */
              }
              return "uncertain"
            } finally {
              release()
            }
          })
          if (typeof committed !== "string") return committed
          if (committed === "changed") continue
          if (committed === "replaced") controls?.replaced?.()
          // Keep the lease and stage directory pinned through off-guard durability; publish to K only afterwards.
          const durable =
            committed === "replaced" &&
            (await stage.flushDirectory().then(
              () => true,
              () => false,
            ))
          if (!durable) {
            let visible: string | null = null
            try {
              const observed =
                committed === "uncertain" ? uncertainImage : span("observe-registry", () => this.addressImage())
              if (observed !== null && !("type" in observed)) {
                visible =
                  span("observe-digest", () => registryDigest(observed)) === prepared.image
                    ? prepared.publication.generation
                    : await inspectInWorker(observed, performance.now() + 2_000, signal)
              }
            } catch {
              /* Unobserved or unverifiable is unknown, not the attempted generation. */
            }
            throw new PublicationUnconfirmed(visible, prepared.publication.generation)
          }
          return prepared.publication
        } finally {
          span("dispose-stage", () => stage.dispose())
        }
      }
      return busy("The host registry changed during address preparation")
    })().finally(() => {
      delete held.publishing
      drained.resolve()
    })
    // The preparation deadline closes the caller's path, not ownership. The operation still joins before freeing its slot.
    return Promise.race([operation, timedOut.promise])
  }
  writeKey(
    lease: HomeLease,
    paths: FolderPaths,
    key: KeyObject,
  ):
    | {
        keyID: string
        reference: { relativeFile: string; publicKey: InterlinkNetworkIdentity.PublicKey; kind: "online-pkcs8" }
      }
    | Busy {
    this.requireLease(lease)
    const binding = this.bind(paths)
    if (!same(binding.home, this.leases.get(lease)?.home))
      throw new StoreError("home-mismatch", "The key target is not the leased home")
    if (lease.holder.kind !== "helper" || key.type !== "private" || key.asymmetricKeyType !== "ed25519")
      throw new StoreError("identity", "Only a stopped helper writes a new Ed25519 private key")
    const release = this.guard()
    if (!release) return busy("The host registry is busy")
    try {
      const keyID = InterlinkNetworkIdentity.keyID(key)
      const relativeFile = `keys/${keyID}.pk8`
      const encoded = key.export({ format: "der", type: "pkcs8" })
      try {
        this.backend.write(join(this.path, relativeFile), encoded, false)
      } finally {
        encoded.fill(0)
      }
      return { keyID, reference: { relativeFile, publicKey: InterlinkNetworkIdentity.key(key), kind: "online-pkcs8" } }
    } finally {
      release()
    }
  }

  private keyHeld(registry: Registry, id: string, expected: unknown): KeyObject {
    const publicKey = InterlinkNetworkIdentity.key(InterlinkNetworkIdentity.readKey(expected))
    const stored = InterlinkNetworkCodec.body(keyReference, registry.keys[id])
    if (
      stored.kind !== "online-pkcs8" ||
      stored.relativeFile !== `keys/${id}.pk8` ||
      !same(stored.publicKey, publicKey)
    )
      throw new StoreError("identity", "The private key reference does not bind its expected public key")
    this.backend.directory(join(this.path, "keys"), false)
    let bytes: Uint8Array
    try {
      bytes = this.backend.read(join(this.path, stored.relativeFile), 4096)
    } catch (error) {
      // Code 2 from this file's own open, its folder just opened: Windows ERROR_FILE_NOT_FOUND (the last component) or
      // Linux ENOENT (relative to that held folder). Only that proves the key itself gone; every other failure is not.
      if (error instanceof BackendError && error.operation === "open" && error.code === 2)
        throw new KeyMissing(stored.relativeFile)
      throw error
    }
    try {
      const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      const key = createPrivateKey({ key: input, format: "der", type: "pkcs8" })
      const canonical = key.export({ format: "der", type: "pkcs8" })
      try {
        if (
          key.asymmetricKeyType !== "ed25519" ||
          !input.equals(canonical) ||
          !same(InterlinkNetworkIdentity.key(key), publicKey)
        )
          throw new StoreError("identity", "The private key does not match its expected public key")
      } finally {
        canonical.fill(0)
      }
      return key
    } finally {
      bytes.fill(0)
    }
  }

  /** Stopped-helper signer load only; no issuance, sealed root or unguarded key reader. */
  enrollKey(lease: HomeLease, paths: FolderPaths): KeyObject | Busy {
    this.requireLease(lease)
    if (lease.holder.kind !== "helper")
      throw new StoreError("vault", "Only a stopped helper loads the local enroll signer")
    if (!same(this.bind(paths).home, this.leases.get(lease)?.home))
      throw new StoreError("home-mismatch", "The signer target is not the leased home")
    const taken = this.read()
    if ("type" in taken) return taken
    try {
      const profile = localProfile(taken.registry, taken.registry.activeProfileID)
      if (taken.registry.formatMinor !== 0 || profile.state !== "active" || profile.requiredFeatures.length)
        throw new StoreError("vault", "Unsupported or retired profiles cannot load an online signer")
      return this.keyHeld(taken.registry, profile.enroll.keyID, profile.enroll.publicKey)
    } finally {
      taken.release()
    }
  }

  /** Reuse the binding and protected-key checks for manual renewal; expiry is not a grant end. */
  renewalKey(lease: HomeLease, paths: FolderPaths, snapshot: Registry, reference: Reference, at: number) {
    const binding = this.bind(paths)
    if (!same(binding.home, this.requireHelper(lease).home))
      throw new StoreError("home-mismatch", "The renewal target is not the leased home")
    const { profile, value, end } = exactGrant(snapshot, binding, reference.profileID, reference.homeGrantID, at)
    requireActive(snapshot, profile, value)
    if (end || value.serviceID !== reference.serviceID || value.grant.bindingID !== reference.bindingID)
      throw new StoreError("identity", "The exact grant cannot be renewed")
    if (unissuedOwnAddress(profile, value))
      throw new StoreError("identity", "A signed own address lacks a retained issuance ID")
    return this.snapshotKey(snapshot, value, "renewal")
  }

  /** An enrollment's reuse of an existing grant claims a working identity: its home key loads as the start loads it. */
  reusedKey(lease: HomeLease, paths: FolderPaths, snapshot: Registry, value: Grant): KeyObject | Busy {
    if (!same(this.bind(paths).home, this.requireHelper(lease).home))
      throw new StoreError("home-mismatch", "The reuse target is not the leased home")
    return this.snapshotKey(snapshot, value, "enrollment")
  }

  private snapshotKey(snapshot: Registry, value: Grant, during: string): KeyObject | Busy {
    const release = this.guard()
    if (!release) return busy("The host registry is busy")
    try {
      const current = this.readHeld()
      if (current.generation !== snapshot.generation) return busy(`The host registry changed during ${during}`)
      const id = InterlinkNetworkIdentity.keyID(InterlinkNetworkIdentity.readKey(value.grant.homePublicKey))
      return this.keyHeld(current, id, value.grant.homePublicKey)
    } finally {
      release()
    }
  }

  /** Fixed boot fact and credentials. Every folder comparison precedes opening the private key. */
  attach(reference: Reference, paths: FolderPaths, lease: HomeLease, clock: () => number): Provider | Busy {
    if (
      reference.format !== 1 ||
      !InterlinkNetworkFormat.isHostID(reference.profileID) ||
      !InterlinkNetworkFormat.isServiceID(reference.serviceID)
    )
      throw new StoreError("attach", "Invalid local enrollment reference")
    this.requireLease(lease)
    const actual = this.bind(paths)
    if (!same(actual.home, this.leases.get(lease)?.home) || !this.names(reference, actual.home))
      throw new StoreError("home-mismatch", "The enrollment reference does not name this commissioned home and vault")
    const taken = this.read()
    if ("type" in taken) return taken
    try {
      const profile = localProfile(taken.registry, reference.profileID)
      const ownGrant = grant(profile, reference.homeGrantID, reference.serviceID)
      if (!boundTo(taken.registry, ownGrant, reference, actual))
        throw new StoreError("home-mismatch", "The actual home, data or state folder does not match its binding")
      const own = ownIdentity(profile, ownGrant)
      const end = ended(profile, ownGrant, own.admission, clock())
      if (end?.type === "held") throw new StoreError("identity", "The own admission has unverified terminal authority")
      if (end?.type === "ended") {
        return new Provider(
          this,
          reference,
          paths,
          lease,
          clock,
          {
            type: "retired",
            own,
            endRecordID: end.evidence.endRecordIDs[0],
            revokedAt: Date.parse(end.evidence.observedAt),
          },
          null,
          null,
          null,
          this.controls,
        )
      }
      requireActive(taken.registry, profile, ownGrant)
      const credential = (() => {
        try {
          const checked = verifyCertificate(profile, ownGrant, clock())
          const id = InterlinkNetworkIdentity.keyID(InterlinkNetworkIdentity.readKey(ownGrant.grant.homePublicKey))
          const key = this.keyHeld(taken.registry, id, ownGrant.grant.homePublicKey)
          return { material: { key, chain: checked.chain }, failure: null, verify: checked.verify }
        } catch (cause) {
          // Positive grant/binding proof survives a credential fault; N-07 must not map it to unavailable. Only the
          // store's own wording is kept: a maintained crypto stack's error can quote the input it rejected.
          return {
            material: null,
            failure: {
              cause: "identity",
              observation: cause instanceof StoreError ? cause.message : "The local TLS credential could not be loaded",
              since: clock(),
            } satisfies PeerSetupFailure,
            verify: null,
          }
        }
      })()
      // C20: all authority/credential IO is complete. Descriptive verification uses these immutable bytes after release.
      taken.release()
      const initialLabels = seedLabels(profile, taken.registry.generation, clock())
      return new Provider(
        this,
        reference,
        paths,
        lease,
        clock,
        { type: "active", own },
        credential.material,
        credential.failure,
        credential.verify,
        this.controls,
        initialLabels,
      )
    } finally {
      taken.release()
    }
  }

  /** N's one current read; the caller, not this function, owns the successful snapshot's release boundary. */
  sample(
    reference: Reference,
    paths: FolderPaths,
    lease: HomeLease,
    service: ServiceID,
    context: ContextID,
    now: number,
  ): Sample | Busy {
    this.requireLease(lease)
    const taken = this.read()
    if ("type" in taken) return taken
    try {
      const profile = localProfile(taken.registry, reference.profileID)
      if (context !== `host:${profile.hostID}`)
        throw new StoreError("identity", "This provider has no authority in that context")
      const own = grant(profile, reference.homeGrantID, reference.serviceID)
      if (
        own.grant.bindingID !== reference.bindingID ||
        !same(this.bind(paths), InterlinkNetworkCodec.body(bindingShape, taken.registry.bindings[reference.bindingID]))
      )
        throw new StoreError("home-mismatch", "The actual home folders no longer match their binding")
      const ownID = InterlinkNetworkIdentity.admissionID(context, reference.serviceID, own.grant.grantID, null)
      const ownEnd = ended(profile, own, ownID, now)
      const peerID = profile.selected[service]
      const peer = peerID === undefined ? null : grant(profile, peerID, service)
      const admission =
        peer === null ? null : InterlinkNetworkIdentity.admissionID(context, service, peer.grant.grantID, null)
      const peerEnd = peer === null || admission === null ? null : ended(profile, peer, admission, now)
      const terminal = ownEnd?.type === "ended" ? ownEnd : peerEnd?.type === "ended" ? peerEnd : (ownEnd ?? peerEnd)
      const contact = emptyContact()
      let value: Validity
      let labels: LabelSnapshot | null = null
      if (terminal) value = terminal
      else {
        if (peer === null || admission === null)
          throw new StoreError("identity", "No verified selected home grant is known")
        requireActive(taken.registry, profile, own)
        // Membership authority is not TLS lifetime. Certificate checks belong to credential/connection loading;
        // expiry must not turn an active grant into an end or stop already-committed local K work.
        const address = registeredAddress(profile, peer)
        Object.assign(contact, address.contact)
        value = address.conflict
          ? {
              type: "held",
              evidence: {
                contextID: context,
                affectedAdmissionIDs: [admission],
                recordIDs: address.conflict,
                viewRevision: taken.registry.generation,
                observedAt: InterlinkNetworkCodec.stamp(now),
                reason: "key-conflict",
              },
            }
          : { type: "valid", admission, ownAdmission: ownID }
        labels = labelFacts(profile, peer, taken.registry.generation, address.label, address.contact.addressVersion)
      }
      if (value.type === "held") value.evidence.viewRevision = taken.registry.generation
      // Controlled nominal witness: no untrusted object is cast into an authority capability.
      const view = Object.freeze({ __registryView: Symbol("registry-view") }) as OpaqueLocalRegistryView
      this.controls.cut?.("snapshot-ready")
      return {
        snapshot: {
          value,
          viewRevision: taken.registry.generation,
          registeredContact: contact,
          view,
          release: taken.release,
        },
        labels,
        hostID: profile.hostID,
        serviceID: service,
        contextID: context,
      }
    } catch (cause) {
      taken.release()
      throw cause
    }
  }
}

type Grant = ReturnType<typeof InterlinkNetworkIdentity.verifyLocalGrant>
type Sample = {
  snapshot: ValidatedSnapshot
  labels: LabelSnapshot | null
  hostID: HostID
  serviceID: ServiceID
  contextID: ContextID
}
const emptyContact = (): RegisteredContact => ({ endpoints: [], bootID: null, addressVersion: null })
const unknownLabels = (): LabelSnapshot => ({
  device: { value: null, source: "unknown", revision: null },
  server: { value: null, source: "unknown", revision: null },
  contextAlias: "unknown context",
  ownContext: false,
})

type LabelEntry = {
  hostID: HostID
  serviceID: ServiceID
  contextID: ContextID
  value: LabelSnapshot
  matchable: boolean
}

export class Provider {
  private readonly labels = new Map<string, LabelEntry>()
  constructor(
    private readonly vault: Vault,
    private readonly reference: Reference,
    private readonly paths: FolderPaths,
    private readonly lease: HomeLease,
    private readonly clock: () => number,
    readonly fact: Extract<EnrollmentFact, { type: "active" | "retired" }>,
    private readonly material: { key: KeyObject; chain: readonly Uint8Array[] } | null,
    private readonly credentialFailure: PeerSetupFailure | null = null,
    private readonly checkCertificate: ((now: number) => void) | null = null,
    private readonly controls: BackendControls = {},
    initialLabels: readonly LabelEntry[] = [],
  ) {
    for (const entry of initialLabels)
      this.labels.set(`${entry.contextID}\0${entry.hostID}\0${entry.serviceID}`, {
        ...entry,
        value: structuredClone(entry.value),
      })
  }

  /** Credential readiness is separate from the fixed enrollment fact; this does not open a listener. */
  readonly credentials = ():
    | { type: "ready"; key: KeyObject; chain: readonly Uint8Array[] }
    | Extract<DispatchOpenResult, { type: "off" }> => {
    if (!this.material)
      return {
        type: "off",
        failure: this.credentialFailure ?? {
          cause: "not-active",
          observation: "This home is retired",
          since: this.clock(),
        },
      }
    try {
      this.checkCertificate?.(this.clock())
    } catch {
      return {
        type: "off",
        failure: {
          cause: "identity",
          observation: "The local TLS certificate is outside its verified profile or validity window",
          since: this.clock(),
        },
      }
    }
    return { type: "ready", key: this.material.key, chain: this.material.chain.map((value) => new Uint8Array(value)) }
  }

  readonly publishAddress = async (
    endpoint: string,
    bootID: string,
    options?: AddressOptions,
  ): Promise<AddressPublication | Busy> => {
    if (this.material === null) throw new StoreError("identity", "The local TLS credential is not available")
    return this.vault.publishAddress(
      this.reference,
      this.paths,
      this.lease,
      this.material.key,
      Buffer.from(this.material.chain[0]).toString("base64url"),
      endpoint,
      bootID,
      this.clock,
      options,
    )
  }
  readonly addressSettled = (): Promise<void> => this.vault.addressSettled(this.lease)

  readonly validity = (service: ServiceID, context: ContextID): Effect.Effect<ValidatedSnapshot | Busy> =>
    Effect.suspend(() => {
      let acquired: Release | undefined
      return Effect.sync(() => {
        try {
          const read = this.vault.sample(this.reference, this.paths, this.lease, service, context, this.clock())
          if ("type" in read) return read
          acquired = read.snapshot.release
          const key = `${context}\0${read.hostID}\0${service}`
          if (read.labels)
            this.labels.set(key, {
              hostID: read.hostID,
              serviceID: service,
              contextID: context,
              value: structuredClone(read.labels),
              matchable: read.snapshot.value.type === "valid",
            })
          else {
            const previous = this.labels.get(key)
            if (previous) previous.matchable = false
          }
          this.controls.cut?.("validity-return")
          return read.snapshot
        } catch (cause) {
          acquired?.()
          return {
            ...busy("The current local admission could not be verified"),
            failure:
              // A strict read wraps backend/parser errors for helper use; it is not a safe sample observation.
              cause instanceof StoreError && !cause.wrapped
                ? { cause: cause.cause, observation: cause.message }
                : { cause: "vault", observation: "The current local admission could not be verified" },
          } satisfies Busy
        }
      }).pipe(Effect.onExit((exit) => (Exit.isFailure(exit) ? Effect.sync(() => acquired?.()) : Effect.void)))
    })

  /** Descriptive view only: no disk sample, guard acquisition, async wait or authority cache. */
  readonly labelSnapshot = (host: HostID, service: ServiceID, context: ContextID): LabelSnapshot => {
    const held = this.labels.get(`${context}\0${host}\0${service}`)
    if (!held) return unknownLabels()
    const value = structuredClone(held.value)
    const peers = [...this.labels.values()].filter((entry) => entry.contextID === context)
    const hostIDs = [
      ...new Set(
        peers
          .filter(
            (entry) =>
              entry.hostID !== host &&
              entry.value.device.value !== null &&
              entry.value.device.value === value.device.value,
          )
          .map((entry) => entry.hostID),
      ),
    ]
    const serviceIDs = peers
      .filter(
        (entry) =>
          entry.serviceID !== service &&
          entry.value.server.value !== null &&
          entry.value.server.value === value.server.value,
      )
      .map((entry) => entry.serviceID)
    if (hostIDs.length || serviceIDs.length) value.collisions = { hostIDs, serviceIDs }
    return value
  }

  /** Descriptive lookup of the same verified view, not a fresh authority check or a service/context selection. */
  readonly resolve = (label: string, context?: ContextID): ServiceMatches => {
    const key = InterlinkNetworkFormat.serviceLabelKey(label)
    // A home label alone (no device part) names a home on this computer only: an entry of this host's own context.
    const home = key === null ? InterlinkNetworkFormat.homeLabelKey(label) : null
    if (key === null && home === null) return Object.freeze([])
    const matches = [...this.labels.values()].flatMap((entry) => {
      if (!entry.matchable || (context !== undefined && entry.contextID !== context)) return []
      const verified = verifiedLabelKey(entry.value)
      if (key !== null) return verified === key ? [entry.serviceID] : []
      if (!entry.value.ownContext || !entry.contextID.startsWith("host:") || verified === null) return []
      return verified.slice(verified.indexOf(":") + 1) === home ? [entry.serviceID] : []
    })
    return Object.freeze([...new Set(matches)].sort())
  }
}

function verifiedLabelKey(value: LabelSnapshot): string | null {
  if (
    value.device.value === null ||
    value.server.value === null ||
    value.device.source === "unknown" ||
    value.server.source === "unknown" ||
    value.device.revision === null ||
    value.server.revision === null
  )
    return null
  return InterlinkNetworkFormat.serviceLabelKey(
    `${InterlinkNetworkFormat.atom(value.device.value)}:${InterlinkNetworkFormat.atom(value.server.value)}`,
  )
}

/** Descriptive boot seed from the already-held attachment snapshot, never a second read or authority cache. */
function seedLabels(profile: LoadedProfile, revision: string, now: number): LabelEntry[] {
  if (profile.state !== "active" || profile.requiredFeatures.length) return []
  const context: ContextID = `host:${profile.hostID}`
  return Object.entries(profile.selected).flatMap(([service, id]) => {
    try {
      const peer = grant(profile, id, service)
      const admission = InterlinkNetworkIdentity.admissionID(context, service, peer.grant.grantID, null)
      if (ended(profile, peer, admission, now)) return []
      const address = registeredAddress(profile, peer)
      if (address.conflict) return []
      const value = labelFacts(profile, peer, revision, address.label, address.contact.addressVersion)
      if (verifiedLabelKey(value) === null) return []
      return [{ hostID: profile.hostID, serviceID: service, contextID: context, value, matchable: true }]
    } catch {
      return []
    }
  })
}

function grant(profile: LoadedProfile, id: string, service: ServiceID): Grant {
  const pinned = InterlinkNetworkIdentity.readKey(profile.enroll.publicKey)
  for (const recordID of profile.homeGrants) {
    const raw = profile.records[recordID]
    if (!isObject(raw) || !isObject(raw.body) || !isObject(raw.body.data) || raw.body.data.grantID !== id) continue
    const value = InterlinkNetworkIdentity.verifyLocalGrant(raw, pinned)
    if (value.proof.id !== recordID || value.serviceID !== service || value.hostID !== profile.hostID)
      throw new StoreError("identity", "The selected grant does not bind its local principal")
    return value
  }
  throw new StoreError("identity", "The selected home grant is unavailable")
}

export function exactGrant(registry: Registry, binding: HomeBinding, profileID: HostID, id: string, at = Date.now()) {
  const profile = localProfile(registry, profileID)
  for (const recordID of profile.homeGrants) {
    const raw = profile.records[recordID]
    if (!isObject(raw) || !isObject(raw.body) || !isObject(raw.body.data) || raw.body.data.grantID !== id) continue
    const service = InterlinkNetworkCodec.body(scalar.service, raw.body.data.serviceID)
    const value = grant(profile, id, service)
    if (!same(binding, InterlinkNetworkCodec.body(bindingShape, registry.bindings[value.grant.bindingID])))
      throw new StoreError("home-mismatch", "The original grant does not bind these actual folders")
    const own = ownIdentity(profile, value)
    return { profile, value, own, end: ended(profile, value, own.admission, at) }
  }
  throw new StoreError("identity", "The original home grant is unavailable")
}

export function helperProfile(registry: Registry) {
  const profile = localProfile(registry, registry.activeProfileID)
  if (registry.formatMinor !== 0 || profile.state !== "active" || profile.requiredFeatures.length)
    throw new StoreError("identity", "This profile cannot accept stopped-home mutations")
  return profile
}

/** Enrollment recovery may reuse one already published grant for the exact bound objects, never a copy's pointer. */
export function existingGrant(registry: Registry, binding: HomeBinding, at: number) {
  const profile = helperProfile(registry)
  const bindings = new Set(
    Object.entries(registry.bindings)
      .filter(([, item]) => same(item, binding))
      .map(([id]) => id),
  )
  const matches = Object.entries(profile.selected).flatMap(([service, id]) => {
    const value = grant(profile, id, InterlinkNetworkCodec.body(scalar.service, service))
    if (!bindings.has(value.grant.bindingID)) return []
    const own = ownIdentity(profile, value)
    const end = ended(profile, value, own.admission, at)
    if (end?.type === "held") throw new StoreError("identity", "The prior home grant has unverified terminal authority")
    return end ? [] : [value]
  })
  if (matches.length > 1) throw new StoreError("identity", "The actual folders match conflicting current home grants")
  return matches[0]
}

export function unissuedOwnAddress(profile: LoadedProfile, own: Grant) {
  const history: AddressHistory = {
    issued: new Set(profile.issuedHashes),
    versions: new Map(),
    floor: 0n,
    unissued: false,
  }
  registeredAddress(profile, own, history)
  return history.unissued
}
function ownIdentity(profile: LoadedProfile, value: Grant): OwnHomeIdentity {
  const context: ContextID = `host:${profile.hostID}`
  return {
    hostID: profile.hostID,
    serviceID: value.serviceID,
    homeGrantID: value.grant.grantID,
    context,
    admission: InterlinkNetworkIdentity.admissionID(context, value.serviceID, value.grant.grantID, null),
    profile: "local-1a-v1",
  }
}
function requireActive(registry: Registry, profile: LoadedProfile, own: Grant): void {
  if (
    registry.formatMinor !== 0 ||
    registry.activeProfileID !== profile.hostID ||
    profile.state !== "active" ||
    profile.requiredFeatures.length ||
    profile.selected[own.serviceID] !== own.grant.grantID
  )
    throw new StoreError("identity", "Unsupported or retired profiles cannot authorize current peer work")
}
function verifyCertificate(profile: LoadedProfile, value: Grant, now: number) {
  const attachments = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String))(profile.certificates)
  const leaf = attachments[value.grant.grantID]
  if (leaf === undefined) throw new StoreError("identity", "The selected home grant has no certificate attachment")
  if (typeof profile.enroll.certificate !== "string")
    throw new StoreError("identity", "The enroll certificate attachment is unavailable")
  const chain = [certificate(leaf), certificate(profile.enroll.certificate)]
  const input = {
    profile: "local-1a-v1",
    chain,
    grant: value.proof,
    pinnedAnchor: InterlinkNetworkIdentity.key(InterlinkNetworkIdentity.readKey(profile.enroll.publicKey)),
    expectedServiceID: value.serviceID,
  } satisfies Omit<InterlinkNetworkIdentity.LocalProfileInput, "now">
  const verify = (time: number) => {
    InterlinkNetworkIdentity.verifyLocalProfile({ ...input, now: time })
  }
  try {
    verify(now)
  } catch {
    throw new StoreError("identity", "The certificate does not match its grant or current local profile")
  }
  return { chain, verify }
}
const homeEndData = Schema.Struct({ homeGrantID: Schema.String, authorityRecordID: scalar.record, reason: scalar.text })
const profileEndData = Schema.Struct({
  profileID: scalar.host,
  homeGrantIDs: Schema.Array(Schema.String),
  authorityRecordIDs: Schema.Array(scalar.record),
  admissionIDs: Schema.Array(scalar.admission),
  transitionVersion: scalar.revision,
  newProfileID: Schema.optionalKey(scalar.host),
})

function ended(
  profile: LoadedProfile,
  target: Grant,
  admission: string,
  now: number,
): Extract<Validity, { type: "held" }> | Ended | null {
  const pinned = InterlinkNetworkIdentity.readKey(profile.enroll.publicKey)
  let held: Extract<Validity, { type: "held" }> | null = null
  for (const id of profile.endRecordIDs) {
    const raw = profile.records[id]
    if (!isObject(raw) || !isObject(raw.body) || !isObject(raw.body.data))
      throw new StoreError("identity", "Malformed terminal record")
    if (
      raw.body.type === "home-revoke" &&
      typeof raw.body.data.homeGrantID === "string" &&
      raw.body.data.homeGrantID !== target.grant.grantID
    )
      continue
    if (
      raw.body.type === "profile-end" &&
      Array.isArray(raw.body.data.homeGrantIDs) &&
      !raw.body.data.homeGrantIDs.includes(target.grant.grantID)
    )
      continue
    const record = InterlinkNetworkIdentity.verifyRecord(raw, pinned)
    const body = record.body
    if (
      id !== record.id ||
      body.scope !== `host:${profile.hostID}` ||
      body.issuerRole !== "enroll" ||
      body.issuerServiceID !== undefined ||
      body.issuerHostID !== profile.hostID ||
      body.subject.hostID !== profile.hostID
    )
      throw new StoreError("identity", "The terminal record has no eligible local issuer")
    let applies = false
    let affected = [admission]
    if (body.type === "home-revoke") {
      const data = Schema.decodeUnknownSync(homeEndData)(body.data)
      applies =
        body.subject.serviceID === target.serviceID &&
        data.homeGrantID === target.grant.grantID &&
        data.authorityRecordID === target.proof.id
    }
    if (body.type === "profile-end") {
      const data = Schema.decodeUnknownSync(profileEndData)(body.data)
      if (
        !data.homeGrantIDs.length ||
        new Set(data.homeGrantIDs).size !== data.homeGrantIDs.length ||
        data.authorityRecordIDs.length !== data.homeGrantIDs.length ||
        data.admissionIDs.length !== data.homeGrantIDs.length ||
        new Set(data.authorityRecordIDs).size !== data.homeGrantIDs.length ||
        new Set(data.admissionIDs).size !== data.homeGrantIDs.length
      )
        throw new StoreError("identity", "The terminal profile proof names no exact admissions")
      const grants = new Set<string>()
      const admissions = new Set<string>()
      const eligible: string[] = []
      for (const recordID of data.authorityRecordIDs) {
        if (!profile.homeGrants.includes(recordID))
          throw new StoreError("identity", "The profile end cites an unknown home authority")
        const home = InterlinkNetworkIdentity.verifyLocalGrant(profile.records[recordID], pinned)
        const localAdmission = InterlinkNetworkIdentity.admissionID(
          body.scope,
          home.serviceID,
          home.grant.grantID,
          null,
        )
        if (
          home.proof.id !== recordID ||
          !data.homeGrantIDs.includes(home.grant.grantID) ||
          !data.admissionIDs.includes(localAdmission)
        )
          throw new StoreError("identity", "The profile end does not bind its declared grants and admissions")
        grants.add(home.grant.grantID)
        admissions.add(localAdmission)
        if (!home.grant.notNarrowableBy.includes(body.issuerKeyID)) eligible.push(localAdmission)
      }
      if (grants.size !== data.homeGrantIDs.length || admissions.size !== data.admissionIDs.length)
        throw new StoreError("identity", "The profile end repeats a home authority")
      affected = eligible
      applies =
        body.subject.serviceID === undefined && data.profileID === profile.hostID && affected.includes(admission)
    }
    if (!applies || target.grant.notNarrowableBy.includes(body.issuerKeyID)) continue
    if (body.crit.length) {
      held = {
        type: "held",
        evidence: {
          contextID: body.scope,
          affectedAdmissionIDs: [affected[0], ...affected.slice(1)],
          recordIDs: [id],
          viewRevision: "0",
          observedAt: InterlinkNetworkCodec.stamp(now),
          reason: "unknown-critical-end",
        },
      }
      continue
    }
    return {
      type: "ended",
      stable: true,
      evidence: {
        contextID: body.scope,
        affectedAdmissionIDs: [affected[0], ...affected.slice(1)],
        endRecordIDs: [id],
        decidedBy: { hostID: profile.hostID, keyRole: "enroll", operation: body.type },
        peerDecided: false,
        observedAt: body.createdAt,
      },
    }
  }
  return held
}

const addressData = Schema.Struct({
  hostID: scalar.host,
  serviceID: scalar.service,
  homeGrantID: Schema.String,
  addressVersion: scalar.revision,
  bootID: scalar.correlation,
  homeLabel: scalar.label,
  hostProfileID: scalar.host,
  endpoints: Schema.Array(
    Schema.Struct({ kind: Schema.Literal("direct-tls"), url: scalar.text, scope: Schema.Literal("host") }),
  ),
  issuedAt: scalar.timestamp,
  refreshAfter: scalar.timestamp,
  protocolMajors: Schema.Array(Schema.Int),
  capabilities: Schema.Array(scalar.label),
  certificate: Schema.String,
})
type AddressHistory = {
  issued: ReadonlySet<string>
  versions: Map<string, string | null>
  floor: bigint
  unissued: boolean
}
function registeredAddress(
  profile: LoadedProfile,
  value: Grant,
  history?: AddressHistory,
): { contact: RegisteredContact; label: string | null; conflict: [string, ...string[]] | null } {
  const id = profile.addresses[value.serviceID]
  const key = InterlinkNetworkIdentity.readKey(value.grant.homePublicKey)
  const decode = (recordID: string, raw: unknown) => {
    const record = InterlinkNetworkIdentity.verifyRecord(raw, key)
    const body = record.body
    if (
      body.type !== "address" ||
      body.issuerRole !== "home" ||
      body.issuerHostID !== profile.hostID ||
      body.issuerServiceID !== value.serviceID ||
      body.subject.hostID !== profile.hostID ||
      body.subject.serviceID !== value.serviceID ||
      body.scope !== `host:${profile.hostID}` ||
      body.data.homeGrantID !== value.grant.grantID
    )
      throw new StoreError("identity", "The registered address does not bind its home grant")
    // A signed own body is custody/equivocation evidence even if it cannot become a contact.
    let already = false
    if (history) {
      if (!history.issued.has(record.id)) history.unissued = true
      const version = InterlinkNetworkCodec.body(scalar.revision, body.data.addressVersion)
      const signedVersion = BigInt(version)
      if (signedVersion > history.floor) history.floor = signedVersion
      already = history.versions.has(version)
      history.versions.set(version, null)
    }
    const data = InterlinkNetworkCodec.body(addressData, body.data)
    if (
      record.id !== recordID ||
      body.crit.length ||
      data.hostID !== profile.hostID ||
      data.serviceID !== value.serviceID ||
      data.hostProfileID !== profile.hostID
    )
      throw new StoreError("identity", "The registered address does not bind its home grant")
    const endpoints = data.endpoints.map((endpoint) => InterlinkNetworkCodec.localEndpoint(endpoint.url).url)
    if (history && !already) history.versions.set(data.addressVersion, recordID)
    return { data, endpoints }
  }
  let chosen: ReturnType<typeof decode> | null = null
  let conflicts: string[] = []
  if (id !== undefined) {
    try {
      chosen = decode(id, profile.records[id])
      conflicts = [id]
    } catch {
      /* Contact metadata cannot invalidate grant/end authority. */
    }
  }
  for (const [otherID, raw] of Object.entries(profile.records)) {
    if (
      (otherID === id && chosen !== null) ||
      !isObject(raw) ||
      !isObject(raw.body) ||
      raw.body.type !== "address" ||
      raw.body.issuerServiceID !== value.serviceID ||
      raw.body.scope !== `host:${profile.hostID}` ||
      !isObject(raw.body.data) ||
      raw.body.data.homeGrantID !== value.grant.grantID
    )
      continue
    const version = raw.body.data.addressVersion
    // Only a work-avoidance filter: accepted candidates still pass the shared uint64/record codec and signature.
    if (
      history === undefined &&
      (typeof version !== "string" ||
        version.length > 20 ||
        (chosen !== null &&
          (version.length < chosen.data.addressVersion.length ||
            (version.length === chosen.data.addressVersion.length && version < chosen.data.addressVersion))))
    )
      continue
    try {
      const other = decode(otherID, raw)
      if (chosen === null || BigInt(other.data.addressVersion) > BigInt(chosen.data.addressVersion)) {
        chosen = other
        conflicts = [otherID]
      } else if (other.data.addressVersion === chosen.data.addressVersion) conflicts.push(otherID)
    } catch {
      /* An invalid signature is not conflicting authority. */
    }
  }
  if (chosen === null) return { contact: emptyContact(), label: null, conflict: null }
  return {
    contact: { endpoints: chosen.endpoints, bootID: chosen.data.bootID, addressVersion: chosen.data.addressVersion },
    label: chosen.data.homeLabel,
    conflict: conflicts.length > 1 ? [conflicts[0], ...conflicts.slice(1)] : null,
  }
}
const hostLabelData = Schema.Struct({ deviceLabel: scalar.label, contextAlias: scalar.label, version: scalar.revision })
function labelFacts(
  profile: LoadedProfile,
  peer: Grant,
  revision: string,
  addressLabel: string | null,
  addressRevision: string | null,
): LabelSnapshot {
  let value = unknownLabels()
  value.server = {
    value: addressLabel ?? peer.grant.homeLabel,
    source: addressLabel === null ? "home-grant" : "address",
    revision: addressLabel === null ? revision : addressRevision,
  }
  value.ownContext = true
  value.contextAlias = "this host"
  const key = InterlinkNetworkIdentity.readKey(profile.enroll.publicKey)
  let version = -1n
  let conflicting = false
  for (const [id, raw] of Object.entries(profile.records)) {
    if (
      !isObject(raw) ||
      !isObject(raw.body) ||
      raw.body.type !== "host-profile" ||
      raw.body.scope !== `host:${profile.hostID}`
    )
      continue
    if (
      isObject(raw.body.data) &&
      typeof raw.body.data.version === "string" &&
      version >= 0n &&
      raw.body.data.version.length <= 20 &&
      /^\d+$/.test(raw.body.data.version) &&
      BigInt(raw.body.data.version) < version
    )
      continue
    try {
      const record = InterlinkNetworkIdentity.verifyRecord(raw, key)
      const data = InterlinkNetworkCodec.body(hostLabelData, record.body.data)
      if (
        record.id !== id ||
        record.body.issuerRole !== "enroll" ||
        record.body.issuerHostID !== profile.hostID ||
        record.body.issuerServiceID !== undefined ||
        record.body.subject.hostID !== profile.hostID ||
        record.body.subject.serviceID !== undefined ||
        record.body.crit.length
      )
        continue
      if (BigInt(data.version) > version) {
        version = BigInt(data.version)
        conflicting = false
        value = {
          ...value,
          device: { value: data.deviceLabel, source: "host-profile", revision: data.version },
          contextAlias: data.contextAlias,
        }
      } else if (
        BigInt(data.version) === version &&
        (value.device.value !== data.deviceLabel || value.contextAlias !== data.contextAlias)
      )
        conflicting = true
    } catch {
      /* Unverified descriptive facts are unknown, not authority-level Busy. */
    }
  }
  if (conflicting) {
    value.device = { value: null, source: "unknown", revision: null }
    value.contextAlias = "this host"
  }
  return value
}
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
