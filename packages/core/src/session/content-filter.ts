export * as SessionContentFilter from "./content-filter.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import type { ConfigExperimental } from "@opencode/schema/config/experimental"
import type { SessionError } from "@opencode/schema/session-error"
import { and, asc, eq, gte, ne, or, sql } from "drizzle-orm"
import { Context, Effect, Layer, Option, Schema } from "effect"
import type { Database } from "../database/database.js"
import { State } from "../state.js"
import { SessionInbox } from "./inbox.js"
import { SessionNotice } from "./notice.js"
import { SessionRecentText } from "./recent-text.js"
import type { SessionSchema } from "./schema.js"
import { SessionMessageTable } from "./sql.js"

// ACF content-filter recovery (CP-ocp-053, RECOV-01), the v2 port of v1's CP-ocp-045/047/049. When a configured model's
// response is refused by the provider's content filter, the runner retries it with a stored notice and, at the
// configured count, continues on a paired fallback model. The policy is CP-049's, unchanged. One fold (`episode`) over
// the session's stored rows defines the phase; serving at load and the decision at a refusal project from it.

type DatabaseService = Database.Interface["db"]

// ── Settings ──────────────────────────────────────────────────────────────

export type Setting = ConfigExperimental.ContentFilterFallback
export type Settings = { setting: Setting | undefined }
export type Editor = { configure: (setting: Setting) => void }
export interface Interface extends State.Transformable<Editor> {
  readonly get: () => Readonly<Settings>
}
export class Service extends Context.Service<Service, Interface>()("@opencode/SessionContentFilter") {}

export const layer = Layer.sync(Service, () => {
  const state = State.create<Settings, Editor>({
    name: "session-content-filter",
    initial: () => ({ setting: undefined }),
    editor: (settings) => ({
      configure: (setting) => {
        settings.setting = setting
      },
    }),
  })
  return Service.of({ get: state.get, transform: state.transform, reload: state.reload })
})

export const node = makeLocationNode({ service: Service, layer, deps: [] })

// ── Keys, defaults and texts (byte-identical to v1 content-filter-fallback.ts at e4c62d309f) ──

/** Metadata key of a retry or switch record. */
export const KEY = "content_filter"
/** A child's deliberate selection on its admitted resume prompt, set by the delegation plugin (C-9). */
export const SELECTION_KEY = "task_model_selection"
/** A root client's deliberate same-model selection, `{ providerID, modelID }`, on the user's own prompt (C-10). */
export const ROOT_SELECTION_KEY = "content_filter_selection"
/** Producer of OpenCode's own stored notices (CP-ocp-060). */
export const PRODUCER = "opencode"
const REPEAT = 4
// CP-ocp-049: the post-return threshold is min(repeat, RETURNED).
const RETURNED = 3
const WINDOW_SECONDS = 600

export const BLOCKED = "The response was blocked by the provider's content filter"
export const ENDED = "has no fallback model, so the turn ends"

/** The error text of a blocked response: the action first, so it survives truncation in Task evidence. */
export function errorText(input: { action?: string; category?: string; explanation?: string }) {
  const extra = [
    input.action,
    input.category ? `Category: ${input.category}.` : undefined,
    input.explanation
      ? `Anthropic's explanation: ${input.explanation.replaceAll(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 400)}`
      : undefined,
  ].filter((item) => item !== undefined)
  return extra.length === 0 ? BLOCKED : `${BLOCKED}. ${extra.join(" ")}`
}

/** The text of a retry or switch record, read by the model in place of its blocked response. */
export function notice(category?: string, sticky?: string) {
  const named = category && /^[a-z0-9_]+$/i.test(category) ? ` (category: ${category})` : ""
  const until = sticky ? ` This session will continue on ${sticky} until the user selects a model.` : ""
  return `Anthropic's content filter blocked your last response${named}, so it was discarded. Continue working, using your discretion to stay productive while avoiding further blocks.${until}`
}

