// ACF: CP-ocp-114 (one reusable in-memory issuer for identity and native-store fixtures).
import "reflect-metadata"
import { generateKeyPairSync } from "node:crypto"
import {
  BasicConstraintsExtension,
  ExtendedKeyUsage,
  ExtendedKeyUsageExtension,
  Extension,
  KeyUsageFlags,
  KeyUsagesExtension,
  X509CertificateGenerator,
} from "@peculiar/x509"
import { Null } from "asn1js"
import { InterlinkNetworkIdentity } from "../../../../src/acf/interlink/network/identity.js"

export const now = Date.parse("2030-01-02T00:00:00Z")
const notBefore = new Date("2030-01-01T00:00:00Z")
export const notAfter = new Date("2040-01-01T00:00:00Z")

/** Both CA and leaf share one window and its verification time. The default is the fixed 2030-2040 window; native TLS needs a window around the actual clock. */
export type Validity = { readonly notBefore: Date; readonly notAfter: Date; readonly now: number }

/** A window around the real clock for native TLS, which checks certificates against the operating system's time. */
export function actualValidity(): Validity {
  const real = Date.now()
  return { notBefore: new Date(real - 86_400_000), notAfter: new Date(real + 365 * 86_400_000), now: real }
}

async function keys() {
  const pair = generateKeyPairSync("ed25519")
  return {
    privateKey: await crypto.subtle.importKey(
      "pkcs8",
      pair.privateKey.export({ format: "der", type: "pkcs8" }),
      { name: "Ed25519" },
      true,
      ["sign"],
    ),
    publicKey: await crypto.subtle.importKey(
      "spki",
      pair.publicKey.export({ format: "der", type: "spki" }),
      { name: "Ed25519" },
      true,
      ["verify"],
    ),
    nodePrivate: pair.privateKey,
    nodePublic: pair.publicKey,
  }
}

export async function material(
  options: {
    pathLength?: number
    homeCA?: boolean
    clientAuth?: boolean
    unknownCritical?: boolean
    leafSubject?: string
    homeNotAfter?: Date
    homeNotBefore?: Date
    serialNumber?: string
    enroll?: Awaited<ReturnType<typeof keys>>
    home?: Awaited<ReturnType<typeof keys>>
    grantID?: string
    bindingID?: string
    homeLabel?: string
    nonce?: string
    notNarrowableBy?: string[]
    validity?: Validity
  } = {},
) {
  const window = options.validity ?? { notBefore, notAfter, now }
  const enroll = options.enroll ?? (await keys()),
    home = options.home ?? (await keys())
  const ca = await X509CertificateGenerator.createSelfSigned(
    {
      name: InterlinkNetworkIdentity.ENROLL_SUBJECT,
      keys: enroll,
      serialNumber: "01",
      notBefore: window.notBefore,
      notAfter: window.notAfter,
      signingAlgorithm: { name: "Ed25519" },
      extensions: [
        new BasicConstraintsExtension(true, options.pathLength ?? 0, true),
        new KeyUsagesExtension(KeyUsageFlags.keyCertSign, true),
      ],
    },
    crypto,
  )
  const extensions: Extension[] = [
    new BasicConstraintsExtension(options.homeCA ?? false, undefined, true),
    new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true),
    new ExtendedKeyUsageExtension(
      options.clientAuth === false
        ? [ExtendedKeyUsage.serverAuth]
        : [ExtendedKeyUsage.serverAuth, ExtendedKeyUsage.clientAuth],
    ),
  ]
  if (options.unknownCritical) extensions.push(new Extension("1.2.3.4.5", true, new Null().toBER()))
  const leaf = await X509CertificateGenerator.create(
    {
      subject: options.leafSubject ?? InterlinkNetworkIdentity.HOME_SUBJECT,
      issuer: InterlinkNetworkIdentity.ENROLL_SUBJECT,
      publicKey: home.publicKey,
      signingKey: enroll.privateKey,
      serialNumber: options.serialNumber ?? "02",
      notBefore: options.homeNotBefore ?? window.notBefore,
      notAfter: options.homeNotAfter ?? window.notAfter,
      signingAlgorithm: { name: "Ed25519" },
      extensions,
    },
    crypto,
  )
  const hostID = InterlinkNetworkIdentity.hostID(enroll.nodePublic),
    serviceID = InterlinkNetworkIdentity.serviceID(home.nodePublic)
  const data: InterlinkNetworkIdentity.HomeGrantData = {
    profile: "local-1a-v1",
    role: "home",
    hostID,
    enrollKeyID: InterlinkNetworkIdentity.keyID(enroll.nodePublic),
    serviceID,
    homePublicKey: InterlinkNetworkIdentity.key(home.nodePublic),
    grantID: options.grantID ?? "grt_" + "g".repeat(21) + "A",
    bindingID: options.bindingID ?? "bnd_" + "b".repeat(21) + "A",
    homeLabel: options.homeLabel ?? "Fixture home",
    issuedAt: "2030-01-01T00:00:00Z",
    notNarrowableBy: options.notNarrowableBy ?? [],
  }
  const body: InterlinkNetworkIdentity.RecordBody = {
    format: 1,
    crit: ["notNarrowableBy"],
    scope: `host:${hostID}`,
    type: "home-grant",
    nonce: options.nonce ?? "n".repeat(21) + "A",
    issuerHostID: hostID,
    issuerKeyID: data.enrollKeyID,
    issuerRole: "enroll",
    subject: { hostID, serviceID },
    createdAt: data.issuedAt,
    data,
  }
  const grant = InterlinkNetworkIdentity.signRecord(body, enroll.nodePrivate)
  const input: InterlinkNetworkIdentity.LocalProfileInput = {
    profile: "local-1a-v1",
    chain: [new Uint8Array(leaf.rawData), new Uint8Array(ca.rawData)],
    grant,
    pinnedAnchor: InterlinkNetworkIdentity.key(enroll.nodePublic),
    expectedServiceID: serviceID,
    now: window.now,
  }
  return { input, grant, data, enroll, home, ca, leaf, hostID, serviceID }
}
