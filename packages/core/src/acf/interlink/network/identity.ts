// ACF: CP-ocp-114 (pure Ed25519 identities, signed records and the fixed local certificate profile).
export * as InterlinkNetworkIdentity from "./identity.js"

import { Schema } from "effect"
import { createPublicKey, KeyObject, sign, verify, X509Certificate } from "node:crypto"
import { AsnParser, AsnSerializer } from "@peculiar/asn1-schema"
import {
  BasicConstraints,
  Certificate,
  ExtendedKeyUsage,
  KeyUsage,
  KeyUsageFlags,
  SubjectPublicKeyInfo,
  id_ce_basicConstraints,
  id_ce_extKeyUsage,
  id_ce_keyUsage,
  id_kp_clientAuth,
  id_kp_serverAuth,
} from "@peculiar/asn1-x509"
import { InterlinkNetworkCodec } from "./codec.js"
import { InterlinkNetworkFormat } from "./format.js"
import type { ContextID, HostID, ServiceID } from "./contract.js"

const scalar = InterlinkNetworkCodec.Scalars
const encoder = new TextEncoder()
const ed25519 = "1.3.101.112"
const recordDomain = "opencode-interlink-record-v1"
const keyIDSchema = scalar.text.check(
  Schema.makeFilter((s) => (InterlinkNetworkFormat.isKeyID(s) ? undefined : "Invalid KeyID")),
)
const bytesSchema = scalar.text.check(Schema.makeFilter((s) => (isBytes(s) ? undefined : "Invalid base64url bytes")))
const PublicKey = Schema.Struct({ algorithm: Schema.Literal("Ed25519"), spki: bytesSchema })
const recordBody = Schema.Struct({
  format: Schema.Literal(1),
  crit: Schema.mutable(Schema.Array(scalar.label)),
  scope: scalar.context,
  type: scalar.label,
  nonce: scalar.correlation,
  issuerHostID: scalar.host,
  issuerServiceID: Schema.optionalKey(scalar.service),
  issuerKeyID: keyIDSchema,
  issuerRole: Schema.Literals(["root", "enroll", "home"]),
  subject: Schema.Struct({ hostID: scalar.host, serviceID: Schema.optionalKey(scalar.service) }),
  createdAt: scalar.timestamp,
  data: Schema.Record(Schema.String, InterlinkNetworkCodec.JsonValue),
})
const signedRecord = Schema.Struct({ body: recordBody, id: scalar.record, signature: bytesSchema })
const randomID = (prefix: string) =>
  scalar.text.check(
    Schema.makeFilter((s) =>
      s.startsWith(prefix) && /^[A-Za-z0-9_-]{21}[AQgw]$/.test(s.slice(prefix.length))
        ? undefined
        : "Invalid random identifier",
    ),
  )
const homeGrantData = Schema.Struct({
  profile: Schema.Literal(InterlinkNetworkCodec.LOCAL_PROFILE),
  role: Schema.Literal("home"),
  hostID: scalar.host,
  enrollKeyID: keyIDSchema,
  serviceID: scalar.service,
  homePublicKey: PublicKey,
  grantID: randomID("grt_"),
  bindingID: randomID("bnd_"),
  homeLabel: scalar.label,
  issuedAt: scalar.timestamp,
  notNarrowableBy: Schema.mutable(Schema.Array(keyIDSchema)),
})

export type PublicKey = typeof PublicKey.Type
export type RecordBody = typeof recordBody.Type
export type SignedRecord = typeof signedRecord.Type
export type HomeGrantData = typeof homeGrantData.Type
export const HOME_SUBJECT = "CN=Interlink Home"
export const ENROLL_SUBJECT = "CN=Interlink Local Enroll"
export const MAX_CERTIFICATE_BYTES = 16384

/** Malformed encoded containers may instead throw CodecError. Setup/connection boundaries contain errors by operation, not only by this class. */
export class IdentityError extends Error {}

