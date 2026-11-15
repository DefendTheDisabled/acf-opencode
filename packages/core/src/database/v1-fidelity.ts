export * as V1Fidelity from "./v1-fidelity.js"

import { formatPatch, parsePatch } from "diff"
import path from "node:path"
import { Option, Schema } from "effect"
import { SessionV1 } from "@opencode/schema/session-v1"
import { Model } from "@opencode/schema/model"
import { FileDiff } from "@opencode/schema/file-diff"
import { PersistedRevert } from "@opencode/schema/session-revert"
import { RelativePath } from "../schema.js"
import { DelegationProfile } from "../acf/delegation/profile.js"
import { SessionContentFilter } from "../session/content-filter.js"

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
export const json = (value: unknown) => (typeof value === "string" ? Option.getOrUndefined(decode(value)) : value)
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Validate raw legacy columns before migration mutates history; never include marker contents in an error. */
export function validateReverts(rows: ReadonlyArray<{ readonly id: string; readonly revert: unknown }>) {
  const markers = rows.map((row) => ({ id: row.id, value: json(row.revert) })).filter((row) => row.value !== null)
  const decode = Schema.decodeUnknownOption(PersistedRevert)
  const invalid = markers.filter((row) => Option.isNone(decode(row.value))).map((row) => row.id)
  if (invalid.length)
    throw new Error(`Invalid legacy revert markers in ${invalid.length} session(s): ${invalid.join(", ")}`)
  return markers.length
}

export const reportKey = (id: string) => `migration.v1-v2.report:${id}`

export const Report = Schema.Struct({
  version: Schema.Literal(1),
  source: Schema.Struct({ messages: Schema.Number, parts: Schema.Number }),
  output: Schema.Number,
  counts: Schema.Record(Schema.String, Schema.Number),
  examples: Schema.Array(
    Schema.Struct({
      reason: Schema.String,
      messageID: Schema.optional(Schema.String),
      partID: Schema.optional(Schema.String),
    }),
  ),
  total: Schema.Number,
  attention: Schema.Number,
  truncated: Schema.Boolean,
})
export type Report = typeof Report.Type
export function accounting(messages: number, parts: number, previous?: Report) {
  const counts: Record<string, number> = { ...previous?.counts }
  const examples: Array<{ reason: string; messageID?: string; partID?: string }> = [...(previous?.examples ?? [])]
  let total = previous?.total ?? 0
  let attention = previous?.attention ?? 0
  return {
    add(reason: string, messageID?: string, partID?: string) {
      counts[reason] = (counts[reason] ?? 0) + 1
      total++
      if (routine.has(reason)) return
      attention++
      if (examples.length < 20)
        examples.push({ reason, ...(messageID ? { messageID } : {}), ...(partID ? { partID } : {}) })
    },
    finish(output: number): Report {
      return {
        version: 1,
        source: { messages, parts },
        output,
        counts: Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b))),
        examples,
        total,
        attention,
        truncated: attention > examples.length,
      }
    },
  }
}
export type Accounting = ReturnType<typeof accounting>

const routine = new Set([
  "per-prompt-agent-model-not-projected",
  "text-timing-not-projected",
  "per-step-accounting-not-projected",
  "message-format-not-projected",
  "message-summary-not-projected",
  "message-system-not-projected",
  "message-tools-not-projected",
  "message-mode-not-projected",
  "message-path-not-projected",
  "token-total-not-projected",
  "tool-title-raw-not-projected",
  "ignored-text-not-projected",
  "ignored-only-user-converted",
  "empty-reasoning-closed-at-import",
  "imported-snapshot-unavailable",
  "session-permission-rule-translated",
  "session-permission-alias-expanded",
  "captured-file-reference-retained",
  "local-attachment-ingested",
  "compaction-overflow-not-projected",
  "file-source-details-not-projected",
])

const PARTS = {
  text: SessionV1.TextPart,
  reasoning: SessionV1.ReasoningPart,
  file: SessionV1.FilePart,
  agent: SessionV1.AgentPart,
  compaction: SessionV1.CompactionPart,
  subtask: SessionV1.SubtaskPart,
  retry: SessionV1.RetryPart,
  "step-start": SessionV1.StepStartPart,
  "step-finish": SessionV1.StepFinishPart,
  snapshot: SessionV1.SnapshotPart,
  patch: SessionV1.PatchPart,
  tool: SessionV1.ToolPart,
}

