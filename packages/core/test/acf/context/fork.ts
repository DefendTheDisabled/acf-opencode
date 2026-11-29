import { SessionMessage } from "@opencode/schema/session-message"
import type { Session } from "@opencode/schema/session"
import type { ContextRecord, LifecycleEvent } from "../../../../plugin/src/effect/acf-context-types.js"
import { unit } from "../../../src/acf/context/validate.js"
import type { Snapshot } from "./fake.js"
import { handovers } from "./handover.js"

export interface ForkInput {
  readonly sessionID: Session.ID
  readonly eventID: string
  /** Inclusive copied-row high-water, like projector.ts:151,203. */
  readonly through: number
  /** Adapter fault injection: the first fork callback throws, then next preRender must reconcile. */
  readonly failCallback?: boolean
}

/** Test-only snapshot copy; real Core uses the Forked projector and Bus.reserveSequence. */
export function fork(state: Snapshot, parentID: Session.ID, input: ForkInput) {
  const groups = handovers(state.rows)
  const group = groups.find((unit) => unit.from <= input.through && input.through <= unit.to)
  const through = group?.to ?? input.through
  const prefix = SessionMessage.ID.fromEvent(input.eventID)
  const ids = new Map(state.rows.map((row) => [row.message.id, SessionMessage.ID.make(`${prefix}_${row.seq}`)]))
  const selected = state.rows.filter(
    (row) =>
      row.seq <= through &&
      (groups.some((unit) => unit.from <= row.seq && row.seq <= unit.to)
        ? true
        : row.message.type === "assistant"
          ? row.message.time.completed !== undefined
          : row.message.type === "shell" || row.message.type === "compaction"
            ? row.message.status !== "running"
            : true),
  )
  const copied = new Set(selected.map((row) => row.message.id))
  const remap = (id: SessionMessage.ID) => {
    const value = ids.get(id)
    if (!value) throw new Error(`Fork references an unknown parent row: ${id}`)
    return value
  }
  const record = (item: ContextRecord): ContextRecord => {
    if (item.kind === "omit") return { ...item, ...(item.keep ? { keep: item.keep.map(remap) } : {}) }
    if (item.kind === "carrier") return { ...item, anchor: remap(item.anchor) }
    if (item.kind === "dropItem")
      return { ...item, target: { ...item.target, messageID: remap(item.target.messageID) } }
    if (item.kind === "replace") {
      if (item.field === "text") return { ...item, target: { ...item.target, messageID: remap(item.target.messageID) } }
      return { ...item, target: { ...item.target, messageID: remap(item.target.messageID) } }
    }
    return item
  }
  const commits = state.commits
    .filter((entry) => copied.has(entry.authorMessageID))
    .map((entry) => ({
      ...entry,
      authorMessageID: remap(entry.authorMessageID),
      ...(entry.normalized
        ? { normalized: entry.normalized.map((item) => ({ ...item, kept: item.kept.map(remap) })) }
        : {}),
    }))
  const revisions = new Set(commits.map((entry) => entry.revision))
  const eligible = new Set(
    state.entries
      .filter((entry) => {
        const item = entry.effective
        const lifetime = item.kind === "replace" && item.recoverable ? item.target.messageID : entry.authorMessageID
        if (!copied.has(lifetime)) return false
        if (item.kind === "omit")
          return state.rows.every(
            (row) =>
              !item.intervals.some((range) => range.lo <= row.seq && row.seq <= range.hi) || copied.has(row.message.id),
          )
        if (item.kind === "carrier") return copied.has(item.anchor)
        if (item.kind === "replace" || item.kind === "dropItem") return copied.has(item.target.messageID)
        return true
      })
      .map((entry) => entry.record.id),
  )
  const blocked = new Set<string>()
  for (const entry of state.entries) {
    const id = unit(entry)
    if (id !== undefined && (!eligible.has(entry.record.id) || !eligible.has(id))) blocked.add(id)
  }
  const entries = state.entries
    .filter((entry) => {
      const id = unit(entry)
      return eligible.has(entry.record.id) && (id === undefined || !blocked.has(id))
    })
    .map((entry) => ({
      ...entry,
      record: record(entry.record),
      effective: record(entry.effective),
      authorMessageID: remap(
        entry.record.kind === "replace" && entry.record.recoverable
          ? entry.record.target.messageID
          : entry.authorMessageID,
      ),
      retired:
        entry.retired && ["owner", "closure"].includes(entry.retired.reason) && !revisions.has(entry.retired.rev)
          ? undefined
          : entry.retired,
    }))
  const revision = [...commits.map((entry) => entry.revision), ...entries.map((entry) => entry.createdSeq)].reduce(
    (value, seq) => Math.max(value, seq),
    0,
  )
  const created = entries.reduce((value, entry) => Math.max(value, entry.createdSeq), -1)
  const credited = (reading: Snapshot["bindings"][number]) =>
    copied.has(reading.assistantMessageID) && (reading.revision ?? -1) >= created
  const snapshot: Snapshot = {
    ...state,
    fork: { parent: parentID, through: selected.at(-1)?.seq ?? -1 },
    revision,
    clock: state.rows.reduce(
      (value, row) => (row.seq <= through ? Math.max(value, row.seq) : value),
      Math.max(revision, state.enrolledSeq ?? 0),
    ),
    rows: selected.map((row) => ({
      ...row,
      message: {
        ...row.message,
        id: remap(row.message.id),
        ...(row.message.type === "compaction" &&
        typeof row.message.metadata?.keepID === "string" &&
        ids.has(row.message.metadata.keepID as SessionMessage.ID)
          ? { metadata: { ...row.message.metadata, keepID: remap(row.message.metadata.keepID as SessionMessage.ID) } }
          : {}),
      },
    })),
    handoverID: state.handoverID !== undefined && copied.has(state.handoverID) ? remap(state.handoverID) : undefined,
    entries,
    commits,
    imported: state.imported
      .filter((entry) => copied.has(entry.messageID))
      .map((entry) => ({ ...entry, messageID: remap(entry.messageID) })),
    bindings: state.bindings
      .filter(credited)
      .map((entry) => ({ ...entry, assistantMessageID: remap(entry.assistantMessageID) })),
  }
  // The fork copies stored rows, not waiting input, writer records or a staged undo.
  delete snapshot.noticeInbox
  const event: Extract<LifecycleEvent, { type: "fork" }> = {
    type: "fork",
    sessionID: input.sessionID,
    parentID,
    rows: selected.map((row) => [row.message.id, remap(row.message.id)] as const),
  }
  return { snapshot, event }
}