export const texts = {
  retry: (count: number, repeat: number) => `Retrying automatically (${count} of ${repeat - 1}).`,
  switched: (input: { fallback: string; stays: boolean; child: boolean }) => {
    if (input.child) return `Continuing this subagent on ${input.fallback}.`
    if (input.stays) return `Continuing this session on ${input.fallback} until you select a model.`
    return `Continuing this turn on ${input.fallback}.`
  },
  newer: "Continuing with the newer message.",
  fallback: (model: string, selected: string) => `${model} was already the fallback for ${selected}, so the turn ends.`,
  ended: (selected: string, count: number) =>
    `${selected} ${ENDED}${count > 1 ? `: it was blocked ${count} times and its automatic retries are used up` : ""}. Assess how to proceed.`,
}

export const toasts = {
  retry: (agent: string, selected: string, count: number, repeat: number) =>
    `${agent}: Anthropic's content filter blocked ${selected}. Retrying (${count} of ${repeat - 1}).`,
  switched: (agent: string, selected: string, fallback: string, session: boolean) =>
    `${agent}: Anthropic's content filter blocked ${selected}. Continuing on ${fallback}${session ? " until you select a model" : ""}.`,
  newer: (agent: string, selected: string) =>
    `${agent}: Anthropic's content filter blocked ${selected}. Continuing with the newer message.`,
}

// ── Plan ──────────────────────────────────────────────────────────────────

export interface Ref {
  readonly providerID: string
  readonly id: string
}

/** The configured plan for a selected model, before its fallback is resolved. */
export interface Configured {
  readonly fallback?: Ref
  readonly repeat: number
  readonly windowMs: number
}

const parseRef = (value: string): Ref | undefined => {
  const end = value.indexOf("/")
  if (end <= 0 || end === value.length - 1) return undefined
  return { providerID: value.slice(0, end), id: value.slice(end + 1) }
}

/** The pair or retry-only entry for `selected`; an invalid fallback reference has no plan. */
export function configured(setting: Setting | undefined, selected: Ref): Configured | undefined {
  if (!setting) return undefined
  const key = `${selected.providerID}/${selected.id}`
  const repeat = setting.repeat ?? REPEAT
  const windowMs = (setting.window_seconds ?? WINDOW_SECONDS) * 1000
  const target = setting.models[key]
  if (target === undefined) return setting.retry_only?.includes(key) ? { repeat, windowMs } : undefined
  const fallback = parseRef(target)
  return fallback ? { fallback, repeat, windowMs } : undefined
}

// ── Rows and the fold ─────────────────────────────────────────────────────

// CP-080: source facts for imported v1 rows, not a cached phase or invented native selection.
export const LEGACY_KEY = "v1_content_filter"
export const Legacy = Schema.Struct({
  version: Schema.Literal(1),
  model: Schema.Struct({ providerID: Schema.String, id: Schema.String }),
  ordinary: Schema.Boolean,
  returnable: Schema.Boolean,
  selection: Schema.Boolean,
  taskSelection: Schema.Boolean,
  action: Schema.optional(Schema.Literals(["retry", "switch"])),
})
export type Legacy = typeof Legacy.Type
const decodeLegacy = Schema.decodeUnknownOption(Legacy)

