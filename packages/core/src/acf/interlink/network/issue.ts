// ACF: CP-ocp-114. Stopped-helper certificate issuance only; the runtime imports identity.ts for verification.
import "reflect-metadata"
import { createPublicKey, randomBytes, X509Certificate, type KeyObject } from "node:crypto"
import {
  BasicConstraintsExtension,
  ExtendedKeyUsage,
  ExtendedKeyUsageExtension,
  KeyUsageFlags,
  KeyUsagesExtension,
  X509CertificateGenerator,
} from "@peculiar/x509"
import { InterlinkNetworkIdentity } from "./identity.js"

const algorithm = { name: "Ed25519" }
const notBefore = (now: number) => new Date(now - 5 * 60_000)
const serial = () => randomBytes(16).toString("hex")

async function signingKey(key: KeyObject) {
  if (key.asymmetricKeyType !== "ed25519" || key.type !== "private") throw new Error("Expected an Ed25519 signer")
  const encoded = key.export({ format: "der", type: "pkcs8" })
  try {
    return await crypto.subtle.importKey("pkcs8", encoded, algorithm, false, ["sign"])
  } finally {
    encoded.fill(0)
  }
}

async function publicKey(key: KeyObject) {
  const pub = key.type === "public" ? key : createPublicKey(key)
  if (pub.asymmetricKeyType !== "ed25519") throw new Error("Expected an Ed25519 certificate key")
  return crypto.subtle.importKey("spki", pub.export({ format: "der", type: "spki" }), algorithm, true, ["verify"])
}

export async function issueAnchor(enroll: KeyObject, now: number) {
  const notAfter = new Date(now)
  notAfter.setUTCFullYear(notAfter.getUTCFullYear() + 10)
  const certificate = await X509CertificateGenerator.createSelfSigned(
    {
      name: InterlinkNetworkIdentity.ENROLL_SUBJECT,
      keys: { privateKey: await signingKey(enroll), publicKey: await publicKey(enroll) },
      serialNumber: serial(),
      notBefore: notBefore(now),
      notAfter,
      signingAlgorithm: algorithm,
      extensions: [
        new BasicConstraintsExtension(true, 0, true),
        new KeyUsagesExtension(KeyUsageFlags.keyCertSign, true),
      ],
    },
    crypto,
  )
  return Buffer.from(certificate.rawData).toString("base64url")
}

export async function issueHome(enroll: KeyObject, anchor: string, home: KeyObject, now: number) {
  const ca = new X509Certificate(Buffer.from(anchor, "base64url"))
  const expiry = Date.parse(ca.validTo)
  if (
    !ca.ca ||
    !ca.verify(createPublicKey(enroll)) ||
    InterlinkNetworkIdentity.keyID(ca.publicKey) !== InterlinkNetworkIdentity.keyID(enroll) ||
    !(Date.parse(ca.validFrom) <= now && now < expiry)
  )
    throw new Error("The local enrollment anchor could not be used for issuance")
  const certificate = await X509CertificateGenerator.create(
    {
      subject: InterlinkNetworkIdentity.HOME_SUBJECT,
      issuer: InterlinkNetworkIdentity.ENROLL_SUBJECT,
      publicKey: await publicKey(home),
      signingKey: await signingKey(enroll),
      serialNumber: serial(),
      notBefore: notBefore(now),
      notAfter: new Date(expiry),
      signingAlgorithm: algorithm,
      extensions: [
        new BasicConstraintsExtension(false, undefined, true),
        new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true),
        new ExtendedKeyUsageExtension([ExtendedKeyUsage.serverAuth, ExtendedKeyUsage.clientAuth]),
      ],
    },
    crypto,
  )
  return Buffer.from(certificate.rawData).toString("base64url")
}
