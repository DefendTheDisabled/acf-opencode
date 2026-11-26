// ACF: CP-ocp-115. CLI test child facade for CP-ocp-114 §14.21 H-NO-TEST-HOME: a fixture home's exact lease in an
// already-commissioned fixture vault, probed without creating or describing anything, or held as a stopped-home helper
// holds it (optionally with the vault's registry guard too). No service, no registry write.
import { InterlinkNetworkStore } from "@opencode/core/acf/interlink/network/store"

function lane(fixtureAncestry: boolean) {
  if (fixtureAncestry !== (process.platform === "win32"))
    throw new Error("Fixture lease requires the declared platform ancestry lane")
}

/**
 * The run's vault as the carrier opens it: with its parent walk (in the Windows carrier the already-approved fixture
 * wrapper alone substitutes it). A unit test passes its own opener for a scratch vault.
 */
type Open = (vault: string) => Promise<InterlinkNetworkStore.Vault>
const carrierOpen: Open = (vault) => InterlinkNetworkStore.open(vault, { ancestors: true })

/**
 * The holder record a stopped-home helper writes (`server/src/interlink-peer-helper.ts:167-177`): this process's PID,
 * executable and start time.
 */
const helperHolder = () => ({
  kind: "helper" as const,
  pid: process.pid,
  executable: process.execPath,
  birth: new Date(Date.now() - process.uptime() * 1000).toISOString(),
})

/**
 * Whether another process holds `home`'s exact lease now: the existing lease lock opened nonblocking and let go at once,
 * with no holder diagnostic (`network/store.ts` `lease`, existing only, not described). A missing lock is an error.
 */
export async function probeFixtureHomeLease(vault: string, home: string, fixtureAncestry: boolean, open: Open = carrierOpen) {
  lane(fixtureAncestry)
  const store = await open(vault)
  try {
    const lease = store.lease(home, helperHolder(), true, false)
    if ("type" in lease) return "held" as const
    lease.release()
    return "free" as const
  } finally {
    store.close()
  }
}

/**
 * Take `home`'s exact lease as a stopped-home helper does, its holder diagnostic written, and with `guard` the vault's
 * registry guard after it (`Vault.read`'s own nonblocking registry lock). Busy if either is held elsewhere: nothing is
 * kept then. The release lets the guard go first, then the lease, then closes the store.
 */
export async function holdFixtureHomeLease(vault: string, home: string, fixtureAncestry: boolean, guard: boolean,
    open: Open = carrierOpen) {
  lane(fixtureAncestry)
  const store = await open(vault)
  let kept = false
  try {
    const holder = helperHolder()
    const lease = store.lease(home, holder)
    if ("type" in lease) return "busy" as const
    let read: { readonly release: () => void } | undefined
    try {
      if (guard) {
        const result = store.read()
        if ("type" in result) return "busy" as const
        read = result
      }
    } finally {
      if (guard && read === undefined) lease.release()
    }
    kept = true
    return {
      holder,
      guard: read !== undefined,
      release: () => {
        try {
          read?.release()
        } finally {
          try {
            lease.release()
          } finally {
            store.close()
          }
        }
      },
    }
  } finally {
    if (!kept) store.close()
  }
}