/** The fields of a stored row the fold reads (P-4). */
export interface Row {
  readonly seq: number
  readonly id: string
  readonly type: string
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly model?: Ref
  readonly previous?: Ref
  readonly finish?: string
  readonly error?: string
  readonly status?: string
  readonly created: number
  readonly completed?: number
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const json = (value: unknown): unknown => {
  if (typeof value !== "string") return value ?? undefined
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}
const ref = (value: unknown): Ref | undefined => {
  const parsed = json(value)
  return record(parsed) && typeof parsed.providerID === "string" && typeof parsed.id === "string"
    ? { providerID: parsed.providerID, id: parsed.id }
    : undefined
}

/**
 * Every non-assistant row over the full history, plus assistant rows at or after the latest completed compaction, in
 * `seq` order, projected to the fields the fold reads. Pre-compaction assistants never count (P-4).
 */
export const rows = Effect.fn("SessionContentFilter.rows")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const compaction = yield* db
    .select({ seq: sql<number>`max(${SessionMessageTable.seq})` })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "compaction"),
        sql`json_extract(${SessionMessageTable.data}, '$.status') = 'completed'`,
      ),
    )
    .get()
    .pipe(Effect.orDie)
  const floor = compaction?.seq ?? 0
  const found = yield* db
    .select({
      seq: SessionMessageTable.seq,
      id: SessionMessageTable.id,
      type: SessionMessageTable.type,
      created: SessionMessageTable.time_created,
      metadata: sql<unknown>`json_extract(${SessionMessageTable.data}, '$.metadata')`,
      model: sql<unknown>`json_extract(${SessionMessageTable.data}, '$.model')`,
      previous: sql<unknown>`json_extract(${SessionMessageTable.data}, '$.previous')`,
      finish: sql<unknown>`json_extract(${SessionMessageTable.data}, '$.finish')`,
      error: sql<unknown>`json_extract(${SessionMessageTable.data}, '$.error.message')`,
      status: sql<unknown>`json_extract(${SessionMessageTable.data}, '$.status')`,
      completed: sql<unknown>`json_extract(${SessionMessageTable.data}, '$.time.completed')`,
    })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        or(ne(SessionMessageTable.type, "assistant"), gte(SessionMessageTable.seq, floor)),
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  return found.map((row): Row => {
    const metadata = json(row.metadata)
    return {
      seq: row.seq,
      id: row.id,
      type: row.type,
      metadata: record(metadata) ? metadata : undefined,
      model: ref(row.model),
      previous: ref(row.previous),
      finish: typeof row.finish === "string" ? row.finish : undefined,
      error: typeof row.error === "string" ? row.error : undefined,
      status: typeof row.status === "string" ? row.status : undefined,
      created: row.created,
      completed: typeof row.completed === "number" ? row.completed : undefined,
    }
  })
})

const same = (a: Ref | undefined, b: Ref) => a !== undefined && a.providerID === b.providerID && a.id === b.id

const notice_ = (row: Pick<Row, "type" | "metadata">) => SessionNotice.is(row)
const ordinary = (row: Row) => row.type === "user"
const changes = (row: Row) =>
  row.type === "model-switched" && (row.previous === undefined || !same(row.model, row.previous))
const USER_SOURCES = new Set(["subagent", "shell", "background"])
const userSynthetic = (row: Pick<Row, "type" | "metadata">) =>
  row.type === "synthetic" && !notice_(row) && USER_SOURCES.has(String(row.metadata?.source))
const returnable = (row: Row) =>
  ordinary(row) ||
  row.type === "skill" ||
  (row.type === "shell" && row.metadata?.background !== true) ||
  userSynthetic(row)
const switchRecord = (row: Row) => {
  if (row.type !== "synthetic") return undefined
  const value = row.metadata?.[KEY]
  if (!record(value) || value.action !== "switch") return undefined
  return { selected: ref(value.selected), basis: typeof value.basis === "number" ? value.basis : null }
}

export interface Episode {
  readonly switches: number
  readonly returned: boolean
  readonly phase: "none" | "first" | "returned" | "sticky" | "child"
  readonly serving: boolean
  /** The count starts after this `seq`. */
  readonly floor: number
  /** The `seq` of the latest model-changing selection row, which a switch record names as its basis. */
  readonly basis: number | null
}

/**
 * CP-049 C-1, normative (CP-053 §3.5.1): one fold over the session's rows for the selected model `M`. Only the block
 * count uses the compaction floor; the phase reads every record, including those a completed compaction hides.
 */
