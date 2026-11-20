// ACF: CP-ocp-114 (real in-memory certificates; the issuer and its Reflect shim are test-only).
import "reflect-metadata"
import { beforeAll, describe, expect, test } from "bun:test"
import { generateKeyPairSync, sign, verify } from "node:crypto"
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
import { InterlinkNetworkCodec } from "../../../../src/acf/interlink/network/codec.js"
import { InterlinkNetworkIdentity } from "../../../../src/acf/interlink/network/identity.js"

const now = Date.parse("2030-01-02T00:00:00Z")
const notBefore = new Date("2030-01-01T00:00:00Z"),
  notAfter = new Date("2040-01-01T00:00:00Z")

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

async function material(
  options: {
    pathLength?: number
    homeCA?: boolean
    clientAuth?: boolean
    unknownCritical?: boolean
    leafSubject?: string
    homeNotAfter?: Date
  } = {},
) {
  const enroll = await keys(),
    home = await keys()
  const ca = await X509CertificateGenerator.createSelfSigned(
    {
      name: InterlinkNetworkIdentity.ENROLL_SUBJECT,
      keys: enroll,
      serialNumber: "01",
      notBefore,
      notAfter,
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
      serialNumber: "02",
      notBefore,
      notAfter: options.homeNotAfter ?? notAfter,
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
    grantID: "grt_" + "g".repeat(21) + "A",
    bindingID: "bnd_" + "b".repeat(21) + "A",
    homeLabel: "Fixture home",
    issuedAt: "2030-01-01T00:00:00Z",
    notNarrowableBy: [],
  }
  const body: InterlinkNetworkIdentity.RecordBody = {
    format: 1,
    crit: ["notNarrowableBy"],
    scope: `host:${hostID}`,
    type: "home-grant",
    nonce: "n".repeat(21) + "A",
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
    now,
  }
  return { input, grant, data, enroll, home, ca, leaf, hostID, serviceID }
}

describe("key-derived identities and signed records", () => {
  let fixture: Awaited<ReturnType<typeof material>>
  beforeAll(async () => {
    fixture = await material()
  })

  test.each([
    ["", ""],
    ["f", "my"],
    ["fo", "mzxq"],
    ["foo", "mzxw6"],
    ["foob", "mzxw6yq"],
    ["fooba", "mzxw6ytb"],
    ["foobar", "mzxw6ytboi"],
  ])("matches the independent RFC 4648 base32 vector %s", (input, expected) => {
    expect(InterlinkNetworkCodec.base32(new TextEncoder().encode(input))).toBe(expected)
  })

  test("native Ed25519 verifies the RFC 8032 empty-message vector imported through WebCrypto", async () => {
    const raw = Buffer.from("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "hex")
    const imported = await crypto.subtle.importKey("raw", raw, { name: "Ed25519" }, true, ["verify"])
    const spki = await crypto.subtle.exportKey("spki", imported)
    const publicKey = InterlinkNetworkIdentity.readKey({
      algorithm: "Ed25519",
      spki: Buffer.from(spki).toString("base64url"),
    })
    // Independent hashlib/base64 vectors for RFC 8032 test 1, including the domain's zero byte.
    expect(InterlinkNetworkIdentity.hostID(publicKey)).toBe("host_v3pj64kz2tx57pnj7lg6fjh3geebba2zjs3iyqjvnszp56u23grq")
    expect(InterlinkNetworkIdentity.serviceID(publicKey)).toBe(
      "srv_7oo5yivncfrhy53in64yqqhvdpp222fh7tcz6ksrxz5rylh5lmdq",
    )
    expect(InterlinkNetworkIdentity.keyID(publicKey)).toBe("key_7kvws4cwycbdarmor3muxwjjp4dmjq5yg5kuj4a2n6e7i3rbkcqq")
    const signature = Buffer.from(
      "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
      "hex",
    )
    expect(verify(null, new Uint8Array(), publicKey, signature)).toBe(true)
    signature[0] ^= 1
    expect(verify(null, new Uint8Array(), publicKey, signature)).toBe(false)
  })

  test("host, service and key domains remain distinct for the same SPKI", () => {
    const key = fixture.home.nodePublic
    const ids = [
      InterlinkNetworkIdentity.hostID(key).slice(5),
      InterlinkNetworkIdentity.serviceID(key).slice(4),
      InterlinkNetworkIdentity.keyID(key).slice(4),
    ]
    expect(new Set(ids).size).toBe(3)
    expect(InterlinkNetworkIdentity.serviceID(fixture.home.nodePrivate)).toBe(fixture.serviceID)
    expect(
      InterlinkNetworkIdentity.readKey(InterlinkNetworkIdentity.key(key)).export({ format: "der", type: "spki" }),
    ).toEqual(Buffer.from(InterlinkNetworkIdentity.publicBytes(key)))
    const other = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    expect(() => InterlinkNetworkIdentity.key(other.publicKey)).toThrow("Ed25519")
    const wrong = {
      algorithm: "Ed25519" as const,
      spki: other.publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
    }
    expect(() => InterlinkNetworkIdentity.readKey(wrong)).toThrow()
    expect(() =>
      InterlinkNetworkIdentity.readKey({ ...fixture.data.homePublicKey, spki: fixture.data.homePublicKey.spki + "=" }),
    ).toThrow()
  })

  test("signed records bind canonical bytes, their domain, signer and critical fields", () => {
    expect(InterlinkNetworkIdentity.verifyRecord(fixture.grant, fixture.enroll.nodePublic)).toEqual(fixture.grant)
    const modified = {
      ...fixture.grant,
      body: { ...fixture.grant.body, data: { ...fixture.grant.body.data, homeLabel: "changed" } },
    }
    expect(() => InterlinkNetworkIdentity.verifyRecord(modified, fixture.enroll.nodePublic)).toThrow()
    expect(() => InterlinkNetworkIdentity.verifyRecord(fixture.grant, fixture.home.nodePublic)).toThrow()
    const duplicate = InterlinkNetworkIdentity.signRecord(
      { ...fixture.grant.body, crit: ["notNarrowableBy", "notNarrowableBy"] },
      fixture.enroll.nodePrivate,
    )
    expect(() => InterlinkNetworkIdentity.verifyRecord(duplicate, fixture.enroll.nodePublic)).toThrow()
    const invalid = InterlinkNetworkIdentity.signRecord(
      { ...fixture.grant.body, crit: ["bad field"] },
      fixture.enroll.nodePrivate,
    )
    expect(() => InterlinkNetworkIdentity.verifyRecord(invalid, fixture.enroll.nodePublic)).toThrow()
    const canonical = InterlinkNetworkCodec.canonical(fixture.grant.body)
    const actual = new TextEncoder().encode(`opencode-interlink-record-v1\0${canonical}`)
    expect(verify(null, actual, fixture.enroll.nodePublic, Buffer.from(fixture.grant.signature, "base64url"))).toBe(
      true,
    )
    for (const wrong of [canonical, `opencode-interlink-item-v1\0${canonical}`]) {
      const bytes = new TextEncoder().encode(wrong)
      const signature = sign(null, bytes, fixture.enroll.nodePrivate)
      expect(verify(null, bytes, fixture.enroll.nodePublic, signature)).toBe(true)
      expect(() =>
        InterlinkNetworkIdentity.verifyRecord(
          { ...fixture.grant, signature: signature.toString("base64url") },
          fixture.enroll.nodePublic,
        ),
      ).toThrow()
    }
  })

  test("admission identity freezes the context and grant, never endpoint, incarnation or certificate bytes", () => {
    const context = fixture.grant.body.scope
    const first = InterlinkNetworkIdentity.admissionID(context, fixture.serviceID, fixture.data.grantID, null)
    expect(InterlinkNetworkIdentity.admissionID(context, fixture.serviceID, fixture.data.grantID, null)).toBe(first)
    expect(
      InterlinkNetworkIdentity.admissionID(context, fixture.serviceID, "grt_" + "r".repeat(21) + "A", null),
    ).not.toBe(first)
  })
})

describe("the fixed local certificate profile", () => {
  let fixture: Awaited<ReturnType<typeof material>>
  beforeAll(async () => {
    fixture = await material()
  })

  test("a real pinned local-enroll CA and home leaf verify without a root role", () => {
    expect(InterlinkNetworkIdentity.verifyLocalProfile(fixture.input)).toMatchObject({
      hostID: fixture.hostID,
      serviceID: fixture.serviceID,
      homeGrantID: fixture.data.grantID,
      grantRecordID: fixture.grant.id,
      profile: "local-1a-v1",
      role: "home",
    })
    expect(() => InterlinkNetworkIdentity.verifyLocalProfile({ ...fixture.input, grant: null })).toThrow()
    const withRoot = { ...fixture.input, root: null }
    expect(() => InterlinkNetworkIdentity.verifyLocalProfile(withRoot)).toThrow()
  })

  test("wrong pin or expected home and host/home certificate substitution stay closed", () => {
    expect(() =>
      InterlinkNetworkIdentity.verifyLocalProfile({
        ...fixture.input,
        pinnedAnchor: InterlinkNetworkIdentity.key(fixture.home.nodePublic),
      }),
    ).toThrow()
    expect(() =>
      InterlinkNetworkIdentity.verifyLocalProfile({
        ...fixture.input,
        expectedServiceID: InterlinkNetworkIdentity.serviceID(fixture.enroll.nodePublic),
      }),
    ).toThrow()
    expect(() =>
      InterlinkNetworkIdentity.verifyLocalProfile({ ...fixture.input, chain: [...fixture.input.chain].reverse() }),
    ).toThrow()
    expect(() =>
      InterlinkNetworkIdentity.verifyLocalProfile({
        ...fixture.input,
        chain: [fixture.input.chain[1], fixture.input.chain[1]],
      }),
    ).toThrow()
    expect(() =>
      InterlinkNetworkIdentity.verifyLocalProfile({
        ...fixture.input,
        chain: [...fixture.input.chain, fixture.input.chain[1]],
      }),
    ).toThrow()
  })

  test.each([
    { pathLength: 1 },
    { homeCA: true },
    { clientAuth: false },
    { unknownCritical: true },
    { leafSubject: "CN=Fixture account or root" },
    { homeNotAfter: new Date("2035-01-01T00:00:00Z") },
  ])("rejects an independently issued but nonconforming certificate: %p", async (options) => {
    const other = await material(options)
    expect(() => InterlinkNetworkIdentity.verifyLocalProfile(other.input)).toThrow()
  })

  test("expired, not-yet-valid and damaged certificates cannot establish identity", () => {
    expect(() =>
      InterlinkNetworkIdentity.verifyLocalProfile({ ...fixture.input, now: Date.parse("2029-01-01T00:00:00Z") }),
    ).toThrow()
    expect(() =>
      InterlinkNetworkIdentity.verifyLocalProfile({ ...fixture.input, now: Date.parse("2041-01-01T00:00:00Z") }),
    ).toThrow()
    const damaged = new Uint8Array(fixture.input.chain[0])
    damaged[damaged.length - 1] ^= 1
    expect(() =>
      InterlinkNetworkIdentity.verifyLocalProfile({ ...fixture.input, chain: [damaged, fixture.input.chain[1]] }),
    ).toThrow()
    expect(() =>
      InterlinkNetworkIdentity.verifyLocalProfile({
        ...fixture.input,
        chain: [new Uint8Array([0]), fixture.input.chain[1]],
      }),
    ).toThrow()
  })

  test("valid signatures do not make forged host IDs, roles or widening features eligible", () => {
    for (const changed of [
      { ...fixture.grant.body, issuerHostID: InterlinkNetworkIdentity.hostID(fixture.home.nodePublic) },
      { ...fixture.grant.body, issuerRole: "root" as const },
      { ...fixture.grant.body, crit: ["future-widening"] },
      { ...fixture.grant.body, data: { ...fixture.grant.body.data, profile: "network-1b-v1" } },
      { ...fixture.grant.body, data: { ...fixture.grant.body.data, role: "enroll" } },
      { ...fixture.grant.body, data: { ...fixture.grant.body.data, root: null } },
    ]) {
      const grant = InterlinkNetworkIdentity.signRecord(changed, fixture.enroll.nodePrivate)
      expect(() => InterlinkNetworkIdentity.verifyLocalProfile({ ...fixture.input, grant })).toThrow()
    }
  })

  test("manual certificate renewal with the same home key keeps the identity and grant", async () => {
    const renewed = await X509CertificateGenerator.create(
      {
        subject: InterlinkNetworkIdentity.HOME_SUBJECT,
        issuer: InterlinkNetworkIdentity.ENROLL_SUBJECT,
        publicKey: fixture.home.publicKey,
        signingKey: fixture.enroll.privateKey,
        serialNumber: "03",
        notBefore: new Date("2030-01-01T12:00:00Z"),
        notAfter,
        signingAlgorithm: { name: "Ed25519" },
        extensions: [
          new BasicConstraintsExtension(false, undefined, true),
          new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true),
          new ExtendedKeyUsageExtension([ExtendedKeyUsage.clientAuth, ExtendedKeyUsage.serverAuth]),
        ],
      },
      crypto,
    )
    const first = InterlinkNetworkIdentity.verifyLocalProfile(fixture.input)
    const second = InterlinkNetworkIdentity.verifyLocalProfile({
      ...fixture.input,
      chain: [new Uint8Array(renewed.rawData), fixture.input.chain[1]],
    })
    expect(second).toEqual(first)
    expect(renewed.rawData).not.toEqual(fixture.leaf.rawData)
  })
})
