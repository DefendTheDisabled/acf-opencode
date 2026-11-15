// Shapes raw permission-request metadata (plugin `permission.assert`, MCP `{ input }`) into a
// render-ready structure for the TUI permission prompt's generic (plugin/MCP) fallback branch.
// Pure logic, no JSX, no runtime dependency, so the full edge-case matrix is unit-testable
// without rendering. Ported verbatim from ACF v1 CP-004 (acf-main e4c62d309f) by CP-ocp-057.
//
// `metadata` is `Record<string, unknown>` (packages/schema/src/permission.ts: Schema.Record(Schema.String,
// Schema.Unknown)) and crosses the SDK JSON boundary, so this transform must be TOTAL: it may
// receive any value and must never throw - a permission prompt must not crash the TUI.
//
// This renders a SECURITY surface (the human approves privileged actions here). Plugins are
// trusted code, but metadata routinely carries UNTRUSTED DATA the plugin relays (SQL, paths,
// URLs, external content). So two safety properties are enforced:
//   1. Faithfulness - values render verbatim, never through markdown, and control/format
//      characters are made VISIBLE (escaped) rather than silently dropped, so what the user
//      approves matches what will execute. An escaped ESC byte cannot introduce an escape
//      sequence; bidi/zero-width characters cannot reorder or hide displayed text.
//   2. Safety-field visibility - recognized safety keys (operation/target/expected_rows/query)
//      are deduped to one row per slot and always rendered, never crowded out by extra keys.

export interface MetadataDisplayRow {
  label: string
  value: string
}

export interface MetadataDisplay {
  reason?: string // prominent lead line, when a usable reason key is present
  reasonMissing: boolean // metadata present but no usable reason (for an informational notice)
  rows: MetadataDisplayRow[] // ordered, normalized, safely-stringified, sanitized, capped
  notices: string[] // e.g. "+N more fields"
  empty: boolean // no renderable metadata at all -> caller keeps today's minimal prompt
}

// Visible caps (CP-004 §6). Generous; recognized safety keys are exempt so they are never the
// clipped/omitted content. All truncation is surfaced (markers / notices), never silent.
const REASON_CAP = 600
const REASON_LINE_CAP = 6
const LABEL_CAP = 80
const VALUE_CAP = 2000
const VALUE_LINE_CAP = 12
const ARRAY_ITEM_CAP = 20
const KEY_COUNT_CAP = 40
const BODY_BUDGET = 10000
const STRING_CEILING = 100000 // hard pre-cap so sanitize never scans a multi-MB relayed string

// Ordering priority for recognized keys (normalized form). Lower rank renders first; each slot
// renders at most once (first matching key wins; later aliases of a filled slot become extras).
const RESERVED_ORDER: string[][] = [
  ["operation", "action"],
  ["target", "target_table", "resource", "path"],
  ["expected_rows", "expected_count", "max_rows"],
  ["query", "sql", "command"],
]

// Normalized key form, used ONLY for reserved-key matching/ordering - never for display.
function normalize(key: string): string {
  return key
    .trim()
    .replace(/^[*_`]+/, "")
    .replace(/[*_`]+$/, "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_")
}

// Display label: original key with only surrounding markdown-emphasis delimiters / whitespace
// stripped (keys are not safety-critical content; this just avoids a literal-asterisk eyesore).
function labelOf(key: string): string {
  return key.replace(/^[\s*_`]+/, "").replace(/[\s*_`]+$/, "")
}

