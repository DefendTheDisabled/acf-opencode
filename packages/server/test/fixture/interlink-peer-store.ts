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
  /** Each vault the wrapper opened, newest last, for a test that observes its closing. */
  opened: storeModule.InterlinkNetworkStore.Vault[]
  /** A fault the next lease acquisition throws once, as a first acquisition's unreadable lease would. */
  leaseFault: Error | undefined
} = { cut: undefined, stubWalk: false, opened: [], leaseFault: undefined }

/**
 * Takes the exact home lease as a stopped-home helper would, from this test process, for a test that runs a real
 * service child against the same home. Returns its release, or `busy` when another process holds it.
 */
export async function holdHomeLease(vault: string, home: string): Promise<(() => void) | "busy"> {
  const store = await realOpen(vault)
  const lease = store.lease(home, {
    kind: "helper",
    pid: process.pid,
    birth: "fixture-process",
    executable: process.execPath,
  })
  if ("type" in lease) {
    store.close()
    return "busy"
  }
  return () => {
    lease.release()
    store.close()
  }
}

mock.module("@opencode/core/acf/interlink/network/store", () => ({
  ...real,
  InterlinkNetworkStore: {
    ...real.InterlinkNetworkStore,
    // The same TEST-ONLY Windows stub for enrollment's own creation of conventional vault parents: the hold, ownership
    // and parentage are still checked.
    holdTail: (start: string, options: { ancestors?: boolean } = {}) =>
      real.InterlinkNetworkStore.holdTail(start, {
        ancestors: windows && peerStore.stubWalk ? false : options.ancestors,
      }),
    open: async (vault: string, options: Parameters<typeof realOpen>[1] = {}) => {
      const opened = await realOpen(vault, {
        ...options,
        ancestors: windows && peerStore.stubWalk ? false : options.ancestors,
        // The caller's own store controls are kept; the fixture's fault point runs beside them.
        controls: {
          ...options.controls,
          cut: (name) => {
            options.controls?.cut?.(name)
            peerStore.cut?.(name)
          },
        },
      })
      const lease = opened.lease.bind(opened)
      opened.lease = (...args: Parameters<typeof lease>) => {
        const fault = peerStore.leaseFault
        peerStore.leaseFault = undefined
        if (fault) throw fault
        return lease(...args)
      }
      peerStore.opened.push(opened)
      return opened
    },
  },
}))