export function publicBytes(key: KeyObject): Uint8Array {
  const publicKey = key.type === "private" ? createPublicKey(key) : key
  if (publicKey.type !== "public" || publicKey.asymmetricKeyType !== "ed25519")
    throw new IdentityError("Expected an Ed25519 public key")
  return publicKey.export({ format: "der", type: "spki" })
}

export function key(key: KeyObject): PublicKey {
  return { algorithm: "Ed25519", spki: Buffer.from(publicBytes(key)).toString("base64url") }
}

export function readKey(value: unknown): KeyObject {
  const encoded = InterlinkNetworkCodec.body(PublicKey, value)
  try {
    const bytes = Buffer.from(encoded.spki, "base64url")
    const parsed = AsnParser.parse(bytes, SubjectPublicKeyInfo)
    if (
      parsed.algorithm.algorithm !== ed25519 ||
      parsed.algorithm.parameters !== undefined ||
      parsed.subjectPublicKey.byteLength !== 32
    )
      throw new Error("SPKI")
    const publicKey = createPublicKey({ key: bytes, format: "der", type: "spki" })
    if (
      !Buffer.from(publicBytes(publicKey)).equals(bytes) ||
      !Buffer.from(AsnSerializer.serialize(parsed)).equals(bytes)
    )
      throw new Error("Noncanonical SPKI")
    return publicKey
  } catch {
    throw new IdentityError("Invalid Ed25519 SPKI")
  }
}

export const hostID = (key: KeyObject): HostID =>
  `host_${InterlinkNetworkCodec.domainHash("opencode-interlink-host-v1", publicBytes(key))}`
export const serviceID = (key: KeyObject): ServiceID =>
  `srv_${InterlinkNetworkCodec.domainHash("opencode-interlink-service-v1", publicBytes(key))}`
export const keyID = (key: KeyObject): string =>
  `key_${InterlinkNetworkCodec.domainHash("opencode-interlink-key-v1", publicBytes(key))}`

export function admissionID(
  context: ContextID,
  service: ServiceID,
  homeGrantID: string,
  hostNetworkGrantID: string | null,
): string {
  if (!InterlinkNetworkFormat.isContextID(context) || !InterlinkNetworkFormat.isServiceID(service))
    throw new IdentityError("Invalid admission identity")
  return `adm_${InterlinkNetworkCodec.domainHash("opencode-interlink-admission-v1", encoder.encode(InterlinkNetworkCodec.canonical([context, service, homeGrantID, hostNetworkGrantID])))}`
}

export function recordID(body: RecordBody): string {
  InterlinkNetworkCodec.body(recordBody, body)
  return `rec_${InterlinkNetworkCodec.domainHash(recordDomain, encoder.encode(InterlinkNetworkCodec.canonical(body)))}`
}

export function signRecord(body: RecordBody, key: KeyObject): SignedRecord {
  if (key.type !== "private" || key.asymmetricKeyType !== "ed25519")
    throw new IdentityError("Expected an Ed25519 signing key")
  const parsed = InterlinkNetworkCodec.body(recordBody, body)
  if (parsed.issuerKeyID !== keyID(key)) throw new IdentityError("Record signer does not match its KeyID")
  return { body: parsed, id: recordID(parsed), signature: sign(null, signingBytes(parsed), key).toString("base64url") }
}

/** Signature and baseline framing only. A caller still checks role eligibility, dependencies, cuts and unknown critical authority. */
export function verifyRecord(value: unknown, publicKey: KeyObject): SignedRecord {
  const parsed = InterlinkNetworkCodec.body(signedRecord, value)
  publicBytes(publicKey)
  if (
    new Set(parsed.body.crit).size !== parsed.body.crit.length ||
    parsed.body.crit.some((s) => !/^[a-zA-Z][a-zA-Z0-9.-]*$/.test(s))
  )
    throw new IdentityError("Invalid critical feature list")
  if (
    parsed.body.issuerKeyID !== keyID(publicKey) ||
    parsed.id !== recordID(parsed.body) ||
    Buffer.from(parsed.signature, "base64url").byteLength !== 64 ||
    !verify(null, signingBytes(parsed.body), publicKey, Buffer.from(parsed.signature, "base64url"))
  ) {
    throw new IdentityError("Record signature or identity did not verify")
  }
  return parsed
}

