import { Schema } from "effect"
import { SessionMessage } from "@opencode/schema/session-message"
import type {
  Author,
  CommitInput,
  ContextRecord,
  ImportAuthor,
  ImportCommitInput,
  Normalized,
  Rejection,
  StoredRow,
} from "../../../../plugin/src/effect/acf-context-types.js"
import { contains } from "./intervals.js"
import { userOnly } from "../../../../plugin/src/effect/acf-context.js"

export interface RecordEntry {
  readonly record: ContextRecord
  readonly effective: ContextRecord
  readonly owner: string
  readonly authorMessageID: SessionMessage.ID
  readonly authorSeq: number
  readonly createdSeq: number
  readonly supersedes: readonly string[]
  /** Host integrity (coverage): original carrier anchor; lineage changes applicability, never this stored seq. */
  readonly anchorSeq?: number
  readonly unit?: string
  readonly anchorTime?: SessionMessage.Info["time"]["created"]
  readonly retired?: { readonly reason: "owner" | "closure" | "released" | "content-changed"; readonly rev: number }
}
export interface ValidationInput {
  /**
   * Shared mechanism / host integrity: decoded targets (every row covered by each omit, including keeps), raw anchors,
   * and explicit tool-call/import authors. Direct targets/anchors include their metadata for note classification.
   * Unrelated session bodies need not be decoded.
   * Core supplies the session-wide newest seq, Core-bound author and goal metadata separately.
   */
  readonly rows: readonly StoredRow[]
  readonly entries: readonly RecordEntry[]
  readonly owner: string
  /** Latest cross-owner takeover; limits retirement, not identity, ownership or validation of targets. */
  readonly tenureStart?: number
  readonly newest: number
  /** Host integrity: Core binds the newest non-note row other than an assistant without time.completed. */
  readonly bound?: StoredRow
  /** Host integrity: session-wide kickoff/newest per goalID, excluding notes before extrema selection,
   * not merely the decoded target subset. */
  readonly goals: readonly GoalRow[]
  readonly commits: number
}
export interface GoalRow {
  readonly id: SessionMessage.ID
  readonly seq: number
  readonly goalID: string
}
const id = SessionMessage.ID
const interval = Schema.Struct({ lo: Schema.Number, hi: Schema.Number })
const target = Schema.Struct({
  messageID: id,
  callID: Schema.optional(Schema.String),
  ordinal: Schema.optional(Schema.Number),
})
const base = { id: Schema.NonEmptyString, meta: Schema.optional(Schema.Unknown) }
// Host integrity (coverage): kind, type and same-batch carrier identity are checked together below.
const link = { unit: Schema.optional(Schema.Unknown) }
const record = Schema.Union([
  Schema.Struct({
    ...base,
    ...link,
    kind: Schema.Literal("omit"),
    intervals: Schema.Array(interval),
    keep: Schema.optional(Schema.Array(id)),
  }),
  Schema.Struct({ ...base, kind: Schema.Literal("carrier"), anchor: id, text: Schema.String }),
  Schema.Struct({
    ...base,
    ...link,
    kind: Schema.Literal("replace"),
    target,
    field: Schema.Literals(["text", "tool.input", "tool.output"]),
    value: Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.Unknown)]),
    recoverable: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    ...base,
    ...link,
    kind: Schema.Literal("dropItem"),
    target: Schema.Struct({ messageID: id, callID: Schema.String }),
  }),
  Schema.Struct({ ...base, kind: Schema.Literal("hideCarrier"), carrier: Schema.String }),
])
/** Baseline structural record-body check: unknown kinds and failures of this schema refuse presentation.
 * Extra fields are accepted. This is not an entry-metadata decoder or a future-feature capability envelope,
 * nor revalidation against current targets/authors or already-stored sibling relationships. */
