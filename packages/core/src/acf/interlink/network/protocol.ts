// ACF: CP-ocp-114 (one home for the local hello control body; application frames and bodies stay in the codec).
export * as InterlinkNetworkProtocol from "./protocol.js"

import { Schema } from "effect"
import { InterlinkNetworkCodec } from "./codec.js"

// Only the implemented 1a capabilities; the profile is a separate, mandatory hello field.
const baseline = ["native-items-v1", "query-v1"]
export const remoteStart = "remote-start-v1"
export const pairReset = "pair-reset-v1"
export const capabilities = Object.freeze([...baseline, remoteStart, pairReset])
const scalar = InterlinkNetworkCodec.Scalars
const major = Schema.Number.check(
  Schema.makeFilter((value) => (Number.isSafeInteger(value) && value > 0 ? undefined : "Invalid protocol major")),
)
const features = Schema.Array(scalar.label).check(Schema.isMaxLength(32))

export const Hello = Schema.Struct({
  nonce: scalar.correlation,
  profile: Schema.Literal(InterlinkNetworkCodec.LOCAL_PROFILE),
  bootID: scalar.correlation,
  majors: Schema.Array(major).check(Schema.isMaxLength(8)),
  capabilities: features,
  requiredFeatures: features,
  limits: Schema.Struct({
    frameBytes: Schema.Literal(InterlinkNetworkCodec.MAX_FRAME_BYTES),
    itemBytes: Schema.Literal(InterlinkNetworkCodec.MAX_ITEM_BYTES),
    resultBytes: Schema.Literal(InterlinkNetworkCodec.MAX_RESULT_BYTES),
  }),
  buildLabel: scalar.label,
})
export type Hello = typeof Hello.Type

export class CompatibilityError extends Error {}

export function hello(bootID: string, nonce: string): Hello {
  return InterlinkNetworkCodec.body(Hello, {
    nonce,
    profile: InterlinkNetworkCodec.LOCAL_PROFILE,
    bootID,
    majors: [1],
    capabilities: [...capabilities],
    requiredFeatures: baseline,
    limits: {
      frameBytes: InterlinkNetworkCodec.MAX_FRAME_BYTES,
      itemBytes: InterlinkNetworkCodec.MAX_ITEM_BYTES,
      resultBytes: InterlinkNetworkCodec.MAX_RESULT_BYTES,
    },
    buildLabel: "interlink/1",
  })
}

/** The caller already decoded the closed body and authenticated the actual TLS home and frame. */
export function acceptHello(value: Hello, expectedNonce: string | undefined): 1 {
  if (
    (expectedNonce !== undefined && value.nonce !== expectedNonce) ||
    !value.majors.includes(1) ||
    value.requiredFeatures.some((feature) => !capabilities.includes(feature)) ||
    baseline.some((feature) => !value.capabilities.includes(feature))
  )
    throw new CompatibilityError("This peer does not support the required local protocol")
  return 1
}