export function episode(input: {
  readonly rows: ReadonlyArray<Row>
  readonly child: boolean
  readonly selected: Ref
  /** The selected model's request ID, which an ended record's error text names. */
  readonly apiID: string
}): Episode {
  const M = input.selected
  const selection = (row: Row) => {
    if (!ordinary(row)) return false
    if (input.child) return row.metadata?.[SELECTION_KEY] !== undefined
    const value = row.metadata?.[ROOT_SELECTION_KEY]
    return record(value) && value.providerID === M.providerID && value.modelID === M.id
  }
  const ended = (row: Row) =>
    row.type === "assistant" &&
    same(row.model, M) &&
    row.finish === "content-filter" &&
    row.error?.startsWith(`${BLOCKED}. ${input.apiID} ${ENDED}`) === true
  let switches = 0
  let returned = false
  let floor = 0
  let last: number | null = null
  let compaction = 0
  for (const row of input.rows) {
    const legacy =
      row.metadata?.[LEGACY_KEY] === undefined
        ? undefined
        : Option.getOrUndefined(decodeLegacy(row.metadata[LEGACY_KEY]))
    if ((row.type === "model-switched" && !same(row.model, M)) || (legacy?.ordinary && !same(legacy.model, M))) {
      switches = 0
      returned = false
      floor = row.seq
    }
    const recorded: { selected: Ref | undefined; basis: number | null } | undefined = legacy
      ? legacy.action === "switch"
        ? { selected: legacy.model, basis: last }
        : undefined
      : switchRecord(row)
    if (recorded && same(recorded.selected, M) && recorded.basis === last) {
      switches += 1
      returned = false
      floor = row.seq
    } else if (
      switches >= 1 &&
      (legacy ? (input.child ? legacy.taskSelection : legacy.selection && same(legacy.model, M)) : selection(row))
    ) {
      switches = 0
      returned = false
      floor = row.seq
    } else if (switches >= 1 && (legacy ? legacy.returnable : returnable(row))) returned = true
    if (ended(row)) floor = row.seq
    if (row.type === "compaction" && row.status === "completed") compaction = row.seq
    if (changes(row)) last = row.seq
  }
  const phase = input.child
    ? switches >= 1
      ? "child"
      : "none"
    : switches >= 2
      ? "sticky"
      : switches === 1
        ? returned
          ? "returned"
          : "first"
        : "none"
  return {
    switches,
    returned,
    phase,
    serving: phase === "child" || phase === "sticky" || phase === "first",
    floor: Math.max(floor, compaction),
    basis: last,
  }
}

export type Action = "retry" | "switch"

/**
 * §3.5.1's count and action. The current refusal is counted explicitly: its failure is not stored yet. A prior block
 * counts when it is within the window of now, or when the selected model got no response through since.
 */
export function decide(input: {
  readonly rows: ReadonlyArray<Row>
  readonly child: boolean
  readonly selected: Ref
  readonly apiID: string
  readonly plan: Configured
  readonly now: number
}) {
  const current = episode(input)
  const after = input.rows.filter((row) => row.seq > current.floor)
  const own = (row: Row) => row.type === "assistant" && same(row.model, input.selected)
  const through = (row: Row) =>
    own(row) &&
    row.finish !== undefined &&
    row.finish !== "content-filter" &&
    row.finish !== "error" &&
    row.error === undefined
  const count =
    1 +
    after.filter(
      (row, index) =>
        own(row) &&
        row.finish === "content-filter" &&
        (input.now - (row.completed ?? row.created) <= input.plan.windowMs || !after.slice(index + 1).some(through)),
    ).length
  const repeat =
    !input.child && input.plan.fallback && current.switches >= 1
      ? Math.min(input.plan.repeat, RETURNED)
      : input.plan.repeat
  const action: Action = count >= repeat ? "switch" : "retry"
  return {
    action,
    count,
    repeat,
    stays: action === "switch" && (input.child || current.switches >= 1),
    basis: current.basis,
  }
}

// ── Newer input (§3.5.2, P-16) ─────────────────────────────────────────────

/**
 * Whether user-originated input arrived that the refused request did not read: a steered prompt or user-originated
 * synthetic waiting in the inbox, or a direct skill or shell row stored above the request's history watermark.
 */
export const newer = Effect.fn("SessionContentFilter.newer")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  watermark: number,
  rows: ReadonlyArray<Row>,
) {
  const waiting = yield* SessionInbox.list(db, sessionID)
  const steered = waiting.some(
    (item) =>
      item.delivery === "steer" &&
      (item.type === "user" ||
        (item.type === "synthetic" &&
          !SessionNotice.pending(item) &&
          userSynthetic({ type: "synthetic", metadata: item.payload.metadata }))),
  )
  if (steered) return true
  return rows.some(
    (row) =>
      row.seq > watermark && (row.type === "skill" || (row.type === "shell" && row.metadata?.background !== true)),
  )
})