export const decodable = Schema.is(record)
const author = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("tool-call"), messageID: id, callID: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("preparation") }),
  Schema.Struct({ kind: Schema.Literal("operator") }),
  Schema.Struct({ kind: Schema.Literal("import"), anchor: id }),
])
// Shared mechanism: opt-in template validation. ICM-originated default: this tag grammar and its two prefixes.
const template = Schema.Struct({
  emit: Schema.Boolean,
  separator: Schema.String,
  open: Schema.NonEmptyString,
  prefix: Schema.NonEmptyString,
  blockPrefix: Schema.NonEmptyString,
  minDigits: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  close: Schema.NonEmptyString,
})
const batch = Schema.Struct({
  base: Schema.Int,
  author,
  records: Schema.Array(Schema.Unknown),
  retire: Schema.optional(Schema.Array(Schema.String)),
  supersede: Schema.optional(Schema.Array(Schema.Struct({ by: Schema.String, ids: Schema.Array(Schema.String) }))),
  state: Schema.optional(Schema.Struct({ version: Schema.Int, blob: Schema.Unknown })),
  delta: Schema.optional(Schema.Unknown),
  labels: Schema.optional(Schema.Union([template, Schema.Null])),
  groups: Schema.optional(
    Schema.Array(
      Schema.Struct({
        author: Schema.Union([
          Schema.Struct({ messageID: id, callID: Schema.String }),
          Schema.Struct({ messageID: id }),
          Schema.Struct({ legacy: Schema.Literal("own-row") }),
        ]),
        records: Schema.Array(Schema.String),
      }),
    ),
  ),
  labelMap: Schema.optional(
    Schema.Array(Schema.Struct({ messageID: id, ordinal: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) })),
  ),
  dryRun: Schema.optional(Schema.Boolean),
})

/** Host integrity: unfinished assistant/tool, shell or compaction work cannot be edited. */
export const settled = (row: SessionMessage.Info) =>
  row.type === "assistant"
    ? row.time.completed !== undefined &&
      row.content.every(
        (item) => item.type !== "tool" || item.state.status === "completed" || item.state.status === "error",
      )
    : row.type === "shell"
      ? row.status !== "running"
      : row.type === "compaction"
        ? row.status !== "running"
        : true

/** Full-list convenience for the fake; Core can project these three fields from index reads. */
export const goals = (rows: readonly StoredRow[]): GoalRow[] =>
  rows.flatMap((row) =>
    !userOnly(row.message) &&
    (row.message.type === "synthetic" || row.message.type === "user") &&
    row.message.metadata?.source === "goal"
      ? [{ id: row.message.id, seq: row.seq, goalID: String(row.message.metadata.goalID ?? "") }]
      : [],
  )
/** Host integrity: preserve system, agent/model/location switches, compaction, and each goal's kickoff/newest.
 * This is deliberately stricter than upstream's separate skipped-system filter. */
export function keepOnly(
  rows: readonly StoredRow[],
  provided: readonly GoalRow[] = goals(rows),
): ReadonlySet<SessionMessage.ID> {
  const groups = new Map<string, readonly [GoalRow, GoalRow]>()
  const notes = new Set(rows.filter((row) => userOnly(row.message)).map((row) => row.message.id))
  for (const row of provided) {
    if (notes.has(row.id)) continue
    const current = groups.get(row.goalID)
    groups.set(
      row.goalID,
      current ? [row.seq < current[0].seq ? row : current[0], row.seq > current[1].seq ? row : current[1]] : [row, row],
    )
  }
  return new Set([
    ...rows
      .filter((row) =>
        ["system", "agent-switched", "model-switched", "location-switched", "compaction"].includes(row.message.type),
      )
      .map((row) => row.message.id),
    ...[...groups.values()].flatMap((rows) => rows.map((row) => row.id)),
  ])
}

/** Shared mechanism / host integrity: masks derive from all surviving consumers, including masked consumers. */
export const live = (entries: readonly RecordEntry[]) => {
  const masked = new Set(entries.filter((item) => !item.retired).flatMap((item) => item.supersedes))
  return entries.filter((item) => !item.retired && !masked.has(item.record.id))
}