// Make every terminal-control and text-spoofing character VISIBLE (escaped) except newline:
// C0 controls, DEL, C1 (\x80-\x9f incl. C1 CSI \x9b), and Unicode bidi/zero-width/format/
// line-separator characters. Escaping (not deleting) keeps the value faithful - an escaped
// ESC byte can no longer introduce a CSI/OSC sequence, and bidi/zero-width chars become
// visible instead of silently reordering or hiding what the user is approving.
function sanitize(value: string): string {
  const clamped = value.length > STRING_CEILING ? value.slice(0, STRING_CEILING) : value
  return clamped.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, (c) => {
    const code = c.charCodeAt(0)
    return code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u${code.toString(16).padStart(4, "0")}`
  })
}

// Total JSON stringify - never throws (circular refs, bigint nested in an array, etc.).
function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "[undefined]"
  } catch {
    return "[unserializable]"
  }
}

// Total value coercion - every branch returns a string, never throws. bigint is handled before
// any JSON path (JSON.stringify throws on bigint).
function coerce(value: unknown): string {
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value)
  if (value === null) return "null"
  if (value === undefined) return "[undefined]"
  if (typeof value === "function") return "[function]"
  if (typeof value === "symbol") return "[symbol]"
  if (Array.isArray(value)) {
    const json = safeJson(value.slice(0, ARRAY_ITEM_CAP))
    return value.length > ARRAY_ITEM_CAP ? `${json} (${value.length} total)` : json
  }
  return safeJson(value)
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value
  return `${value.slice(0, max)} … (truncated: ${max} of ${value.length} chars)`
}

// Bound vertical footprint: a value (or reason) carrying many newlines cannot flood the prompt.
function capLines(value: string, max: number): string {
  const lines = value.split("\n")
  if (lines.length <= max) return value
  const extra = lines.length - max
  return `${lines.slice(0, max).join("\n")}\n… (${extra} more line${extra === 1 ? "" : "s"})`
}

function rank(key: string): number {
  const n = normalize(key)
  for (let i = 0; i < RESERVED_ORDER.length; i += 1) {
    if (RESERVED_ORDER[i]!.includes(n)) return i
  }
  return RESERVED_ORDER.length
}

function toRow(key: string, value: unknown): MetadataDisplayRow {
  return {
    label: truncate(sanitize(labelOf(key)), LABEL_CAP),
    value: capLines(truncate(sanitize(coerce(value)), VALUE_CAP), VALUE_LINE_CAP),
  }
}

// One value as consent text, with the same escaping and caps as a metadata row (ACF CP-ocp-104: the Interlink asks'
// harness-written fields, which also cross the SDK JSON boundary).
export function consentValue(value: unknown): string {
  return toRow("", value).value
}

export function buildMetadataDisplay(metadata: unknown): MetadataDisplay {
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
    return { reasonMissing: false, rows: [], notices: [], empty: true }
  }

  const entries = (() => {
    try {
      return Object.entries(metadata as Record<string, unknown>)
    } catch {
      return [] as [string, unknown][]
    }
  })()
  if (entries.length === 0) {
    return { reasonMissing: false, rows: [], notices: [], empty: true }
  }

  // Consume the first key normalizing to "reason" as the prominent lead line (always excluded
  // from rows, even when blank). Additional reason-named keys fall through to extras.
  const reasonIndex = entries.findIndex(([key]) => normalize(key) === "reason")
  const reasonRaw = reasonIndex >= 0 ? sanitize(coerce(entries[reasonIndex]![1])).trim() : ""
  const reason = reasonRaw ? capLines(truncate(reasonRaw, REASON_CAP), REASON_LINE_CAP) : undefined
  const reasonMissing = reason === undefined

  // Partition remaining keys: recognized safety slots (deduped, one row per slot, always
  // rendered, never capped) vs. extras (insertion order, subject to caps).
  const slots = new Map<number, MetadataDisplayRow>()
  const extras: { key: string; value: unknown; index: number }[] = []
  entries.forEach(([key, value], index) => {
    if (index === reasonIndex) return
    const r = rank(key)
    if (r < RESERVED_ORDER.length && !slots.has(r)) {
      slots.set(r, toRow(key, value))
      return
    }
    extras.push({ key, value, index })
  })

  const rows: MetadataDisplayRow[] = [...slots.entries()].sort((a, b) => a[0] - b[0]).map(([, row]) => row)
  const reserved = rows.length

  const notices: string[] = []
  let budget = BODY_BUDGET
  let omitted = 0
  extras.sort((a, b) => a.index - b.index)
  for (let i = 0; i < extras.length; i += 1) {
    if (rows.length - reserved >= KEY_COUNT_CAP) {
      omitted = extras.length - i
      break
    }
    const row = toRow(extras[i]!.key, extras[i]!.value)
    const cost = row.label.length + row.value.length
    if (rows.length > reserved && cost > budget) {
      omitted = extras.length - i
      break
    }
    budget -= cost
    rows.push(row)
  }

  if (omitted > 0) notices.push(`+${omitted} more field${omitted === 1 ? "" : "s"}`)

  return { reason, reasonMissing, rows, notices, empty: false }
}