/** Count conversions, limitations and omissions. Arbitrary values and unknown field names never enter the report. */
export function message(report: Accounting, id: string, raw: unknown, value: typeof SessionV1.Info.Type) {
  if (!object(raw)) return
  const fields = value.role === "user" ? SessionV1.User.fields : SessionV1.Assistant.fields
  for (const key of Object.keys(raw)) {
    if (Object.hasOwn(fields, key) || key === "notice") continue
    report.add("unknown-message-field", id)
  }
  const omitted = value.role === "user" ? ["format", "summary", "system", "tools"] : ["mode", "path", "structured"]
  for (const key of omitted) if (raw[key] !== undefined) report.add(`message-${key}-not-projected`, id)
  if (value.role === "user") report.add("per-prompt-agent-model-not-projected", id)
  if (value.role === "assistant" && value.tokens.total !== undefined) report.add("token-total-not-projected", id)
  if (
    value.role === "assistant" &&
    value.error &&
    Object.keys(value.error.data).some((key) => key !== "message" && key !== "barrier")
  )
    report.add("error-details-not-projected", id)
}

export function part(
  report: Accounting,
  id: string,
  raw: unknown,
  value: typeof SessionV1.Part.Type,
  user: boolean,
  receipt = false,
) {
  if (!object(raw)) return
  const fields = PARTS[value.type].fields
  for (const key of Object.keys(raw))
    if (!Object.hasOwn(fields, key)) report.add("unknown-part-field", value.messageID, id)
  if (value.type === "retry") report.add("retry-part-not-projected", value.messageID, id)
  if (value.type === "text" && value.ignored && !receipt) report.add("ignored-text-not-projected", value.messageID, id)
  if (value.type === "text" && value.time) report.add("text-timing-not-projected", value.messageID, id)
  if (
    value.type === "text" &&
    user &&
    !receipt &&
    value.metadata &&
    Object.keys(value.metadata).some(
      (key) =>
        ![
          "acf.branch_closure",
          "content_filter",
          "content_filter_selection",
          "task_model_selection",
          "content_filter_replay",
          "date_marker",
          "compaction_continue",
        ].includes(key),
    )
  )
    report.add("user-part-metadata-not-projected", value.messageID, id)
  if (
    value.type === "tool" &&
    (value.state.status === "pending" || ("title" in value.state && value.state.title !== undefined))
  )
    report.add("tool-title-raw-not-projected", value.messageID, id)
  if (value.type === "step-finish") report.add("per-step-accounting-not-projected", value.messageID, id)
  if (value.type === "compaction" && value.overflow !== undefined)
    report.add("compaction-overflow-not-projected", value.messageID, id)
  if (value.type === "file" && value.source && value.source.type !== "resource")
    report.add("file-source-details-not-projected", value.messageID, id)
  if (value.type === "tool" && value.state.status === "completed" && value.state.time.compacted !== undefined)
    value.state.attachments?.forEach(() => report.add("compacted-tool-attachment-not-projected", value.messageID, id))
}

/** Source v1 predicates, before part splitting erases their meaning (CP-049 C-1). */
export function recovery(
  user: typeof SessionV1.User.Type,
  parts: ReadonlyArray<typeof SessionV1.Part.Type>,
  notice: boolean,
): SessionContentFilter.Legacy {
  const texts = parts.filter((part): part is SessionV1.TextPart => part.type === "text")
  const flagged = (key: string) => texts.some((part) => part.metadata?.[key] !== undefined)
  const marked = (key: string) => texts.some((part) => part.metadata?.[key] === true)
  const compacting = parts.some((part) => part.type === "compaction")
  const replayed = marked("content_filter_replay")
  const closure = flagged("acf.branch_closure")
  const ordinary =
    !notice &&
    !closure &&
    !compacting &&
    !replayed &&
    parts.some(
      (part) =>
        (part.type === "text" && !part.synthetic && !part.ignored && part.text !== "") ||
        part.type === "file" ||
        part.type === "agent" ||
        part.type === "subtask",
    )
  const selected = texts.some((part) => {
    const value = part.metadata?.content_filter_selection
    return object(value) && value.providerID === user.model.providerID && value.modelID === user.model.modelID
  })
  const action = texts
    .map((part) => part.metadata?.content_filter)
    .find((value) => object(value) && (value.action === "retry" || value.action === "switch"))
  return {
    version: 1,
    model: { providerID: user.model.providerID, id: user.model.modelID },
    ordinary,
    returnable:
      !notice &&
      !closure &&
      !parts.every((part) => part.type === "text" && part.ignored === true) &&
      !compacting &&
      !marked("compaction_continue") &&
      !replayed &&
      !(parts.length > 0 && parts.every((part) => part.type === "text" && part.metadata?.date_marker !== undefined)),
    selection: ordinary && selected,
    taskSelection: !replayed && flagged("task_model_selection"),
    ...(object(action) && (action.action === "retry" || action.action === "switch") ? { action: action.action } : {}),
  }
}