/** Host integrity (coverage): carrier plus every linked record, including retired members; IDs stay record IDs. */
export const unit = (entry: RecordEntry) =>
  entry.unit ?? (entry.record.kind === "carrier" ? entry.record.id : undefined)

/** Pre-tenure persisted records remain readable but cannot be roots or links of either retirement walk.
 * Scope stored entries before adding newly submitted records (which have no durable creation seq yet). */
export function retirementScope(entries: readonly RecordEntry[], ids: readonly string[], tenureStart?: number) {
  if (tenureStart === undefined) return { entries, ids }
  const history = new Set<string>()
  const current = entries.filter((entry) => {
    if (entry.createdSeq >= tenureStart) return true
    history.add(entry.record.id)
    return false
  })
  return { entries: current, ids: ids.filter((id) => !history.has(id)) }
}

/** Shared mechanism / host integrity: all reached consumers, including already-retired ones, excluding roots.
 * Core content-change retirement additionally expands every reached unit; owner retirement must not.
 * This is an attribution walk; validate().closure separately reports only newly retired records. */
export function closure(
  entries: readonly RecordEntry[],
  ids: readonly string[],
  options: { readonly units?: boolean } = {},
): string[] {
  const closed = new Set(ids)
  const groups = new Map<string, string[]>()
  if (options.units)
    for (const entry of entries) {
      const id = unit(entry)
      if (id === undefined) continue
      const members = groups.get(id) ?? []
      members.push(entry.record.id)
      groups.set(id, members)
    }
  const expanded = new Set<string>()
  for (;;) {
    const before = closed.size
    for (const entry of entries) {
      if (entry.supersedes.some((id) => closed.has(id))) closed.add(entry.record.id)
      // ICM-originated default: compress anchoring implicitly consumes carriers inside a retired omit.
      if (
        entry.effective.kind === "carrier" &&
        entries.some(
          (parent) =>
            closed.has(parent.record.id) &&
            parent.effective.kind === "omit" &&
            entry.anchorSeq !== undefined &&
            contains(parent.effective.intervals, entry.anchorSeq),
        )
      )
        closed.add(entry.record.id)
      // Host integrity: a target-content change permanently retires the whole coverage unit.
      const id = options.units && closed.has(entry.record.id) ? unit(entry) : undefined
      if (id !== undefined && !expanded.has(id)) {
        expanded.add(id)
        for (const member of groups.get(id) ?? []) closed.add(member)
      }
    }
    if (before === closed.size) return [...closed].filter((id) => !ids.includes(id))
  }
}

