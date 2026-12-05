import type { RecordView, SeqInterval } from "./acf-context-types.js"

export type * from "./acf-context-types.js"

/** Shared mechanism: the ACF context API major, independent of the OpenCode base version.
 * Presentation-changing record additions need a new kind or a new major, never an optional field on an existing
 * kind. Optional record fields carry only non-presentation information. */
export const CONTEXT_API_VERSION = 1
/** Shared mechanism: named optional additions. Owners must not list `cache-anchor` in `requires`;
 * they work without it and can check `api.features` before declaring an anchor.
 * `owner-takeover` advertises support, not permission; owners need not require it. */
export const CONTEXT_API_FEATURES: readonly string[] = Object.freeze(["cache-anchor", "owner-takeover"])
/** Host integrity: asynchronous wait budgets in ms; they cannot pre-empt synchronous owner work. */
export const HOOK_BUDGETS = {
  owns: 50,
  preRender: 50,
  project: 100,
  floor: 100,
  prepared: 25,
  lifecycle: 1000,
} as const

export const contains = (intervals: readonly SeqInterval[], seq: number) =>
  intervals.some((item) => item.lo <= seq && seq <= item.hi)

/** Exact user-only classification for decoded stored rows: synthetic, plain-object acf, own literal true.
 * Plain objects have Object.prototype or null as prototype; arrays and other objects are not namespaces.
 * SQL positive: type = 'synthetic' AND coalesce(json_type(data,'$.metadata.acf.userOnly') = 'true', 0).
 * Keep the type condition. A missing path is SQL NULL: coalesce before negating, never a bare NOT(comparison).
 * json_extract alone would conflate JSON true with numeric 1. Raw readers still retain the row and its seq. */
export function userOnly(message: {
  readonly type: string
  readonly metadata?: Readonly<Record<string, unknown>>
}): boolean {
  if (message.type !== "synthetic") return false
  const acf = message.metadata?.acf
  if (acf === null || typeof acf !== "object") return false
  const prototype = Object.getPrototypeOf(acf)
  if (prototype !== Object.prototype && prototype !== null) return false
  return Object.hasOwn(acf, "userOnly") && (acf as { readonly userOnly?: unknown }).userOnly === true
}

/** Host integrity (coverage): a consumed unit follows the carrier that now presents it in this population.
 * Build once from all UNRETIRED metadata, including masked carriers.
 * The validated supersede DAG is reduced in O(records + edges), without materializing transitive root sets.
 * A missing key means no presenting carrier was reached, so a linked record keeps its own anchor test. */
export type Lineage = ReadonlyMap<string, boolean>
export type LineageEntry = Pick<RecordView, "id" | "kind" | "anchorSeq" | "supersedes" | "retired">
export function lineage(records: readonly LineageEntry[], population: SeqInterval): Lineage {
  const surviving = records.filter((entry) => !entry.retired)
  const carriers = new Map(surviving.filter((entry) => entry.kind === "carrier").map((entry) => [entry.id, entry]))
  const masked = new Set(surviving.flatMap((entry) => entry.supersedes))
  const pending = new Map([...carriers.keys()].map((id) => [id, 0]))
  // Keep target IDs even when their retired carrier is absent from this metadata read. They receive
  // a presenting result, but cannot propagate any retired supersede edges of their own.
  for (const entry of carriers.values())
    for (const id of new Set(entry.supersedes)) pending.set(id, (pending.get(id) ?? 0) + 1)
  const reached = new Map<string, { readonly found: boolean; readonly applicable: boolean }>()
  const ready = [...pending.keys()].filter((id) => pending.get(id) === 0)
  for (const id of ready) {
    const entry = carriers.get(id)
    const result =
      entry && !masked.has(id)
        ? { found: true, applicable: entry.anchorSeq !== undefined && contains([population], entry.anchorSeq) }
        : (reached.get(id) ?? { found: false, applicable: false })
    reached.set(id, result)
    if (!entry) continue
    for (const target of new Set(entry.supersedes)) {
      const previous = reached.get(target)
      reached.set(target, {
        found: (previous?.found ?? false) || result.found,
        applicable: (previous?.applicable ?? false) || result.applicable,
      })
      pending.set(target, pending.get(target)! - 1)
      if (pending.get(target) === 0) ready.push(target)
    }
  }
  return new Map([...reached].flatMap((entry) => (entry[1].found ? [[entry[0], entry[1].applicable] as const] : [])))
}
/** Host integrity (coverage): linked hides follow their covering lineage's population test, not carrier-body liveness.
 * Unit gate for structurally live/unmasked records; use an index from the same snapshot and population.
 * Unlinked records pass through. Carrier products also keep their separate own-anchor population bound. */
export const applies = (
  entry: { readonly unit?: string; readonly anchorSeq?: number },
  population: SeqInterval,
  lineage: Lineage,
) =>
  entry.unit === undefined ||
  (lineage.get(entry.unit) ?? (entry.anchorSeq !== undefined && contains([population], entry.anchorSeq)))
