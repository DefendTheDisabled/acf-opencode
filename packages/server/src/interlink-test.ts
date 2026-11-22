// ACF: CP-ocp-114 §2.9. The one `Lifecycle.test` carrier's shape, for a programmatic test composition only. Types
// only: nothing here is imported at run time, and no configuration, environment, HTTP route or tool field reaches it.
import type { KTestControls } from "@opencode/core/acf/interlink/contract"
import type { NTestControls } from "@opencode/core/acf/interlink/network/test"

export interface InterlinkTestComposition {
  /** K's part, given once to `AcfInterlink.configured({ test })`. */
  readonly kernel?: KTestControls
  /** N's part, used once by the managed start: its lease cut, then the bootstrap's cuts, settings and clock. */
  readonly network?: NTestControls
}
