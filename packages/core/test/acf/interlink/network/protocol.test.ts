// ACF: CP-ocp-114 (local control metadata uses the same closed frame and never negotiates away bounds).
import { describe, expect, test } from "bun:test"
import { InterlinkNetworkCodec } from "../../../../src/acf/interlink/network/codec.js"
import { InterlinkNetworkProtocol } from "../../../../src/acf/interlink/network/protocol.js"
import { InterlinkNetworkSettings } from "../../../../src/acf/interlink/network/settings.js"

const expected = {
  requestID: "a".repeat(21) + "A",
  context: `host:host_${"a".repeat(52)}` as const,
  from: "srv_" + "a".repeat(52),
  to: "srv_" + "b".repeat(51) + "a",
}
const hello = InterlinkNetworkProtocol.hello("b".repeat(21) + "A", "c".repeat(21) + "A")
const frame = { format: 1 as const, ...expected, body: hello }

describe("local hello and resource constants", () => {
  test("the existing frame carries ServiceIDs and binds all four exchange fields", () => {
    const bytes = InterlinkNetworkCodec.encode(InterlinkNetworkProtocol.Hello, frame)
    const decoded = InterlinkNetworkCodec.decode(InterlinkNetworkProtocol.Hello, bytes, expected)
    expect(decoded).toEqual(frame)
    expect(InterlinkNetworkProtocol.acceptHello(decoded.body, hello.nonce)).toBe(1)
    for (const changed of [
      { requestID: "d".repeat(21) + "A" },
      { context: `host:host_${"b".repeat(51)}a` as const },
      { from: frame.to },
      { to: frame.from },
    ])
      expect(() =>
        InterlinkNetworkCodec.decode(InterlinkNetworkProtocol.Hello, bytes, { ...expected, ...changed }),
      ).toThrow()
  })

  test("no common major, unknown required features or another nonce stays blocked", () => {
    for (const body of [
      { ...hello, majors: [2] },
      { ...hello, requiredFeatures: [...hello.requiredFeatures, "pull-decisions-v1"] },
      { ...hello, capabilities: ["local-profile"] },
    ])
      expect(() => InterlinkNetworkProtocol.acceptHello(body, hello.nonce)).toThrow()
    expect(() => InterlinkNetworkProtocol.acceptHello(hello, "d".repeat(21) + "A")).toThrow()
    expect(
      InterlinkNetworkProtocol.acceptHello(
        { ...hello, majors: [2, 1], capabilities: ["native-items-v1", "query-v1", "future"] },
        undefined,
      ),
    ).toBe(1)
    expect(hello.capabilities).toEqual(["native-items-v1", "query-v1", "remote-start-v1", "pair-reset-v1"])
  })

  test("a profile substitution, changed limit or extra control field is not a compatible body", () => {
    for (const body of [
      { ...hello, profile: "network-1b-v1" },
      { ...hello, limits: { ...hello.limits, frameBytes: hello.limits.frameBytes + 1 } },
      { ...hello, grant: {} },
    ])
      expect(() =>
        InterlinkNetworkCodec.decode(InterlinkNetworkProtocol.Hello, JSON.stringify({ ...frame, body }), expected),
      ).toThrow()
  })

  test("settings can narrow resources but cannot inject a bind, enlarge limits or remove a deadline", () => {
    expect(InterlinkNetworkSettings.make()).toEqual({
      inboundHandshakes: 8,
      outboundHandshakes: 8,
      inboundRequests: 16,
      outboundRequests: 16,
      handshakeMs: 5_000,
      attemptMs: 10_000,
      registrySetupWaitMs: 2_000,
    })
    expect(InterlinkNetworkSettings.make({ inboundRequests: 1, attemptMs: 100 })).toMatchObject({
      inboundRequests: 1,
      attemptMs: 100,
    })
    for (const input of [
      { ...InterlinkNetworkSettings.defaults, host: "0.0.0.0" },
      { ...InterlinkNetworkSettings.defaults, inboundRequests: 17 },
      { ...InterlinkNetworkSettings.defaults, outboundRequests: 17 },
      { ...InterlinkNetworkSettings.defaults, handshakeMs: 0 },
      { ...InterlinkNetworkSettings.defaults, attemptMs: Number.POSITIVE_INFINITY },
      { ...InterlinkNetworkSettings.defaults, proxy: "http://127.0.0.1:1" },
    ])
      expect(() => InterlinkNetworkSettings.make(input)).toThrow()
    expect(InterlinkNetworkCodec.LOCAL_BIND_HOST).toBe("127.0.0.1")
  })
})
