// ACF: CP-ocp-114 (local transport resources; the literal bind and framing bounds are not settings).
export * as InterlinkNetworkSettings from "./settings.js"

export interface Settings {
  readonly inboundHandshakes: number
  readonly outboundHandshakes: number
  readonly inboundRequests: number
  readonly outboundRequests: number
  readonly handshakeMs: number
  readonly attemptMs: number
  readonly registrySetupWaitMs: number
}

export const defaults: Settings = Object.freeze({
  inboundHandshakes: 8,
  outboundHandshakes: 8,
  inboundRequests: 16,
  outboundRequests: 16,
  handshakeMs: 5_000,
  attemptMs: 10_000,
  registrySetupWaitMs: 2_000,
})

/** Tests may shorten or narrow resources, never widen the production boundary or supply a bind/proxy. */
export function make(input: Partial<Settings> = {}): Settings {
  for (const [name, value] of Object.entries(input)) {
    if (
      !Object.hasOwn(defaults, name) ||
      !Number.isSafeInteger(value) ||
      value <= 0 ||
      value > defaults[name as keyof Settings]
    )
      throw new Error("Invalid local peer transport settings")
  }
  return Object.freeze({ ...defaults, ...input })
}
