export * as ContextPresentation from "./presentation.js"

import type { PresentedRow, SeqInterval, StoredRow } from "@opencode/plugin/effect/acf-context"
import { present, type Lineage, type PresentOptions } from "./present.js"
import type { RecordEntry } from "./validate.js"

/** Core's partial-body path cannot use the portable function's complete-body fallback. */
export interface Options extends PresentOptions {
  readonly population: SeqInterval
  readonly lineage: Lineage
}

// A type-only restriction: C0 remains the sole implementation, with no wrapper traversal or alternate policy.
export const render: (rows: readonly StoredRow[], records: readonly RecordEntry[], options: Options) => PresentedRow[] =
  present
