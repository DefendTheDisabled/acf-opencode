// ACF: CP-ocp-114. Test-only wrapper of the real private store the stopped-home helper opens, shared by its server
// and CLI tests (the CLI may not import Core). No product signature carries a test port.
import { mock } from "bun:test"
import * as storeModule from "@opencode/core/acf/interlink/network/store"

const real = { ...storeModule }
export const realOpen = storeModule.InterlinkNetworkStore.open
const windows = process.platform === "win32"

export const peerStore: {
  /** The store's existing fixture fault point. */
  cut: ((name: string) => void) | undefined
  /**
   * TEST-ONLY STUB (Windows), off by default: no folder these tests may use has a safe parent chain (the authorized
   * scratch root grants Authenticated Users Modify), so a success-path test body sets this to drop the vault-ancestry
   * walk, and its wrapper clears it. It never applies on Linux. The real Windows success path is CP-ocp-115's
   * actual-home residual.
   */
  stubWalk: boolean
} = { cut: undefined, stubWalk: false }

mock.module("@opencode/core/acf/interlink/network/store", () => ({
  ...real,
  InterlinkNetworkStore: {
    ...real.InterlinkNetworkStore,
    open: (vault: string, options: Parameters<typeof realOpen>[1] = {}) =>
      realOpen(vault, {
        ...options,
        ancestors: windows && peerStore.stubWalk ? false : options.ancestors,
        controls: { cut: (name) => peerStore.cut?.(name) },
      }),
  },
}))
