// ACF: CP-ocp-114 (lossless labels and exact references, independent of transport).
import { describe, expect, test } from "bun:test"
import { InterlinkNetworkFormat } from "../../../../src/acf/interlink/network/format.js"
import { fixtures } from "./contract.fixtures.js"

const labels = {
  device: { value: "Fixture desk", source: "host-profile", revision: "1" },
  server: { value: "Fixture:home", source: "home-grant", revision: "1" },
  contextAlias: "Fixture local",
  ownContext: true,
} satisfies InterlinkNetworkFormat.LabelSnapshot

describe("peer reference grammar", () => {
  const reference = `interlink://${fixtures.fB}/session/${fixtures.fSession}?local=${fixtures.fHost}`

  test("session, service and future host references retain routing separately", () => {
    expect(InterlinkNetworkFormat.parseReference(reference)).toEqual({
      kind: "session",
      serviceID: fixtures.fB,
      sessionID: fixtures.fSession,
      contextID: fixtures.fContext,
    })
    for (const value of [
      reference,
      `interlink://${fixtures.fB}?local=${fixtures.fHost}`,
      `interlink://${fixtures.fB}/session/${fixtures.fSession}?network=net_${fixtures.fHash}`,
      `interlink://${fixtures.fHost}?network=net_${fixtures.fHash}`,
    ])
      expect(InterlinkNetworkFormat.formatReference(InterlinkNetworkFormat.parseReference(value))).toBe(value)
  })

  test.each([
    `${reference}&other=1`,
    `${reference}#fragment`,
    reference.replace("?local=", "/?local="),
    reference.replace("interlink://", "INTERLINK://"),
    reference.replace(fixtures.fSession, `%73${fixtures.fSession.slice(1)}`),
    reference.replace(fixtures.fSession, `${fixtures.fSession}_1`),
    reference.replace(fixtures.fB, "127.0.0.1:1234"),
    reference.replace(fixtures.fB, `user@${fixtures.fB}`),
    `interlink://${fixtures.fHost}?local=${fixtures.fHost}`,
  ])("rejects noncanonical or endpoint-shaped references: %s", (value) => {
    expect(() => InterlinkNetworkFormat.parseReference(value)).toThrow()
  })

  test("hashes require canonical trailing bits and native IDs reject fork suffixes", () => {
    expect(InterlinkNetworkFormat.isHash("a".repeat(51) + "q")).toBe(true)
    expect(InterlinkNetworkFormat.isHash("a".repeat(51) + "b")).toBe(false)
    expect(InterlinkNetworkFormat.isHash("A".repeat(52))).toBe(false)
    expect(InterlinkNetworkFormat.isSessionID(fixtures.fSession)).toBe(true)
    expect(InterlinkNetworkFormat.isSessionID(`${fixtures.fSession}_1`)).toBe(false)
    expect(InterlinkNetworkFormat.isItemID(fixtures.fT)).toBe(true)
    expect(InterlinkNetworkFormat.isContextID(fixtures.fContext)).toBe(true)
    expect(InterlinkNetworkFormat.isContextID(`host:${fixtures.fB}`)).toBe(false)
  })
})

describe("peer labels", () => {
  test("service-label keys pin Unicode full uppercase, lossless escapes and their confusable boundaries", () => {
    const key = InterlinkNetworkFormat.serviceLabelKey
    expect(key("Café:daily")).toBe(key("cafe%CC%81:DAILY"))
    expect(key("Straße:home")).toBe(key("STRASSE:HOME"))
    expect(key("Fixture desk:Fixture%3Ahome")).toBe("FIXTURE%20DESK:FIXTURE%3AHOME")
    expect(key("desk:%2541")).not.toBe(key("desk:%41"))
    expect(key("İ:daily")).not.toBe(key("i:daily"))
    expect(key("А:daily")).not.toBe(key("A:daily")) // Cyrillic versus Latin, not compatibility folding.
    expect(key(" desk:daily")).not.toBe(key("desk:daily"))
    for (const input of [
      "desk:daily:extra",
      "desk%3Adaily",
      "desk:",
      ":daily",
      "desk:%",
      "desk:%C0%AF",
      "\ud800:daily",
    ])
      expect(key(input)).toBeNull()
  })

  test("atoms are UTF-8 lossless and never expose delimiter or control bytes", () => {
    const input = "é😀 :@/%\u0000\n!'()*"
    const output = InterlinkNetworkFormat.atom(input)
    expect(output).toBe("%C3%A9%F0%9F%98%80%20%3A%40%2F%25%00%0A%21%27%28%29%2A")
    expect(decodeURIComponent(output)).toBe(input)
    expect(() => InterlinkNetworkFormat.atom("\ud800")).toThrow("Malformed Unicode")
  })

  test("authorship uses the served model and unknown models are not invented", () => {
    const input: InterlinkNetworkFormat.PeerFormatInput = {
      hostID: fixtures.fHost,
      serviceID: fixtures.fB,
      sessionID: fixtures.fSession,
      contextID: fixtures.fContext,
      labelSnapshot: labels,
      identity: {
        sessionID: fixtures.fSession,
        projectID: "Fixture:project",
        agentID: "agent@id",
        scope: "authorship",
        selectedModel: { providerID: "Fixture", modelID: "selected" },
        servedModel: { providerID: "Fixture", modelID: "served", variant: "one:two" },
      },
    }
    const result = InterlinkNetworkFormat.formatPeer(input)
    expect(result.display).toBe(
      `agent%40id:Fixture%2Fserved%3Aone%3Atwo@Fixture%3Aproject:${fixtures.fSession}:Fixture%20desk:Fixture%3Ahome`,
    )
    expect(result.trust.context).toBe("Fixture%20local (this host)")
    expect(result.trust.fingerprints).toBeNull()
    const { servedModel, ...identity } = input.identity
    expect(servedModel).toBeDefined()
    expect(InterlinkNetworkFormat.formatPeer({ ...input, identity }).display).not.toContain("selected")
    expect(
      InterlinkNetworkFormat.formatPeer({ ...input, identity: { ...identity, scope: "selection" } }).display,
    ).toContain("Fixture%2Fselected")
  })

  test("changing labels never changes the exact reference and long compounds are not truncated", () => {
    const input: InterlinkNetworkFormat.PeerFormatInput = {
      hostID: fixtures.fHost,
      serviceID: fixtures.fB,
      sessionID: fixtures.fSession,
      contextID: fixtures.fContext,
      identity: {
        sessionID: fixtures.fSession,
        projectID: "x".repeat(128),
        agentID: "y".repeat(128),
        scope: "selection",
      },
      labelSnapshot: labels,
    }
    const original = InterlinkNetworkFormat.formatPeer(input)
    const renamed = InterlinkNetworkFormat.formatPeer({
      ...input,
      labelSnapshot: { ...labels, server: { ...labels.server, value: "renamed" }, ownContext: false },
    })
    expect(original.display.length).toBeGreaterThan(128)
    expect(renamed.reference).toBe(original.reference)
    expect(renamed.trust.fingerprints).not.toBeNull()
    expect(renamed.trust.labels.server.value).toBe("renamed")
  })

  test("fingerprints expand against known collisions, including this host", () => {
    const first = `srv_${"a".repeat(52)}`
    const second = `srv_${"a".repeat(8)}b${"a".repeat(43)}`
    expect(InterlinkNetworkFormat.fingerprint(first)).toBe("a".repeat(8))
    expect(InterlinkNetworkFormat.fingerprint(first, [second])).toBe("a".repeat(9))
  })
})
