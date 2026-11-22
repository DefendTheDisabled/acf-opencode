// ACF: CP-ocp-114 §2.9 (N-07). The `network` part of the `Lifecycle.test` carrier: N's named cuts and test-only
// settings, each default inert. Types only. It reaches N through a programmatic test composition alone, never
// configuration, the environment, HTTP or a tool.
export * as InterlinkNetworkTest from "./test.js"

import type { Effect } from "effect"
import type { InterlinkNetworkSettings } from "./settings.js"
import type { InterlinkNetworkStore } from "./store.js"
import type { InterlinkNetworkTransport } from "./transport.js"

/** `n.lease.acquired` is the CLI's, between the lease and `start`; the other two are the bootstrap's. */
export type Cut = "n.lease.acquired" | "n.bootstrap.before-registry" | "n.bootstrap.before-attach"

export interface NTestControls {
  /** Called at each named cut: a test may pause there, fail, or be interrupted. */
  readonly cut?: (name: Cut) => Effect.Effect<void>
  /** `n.store.*`: the store's existing synchronous fault points, on the real adapter. */
  readonly store?: InterlinkNetworkStore.BackendControls
  /** `n.listener.*`, `n.address.before-publish`, `n.dispatch.before-open`, `n.transport.after-hello`. */
  readonly transport?: InterlinkNetworkTransport.Controls
  /** `network.settings`: narrower or shorter bounds only; `InterlinkNetworkSettings.make` refuses anything wider. */
  readonly settings?: Partial<InterlinkNetworkSettings.Settings>
  /** `network.clock`: N's wall clock for its store reads. Effect's `Clock` is the transport's. */
  readonly clock?: () => number
}
