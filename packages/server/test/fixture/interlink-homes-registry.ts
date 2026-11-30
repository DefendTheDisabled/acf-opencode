// ACF: CP-ocp-115. CLI test child facade for an already-commissioned fixture vault; no service or lease mutation.
import { InterlinkNetworkStore } from "@opencode/core/acf/interlink/network/store"

export async function takeFixtureRegistryGuard(vault: string, fixtureAncestry: boolean) {
  if (fixtureAncestry !== (process.platform === "win32"))
    throw new Error("Fixture guard requires the declared platform ancestry lane")
  // In the Windows carrier the already-approved fixture wrapper alone substitutes the ancestry walk.
  const store = await InterlinkNetworkStore.open(vault, { ancestors: true })
  let retained = false
  try {
    // Vault.read acquires the real adapter's non-blocking registry.lock. No second lock implementation or fake Busy.
    const result = store.read()
    if ("type" in result) return undefined
    retained = true
    return () => {
      try {
        result.release()
      } finally {
        store.close()
      }
    }
  } finally {
    if (!retained) store.close()
  }
}