export interface LocalProfileInput {
  profile: "local-1a-v1"
  chain: readonly Uint8Array[]
  grant: unknown
  pinnedAnchor: PublicKey
  expectedServiceID?: ServiceID
  now: number
}

export type LocalCertificateInput = Omit<LocalProfileInput, "grant">

/** Local grant authority is independent of its replaceable TLS certificate attachment. Terminal readers need no expired/removed leaf. */
export function verifyLocalGrant(value: unknown, pinned: KeyObject) {
  const proof = verifyRecord(value, pinned)
  const grant = InterlinkNetworkCodec.body(homeGrantData, proof.body.data)
  const host = hostID(pinned)
  const home = readKey(grant.homePublicKey)
  const service = serviceID(home)
  const cuts = [...grant.notNarrowableBy].sort()
  if (
    proof.body.type !== "home-grant" ||
    proof.body.issuerRole !== "enroll" ||
    proof.body.issuerServiceID !== undefined ||
    proof.body.issuerHostID !== host ||
    proof.body.subject.hostID !== host ||
    proof.body.subject.serviceID !== service ||
    proof.body.scope !== `host:${host}` ||
    grant.hostID !== host ||
    grant.enrollKeyID !== keyID(pinned) ||
    grant.serviceID !== service ||
    Buffer.from(publicBytes(home)).equals(Buffer.from(publicBytes(pinned))) ||
    new Set(cuts).size !== cuts.length ||
    cuts.some((cut, index) => cut !== grant.notNarrowableBy[index]) ||
    proof.body.crit.some((feature) => feature !== "notNarrowableBy")
  )
    throw new IdentityError("Home grant does not bind this local principal")
  return { proof, grant, hostID: host, serviceID: service }
}

/** This proves the fixed key/role/profile path, not current enrollment, folder custody or K's admission pair. */
export function verifyLocalProfile(input: LocalProfileInput) {
  const verified = localCertificate(input, true)
  const { proof, grant, hostID: host, serviceID: service } = verifyLocalGrant(input.grant, verified.pinned)
  if (
    (input.expectedServiceID !== undefined && input.expectedServiceID !== service) ||
    !Buffer.from(publicBytes(readKey(grant.homePublicKey))).equals(Buffer.from(publicBytes(verified.home.publicKey)))
  )
    throw new IdentityError("Home grant does not bind this local principal")
  return {
    hostID: host,
    serviceID: service,
    enrollKeyID: keyID(verified.pinned),
    homeGrantID: grant.grantID,
    bindingID: grant.bindingID,
    grantRecordID: proof.id,
    homePublicKey: grant.homePublicKey,
    profile: InterlinkNetworkCodec.LOCAL_PROFILE,
    role: "home" as const,
  }
}

/** TLS path proof only. Current grant authority and the admission pair still come from the guarded store. */
export function verifyLocalCertificate(input: LocalCertificateInput) {
  const verified = localCertificate(input)
  const service = serviceID(verified.home.publicKey)
  if (input.expectedServiceID !== undefined && input.expectedServiceID !== service)
    throw new IdentityError("The certificate does not bind the expected home")
  return {
    hostID: hostID(verified.pinned),
    serviceID: service,
    enrollKeyID: keyID(verified.pinned),
    homePublicKey: key(verified.home.publicKey),
    profile: InterlinkNetworkCodec.LOCAL_PROFILE,
    role: "home" as const,
  }
}