const profile = Schema.decodeUnknownOption(Schema.Struct({ alias: Schema.String, model: Model.Ref }))
export function pin(
  value: unknown,
  session: { agent?: string | null; parent_id: string | null; time_updated: number },
  source: unknown,
  report: Accounting,
) {
  if (value === null || value === undefined) return
  const parsed = Option.getOrUndefined(profile(json(value)))
  if (!parsed || !parsed.alias || !session.parent_id || !session.agent || !Number.isFinite(session.time_updated)) {
    report.add("invalid-or-unbound-profile")
    return
  }
  // Match the v1 guard, not native default normalization; retain drift so explicit selection remains the repair.
  const live = json(source)
  if (
    !object(live) ||
    parsed.model.variant === "default" ||
    live.providerID !== parsed.model.providerID ||
    live.id !== parsed.model.id ||
    live.variant !== parsed.model.variant
  )
    report.add("profile-model-drift")
  return DelegationProfile.Record.make({
    version: 1,
    alias: parsed.alias,
    model: parsed.model,
    agent: session.agent,
    parentID: session.parent_id,
    selectedAt: session.time_updated,
  })
}

const flavor = (value: string) => (/^[a-z]:[\\/]|^[\\/]{2}/i.test(value) ? path.win32 : path.posix)
const contained = (root: string, target: string) => {
  const fs = flavor(root)
  const relative = fs.relative(root, target)
  return relative === "" || (!fs.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${fs.sep}`))
}

export function root(directory: string, candidates: ReadonlyArray<string>) {
  if (!flavor(directory).isAbsolute(directory)) return
  return candidates
    .filter((value) => flavor(value).isAbsolute(value) && contained(value, directory))
    .sort((a, b) => b.length - a.length)[0]
}

export function paths(files: ReadonlyArray<string>, root: string | undefined) {
  const fs = root ? flavor(root) : path.posix
  const absolute = files.some((file) => flavor(file).isAbsolute(file))
  if (
    files.some((file) => {
      if (flavor(file).isAbsolute(file)) return false
      const relative = path.posix.normalize(file.replaceAll("\\", "/"))
      return relative === "." || relative === ".." || relative.startsWith("../")
    }) ||
    (absolute && root === undefined) ||
    files.some(
      (file) =>
        (flavor(file).isAbsolute(file) && !fs.isAbsolute(file)) ||
        (root && !contained(root, fs.isAbsolute(file) ? file : fs.join(root, file))),
    )
  )
    return { files: files.map((file) => RelativePath.make(file)), resolved: false }
  return {
    files: files.map((file) =>
      RelativePath.make((root && fs.isAbsolute(file) ? fs.relative(root, file) : file).replaceAll("\\", "/")),
    ),
    resolved: true,
  }
}

/** The preview is display-only; it conveys no tree or coverage authority. */
export function revert(
  value: typeof PersistedRevert.Type,
  raw: unknown,
  root: string | undefined,
  report: Accounting,
): typeof PersistedRevert.Type {
  const list = value.restoreFiles === undefined ? undefined : paths(value.restoreFiles, root)
  if (list?.resolved === false) report.add("unresolved-restore-paths")
  const original = json(raw)
  const diff = object(original) && typeof original.diff === "string" ? original.diff : undefined
  const files = value.files ?? (diff ? preview(diff) : undefined)
  if (!value.files && diff && !files) report.add("unavailable-revert-preview")
  return { ...value, ...(list ? { restoreFiles: list.files } : {}), ...(files ? { files } : {}) }
}

function preview(value: string): ReadonlyArray<FileDiff.Info> | undefined {
  try {
    const parsed = parsePatch(value)
    const headers = value.match(/^diff --git /gm)?.length ?? 0
    if (
      !parsed.length ||
      (headers > 0 && headers !== parsed.length) ||
      parsed.some(
        (file) =>
          !file.oldFileName?.trim() ||
          !file.newFileName?.trim() ||
          !file.hunks.length ||
          (file.oldFileName === "/dev/null" && file.newFileName === "/dev/null"),
      )
    )
      return
    return parsed.map((file): FileDiff.Info => {
      const old = file.oldFileName!
      const next = file.newFileName!
      const prefixed = (old === "/dev/null" || old.startsWith("a/")) && (next === "/dev/null" || next.startsWith("b/"))
      const name = next === "/dev/null" ? old : next
      return {
        file: prefixed ? name.slice(2) : name,
        patch: formatPatch(file),
        additions: file.hunks.reduce(
          (total, hunk) => total + hunk.lines.filter((line) => line.startsWith("+")).length,
          0,
        ),
        deletions: file.hunks.reduce(
          (total, hunk) => total + hunk.lines.filter((line) => line.startsWith("-")).length,
          0,
        ),
        status: file.oldFileName === "/dev/null" ? "added" : file.newFileName === "/dev/null" ? "deleted" : "modified",
      }
    })
  } catch {
    return
  }
}

const readCall = "Called the Read tool with the following input: "
const readFailure = "Read tool failed to read "

/** Match v1's stored Read receipt without touching today's file. It proves capture, not current-byte identity. */
export function fileCapture(
  file: SessionV1.FilePart,
  parts: ReadonlyArray<typeof SessionV1.Part.Type>,
): "captured" | "uncaptured" | "ambiguous" {
  const calls = parts.flatMap((part, index) => {
    if (part.type !== "text" || part.synthetic !== true || !part.text.startsWith(readCall)) return []
    const input = json(part.text.slice(readCall.length))
    return [
      { index, path: object(input) && typeof input.filePath === "string" ? receiptPath(input.filePath) : undefined },
    ]
  })
  if (!calls.length) return "uncaptured"
  const target = referencePath(file.url)
  if (!target) return "ambiguous"
  const matched = calls.filter((call) => call.path === target)
  const outputs = matched.map((call) =>
    parts
      .slice(call.index + 1)
      .find(
        (part): part is SessionV1.TextPart => part.type === "text" && part.synthetic === true && part.ignored !== true,
      ),
  )
  if (outputs.some((next) => next && !next.text.startsWith(readCall) && !next.text.startsWith(readFailure)))
    return "captured"
  // A malformed or interleaved receipt is not evidence that it is safe to append current bytes.
  if (calls.some((call) => call.path === undefined) || outputs.some((next) => next?.text.startsWith(readCall)))
    return "ambiguous"
  return "uncaptured"
}

function receiptPath(value: string) {
  const fs = flavor(value)
  if (!fs.isAbsolute(value)) return
  const normalized = fs.normalize(value).replaceAll("\\", "/")
  return fs === path.win32 ? normalized.toLowerCase() : normalized
}

function referencePath(value: string) {
  try {
    const url = new URL(value)
    if (url.protocol !== "file:") return
    const decoded = decodeURIComponent(url.pathname)
    const target =
      url.hostname && url.hostname !== "localhost"
        ? `//${url.hostname}${decoded}`
        : /^\/[a-z]:\//i.test(decoded)
          ? decoded.slice(1)
          : decoded
    return receiptPath(target)
  } catch {
    return
  }
}

export function file(part: SessionV1.FilePart) {
  if (!part.url.startsWith("data:")) return
  const comma = part.url.indexOf(",")
  if (comma < 0) return
  try {
    const header = part.url.slice(0, comma)
    const payload = part.url.slice(comma + 1)
    return {
      data: header.endsWith(";base64")
        ? Buffer.from(payload, "base64").toString("base64")
        : Buffer.from(decodeURIComponent(payload)).toString("base64"),
      mime: part.mime,
      source:
        part.source?.type === "resource" ? { type: "uri" as const, uri: part.source.uri } : { type: "inline" as const },
      ...(part.filename ? { name: part.filename } : {}),
      ...(part.source
        ? { mention: { text: part.source.text.value, start: part.source.text.start, end: part.source.text.end } }
        : {}),
    }
  } catch {
    return
  }
}
