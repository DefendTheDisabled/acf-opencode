import type { SessionMessage } from "@opencode/schema/session-message"
import type {
  LabelOrdinal,
  LabelTemplate,
  PresentedRow,
  StoredRow,
} from "../../../../plugin/src/effect/acf-context-types.js"
import { userOnly } from "../../../../plugin/src/effect/acf-context.js"

/** ICM-originated default: v1's type set, used only with a template. Major-1 baseline row eligibility also
 * excludes user-only synthetics. Changing the established numbered-set meaning needs another major. */
export const NUMBERED_TYPES = [
  "user",
  "synthetic",
  "skill",
  "shell",
  "location-switched",
  "assistant",
  "compaction",
] as const
export const numbered = (type: string) => NUMBERED_TYPES.some((item) => item === type)
const eligible = (row: PresentedRow) => numbered(row.message.type) && !userOnly(row.message)
/** Shared mechanism: render an ordinal using the caller's template literals. */
export const render = (ordinal: number, template: LabelTemplate) =>
  template.separator +
  template.open +
  template.prefix +
  String(ordinal).padStart(template.minDigits, "0") +
  template.close

/** Shared mechanism: counts use eligible keys only, excluding user-only rows in prefix and gaps too.
 * The SQL driver subtracts marked-synthetic counts over the SAME ranges; those JSON reads are not covering-only. */
export function fromCounts(rows: readonly StoredRow[], prefix: number, gaps: readonly number[]) {
  const state = { next: prefix }
  return new Map(
    rows.map((row, index): readonly [SessionMessage.ID, number | undefined] => {
      state.next += gaps[index] ?? 0
      if (!eligible(row)) return [row.message.id, undefined]
      return [row.message.id, state.next++]
    }),
  )
}

/** Shared mechanism: native ordinals and the import-cut count exclude user-only rows in every region.
 * ICM-originated default: imported v1 ordinals override native values and define the continuation after their cut. */
export function resolve(
  rows: readonly StoredRow[],
  native: ReadonlyMap<SessionMessage.ID, number | undefined>,
  imported: readonly LabelOrdinal[] = [],
  continuation?: { readonly through: number; readonly numberedThrough: number },
) {
  const mapped = new Map(imported.map((entry) => [entry.messageID, entry.ordinal]))
  const maximum = Math.max(-1, ...mapped.values())
  return new Map(
    rows.map((row): readonly [SessionMessage.ID, number | undefined] => {
      if (!eligible(row)) return [row.message.id, undefined]
      if (mapped.has(row.message.id)) return [row.message.id, mapped.get(row.message.id)!]
      if (continuation && row.seq <= continuation.through) return [row.message.id, undefined]
      const ordinal = native.get(row.message.id)
      if (continuation && ordinal !== undefined && row.seq > continuation.through)
        return [row.message.id, maximum + 1 + ordinal - continuation.numberedThrough]
      return [row.message.id, native.get(row.message.id)]
    }),
  )
}

/** Fake/full-key convenience. View and presentation both call the same resolver above. */
export function ordinals(rows: readonly StoredRow[], imported: readonly LabelOrdinal[] = []) {
  const sorted = [...rows].sort((a, b) => a.seq - b.seq)
  const mapped = new Set(imported.map((entry) => entry.messageID))
  const through = Math.max(-1, ...sorted.filter((row) => mapped.has(row.message.id)).map((row) => row.seq))
  return resolve(
    sorted,
    fromCounts(sorted, 0, []),
    imported,
    imported.length
      ? { through, numberedThrough: sorted.filter((row) => row.seq <= through && eligible(row)).length }
      : undefined,
  )
}

export type LabelPlan =
  | { readonly messageID: SessionMessage.ID; readonly kind: "trailing"; readonly text: string }
  | {
      readonly messageID: SessionMessage.ID
      readonly kind: "tool"
      readonly callID: string
      readonly format: "text" | "content" | "error"
      readonly text: string
    }

/** ICM-originated default: one trailing/tool label per addressable row, including label-only empty turns.
 * Host integrity: tool placement is provider-valid, never extra text beside tool calls; the exact v1 positions
 * are an ICM-originated default. Host integrity (N-1): do not resurrect host-excluded failed empty turns.
 * Step.Failed stores assistant.error; upstream interruption uses error.type === "aborted" (step.ts:62-63).
 * With no tool items and no non-empty text item, suppress only error !== undefined && error.type !== "aborted".
 * Do not infer failure from finish, drop other errored content, or renumber stored rows. */
export function plan(
  rows: readonly PresentedRow[],
  ordinals: ReadonlyMap<SessionMessage.ID, number | undefined>,
  template: LabelTemplate | null,
): LabelPlan[] {
  if (!template || !template.emit) return []
  return rows.flatMap((row): LabelPlan[] => {
    const message = row.message
    if (message.id.startsWith("ctx_") || !eligible(row)) return []
    const id = message.id as SessionMessage.ID
    const ordinal = ordinals.get(id)
    if (ordinal === undefined) return []
    const text = render(ordinal, template)
    if (message.type === "assistant") {
      const tools = message.content.filter((item) => item.type === "tool")
      if (!tools.length)
        return message.error !== undefined &&
          message.error.type !== "aborted" &&
          !message.content.some((item) => item.type === "text" && item.text.length > 0)
          ? []
          : [{ messageID: id, kind: "trailing", text }]
      const last = tools.at(-1)!
      const local =
        last.executed === true
          ? tools.findLast(
              (item) => item.executed !== true && (item.state.status === "completed" || item.state.status === "error"),
            )
          : last
      if (!local) return tools.some((item) => item.executed !== true) ? [] : [{ messageID: id, kind: "trailing", text }]
      if (local.state.status === "error")
        return [{ messageID: id, kind: "tool", callID: local.id, format: "error", text }]
      if (local.state.status !== "completed") return []
      const single = local.state.content.length === 1 && local.state.content[0]?.type === "text"
      return [{ messageID: id, kind: "tool", callID: local.id, format: single ? "text" : "content", text }]
    }
    // Their ordinals come from the ICM-originated numbered set; host-nonconverted rows have no placement.
    // Every v2.2.5 shell row is background-only; user ! output lives in a synthetic row.
    if (message.type === "shell") return []
    if (message.type === "compaction" && message.status !== "completed") return []
    const visible =
      "text" in message
        ? message.text.length > 0 ||
          (message.type === "user" &&
            ((message.files?.length ?? 0) > 0 || (message.skills ?? []).some((item) => item.text)))
        : message.type === "location-switched" || message.type === "compaction"
    return visible ? [{ messageID: id, kind: "trailing", text }] : []
  })
}