function localCertificate(input: LocalCertificateInput, allowGrant = false) {
  if (
    Object.keys(input).some(
      (name) =>
        !["profile", "chain", "pinnedAnchor", "expectedServiceID", "now"].includes(name) &&
        !(allowGrant && name === "grant"),
    ) ||
    input.profile !== InterlinkNetworkCodec.LOCAL_PROFILE ||
    input.chain.length !== 2 ||
    !Number.isSafeInteger(input.now)
  )
    throw new IdentityError("Invalid local profile container")
  const pinned = readKey(input.pinnedAnchor)
  const home = certificate(input.chain[0], "home", input.now)
  const enroll = certificate(input.chain[1], "enroll", input.now)
  if (
    !Buffer.from(publicBytes(enroll.publicKey)).equals(Buffer.from(publicBytes(pinned))) ||
    !enroll.checkIssued(enroll) ||
    !enroll.verify(pinned) ||
    !home.checkIssued(enroll) ||
    !home.verify(pinned) ||
    home.validTo !== enroll.validTo ||
    Buffer.from(publicBytes(home.publicKey)).equals(Buffer.from(publicBytes(pinned)))
  ) {
    throw new IdentityError("Local certificate chain did not verify")
  }
  return { pinned, home }
}

function certificate(bytes: Uint8Array, role: "home" | "enroll", now: number): X509Certificate {
  if (bytes.byteLength > MAX_CERTIFICATE_BYTES) throw new IdentityError("Oversized local certificate")
  try {
    const native = new X509Certificate(bytes)
    const parsed = AsnParser.parse(bytes, Certificate)
    const tbs = parsed.tbsCertificate
    if (
      !native.raw.equals(Buffer.from(bytes)) ||
      !Buffer.from(AsnSerializer.serialize(parsed)).equals(Buffer.from(bytes)) ||
      tbs.version !== 2 ||
      parsed.signatureAlgorithm.algorithm !== ed25519 ||
      parsed.signatureAlgorithm.parameters !== undefined ||
      tbs.signature.algorithm !== ed25519 ||
      tbs.signature.parameters !== undefined ||
      tbs.subjectPublicKeyInfo.algorithm.algorithm !== ed25519 ||
      tbs.subjectPublicKeyInfo.algorithm.parameters !== undefined ||
      native.subject !== (role === "home" ? HOME_SUBJECT : ENROLL_SUBJECT) ||
      !Number.isFinite(Date.parse(native.validFrom)) ||
      !Number.isFinite(Date.parse(native.validTo)) ||
      Date.parse(native.validFrom) > now ||
      Date.parse(native.validTo) < now
    )
      throw new Error("Profile")
    publicBytes(native.publicKey)
    const extensions = tbs.extensions ?? []
    if (new Set(extensions.map((extension) => extension.extnID)).size !== extensions.length)
      throw new Error("Duplicate extensions")
    const known = new Set([id_ce_basicConstraints, id_ce_keyUsage, id_ce_extKeyUsage, "2.5.29.14", "2.5.29.35"])
    if (extensions.some((extension) => extension.critical && !known.has(extension.extnID)))
      throw new Error("Unknown critical extension")
    const basic = extensions.find((extension) => extension.extnID === id_ce_basicConstraints)
    const usage = extensions.find((extension) => extension.extnID === id_ce_keyUsage)
    const eku = extensions.find((extension) => extension.extnID === id_ce_extKeyUsage)
    if (!basic?.critical || !usage?.critical) throw new Error("Required critical constraints")
    const constraints = AsnParser.parse(basic.extnValue, BasicConstraints)
    const flags = AsnParser.parse(usage.extnValue, KeyUsage).toNumber()
    if (role === "home") {
      const purposes = eku ? AsnParser.parse(eku.extnValue, ExtendedKeyUsage) : []
      if (
        constraints.cA ||
        constraints.pathLenConstraint !== undefined ||
        flags !== KeyUsageFlags.digitalSignature ||
        purposes.length !== 2 ||
        !purposes.includes(id_kp_clientAuth) ||
        !purposes.includes(id_kp_serverAuth)
      )
        throw new Error("Home role")
    } else if (!constraints.cA || constraints.pathLenConstraint !== 0 || flags !== KeyUsageFlags.keyCertSign || eku)
      throw new Error("Enroll role")
    return native
  } catch {
    throw new IdentityError("Invalid local certificate profile")
  }
}

function signingBytes(body: RecordBody): Uint8Array {
  return encoder.encode(`${recordDomain}\0${InterlinkNetworkCodec.canonical(body)}`)
}

export function isBytes(value: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(value) && Buffer.from(value, "base64url").toString("base64url") === value
}