/** Shared mechanism: collect all relevant refusals for an atomic batch; never apply partial acceptance. */
export function validate(input: CommitInput | ImportCommitInput, context: ValidationInput) {
  const rejected: Rejection[] = []
  const normalized: Normalized[] = []
  const errors = new Set<string>()
  const add = (code: Rejection["code"], record?: string, detail?: string) => {
    const key = JSON.stringify([code, record ?? null])
    if (errors.has(key)) return
    errors.add(key)
    rejected.push({ code, ...(record === undefined ? {} : { record }), ...(detail === undefined ? {} : { detail }) })
  }
  if (!Schema.is(batch)(input))
    return {
      rejected: [{ code: "schema" } satisfies Rejection],
      normalized,
      records: [] as RecordEntry[],
      retire: [] as string[],
      closure: [] as string[],
    }
  const byid = new Map(context.rows.map((row) => [row.message.id, row]))
  const newest = context.newest
  const importing = input.author.kind === "import" ? (input as ImportCommitInput) : undefined
  if (importing && !Array.isArray(importing.groups)) add("schema", undefined, "import requires groups")
  const submitted = new Map(input.records.map((item) => [item?.id, item]))
  const historical = new Map<string, { author: ImportAuthor; anchors: readonly SessionMessage.ID[]; group: number }[]>()
  for (const [index, group] of (importing?.groups ?? []).entries()) {
    const anchors = [
      ...new Set(
        group.records.flatMap((id) => {
          const item = submitted.get(id)
          return item?.kind === "carrier" ? [item.anchor] : []
        }),
      ),
    ]
    for (const id of group.records) {
      const entries = historical.get(id) ?? []
      entries.push({ author: group.author, anchors, group: index })
      historical.set(id, entries)
    }
  }
  const protecteds = keepOnly(context.rows, context.goals)
  const getAuthor = (
    value: Author | { readonly messageID: SessionMessage.ID; readonly callID?: string },
    own?: SessionMessage.ID,
  ) => {
    const messageID =
      "kind" in value
        ? value.kind === "import"
          ? value.anchor
          : value.kind === "tool-call"
            ? value.messageID
            : context.bound?.message.id
        : value.messageID
    const row =
      own === undefined && "kind" in value && (value.kind === "operator" || value.kind === "preparation")
        ? context.bound
        : byid.get(own ?? messageID!)
    const callID = "callID" in value ? value.callID : undefined
    if (
      !row ||
      (callID !== undefined &&
        (row.message.type !== "assistant" ||
          !row.message.content.some((item) => item.type === "tool" && item.id === callID)))
    )
      return undefined
    return { row, strict: callID !== undefined }
  }
  // Host integrity: host author/target positions are undo-consistent, not owner-selected eligibility policy.
  if (!getAuthor(input.author)) add("unknown-author")
  if (input.author.kind === "import" && (context.commits > 0 || live(context.entries).length > 0))
    add("import-not-empty")
  if (
    input.author.kind !== "import" &&
    (("groups" in input && input.groups !== undefined) ||
      ("labelMap" in input && input.labelMap !== undefined) ||
      ("dryRun" in input && input.dryRun !== undefined))
  )
    add("schema", undefined, "import-only fields")
  // Shared mechanism / host integrity: retirement and supersession cannot cross owners.
  const known = new Map(context.entries.map((entry) => [entry.record.id, entry]))
  const retire = input.retire ?? []
  for (const id of retire) {
    if (!known.has(id)) add("unknown-target", id)
    if (known.has(id) && known.get(id)!.owner !== context.owner) add("not-owner", id)
  }
  for (const link of input.supersede ?? [])
    for (const id of link.ids) {
      if (id === link.by) add("schema", link.by, "a record cannot supersede itself")
      if (!known.has(id) && !submitted.has(id)) add("unknown-target", id)
      if (known.has(id) && known.get(id)!.owner !== context.owner) add("not-owner", id)
    }
  const ids = new Set<string>()
  const records: RecordEntry[] = []
  for (const item of input.records) {
    if (!Schema.is(record)(item as unknown)) {
      add("schema", typeof item?.id === "string" ? item.id : undefined)
      continue
    }
    // Host integrity: permanent record identity and same-commit coverage-group validity.
    if (ids.has(item.id) || known.has(item.id)) add("duplicate-id", item.id)
    ids.add(item.id)
    const supplied = item as { readonly unit?: unknown }
    const linked = typeof supplied.unit === "string" ? submitted.get(supplied.unit) : undefined
    if ("unit" in supplied && item.kind !== "omit" && item.kind !== "replace" && item.kind !== "dropItem")
      add("schema", item.id, "unit is only valid on omit, replace and dropItem")
    if (supplied.unit !== undefined && (!linked || linked.kind !== "carrier"))
      add("schema", item.id, "unit must name a carrier new in this commit")
    if (supplied.unit !== undefined && item.kind === "replace" && item.recoverable)
      add("schema", item.id, "a recoverable replacement cannot belong to a unit")
    // All new records acquire context.owner below; a unit cannot cross owners. A self-reference on an
    // allowed kind necessarily names a non-carrier, while a carrier's own unit field is forbidden above.
    const groups = historical.get(item.id) ?? []
    if (input.author.kind === "import" && groups.length !== 1)
      add("unknown-author", item.id, "one historical group required")
    const group = groups[0]
    // ICM-originated default: the v1 converter's legacy own-row grouping and range-position exception.
    const legacy = group && "legacy" in group.author
    if (legacy && group.anchors.length > 1) {
      add("schema", item.id, "legacy unit requires one anchor; split different-anchor units into groups")
      continue
    }
    if (
      legacy &&
      !group.anchors.length &&
      item.kind === "omit" &&
      (item.intervals.some((range) => range.lo !== range.hi) ||
        new Set(item.intervals.map((range) => range.lo)).size !== 1)
    ) {
      add("schema", item.id, "carrier-less legacy omission must target one row")
      continue
    }
    const own = legacy
      ? (group.anchors[0] ??
        (item.kind === "replace" || item.kind === "dropItem"
          ? item.target.messageID
          : item.kind === "omit"
            ? context.rows.find((row) => contains(item.intervals, row.seq) && !item.keep?.includes(row.message.id))
                ?.message.id
            : undefined))
      : undefined
    if (legacy && !own) add("unknown-author", item.id, "own-row requires a carrier or whole-row omission")
    const bound = group && !("legacy" in group.author) ? getAuthor(group.author) : getAuthor(input.author, own)
    const range = legacy && group.anchors.length > 0 && item.kind === "omit"
    if (!bound) add("unknown-author", item.id)
    const targets =
      item.kind === "omit"
        ? context.rows.filter((row) => contains(item.intervals, row.seq))
        : item.kind === "carrier"
          ? [byid.get(item.anchor)].filter((row): row is StoredRow => row !== undefined)
          : item.kind === "replace" || item.kind === "dropItem"
            ? [byid.get(item.target.messageID)].filter((row): row is StoredRow => row !== undefined)
            : []
    // Host integrity: a carrier has a raw settled anchor and non-empty text; omits name whole rows.
    if (item.kind === "carrier" && !targets.length) add("anchor-absent", item.id)
    if (item.kind === "carrier" && !item.text.trim()) add("empty-carrier", item.id)
    if ((item.kind === "replace" || item.kind === "dropItem") && !targets.length) add("unknown-target", item.id)
    // Notes are transparent to interval coverage, not keep-only rows. Shape decoding still comes first;
    // after resolution this refusal precedes (and does not suppress) position/tool/field refusals below.
    if (
      (item.kind === "carrier" || item.kind === "replace" || item.kind === "dropItem") &&
      targets.some((row) => userOnly(row.message))
    )
      add("keep-only-target", item.id)
    if (item.kind === "omit") {
      if (
        !item.intervals.length ||
        item.intervals.some((range) => range.lo > range.hi || !Number.isFinite(range.lo) || !Number.isFinite(range.hi))
      )
        add("schema", item.id)
      if (item.intervals.some((range) => !Number.isInteger(range.lo) || !Number.isInteger(range.hi)))
        add("split-row", item.id)
      if (
        item.intervals.some((interval) =>
          range
            ? interval.hi > newest
            : bound && (bound.strict ? interval.hi >= bound.row.seq : interval.hi > bound.row.seq),
        )
      )
        add("after-author", item.id)
      if (!targets.length) add("unknown-target", item.id)
      for (const id of item.keep ?? [])
        if (!byid.has(id) || !targets.some((row) => row.message.id === id)) add("unknown-target", item.id, `keep:${id}`)
      // Host integrity: spanning omissions are normalized to keep host-protected rows.
      const kept = targets
        .filter((row) => protecteds.has(row.message.id) && !item.keep?.includes(row.message.id))
        .map((row) => row.message.id)
      if (kept.length) normalized.push({ record: item.id, kept })
    }
    if (item.kind === "hideCarrier") {
      const carrier = [...context.entries.map((entry) => entry.record), ...input.records].find(
        (candidate) => candidate.id === item.carrier,
      )
      if (!carrier || carrier.kind !== "carrier") add("unknown-target", item.id)
      const existing = known.get(item.carrier)
      const anchor = carrier?.kind === "carrier" ? byid.get(carrier.anchor) : undefined
      if (anchor) targets.push(anchor)
      if (existing && existing.owner !== context.owner) add("not-owner", item.id)
    }
    const message = targets[0]?.message
    // Host integrity: only a completed non-native summary widens the keep-only text-replacement surface.
    const summary =
      item.kind === "replace" &&
      item.field === "text" &&
      message?.type === "compaction" &&
      message.status === "completed" &&
      message.native?.messages === undefined
    for (const row of targets) {
      if (!settled(row.message)) add("not-settled", item.id)
      if (!range && bound && (bound.strict ? row.seq >= bound.row.seq : row.seq > bound.row.seq))
        add("after-author", item.id)
      if ((item.kind === "replace" || item.kind === "dropItem") && protecteds.has(row.message.id) && !summary)
        add("keep-only-target", item.id)
    }
    if (item.kind === "dropItem" || item.kind === "replace") {
      const tool =
        message?.type === "assistant"
          ? message.content.find((part) => part.type === "tool" && part.id === item.target.callID)
          : undefined
      // Host integrity: reasoning and provider-owned/hosted content are whole-row only; local results must be terminal.
      if (item.kind === "dropItem" || item.field.startsWith("tool.")) {
        if (!tool) add("unknown-target", item.id)
        if (
          !tool ||
          tool.type !== "tool" ||
          tool.executed === true ||
          !["completed", "error"].includes(tool.state.status)
        )
          add("not-local-terminal", item.id)
      }
      if (item.kind === "replace") {
        const supplied = item as { readonly recoverable?: unknown }
        if (item.field.startsWith("tool.") && (item.target.callID === undefined || item.target.ordinal !== undefined))
          add("schema", item.id, "tool replacement requires callID and no ordinal")
        if (item.field === "text" && item.target.callID !== undefined)
          add("schema", item.id, "text replacement has no callID")
        if (summary && item.target.ordinal !== undefined)
          add("schema", item.id, "summary compaction replacement has no ordinal")
        // ICM-originated default: Q-AF requires a unit even for a non-empty summary rewrite.
        if (summary && item.unit === undefined) add("schema", item.id, "summary compaction replacement requires unit")
        if (item.field === "tool.input" && supplied.recoverable !== undefined)
          add("schema", item.id, "only text and tool output can be recoverable")
        if (
          item.field === "text" &&
          (message?.type === "user" || message?.type === "synthetic") &&
          item.target.ordinal !== undefined
        )
          add("schema", item.id, "single-text row has no ordinal")
        if (item.field === "text") {
          if (message?.type === "assistant") {
            if (item.target.ordinal === undefined) add("schema", item.id, "assistant text requires an absolute ordinal")
            if (item.target.ordinal !== undefined && message.content[item.target.ordinal]?.type !== "text")
              add("unknown-target", item.id)
          }
          if (!message || (message.type !== "assistant" && !("text" in message) && !summary))
            add("unknown-target", item.id)
        }
        if (item.field === "tool.input" ? typeof item.value === "string" : typeof item.value !== "string")
          add("schema", item.id, "replacement value type")
      }
    }
    const effective =
      item.kind === "omit"
        ? {
            ...item,
            keep: [
              ...new Set([...(item.keep ?? []), ...(normalized.find((entry) => entry.record === item.id)?.kept ?? [])]),
            ],
          }
        : item
    if (bound)
      records.push({
        record: item,
        effective,
        owner: context.owner,
        authorMessageID: bound.row.message.id,
        authorSeq: bound.row.seq,
        createdSeq: 0,
        supersedes: input.supersede?.filter((entry) => entry.by === item.id).flatMap((entry) => entry.ids) ?? [],
        ...(item.kind === "carrier"
          ? { anchorSeq: targets[0]?.seq, anchorTime: targets[0]?.message.time.created }
          : (item.kind === "omit" || item.kind === "replace" || item.kind === "dropItem") &&
              typeof supplied.unit === "string"
            ? { unit: supplied.unit, anchorSeq: linked?.kind === "carrier" ? byid.get(linked.anchor)?.seq : undefined }
            : {}),
      })
  }
  const created = new Map(records.map((entry) => [entry.record.id, entry]))
  for (const entry of records) {
    if (entry.unit === undefined) continue
    const carrier = created.get(entry.unit)
    if (
      !carrier ||
      entry.authorMessageID !== carrier.authorMessageID ||
      (importing && historical.get(entry.record.id)?.[0]?.group !== historical.get(entry.unit)?.[0]?.group)
    )
      add("schema", entry.record.id, "a unit shares its carrier's author and import group")
  }
  for (const group of importing?.groups ?? [])
    for (const id of group.records) if (!submitted.has(id)) add("unknown-target", id, "import group")
  for (const link of input.supersede ?? [])
    if (!ids.has(link.by)) add("unknown-target", link.by, "superseder must be new")
  // Shared mechanism / host integrity: supersede cycles are refused; iterative Kahn traversal handles large imports.
  const graph = new Map([...ids].map((id) => [id, new Set<string>()]))
  const incoming = new Map([...ids].map((id) => [id, 0]))
  for (const link of input.supersede ?? [])
    for (const id of link.ids) {
      const edges = graph.get(link.by)
      if (id === link.by || !edges || !graph.has(id) || edges.has(id)) continue
      edges.add(id)
      incoming.set(id, incoming.get(id)! + 1)
    }
  const ready = [...ids].filter((id) => incoming.get(id) === 0)
  const visited = { count: 0 }
  for (const id of ready) {
    visited.count++
    for (const next of graph.get(id)!) {
      incoming.set(next, incoming.get(next)! - 1)
      if (incoming.get(next) === 0) ready.push(next)
    }
  }
  if (visited.count !== ids.size) add("schema", undefined, "supersede cycle among new records")
  // Host integrity: only a NEW record may not collide. Revert or fork can leave two stored live siblings: a target-lived withholding
  // beside a predecessor whose retirement was undone or not copied. Same-field replacements apply in commit order;
  // an existing live dropItem still removes its whole call, regardless of replacement age.
  const fresh = new Set(records.map((entry) => entry.record.id))
  const touched = new Set(
    records.flatMap((entry) =>
      entry.record.kind === "replace" || entry.record.kind === "dropItem" ? [entry.record.target.messageID] : [],
    ),
  )
  const candidates = live([...context.entries.filter((entry) => !retire.includes(entry.record.id)), ...records])
  const siblings = new Set<string>()
  for (const entry of candidates) {
    const item = entry.record
    if (item.kind !== "replace" && item.kind !== "dropItem") continue
    if (!touched.has(item.target.messageID)) continue
    const message = byid.get(item.target.messageID)?.message
    const target =
      item.kind === "dropItem" || item.field.startsWith("tool.")
        ? ["call", item.target.callID]
        : item.field === "text" && message?.type === "assistant"
          ? ["ordinal", item.target.ordinal]
          : ["row"]
    const fields = item.kind === "dropItem" ? ["tool.input", "tool.output"] : [item.field]
    for (const field of fields) {
      const key = JSON.stringify([item.target.messageID, target, field])
      if (siblings.has(key) && fresh.has(item.id)) add("duplicate-sibling", item.id)
      siblings.add(key)
    }
  }
  // ICM-originated default: imported v1 numbering is unique and frozen inside its historical cut.
  const map = new Set<string>()
  const ordinals = new Set<number>()
  for (const label of importing?.labelMap ?? []) {
    const row = byid.get(label.messageID)
    if (!row) add("unknown-target", undefined, "label map")
    if (map.has(label.messageID) || ordinals.has(label.ordinal)) add("schema", undefined, "duplicate label map")
    map.add(label.messageID)
    ordinals.add(label.ordinal)
  }
  const scope = retirementScope(context.entries, retire, context.tenureStart)
  const reached = closure([...scope.entries, ...records], scope.ids)
  const previous = new Set(scope.entries.filter((entry) => entry.retired).map((entry) => entry.record.id))
  return {
    rejected,
    normalized,
    records,
    /** Apply every reached stamp, including earlier-author re-attribution of an already-retired consumer. */
    retire: [...new Set([...scope.ids, ...reached])],
    closure: reached.filter((id) => !previous.has(id)),
  }
}