// ── Refused content (§3.7) ────────────────────────────────────────────────

/** An assistant whose response the content filter refused; one predicate for every serializer. */
export const refused = SessionRecentText.refused

// ── Decision at a refusal (§3.5.2) ─────────────────────────────────────────

export type Decision =
  | { readonly action: "end"; readonly error: SessionError.Error }
  | {
      readonly action: "newer"
      readonly error: SessionError.Error
      readonly toast: string
    }
  | {
      readonly action: Action
      readonly error: SessionError.Error
      readonly toast: string
      readonly duration: number
      readonly text: string
      readonly metadata: Record<string, unknown>
    }

export interface Resolved {
  readonly ref: Ref
  readonly apiID: string
}

export const refusal = Effect.fn("SessionContentFilter.refusal")(function* (input: {
  readonly db: DatabaseService
  readonly sessionID: SessionSchema.ID
  readonly child: boolean
  readonly agent: string
  readonly selected: Resolved
  readonly served: Resolved
  readonly plan: (Configured & { readonly resolved?: Resolved }) | undefined
  readonly watermark: number
  readonly refused: string
  readonly upstream: SessionError.Error
  readonly category?: string
  readonly explanation?: string
  readonly now: number
}) {
  const error = (action: string): SessionError.Error => ({
    type: input.upstream.type,
    message: errorText({ action, category: input.category, explanation: input.explanation }),
  })
  // 1. No plan: upstream's text and terminal end (P-7).
  if (!input.plan) return { action: "end", error: input.upstream } satisfies Decision as Decision
  // 2. The fallback itself was refused.
  if (input.plan.resolved && same(input.served.ref, input.plan.resolved.ref))
    return {
      action: "end",
      error: error(texts.fallback(input.served.apiID, input.selected.apiID)),
    } satisfies Decision as Decision
  const rows_ = yield* rows(input.db, input.sessionID)
  // 3. Newer input: answered instead of retried; the refusal still counts.
  if (yield* newer(input.db, input.sessionID, input.watermark, rows_))
    return {
      action: "newer",
      error: error(texts.newer),
      toast: toasts.newer(input.agent, input.selected.apiID),
    } satisfies Decision as Decision
  // 4. Retry, switch, or end a retry-only plan.
  const decided = decide({
    rows: rows_,
    child: input.child,
    selected: input.selected.ref,
    apiID: input.selected.apiID,
    plan: input.plan,
    now: input.now,
  })
  const marker = {
    stored_notice: { producer: PRODUCER, key: `content-filter:${input.refused}`, kind: "event" as const },
  }
  if (decided.action === "retry")
    return {
      action: "retry",
      error: error(texts.retry(decided.count, decided.repeat)),
      toast: toasts.retry(input.agent, input.selected.apiID, decided.count, decided.repeat),
      duration: 8_000,
      text: notice(input.category),
      metadata: {
        [KEY]: { action: "retry", selected: input.selected.ref, basis: decided.basis },
        ...marker,
      },
    } satisfies Decision as Decision
  const fallback = input.plan.resolved
  if (!fallback)
    return {
      action: "end",
      error: error(texts.ended(input.selected.apiID, decided.count)),
    } satisfies Decision as Decision
  const sticky = decided.stays && !input.child
  return {
    action: "switch",
    error: error(texts.switched({ fallback: fallback.apiID, stays: decided.stays, child: input.child })),
    toast: toasts.switched(input.agent, input.selected.apiID, fallback.apiID, sticky),
    duration: 10_000,
    text: notice(input.category, sticky ? fallback.apiID : undefined),
    metadata: {
      [KEY]: { action: "switch", selected: input.selected.ref, basis: decided.basis, fallback: fallback.ref },
      ...marker,
    },
  } satisfies Decision as Decision
})
