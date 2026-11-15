export * as V1Migration from "./v1-migration.js"

import { Cause, Effect, Fiber, Layer, Option, Schema, Semaphore } from "effect"
import { Database } from "./database.js"
import { storedAbsolutePath } from "./path.js"
import { SessionMessageTable, SessionTable } from "../session/sql.js"
import { SessionV1 } from "@opencode/schema/session-v1"
import { SessionMessage } from "../session/message.js"
import { SessionNotice } from "../session/notice.js"
import { SessionSchema } from "../session/schema.js"
import { KVTable } from "../kv/sql.js"
import { EventSequenceTable } from "../event/sql.js"
import { eq, sql } from "drizzle-orm"
import { Global } from "@opencode/util/global"
import { FSUtil } from "@opencode/util/fs-util"
import { existsSync } from "node:fs"
import path from "node:path"
import type { Database as SQLiteDatabase } from "bun:sqlite"
import { Agent } from "@opencode/schema/agent"
import { PersistedRevert } from "@opencode/schema/session-revert"
import { Project } from "../project.js"
import { AbsolutePath } from "../schema.js"
import { ProjectTable } from "../project/sql.js"
import { V1Fidelity } from "./v1-fidelity.js"
import { V1Permission } from "./v1-permission.js"
import { V1Attachment } from "./v1-attachment.js"
import { SessionContentFilter } from "../session/content-filter.js"
import { SessionV1Origin } from "../session/v1-origin.js"
import { DelegationProfile } from "../acf/delegation/profile.js"
import { PluginStorageKey } from "../plugin/storage-key.js"

/** v1's branch-closure record marker (CP-ocp-023), kept on import (CP-ocp-066 C-2). */
const CLOSURE_KEY = "acf.branch_closure"

export type SourceMessage = {
  readonly id: string
  readonly session_id: string
  readonly time_created: number
  readonly time_updated: number
  readonly data: string
}

export type SourcePart = {
  readonly id: string
  readonly message_id: string
  readonly session_id: string
  readonly time_created: number
  readonly time_updated: number
  readonly data: string
}

export type TransformInput = {
  readonly session: typeof SessionTable.$inferSelect
  readonly messages: ReadonlyArray<SourceMessage>
  readonly parts: ReadonlyArray<SourcePart>
  readonly worktree?: string
  /** Precomputed current copies/refusals for uncaptured local references; the transform itself never does I/O. */
  readonly attachments?: ReadonlyMap<string, V1Attachment.Acquisition>
}

export type Warning = {
  readonly reason: string
  readonly sessionID: string
  readonly messageID?: string
  readonly partID?: string
  readonly observedType?: string
}

export type TransformResult = {
  readonly messages: ReadonlyArray<{
    readonly id: string
    readonly session_id: string
    readonly type: SessionMessage.Type
    readonly seq: number
    readonly time_created: number
    readonly time_updated: number
    readonly data: Record<string, unknown>
  }>
  readonly session: Pick<
    typeof SessionTable.$inferInsert,
    | "agent"
    | "model"
    | "cost"
    | "tokens_input"
    | "tokens_output"
    | "tokens_reasoning"
    | "tokens_cache_read"
    | "tokens_cache_write"
    | "revert"
    | "time_compacting"
  >
  readonly watermark: number
  readonly warnings: ReadonlyArray<Warning>
  readonly report: V1Fidelity.Report
}

type Progress = {
  readonly label: string
  readonly numerator?: number
  readonly denominator?: number
}

export type Status =
  | { readonly status: "required" | "completed" }
  | { readonly status: "running"; readonly progress: Progress }
  | { readonly status: "error"; readonly error: string }

type RunResult = {
  readonly status: "completed"
}

type Options = {
  readonly nextDatabasePath?: string
  /** Optional acquisition authority boundary, also checked before filesystem inspection. No product root is hardcoded. */
  readonly attachmentRoots?: ReadonlyArray<string>
}

type MigrationState = { readonly phase: "sessions"; readonly cursor?: string } | { readonly phase: "completed" }

type RuntimeState =
  | { readonly status: "idle" }
  | { readonly status: "running"; readonly progress: Progress }
  | { readonly status: "error"; readonly error: string }

type NextProject = {
  readonly id: string
  readonly worktree: string
  readonly vcs: string | null
  readonly name: string | null
  readonly icon_url: string | null
  readonly icon_url_override: string | null
  readonly icon_color: string | null
  readonly time_created: number
  readonly time_updated: number
  readonly time_initialized: number | null
  readonly sandboxes: string
  readonly commands: string | null
}

type NextColumns<A> = Record<keyof A, "required" | "nullable" | { readonly fallback: keyof A & string }>

const NEXT_PROJECT_COLUMNS = {
  id: "required",
  worktree: "required",
  vcs: "nullable",
  name: "nullable",
  icon_url: "nullable",
  icon_url_override: { fallback: "icon_url" },
  icon_color: "nullable",
  time_created: "required",
  time_updated: "required",
  time_initialized: "nullable",
  sandboxes: "required",
  commands: "nullable",
} satisfies NextColumns<NextProject>

type NextSession = {
  readonly id: string
  readonly project_id: string
  readonly workspace_id: string | null
  readonly parent_id: string | null
  readonly fork_session_id: string | null
  readonly fork_boundary: string | null
  readonly slug: string
  readonly directory: string
  readonly path: string | null
  readonly title: string | null
  readonly version: string
  readonly share_url: string | null
  readonly summary_additions: number | null
  readonly summary_deletions: number | null
  readonly summary_files: number | null
  readonly summary_diffs: string | null
  readonly metadata: string | null
  readonly cost: number
  readonly tokens_input: number
  readonly tokens_output: number
  readonly tokens_reasoning: number
  readonly tokens_cache_read: number
  readonly tokens_cache_write: number
  readonly revert: string | null
  readonly permission: string | null
  readonly agent: string | null
  readonly model: string | null
  readonly time_created: number
  readonly time_updated: number
  readonly time_compacting: number | null
  readonly time_archived: number | null
  readonly time_suspended: number | null
}

const NEXT_SESSION_COLUMNS = {
  id: "required",
  project_id: "required",
  workspace_id: "nullable",
  parent_id: "nullable",
  fork_session_id: "nullable",
  fork_boundary: "nullable",
  slug: "required",
  directory: "required",
  path: "nullable",
  title: "nullable",
  version: "required",
  share_url: "nullable",
  summary_additions: "nullable",
  summary_deletions: "nullable",
  summary_files: "nullable",
  summary_diffs: "nullable",
  metadata: "nullable",
  cost: "required",
  tokens_input: "required",
  tokens_output: "required",
  tokens_reasoning: "required",
  tokens_cache_read: "required",
  tokens_cache_write: "required",
  revert: "nullable",
  permission: "nullable",
  agent: "nullable",
  model: "nullable",
  time_created: "required",
  time_updated: "required",
  time_compacting: "nullable",
  time_archived: "nullable",
  time_suspended: "nullable",
} satisfies NextColumns<NextSession>

type NextMessage = {
  readonly id: string
  readonly session_id: string
  readonly type: string
  readonly seq: number
  readonly time_created: number
  readonly time_updated: number
  readonly data: string
}

const lock = Semaphore.makeUnsafe(1)
const MIGRATION_STATE_KEY = "migration.v1-v2"
const EVENT_DELETE_BATCH_SIZE = 1_000
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const decodeMessage = Schema.decodeUnknownOption(SessionV1.Info)
const decodePart = Schema.decodeUnknownOption(SessionV1.Part)
let runtimeState: RuntimeState = { status: "idle" }

export function transformSession(input: TransformInput): TransformResult {
  const accounting = V1Fidelity.accounting(input.messages.length, input.parts.length)
  const revert =
    input.session.revert === null
      ? null
      : Option.getOrUndefined(Schema.decodeUnknownOption(PersistedRevert)(input.session.revert))
  if (revert === undefined) throw new Error("Invalid legacy Snapshot revert; migration cannot discard its saved state")
  const warnings: Warning[] = []
  const messages = input.messages
    .map((row) => {
      const value = Option.getOrUndefined(decodeJson(row.data))
      const decoded =
        value && typeof value === "object"
          ? Option.getOrUndefined(decodeMessage({ ...value, id: row.id, sessionID: row.session_id }))
          : undefined
      // v1's stored-notice marker (CP-ocp-048) is not in upstream's v1 schema; keep it from the raw JSON (CP-ocp-060).
      if (decoded) {
        V1Fidelity.message(accounting, row.id, value, decoded)
        return {
          row,
          value: decoded,
          notice: SessionNotice.input((value as Record<string, unknown>).notice),
          noticePresent: (value as Record<string, unknown>).notice != null,
        }
      }
      warnings.push({ reason: "invalid-message", sessionID: input.session.id, messageID: row.id })
      return undefined
    })
    .filter((item): item is NonNullable<typeof item> => item !== undefined)
    .sort((a, b) => a.row.time_created - b.row.time_created || a.row.id.localeCompare(b.row.id))
  const messageIDs = new Set(input.messages.map((row) => row.id))
  const roles = new Map(messages.map((item) => [item.row.id, item.value.role]))
  const parts = input.parts
    .map((row) => {
      const value = Option.getOrUndefined(decodeJson(row.data))
      const observedType = value && typeof value === "object" && "type" in value ? String(value.type) : undefined
      if (!messageIDs.has(row.message_id)) {
        warnings.push({
          reason: "orphan-part",
          sessionID: input.session.id,
          messageID: row.message_id,
          partID: row.id,
          observedType,
        })
        return undefined
      }
      const decoded =
        value && typeof value === "object"
          ? Option.getOrUndefined(
              decodePart({ ...value, id: row.id, messageID: row.message_id, sessionID: row.session_id }),
            )
          : undefined
      if (decoded) {
        return { row, value: decoded, raw: value }
      }
      warnings.push({
        reason: "invalid-part",
        sessionID: input.session.id,
        messageID: row.message_id,
        partID: row.id,
        observedType,
      })
      return undefined
    })
    .filter((item): item is NonNullable<typeof item> => item !== undefined)
    .sort((a, b) => a.row.id.localeCompare(b.row.id))
  const byMessage = Map.groupBy(parts, (item) => item.row.message_id)
  for (const group of byMessage.values()) {
    const user = roles.get(group[0]!.row.message_id) === "user"
    const receipt = user && group.every((part) => part.value.type === "text" && part.value.ignored === true)
    for (const part of group) V1Fidelity.part(accounting, part.row.id, part.raw, part.value, user, receipt)
  }
  for (const warning of warnings) accounting.add(warning.reason, warning.messageID, warning.partID)
  const recovery =
    messages.some(
      (item) =>
        item.value.role === "assistant" &&
        (item.value.finish === "content-filter" || item.value.error?.name === "ContentFilterError"),
    ) ||
    parts.some(
      (item) =>
        item.value.type === "text" &&
        ["content_filter", "content_filter_selection", "task_model_selection", "content_filter_replay"].some(
          (key) => item.value.type === "text" && item.value.metadata?.[key] !== undefined,
        ),
    )
  const controls = recovery
    ? new Map(
        messages.flatMap((item) =>
          item.value.role === "user"
            ? [
                [
                  item.row.id,
                  V1Fidelity.recovery(
                    item.value,
                    byMessage.get(item.row.id)?.map((part) => part.value) ?? [],
                    item.noticePresent,
                  ),
                ] as const,
              ]
            : [],
        ),
      )
    : undefined
  const paired = new Set<string>()
  const used = new Set(messages.map((item) => item.row.id))
  const derived = new Map<string, { base: string; seq: bigint }>()
  const syntheticID = (source: string) => {
    const own = derived.get(source)
    const base = own?.base ?? source
    for (let seq = (own?.seq ?? 0n) + 1n; ; seq++) {
      const id = `${base}_${seq}`
      if (used.has(id)) continue
      used.add(id)
      derived.set(id, { base, seq })
      return id
    }
  }
  const projected = messages
    .flatMap((item) => {
      if (paired.has(item.row.id)) return []
      const owned = byMessage.get(item.row.id)?.map((part) => part.value) ?? []
      if (item.value.role === "user") {
        const compaction = owned.find((part): part is SessionV1.CompactionPart => part.type === "compaction")
        if (compaction) {
          const pairedSummary = messages.find(
            (candidate): candidate is (typeof messages)[number] & { value: SessionV1.Assistant } =>
              candidate.value.role === "assistant" &&
              candidate.value.parentID === item.row.id &&
              candidate.value.summary === true,
          )
          if (!pairedSummary) {
            accounting.add("incomplete-compaction-not-projected", item.row.id)
            return []
          }
          paired.add(pairedSummary.row.id)
          for (const part of byMessage.get(pairedSummary.row.id) ?? [])
            if (part.value.type === "reasoning")
              accounting.add("compaction-summary-reasoning-not-projected", pairedSummary.row.id, part.row.id)
          if (pairedSummary.value.error || pairedSummary.value.time.completed === undefined) {
            accounting.add("failed-compaction-not-projected", item.row.id)
            return []
          }
          const summary = pairedSummary
          const summaryText = (byMessage.get(summary.row.id) ?? [])
            .map((part) => part.value)
            .filter((part): part is SessionV1.TextPart => part.type === "text" && part.text.length > 0)
            .map((part) => part.text)
            .join("\n\n")
          const tailIndex = compaction.tail_start_id
            ? messages.findIndex((candidate) => candidate.row.id === compaction.tail_start_id)
            : -1
          const compactionIndex = messages.findIndex((candidate) => candidate.row.id === item.row.id)
          const tail = tailIndex < 0 ? [] : messages.slice(tailIndex, compactionIndex)
          // V1 kept these messages beside the summary; they replay as text, like compactions before v2.1.
          const recent = serializeRecent(tail, byMessage)
          return [
            row(
              { ...item.row, time_updated: Math.max(item.row.time_updated, summary.row.time_updated) },
              {
                id: item.row.id,
                type: "compaction",
                status: "completed",
                reason: compaction.auto ? "auto" : "manual",
                summary: summaryText,
                ...(recent ? { metadata: { recent } } : {}),
                time: { created: item.row.time_created },
              },
            ),
          ]
        }
        const subtasks = owned.filter((part) => part.type === "subtask")
        const visible = owned.filter((part): part is SessionV1.TextPart => part.type === "text" && !part.ignored)
        const files = owned.filter((part): part is SessionV1.FilePart => part.type === "file")
        const agents = owned.filter((part): part is SessionV1.AgentPart => part.type === "agent")
        const ordinary = visible.filter((part) => !part.synthetic)
        const synthetic = visible.filter((part) => part.synthetic)
        const captures = new Map(
          files
            .filter((part) => part.url.startsWith("file:"))
            .map((part) => [part.id, V1Fidelity.fileCapture(part, owned)]),
        )
        const mapped = new Map(
          files.map((part) => {
            const acquired = input.attachments?.get(part.id)
            return [
              part.id,
              V1Fidelity.file(part) ??
                (captures.get(part.id) === "uncaptured" && acquired?.status === "attached"
                  ? acquired.attachment
                  : undefined),
            ]
          }),
        )
        const attachments = files.flatMap((part) => {
          const file = mapped.get(part.id)
          return file ? [file] : []
        })
        const unavailable = files.flatMap((part) =>
          !mapped.get(part.id) ? [fileReference(part, captures.get(part.id) === "captured")] : [],
        )
        for (const part of files) {
          const acquired = input.attachments?.get(part.id)
          if (mapped.get(part.id) && captures.get(part.id) === "uncaptured" && acquired?.status === "attached") {
            accounting.add("local-attachment-ingested", item.row.id, part.id)
            if (acquired.mimeChanged) accounting.add("local-attachment-mime-changed", item.row.id, part.id)
            if (acquired.range === "not-applied")
              accounting.add("local-attachment-range-not-applied", item.row.id, part.id)
          }
          if (!mapped.get(part.id))
            accounting.add(
              captures.get(part.id) === "captured"
                ? "captured-file-reference-retained"
                : captures.get(part.id) === "ambiguous"
                  ? "local-attachment-capture-ambiguous"
                  : captures.get(part.id) === "uncaptured" && acquired && acquired.status !== "attached"
                    ? `local-attachment-${acquired.status}`
                    : part.url.startsWith("data:")
                      ? "malformed-inline-attachment"
                      : "external-attachment-unavailable",
              item.row.id,
              part.id,
            )
        }
        const generated = owned.flatMap((part) =>
          part.type === "text" && !part.ignored && part.synthetic
            ? [part.text]
            : part.type === "subtask"
              ? ["The following tool was executed by the user"]
              : [],
        )
        const description = subtasks.length
          ? subtasks.map((part) => part.command ?? part.description).join("; ")
          : undefined
        const metadata = {
          ...(item.notice ? { [SessionNotice.KEY]: item.notice } : {}),
          ...(subtasks.length
            ? {
                v1_subtasks: {
                  version: 1,
                  parts: subtasks.map((part) => ({
                    prompt: part.prompt,
                    description: part.description,
                    agent: part.agent,
                    ...(part.model ? { model: part.model } : {}),
                    ...(part.command ? { command: part.command } : {}),
                  })),
                },
              }
            : {}),
        }
        const text = owned
          .flatMap((part) => {
            if (part.type === "text" && !part.ignored && !part.synthetic) return [part.text]
            if (part.type !== "file") return []
            if (!mapped.get(part.id)) return [fileReference(part, captures.get(part.id) === "captured")]
            const acquired = input.attachments?.get(part.id)
            // Keep the reference and current-copy provenance visible even when this MIME is stored but not lowered.
            return captures.get(part.id) === "uncaptured" && acquired?.status === "attached"
              ? [
                  `[Local file reference: ${part.url}. ${acquired.attachment.description ?? "Current-file copy read at migration; it may differ from the original file."}]`,
                ]
              : []
          })
          .join("\n\n")
        const agentAttachments = agents.map((part) => ({
          name: part.name,
          ...(part.source
            ? { mention: { text: part.source.value, start: part.source.start, end: part.source.end } }
            : {}),
        }))
        if (
          ordinary.length === 0 &&
          unavailable.length === 0 &&
          generated.length > 0 &&
          attachments.length === 0 &&
          agentAttachments.length === 0
        ) {
          // CP-ocp-066 C-2: a v1 branch-closure record stays visible as a quiet described row, with its marker.
          const closure = synthetic.find((part) => part.metadata?.[CLOSURE_KEY] !== undefined)?.metadata?.[CLOSURE_KEY]
          const marked = {
            ...metadata,
            ...(closure === undefined ? {} : { [CLOSURE_KEY]: closure }),
          }
          return [
            row(item.row, {
              id: item.row.id,
              type: "synthetic",
              text: generated.join("\n\n"),
              ...(closure === undefined
                ? description
                  ? { description }
                  : {}
                : { description: synthetic.map((part) => part.text).join("\n\n") }),
              ...(Object.keys(marked).length > 0 ? { metadata: marked } : {}),
              time: { created: item.row.time_created },
            }),
          ]
        }
        if (
          owned.length > 0 &&
          owned.every((part): part is SessionV1.TextPart => part.type === "text" && part.ignored === true)
        ) {
          // Q-AT excludes this literal mark from model input/numbering; the original report stays user-visible.
          const text = owned.map((part) => part.text).join("\n\n")
          const saved: Record<string, unknown> = {
            ...owned.reduce<Record<string, unknown>>((all, part) => ({ ...all, ...part.metadata }), {}),
            ...metadata,
          }
          const acf = saved.acf
          accounting.add("ignored-only-user-converted", item.row.id)
          return [
            row(item.row, {
              id: item.row.id,
              type: "synthetic",
              text,
              description:
                text
                  .split(/\r\n|\r|\n/)
                  .find((line) => line.trim())
                  ?.trim() || "ICM receipt",
              metadata: {
                ...saved,
                acf: {
                  ...(typeof acf === "object" && acf !== null && !Array.isArray(acf) ? acf : {}),
                  userOnly: true,
                },
              },
              time: { created: item.row.time_created },
            }),
          ]
        }
        const user = row(item.row, {
          id: item.row.id,
          type: "user",
          text,
          ...(attachments.length ? { files: attachments } : {}),
          ...(agentAttachments.length ? { agents: agentAttachments } : {}),
          time: { created: item.row.time_created },
        })
        if (generated.length === 0) return [user]
        return [
          user,
          row(item.row, {
            id: syntheticID(item.row.id),
            type: "synthetic",
            text: generated.join("\n\n"),
            ...(description ? { description } : {}),
            ...(Object.keys(metadata).length ? { metadata } : {}),
            time: { created: item.row.time_created },
          }),
        ]
      }
      if (item.value.role !== "assistant") return []
      const assistant = item.value
      const interrupted =
        assistant.time.completed === undefined && assistant.error === undefined && item !== messages.at(-1)
      const completed = assistant.time.completed === undefined && !interrupted ? undefined : item.row.time_updated
      if (interrupted) accounting.add("assistant-interrupted-settled", item.row.id)
      const content = owned.flatMap((part): Array<Record<string, unknown>> => {
        if (part.type !== "text" && part.type !== "reasoning" && part.type !== "tool") return []
        const state = native(part.metadata, accounting, item.row.id, part.id)
        if (part.type === "text") return [{ type: "text", text: part.text, ...(state ? { native: state } : {}) }]
        if (part.type === "reasoning") {
          const end = part.time.end ?? (part.text === "" ? completed : undefined)
          if (part.time.end === undefined && part.text !== "")
            accounting.add("nonempty-open-reasoning-retained", item.row.id, part.id)
          if (part.time.end === undefined && end !== undefined)
            accounting.add("empty-reasoning-closed-at-import", item.row.id, part.id)
          return [
            {
              type: "reasoning",
              text: part.text,
              ...(state ? { native: state } : {}),
              time: { created: part.time.start, ...(end === undefined ? {} : { completed: end }) },
            },
          ]
        }
        return [migrateTool(part, item.row.time_created, state)]
      })
      const steps = owned.filter((part) => part.type === "step-start" || part.type === "step-finish")
      const first = steps[0]
      const start = steps.length
        ? first?.type === "step-start"
          ? first.snapshot
          : undefined
        : (owned.flatMap((part) => (part.type === "snapshot" ? [part.snapshot] : []))[0] ??
          owned.flatMap((part) => (part.type === "patch" ? [part.hash] : []))[0])
      const last = steps.at(-1)
      const end = last?.type === "step-finish" ? last.snapshot : undefined
      const savedFiles = Array.from(new Set(owned.flatMap((part) => (part.type === "patch" ? part.files : []))))
      const snapshotFiles = V1Fidelity.paths(savedFiles, input.worktree)
      if (!snapshotFiles.resolved) accounting.add("unresolved-snapshot-paths", item.row.id)
      const finish = normalizeFinish(assistant.finish)
      accounting.add("imported-snapshot-unavailable", item.row.id)
      return [
        row(item.row, {
          id: item.row.id,
          type: "assistant",
          agent: assistant.agent,
          model: {
            providerID: assistant.providerID,
            id: assistant.modelID,
            variant: assistant.variant ?? "default",
          },
          content,
          // Modern file restoration is unavailable; the old tuples/failures remain diagnostic, never authority.
          snapshotCoverage: { status: "unavailable" },
          ...(assistant.snapshotCoverage || assistant.error?.name === "MessageAbortedError"
            ? {
                metadata: {
                  ...(assistant.snapshotCoverage ? { snapshotLegacy: assistant.snapshotCoverage } : {}),
                  ...(assistant.error?.name === "MessageAbortedError"
                    ? { v1_abort: assistant.error.data.message }
                    : {}),
                },
              }
            : {}),
          ...(start || end || snapshotFiles.files.length
            ? {
                snapshot: {
                  ...(start ? { start } : {}),
                  ...(end ? { end } : {}),
                  ...(snapshotFiles.files.length ? { files: snapshotFiles.files } : {}),
                },
              }
            : {}),
          ...(finish ? { finish } : {}),
          cost: assistant.cost,
          tokens: {
            input: assistant.tokens.input,
            output: assistant.tokens.output,
            reasoning: assistant.tokens.reasoning,
            cache: assistant.tokens.cache,
          },
          ...(assistant.error ? { error: migrateError(assistant.error) } : {}),
          time: {
            created: item.row.time_created,
            ...(completed === undefined ? {} : { completed }),
          },
        }),
      ]
    })
    .map((item, seq) => {
      const legacy = controls?.get(item.id)
      return {
        ...item,
        seq,
        ...(legacy
          ? {
              data: {
                ...item.data,
                metadata: {
                  ...(typeof item.data.metadata === "object" && item.data.metadata !== null ? item.data.metadata : {}),
                  [SessionContentFilter.LEGACY_KEY]: legacy,
                },
              },
            }
          : {}),
      }
    })
  const last = projected.at(-1)
  const notice = last === undefined ? undefined : legacyToolNotice(projected)
  const migrated =
    last === undefined || notice === undefined
      ? projected
      : [
          ...projected,
          {
            ...last,
            id: syntheticID(last.id),
            type: "system" as const,
            seq: projected.length,
            data: {
              text: notice,
              time: { created: last.time_created },
            },
          },
        ]
  const assistants = messages
    .map((item) => item.value)
    .filter((item): item is SessionV1.Assistant => item.role === "assistant")
  const latestUser = messages.findLast((item) => {
    if (item.value.role !== "user") return false
    const owned = byMessage.get(item.row.id) ?? []
    if (owned.some((part) => part.value.type === "compaction")) return false
    return !owned.some((part) => part.value.type === "subtask") || !owned.every((part) => part.value.type === "subtask")
  })
  if (revert !== null && !migrated.some((item) => item.id === revert.messageID))
    accounting.add("revert-boundary-not-projected")
  return {
    messages: migrated.map((message) => ({
      ...message,
      data: { ...message.data, metadata: SessionV1Origin.mark(message.data.metadata) },
    })),
    session: {
      agent: input.session.agent ?? (latestUser?.value.role === "user" ? Agent.ID.make(latestUser.value.agent) : null),
      model:
        input.session.model ??
        (latestUser?.value.role === "user"
          ? {
              id: latestUser.value.model.modelID,
              providerID: latestUser.value.model.providerID,
              variant: latestUser.value.model.variant ?? "default",
            }
          : null),
      cost: assistants.reduce((total, item) => total + item.cost, 0),
      tokens_input: assistants.reduce((total, item) => total + item.tokens.input, 0),
      tokens_output: assistants.reduce((total, item) => total + item.tokens.output, 0),
      tokens_reasoning: assistants.reduce((total, item) => total + item.tokens.reasoning, 0),
      tokens_cache_read: assistants.reduce((total, item) => total + item.tokens.cache.read, 0),
      tokens_cache_write: assistants.reduce((total, item) => total + item.tokens.cache.write, 0),
      revert: revert === null ? null : V1Fidelity.revert(revert, input.session.revert, input.worktree, accounting),
      time_compacting: null,
    },
    watermark: migrated.length - 1,
    warnings,
    report: accounting.finish(migrated.length),
  }
}

export function status(): Effect.Effect<Status, never, Database.Service> {
  return Effect.gen(function* () {
    const db = (yield* Database.Service).db
    if (!(yield* hasLegacySessions(db))) return { status: "completed" as const }
    const state = yield* readState(db)
    if (runtimeState.status === "running") return runtimeState
    if (runtimeState.status === "error") return runtimeState
    if (state?.phase === "completed") return { status: "completed" as const }
    return { status: "required" as const }
  })
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    runtimeState = { status: "running", progress: { label: "Checking V1 history" } }
    yield* run().pipe(
      Effect.matchCauseEffect({
        onFailure: (cause) =>
          Effect.sync(() => {
            runtimeState = { status: "error", error: errorText(Cause.squash(cause)) }
          }).pipe(Effect.andThen(Effect.logError("V1 migration failed", { cause }))),
        onSuccess: () =>
          Effect.sync(() => {
            runtimeState = { status: "idle" }
          }),
      }),
      Effect.forkScoped({ startImmediately: true }),
    )
  }),
)

type LocalFile = {
  readonly sessionID: string
  readonly capture: ReturnType<typeof V1Fidelity.fileCapture>
  readonly candidate: V1Attachment.Candidate
}

/** Only decoded user/file rows can authorize acquisition. Receipt text stays transient and is never logged. */
const localFiles = Effect.fnUntraced(function* (db: Database.Interface["db"]) {
  const owners = yield* db.all<{ message_id: string; session_id: string }>(sql`
    SELECT DISTINCT message_id, session_id FROM part
    WHERE (message_id, session_id) IN (
      SELECT id, session_id FROM message
      WHERE CASE WHEN json_valid(data) THEN json_extract(data, '$.role') END = 'user'
    )
      AND CASE WHEN json_valid(data) THEN json_extract(data, '$.type') END = 'file'
      AND CASE WHEN json_valid(data) THEN substr(json_extract(data, '$.url'), 1, 5) END = 'file:'
  `)
  const result: LocalFile[] = []
  for (const owner of owners) {
    const source = yield* db.get<SourceMessage>(sql`
      SELECT id, session_id, time_created, time_updated, data FROM message
      WHERE id = ${owner.message_id} AND session_id = ${owner.session_id}
    `)
    const raw = source ? V1Fidelity.json(source.data) : undefined
    const message =
      source && raw && typeof raw === "object"
        ? Option.getOrUndefined(decodeMessage({ ...raw, id: source.id, sessionID: source.session_id }))
        : undefined
    if (message?.role !== "user") continue
    const rows = yield* db.all<SourcePart>(sql`
      SELECT id, message_id, session_id, time_created, time_updated, data FROM part
      WHERE message_id = ${owner.message_id} AND session_id = ${owner.session_id}
    `)
    const parts = rows
      .sort((a, b) => a.id.localeCompare(b.id))
      .flatMap((row) => {
        const raw = V1Fidelity.json(row.data)
        const part =
          raw && typeof raw === "object"
            ? Option.getOrUndefined(
                decodePart({ ...raw, id: row.id, messageID: row.message_id, sessionID: row.session_id }),
              )
            : undefined
        return part ? [part] : []
      })
    for (const part of parts) {
      if (part.type !== "file" || !part.url.startsWith("file:")) continue
      result.push({
        sessionID: owner.session_id,
        capture: V1Fidelity.fileCapture(part, parts),
        candidate: {
          id: part.id,
          uri: part.url,
          mime: part.mime,
          ...(part.filename ? { name: part.filename } : {}),
          ...(part.source
            ? { mention: { text: part.source.text.value, start: part.source.text.start, end: part.source.text.end } }
            : {}),
        },
      })
    }
  }
  return result
})

function errorText(input: unknown): string {
  if (!(input instanceof Error)) return String(input)
  const cause = input.cause
  return cause === undefined ? input.message : `${input.message}\nCaused by: ${errorText(cause)}`
}

function updateProgress(progress: Progress) {
  if (runtimeState.status === "running") runtimeState = { status: "running", progress }
}

export function run(
  options: Options = {},
): Effect.Effect<RunResult, never, Database.Service | Global.Service | Project.Service | FSUtil.Service> {
  return lock.withPermit(
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const global = yield* Global.Service
      const state = yield* readState(db)
      if (state?.phase === "completed") return { status: "completed" as const }
      if (!(yield* hasLegacySessions(db))) return { status: "completed" as const }
      updateProgress({ label: "Validating saved revert markers" })
      const markers = yield* db.all<{ id: string; revert: unknown }>(
        sql`SELECT id, revert FROM session WHERE revert IS NOT NULL`,
      )
      const validated = V1Fidelity.validateReverts(markers)
      yield* Effect.logInfo("V1 saved revert preflight completed", { markers: validated })
      updateProgress({ label: "Validating V1 session permissions" })
      const policies = new Map<string, V1Permission.Translated>()
      const refused: Array<{ sessionID: string; reason: V1Permission.Reason; index?: number }> = []
      for (const source of yield* db.all<{ id: string; permission: unknown }>(
        sql`SELECT id, permission FROM session`,
      )) {
        const result = V1Permission.translate(source.permission)
        if (result.type === "translated") policies.set(source.id, result)
        if (result.type === "refused")
          for (const refusal of result.refusals) refused.push({ sessionID: source.id, ...refusal })
      }
      if (refused.length) {
        const sessions = new Set(refused.map((item) => item.sessionID)).size
        const counts = Object.fromEntries(
          Object.entries(Object.groupBy(refused, (item) => item.reason)).map((entry) => [
            entry[0],
            entry[1]?.length ?? 0,
          ]),
        )
        yield* Effect.logWarning("V1 permission preflight refused", { sessions, refusals: refused.length, counts })
        return yield* Effect.die(
          new Error(
            `Unsupported legacy session permissions: ${refused.length} refusal(s) in ${sessions} session(s): ${refused.map((item) => `${item.sessionID}${item.index === undefined ? "" : `[${item.index}]`}:${item.reason}`).join(", ")}`,
          ),
        )
      }
      updateProgress({ label: "Checking local attachment references" })
      const local = yield* localFiles(db)
      const uncaptured = local.filter((file) => file.capture === "uncaptured")
      const assetOptions = { roots: options.attachmentRoots }
      const preflight = yield* V1Attachment.preflight(
        uncaptured.map((file) => file.candidate),
        assetOptions,
      )
      const inspected = new Map(preflight.results.map((result) => [result.id, result]))
      const localBySession = new Map<string, LocalFile[]>()
      for (const file of uncaptured) {
        const previous = localBySession.get(file.sessionID) ?? []
        previous.push(file)
        localBySession.set(file.sessionID, previous)
      }
      yield* Effect.logInfo("V1 local attachment preflight completed", {
        references: local.length,
        captured: local.filter((file) => file.capture === "captured").length,
        ambiguous: local.filter((file) => file.capture === "ambiguous").length,
        inspected: preflight.results.length,
        counts: preflight.counts,
        bytes: preflight.bytes,
      })
      const now = Date.now()
      yield* db.run(sql`
          INSERT OR IGNORE INTO project (id, worktree, time_created, time_updated, time_active, sandboxes)
          VALUES (${Project.ID.global}, ${path.parse(global.data).root}, ${now}, ${now}, ${now}, '[]')
        `)
      if (state === undefined)
        yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              while (true) {
                yield* tx.run(sql`
                    DELETE FROM event
                    WHERE rowid IN (SELECT rowid FROM event LIMIT ${EVENT_DELETE_BATCH_SIZE})
                  `)
                const deleted = (yield* tx.get<{ value: number }>(sql`SELECT changes() AS value`))?.value ?? 0
                if (deleted < EVENT_DELETE_BATCH_SIZE) break
                yield* Effect.yieldNow
              }
              yield* tx
                .insert(KVTable)
                .values({ key: MIGRATION_STATE_KEY, value: { phase: "sessions" } })
                .run()
            }),
          )
          .pipe(Effect.orDie)
      const sourceTotal = yield* countNextSessions(nextPath(options, global.data))
      const legacyTotal = (yield* db.get<{ value: number }>(sql`SELECT COUNT(*) AS value FROM session`))?.value ?? 0
      const cursor = state?.phase === "sessions" ? state.cursor : undefined
      const migrated =
        cursor !== undefined
          ? ((yield* db.get<{ value: number }>(sql`SELECT COUNT(*) AS value FROM session WHERE id >= ${cursor}`))
              ?.value ?? 0)
          : 0
      const denominator = sourceTotal + legacyTotal
      updateProgress({ label: "Migrating sessions", numerator: migrated, denominator })
      yield* importNextDatabase(db, nextPath(options, global.data), (completed) => {
        updateProgress({ label: "Migrating sessions", numerator: migrated + completed, denominator })
      })
      updateProgress({ label: "Migrating sessions", numerator: migrated + sourceTotal, denominator })
      const projects = new Map(
        (yield* db.all<{ id: string; worktree: string }>(sql`SELECT id, worktree FROM project`)).map((project) => [
          project.id,
          project.worktree,
        ]),
      )
      const sourceProjects = new Map(
        (yield* db.all<{ id: string; worktree: string; sandboxes: string }>(
          sql`SELECT id, worktree, sandboxes FROM project`,
        )).map((project) => {
          const sandboxes = V1Fidelity.json(project.sandboxes)
          return [
            project.id,
            [
              project.worktree,
              ...(Array.isArray(sandboxes)
                ? sandboxes.filter((value): value is string => typeof value === "string")
                : []),
            ],
          ] as const
        }),
      )
      const profileColumn = (yield* db.all<{ name: string }>(sql`SELECT name FROM pragma_table_info('session')`)).some(
        (column) => column.name === "task_model_profile",
      )
      // Context tables are optional; never initialize them or query per session when absent.
      const contextTable = yield* db.get<{ name: string }>(
        sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_acf_context_session'`,
      )
      const directories = new Map<string, { project: Project.Resolved; path: string } | undefined>()
      let lookupTimedOut = false
      while (true) {
        const state = yield* readState(db)
        const cursorValue = state?.phase === "sessions" ? state.cursor : undefined
        const nextID = yield* db.get<{
          id: string
          project_id: string
          workspace_id: string | null
          directory: string
          path: string | null
          time_updated: number
          imported: number
        }>(sql`
          SELECT id, project_id, workspace_id, directory, path, time_updated,
            EXISTS (SELECT 1 FROM session_v2 WHERE session_v2.id = session.id) AS imported
          FROM session
          ${cursorValue === undefined ? sql`` : sql`WHERE id < ${cursorValue}`}
          ORDER BY id DESC LIMIT 1
        `)
        if (!nextID) break
        const permission = policies.get(nextID.id)
        if (!permission)
          return yield* Effect.die(new Error(`Legacy session changed after permission preflight: ${nextID.id}`))
        const projectID = projects.has(nextID.project_id) ? nextID.project_id : Project.ID.global
        // Legacy ACP sessions can store a cwd relative to an unknown process directory.
        // Use the project worktree instead, and leave the original V1 row intact.
        const directory =
          !nextID.directory || storedAbsolutePath(nextID.directory)
            ? nextID.directory
            : (storedAbsolutePath(projects.get(projectID) ?? path.parse(global.data).root) ?? "")
        const unowned =
          projectID === Project.ID.global &&
          nextID.workspace_id === null &&
          !nextID.imported &&
          directory === nextID.directory
        if (unowned && !lookupTimedOut && !directories.has(directory)) {
          const resolved = yield* resolveDirectory(directory)
          // One hung directory (e.g. a dead network mount) usually means more; leave the rest under global.
          if (Option.isNone(resolved)) {
            lookupTimedOut = true
            yield* Effect.logWarning("Stopped resolving V1 session directories after a timeout", { directory })
          }
          directories.set(directory, Option.getOrUndefined(resolved))
        }
        const owner = unowned ? directories.get(directory) : undefined
        // File handles are opened/closed before the SQL transaction; stored Read receipts never reach this path.
        const attachments = new Map<string, V1Attachment.Acquisition>()
        for (const file of localBySession.get(nextID.id) ?? []) {
          const inspection = inspected.get(file.candidate.id)
          if (!inspection)
            return yield* Effect.die(new Error(`Missing local attachment preflight: ${file.candidate.id}`))
          attachments.set(
            file.candidate.id,
            inspection.status === "eligible"
              ? yield* V1Attachment.acquire(file.candidate, assetOptions)
              : {
                  id: file.candidate.id,
                  status: inspection.status,
                  ...(inspection.size === undefined ? {} : { size: inspection.size }),
                },
          )
        }
        const report = yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              yield* tx
                .insert(KVTable)
                .values({ key: MIGRATION_STATE_KEY, value: { phase: "sessions", cursor: nextID.id } })
                .onConflictDoUpdate({
                  target: KVTable.key,
                  set: { value: { phase: "sessions", cursor: nextID.id }, time_updated: Date.now() },
                })
                .run()
              // Rewriting messages would cascade away context records but leave revision/state/readings behind.
              if (
                contextTable &&
                (yield* tx.get<{ session_id: string }>(
                  sql`SELECT session_id FROM _acf_context_session WHERE session_id = ${nextID.id}`,
                ))
              ) {
                const stored = yield* tx.get<{ value: string }>(
                  sql`SELECT value FROM kv WHERE key = ${V1Fidelity.reportKey(nextID.id)}`,
                )
                const previous = stored
                  ? Option.getOrUndefined(Schema.decodeUnknownOption(V1Fidelity.Report)(V1Fidelity.json(stored.value)))
                  : undefined
                if (stored && !previous)
                  return yield* Effect.logWarning("V1 re-import refused; saved conversion report left untouched", {
                    sessionID: nextID.id,
                    reason: "context-session-reimport-refused",
                    key: V1Fidelity.reportKey(nextID.id),
                  })
                const counts = yield* tx.get<{ messages: number; parts: number }>(sql`
                  SELECT (SELECT COUNT(*) FROM message WHERE session_id = ${nextID.id}) AS messages,
                    (SELECT COUNT(*) FROM part WHERE session_id = ${nextID.id}) AS parts
                `)
                const accounting = V1Fidelity.accounting(
                  previous?.source.messages ?? counts!.messages,
                  previous?.source.parts ?? counts!.parts,
                  previous,
                )
                accounting.add("context-session-reimport-refused")
                const report = accounting.finish(previous?.output ?? 0)
                const value = sql`${JSON.stringify(report)}`
                yield* tx
                  .insert(KVTable)
                  .values({ key: V1Fidelity.reportKey(nextID.id), value })
                  .onConflictDoUpdate({ target: KVTable.key, set: { value, time_updated: Date.now() } })
                  .run()
                return report
              }
              if (projectID !== nextID.project_id)
                yield* Effect.logWarning("Reassigned V1 session with missing project", {
                  sessionID: nextID.id,
                  projectID: nextID.project_id,
                })
              if (directory !== nextID.directory)
                yield* Effect.logWarning("Replaced relative V1 session directory", {
                  sessionID: nextID.id,
                  directory: nextID.directory,
                  resolved: directory,
                })
              if (owner && !projects.has(owner.project.id))
                yield* tx
                  .insert(ProjectTable)
                  .values({
                    id: owner.project.id,
                    worktree: owner.project.canonical,
                    vcs: owner.project.vcs?.type,
                    sandboxes: [],
                    time_active: nextID.time_updated,
                  })
                  .onConflictDoNothing()
                  .run()
              yield* tx.run(sql`
                  INSERT OR IGNORE INTO session_v2 (
                    id, project_id, workspace_id, parent_id, slug, directory, path, title, version, share_url,
                    summary_additions, summary_deletions, summary_files, summary_diffs, metadata, cost,
                    tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
                    revert, permission, agent, model, time_created, time_updated, time_compacting, time_archived
                  )
                  SELECT
                    id, ${owner?.project.id ?? projectID}, workspace_id, parent_id, slug, ${directory}, ${owner?.path ?? nextID.path}, title, version, share_url,
                    summary_additions, summary_deletions, summary_files, summary_diffs, metadata, cost,
                    tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
                    revert, NULL, agent, model, time_created, time_updated, time_compacting, time_archived
                  FROM session
                  WHERE id = ${nextID.id}
                `)
              const next = yield* tx
                .select()
                .from(SessionTable)
                .where(eq(SessionTable.id, SessionSchema.ID.make(nextID.id)))
                .get()
              if (!next) return yield* Effect.die(new Error(`Failed to copy V1 session ${nextID.id}`))
              if (
                next.permission !== null &&
                (next.permission.length !== (permission.permissions?.length ?? 0) ||
                  next.permission.some((rule, index) => {
                    const source = permission.permissions?.[index]
                    return (
                      rule.action !== source?.action ||
                      rule.resource !== source?.resource ||
                      rule.effect !== source?.effect
                    )
                  }))
              )
                return yield* Effect.die(new Error(`Conflicting native permissions for legacy session: ${nextID.id}`))
              const sourceMessages = yield* tx.all<SourceMessage>(
                sql`SELECT id, session_id, time_created, time_updated, data FROM message WHERE session_id = ${next.id}`,
              )
              const sourceParts = yield* tx.all<SourcePart>(
                sql`SELECT id, message_id, session_id, time_created, time_updated, data FROM part WHERE session_id = ${next.id}`,
              )
              const transformed = transformSession({
                session: next,
                messages: sourceMessages,
                parts: sourceParts,
                worktree: V1Fidelity.root(nextID.directory, sourceProjects.get(nextID.project_id) ?? []),
                attachments,
              })
              const accounting = V1Fidelity.accounting(sourceMessages.length, sourceParts.length, transformed.report)
              Array.from({ length: permission.source - permission.narrowed.length }).forEach(() =>
                accounting.add("session-permission-rule-translated"),
              )
              permission.narrowed.forEach((item) =>
                accounting.add(`session-permission-${item.reason}-${item.operation}`),
              )
              Array.from({ length: permission.expanded }).forEach(() =>
                accounting.add("session-permission-alias-expanded"),
              )
              Array.from({ length: permission.unverified }).forEach(() =>
                accounting.add("session-permission-action-unverified"),
              )
              Array.from({ length: permission.omitted }).forEach(() =>
                accounting.add("session-permission-field-not-projected"),
              )
              if (profileColumn) {
                const source = yield* tx.get<{ task_model_profile: string | null; model: string | null }>(
                  sql`SELECT task_model_profile, model FROM session WHERE id = ${next.id}`,
                )
                const pin = source
                  ? V1Fidelity.pin(
                      source.task_model_profile,
                      { agent: transformed.session.agent, parent_id: next.parent_id, time_updated: next.time_updated },
                      source.model,
                      accounting,
                    )
                  : undefined
                if (pin) {
                  const key = PluginStorageKey.key(DelegationProfile.pluginID, DelegationProfile.key(next.id))
                  const existing = yield* tx.select().from(KVTable).where(eq(KVTable.key, key)).get()
                  if (existing) {
                    const record = Option.getOrUndefined(
                      Schema.decodeUnknownOption(DelegationProfile.Record)(existing.value),
                    )
                    if (
                      !record ||
                      record.alias !== pin.alias ||
                      record.agent !== pin.agent ||
                      record.parentID !== pin.parentID ||
                      !DelegationProfile.same(record.model, pin.model)
                    )
                      accounting.add("existing-profile-conflict")
                  }
                  if (!existing) yield* tx.insert(KVTable).values({ key, value: pin }).run()
                }
              }
              yield* Effect.forEach(transformed.warnings, (warning) =>
                Effect.logWarning("Skipped V1 migration row", warning),
              )
              yield* tx.delete(SessionMessageTable).where(eq(SessionMessageTable.session_id, next.id)).run()
              yield* Effect.forEach(transformed.messages, (message) =>
                tx
                  .insert(SessionMessageTable)
                  .values({
                    id: SessionMessage.ID.make(message.id),
                    session_id: SessionSchema.ID.make(message.session_id),
                    type: message.type,
                    seq: message.seq,
                    time_created: message.time_created,
                    time_updated: message.time_updated,
                    data: sql`${JSON.stringify(message.data)}`,
                  })
                  .run(),
              )
              yield* tx
                .update(SessionTable)
                // The validated native policy commits with history/report/cursor; never copy the raw V1 shape.
                .set({
                  ...transformed.session,
                  permission: next.permission ?? permission.permissions,
                  time_updated: next.time_updated,
                })
                .where(eq(SessionTable.id, next.id))
                .run()
              yield* tx
                .insert(EventSequenceTable)
                .values({ aggregate_id: next.id, seq: transformed.watermark })
                .onConflictDoUpdate({
                  target: EventSequenceTable.aggregate_id,
                  set: { seq: transformed.watermark, owner_id: null },
                })
                .run()
              const report = accounting.finish(transformed.messages.length)
              const value = sql`${JSON.stringify(report)}`
              yield* tx
                .insert(KVTable)
                .values({ key: V1Fidelity.reportKey(next.id), value })
                .onConflictDoUpdate({ target: KVTable.key, set: { value, time_updated: Date.now() } })
                .run()
              return report
            }),
          )
          .pipe(Effect.orDie)
        if (report?.attention)
          yield* Effect.logWarning("V1 conversion findings require attention", {
            sessionID: nextID.id,
            key: V1Fidelity.reportKey(nextID.id),
            counts: report.counts,
            examples: report.examples.length,
            truncated: report.truncated,
          })
        if (owner && !projects.has(owner.project.id)) projects.set(owner.project.id, owner.project.canonical)
        if (runtimeState.status === "running")
          runtimeState = {
            status: "running",
            progress: {
              label: "Migrating sessions",
              numerator: (runtimeState.progress.numerator ?? 0) + 1,
              denominator,
            },
          }
        yield* Effect.yieldNow
      }
      yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            yield* tx
              .insert(KVTable)
              .values({ key: MIGRATION_STATE_KEY, value: { phase: "completed" } })
              .onConflictDoUpdate({
                target: KVTable.key,
                set: { value: { phase: "completed" }, time_updated: Date.now() },
              })
              .run()
          }),
        )
        .pipe(Effect.orDie)
      return { status: "completed" as const }
    }).pipe(Effect.orDie),
  )
}

// V1 grouped non-git sessions under global; V2 resolves an owner for each directory.
// Discovery must not publish adoption events for sessions already stored in V2.
// Any failure keeps the session under global. The lookup runs detached so a filesystem or git call
// that ignores interruption cannot stall the migration; Option.none means it timed out.
function resolveDirectory(directory: string) {
  return Effect.gen(function* () {
    const fiber = yield* Effect.forkDetach(
      Effect.gen(function* () {
        if (!directory) return
        const fs = yield* FSUtil.Service
        const normalized = yield* fs
          .realPath(path.resolve(FSUtil.windowsPath(directory)))
          .pipe(Effect.orElseSucceed(() => undefined))
        if (!normalized || !(yield* fs.isDir(normalized))) return
        const projects = yield* Project.Service
        const project = yield* projects.resolve(AbsolutePath.make(normalized), { persist: false })
        return {
          project,
          path: path.relative(project.directory, normalized).replaceAll("\\", "/"),
        }
      }),
    )
    const result = yield* Fiber.join(fiber).pipe(
      Effect.catchDefect((defect) =>
        Effect.logWarning("Failed to resolve V1 session directory", { directory, defect }).pipe(Effect.as(undefined)),
      ),
      Effect.timeoutOption("5 seconds"),
    )
    if (Option.isNone(result)) yield* Effect.forkDetach(Fiber.interrupt(fiber))
    return result
  })
}

function nextPath(options: Options, data: string) {
  if (options.nextDatabasePath) return options.nextDatabasePath
  if (process.env.OPENCODE_DB === ":memory:") return undefined
  return path.join(data, "opencode-next.db")
}

function openNextDatabase(sourcePath: string) {
  return Effect.acquireRelease(
    Effect.gen(function* () {
      const sqlite = yield* Effect.promise(() => import("bun:sqlite"))
      return new sqlite.Database(sourcePath, { readonly: true, strict: true })
    }),
    (source) => Effect.sync(() => source.close()),
  )
}

function countNextSessions(sourcePath: string | undefined) {
  if (!sourcePath || !existsSync(sourcePath)) return Effect.succeed(0)
  return Effect.scoped(
    Effect.gen(function* () {
      const source = yield* openNextDatabase(sourcePath)
      if (!isNextDatabase(source)) return 0
      return source.query<{ value: number }, []>("SELECT COUNT(*) AS value FROM session").get()?.value ?? 0
    }),
  )
}

function importNextDatabase(
  db: Database.Interface["db"],
  sourcePath: string | undefined,
  onProgress: (completed: number) => void,
): Effect.Effect<void, unknown> {
  if (!sourcePath || !existsSync(sourcePath)) return Effect.void
  return Effect.scoped(
    Effect.gen(function* () {
      const source = yield* openNextDatabase(sourcePath)
      if (!isNextDatabase(source)) {
        yield* Effect.logWarning("Skipped incompatible opencode-next.db", { path: sourcePath })
        return
      }
      source.run("BEGIN")
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (source.inTransaction) source.run("ROLLBACK")
        }),
      )
      const projects = new Map(
        selectNextRows<NextProject>(source, "project", NEXT_PROJECT_COLUMNS).map((project) => [project.id, project]),
      )
      const sessions = selectNextRows<NextSession>(source, "session", NEXT_SESSION_COLUMNS)
      for (const [index, session] of sessions.entries()) {
        const project = projects.get(session.project_id)
        const projectID = project ? session.project_id : Project.ID.global
        if (!project) {
          yield* Effect.logWarning("Reassigned previous V2 session with missing project", {
            sessionID: session.id,
            projectID: session.project_id,
          })
        }
        const messages = source
          .query<
            NextMessage,
            [string]
          >("SELECT id, session_id, type, seq, time_created, time_updated, data FROM session_message WHERE session_id = ? ORDER BY seq")
          .all(session.id)
        yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              if (project)
                yield* tx.run(sql`
                  INSERT OR IGNORE INTO project (
                    id, worktree, vcs, name, icon_url, icon_url_override, icon_color,
                    time_created, time_updated, time_initialized, time_active, sandboxes, commands
                  ) VALUES (
                    ${project.id}, ${project.worktree}, ${project.vcs}, ${project.name}, ${project.icon_url},
                    ${project.icon_url_override}, ${project.icon_color}, ${project.time_created}, ${project.time_updated},
                    ${project.time_initialized}, ${project.time_updated}, ${project.sandboxes}, ${project.commands}
                  )
                `)
              const existing = yield* tx
                .select({ id: SessionTable.id })
                .from(SessionTable)
                .where(eq(SessionTable.id, SessionSchema.ID.make(session.id)))
                .get()
              if (existing) return
              yield* tx.run(sql`
                INSERT INTO session_v2 (
                  id, project_id, workspace_id, parent_id, fork_session_id, fork_boundary, slug, directory,
                  path, title, version, share_url, summary_additions, summary_deletions, summary_files,
                  summary_diffs, metadata, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read,
                  tokens_cache_write, revert, permission, agent, model, time_created, time_updated, time_compacting,
                  time_archived, time_suspended
                ) VALUES (
                  ${session.id}, ${projectID}, ${session.workspace_id}, ${session.parent_id},
                  ${session.fork_session_id}, ${session.fork_boundary}, ${session.slug}, ${session.directory},
                  ${session.path}, ${session.title}, ${session.version}, ${session.share_url},
                  ${session.summary_additions}, ${session.summary_deletions}, ${session.summary_files},
                  ${session.summary_diffs}, ${session.metadata}, ${session.cost}, ${session.tokens_input},
                  ${session.tokens_output}, ${session.tokens_reasoning}, ${session.tokens_cache_read},
                  ${session.tokens_cache_write}, ${session.revert}, ${session.permission}, ${session.agent},
                  ${session.model}, ${session.time_created}, ${session.time_updated}, ${session.time_compacting},
                  ${session.time_archived}, ${session.time_suspended}
                )
              `)
              yield* Effect.forEach(messages, (message) =>
                tx
                  .insert(SessionMessageTable)
                  .values({
                    id: SessionMessage.ID.make(message.id),
                    session_id: SessionSchema.ID.make(message.session_id),
                    type: message.type as SessionMessage.Type,
                    seq: message.seq,
                    time_created: message.time_created,
                    time_updated: message.time_updated,
                    data: sql`${message.data}`,
                  })
                  .run(),
              )
              yield* tx
                .insert(EventSequenceTable)
                .values({ aggregate_id: session.id, seq: messages.at(-1)?.seq ?? -1 })
                .onConflictDoUpdate({
                  target: EventSequenceTable.aggregate_id,
                  set: { seq: messages.at(-1)?.seq ?? -1, owner_id: null },
                })
                .run()
            }),
          )
          .pipe(Effect.orDie)
        onProgress(index + 1)
        yield* Effect.yieldNow
      }
      source.run("COMMIT")
    }),
  )
}

function isNextDatabase(source: SQLiteDatabase) {
  const tables = new Set(
    source
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((table) => table.name),
  )
  return tables.has("project") && tables.has("session") && tables.has("session_message")
}

function selectNextRows<A>(source: SQLiteDatabase, table: "project" | "session", definition: NextColumns<A>) {
  const columns = new Set(
    source
      .query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)")
      .all(table)
      .map((column) => column.name),
  )
  const missing = Object.entries(definition)
    .filter(([column, strategy]) => strategy === "required" && !columns.has(column))
    .map(([column]) => column)
  if (missing.length)
    throw new Error(`Incompatible opencode-next.db: ${table} is missing required columns: ${missing.join(", ")}`)
  const projection = Object.entries(definition).map(([column, strategy]) => {
    if (columns.has(column)) return `"${column}"`
    if (
      typeof strategy === "object" &&
      strategy !== null &&
      "fallback" in strategy &&
      typeof strategy.fallback === "string" &&
      columns.has(strategy.fallback)
    )
      return `"${strategy.fallback}" AS "${column}"`
    return `NULL AS "${column}"`
  })
  return source
    .query<A, []>(`SELECT ${projection.join(", ")} FROM "${table}"${table === "session" ? ' ORDER BY "id" DESC' : ""}`)
    .all()
}

function row(
  source: SourceMessage,
  message: {
    readonly id: string
    readonly type: SessionMessage.Type
    readonly time: { readonly created: number }
    readonly [key: string]: unknown
  },
): TransformResult["messages"][number] {
  const { id, type, ...data } = message
  return {
    id,
    session_id: source.session_id,
    type,
    seq: 0,
    time_created: source.time_created,
    time_updated: source.time_updated,
    data,
  }
}

const RENAMED_TOOLS: Readonly<Record<string, string>> = { bash: "shell", task: "subagent", apply_patch: "patch" }
const PATH_TOOLS = ["read", "edit", "write"]
const REMOVED_TOOLS = ["todowrite"]

/**
 * Tells the model about V1 tools it called in the still-visible history whose
 * V2 names or arguments differ, so it does not repeat those calls. Only tools
 * that actually appear after the last compaction are mentioned.
 */
function legacyToolNotice(messages: ReadonlyArray<TransformResult["messages"][number]>) {
  const start = messages.findLastIndex((message) => message.type === "compaction")
  const called = new Set(
    messages.slice(start + 1).flatMap((message) => {
      if (message.type !== "assistant" || !Array.isArray(message.data.content)) return []
      return message.data.content.flatMap((item: Record<string, unknown>) =>
        item.type === "tool" && typeof item.name === "string" ? [item.name] : [],
      )
    }),
  )
  const list = (names: ReadonlyArray<string>) => names.map((name) => `\`${name}\``).join(", ")
  const renamed = Object.keys(RENAMED_TOOLS).filter((name) => called.has(name))
  const paths = PATH_TOOLS.filter((name) => called.has(name))
  const removed = REMOVED_TOOLS.filter((name) => called.has(name))
  const parts = [
    ...(renamed.length === 1
      ? [`The \`${renamed[0]}\` tool is now \`${RENAMED_TOOLS[renamed[0]]}\` and must be called by that name.`]
      : renamed.length > 1
        ? [
            `The following tools were renamed and must be called by their new names: ${renamed
              .map((name) => `\`${name}\` is now \`${RENAMED_TOOLS[name]}\``)
              .join("; ")}.`,
          ]
        : []),
    ...(called.has("task")
      ? ["The `subagent` tool takes `agent` instead of `subagent_type` and `sessionID` instead of `task_id`."]
      : []),
    ...(paths.length === 1
      ? [`The \`${paths[0]}\` tool now takes \`path\` instead of \`filePath\`.`]
      : paths.length > 1
        ? [`The following tools now take \`path\` instead of \`filePath\`: ${list(paths)}.`]
        : []),
    ...(called.has("skill") ? ["The `skill` tool now takes `id` instead of `name`."] : []),
    ...(removed.length === 1
      ? [`The \`${removed[0]}\` tool is no longer available by default. Only call it if it is in your tool list.`]
      : removed.length > 1
        ? [
            `The following tools are no longer available by default. Only call them if they are in your tool list: ${list(removed)}.`,
          ]
        : []),
  ]
  if (parts.length === 0) return undefined
  return ["The available tools have changed.", ...parts].join("\n\n")
}

// V1 stored SDK namespace maps; v2 stores the producing provider's leaf. Do not guess from provider aliases.
function native(
  metadata: Record<string, unknown> | undefined,
  report: V1Fidelity.Accounting,
  messageID: string,
  partID: string,
) {
  if (metadata === undefined) return undefined
  const namespaces = Object.values(metadata).filter(
    (value): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value),
  )
  if (namespaces.length === 1) return Object.keys(namespaces[0]!).length ? namespaces[0] : undefined
  if (namespaces.length === 0) return undefined
  report.add("provider-metadata-namespace-ambiguous", messageID, partID)
  return metadata
}

function migrateTool(
  part: typeof SessionV1.ToolPart.Type,
  fallback: number,
  native: Record<string, unknown> | undefined,
) {
  const base = {
    type: "tool" as const,
    id: part.callID,
    name: part.tool,
    ...(native ? { native } : {}),
  }
  if (part.state.status === "completed")
    return {
      ...base,
      state: {
        status: "completed",
        input: part.state.input,
        content:
          part.state.time.compacted === undefined
            ? [
                { type: "text", text: part.state.output },
                ...(part.state.attachments ?? []).map((file) => ({
                  type: "file" as const,
                  uri: file.url,
                  mime: file.mime,
                  ...(file.filename ? { name: file.filename } : {}),
                })),
              ]
            : [{ type: "text", text: "[Old tool result content cleared]" }],
        metadata: part.state.metadata,
      },
      time: { created: part.state.time.start, completed: part.state.time.end },
    }
  if (part.state.status === "error")
    return {
      ...base,
      state: {
        status: "error",
        input: part.state.input,
        error: {
          type:
            part.state.metadata?.interrupted === true || (part.tool === "task" && part.state.error === "Cancelled")
              ? "tool.interrupted"
              : "tool.execution",
          message: part.state.error,
        },
        ...(typeof part.state.metadata?.output === "string"
          ? { content: [{ type: "text", text: part.state.metadata.output }] }
          : {}),
        ...(part.state.metadata ? { metadata: part.state.metadata } : {}),
      },
      time: { created: part.state.time.start, completed: part.state.time.end },
    }
  return {
    ...base,
    state: {
      status: "error",
      input: part.state.input,
      error: { type: "tool.interrupted", message: "Tool execution was interrupted before V2 migration" },
      ...(part.state.status === "running" && part.state.metadata ? { metadata: part.state.metadata } : {}),
    },
    time: { created: part.state.status === "running" ? part.state.time.start : fallback },
  }
}

function migrateError(error: NonNullable<(typeof SessionV1.Assistant.Type)["error"]>) {
  const message =
    error.name === "MessageAbortedError"
      ? "Step interrupted"
      : "message" in error.data
        ? error.data.message
        : error.name === "MessageOutputLengthError"
          ? "The model exceeded its output limit"
          : error.name
  const type =
    error.name === "SnapshotAuthorityError"
      ? "snapshot.authority"
      : error.name === "ProviderAuthError"
        ? "provider.auth"
        : error.name === "ContentFilterError"
          ? "provider.content-filter"
          : error.name === "ContextOverflowError"
            ? "provider.invalid-request"
            : error.name === "StructuredOutputError" || error.name === "MessageOutputLengthError"
              ? "provider.invalid-output"
              : error.name === "MessageAbortedError"
                ? "aborted"
                : error.name === "APIError"
                  ? "provider.error"
                  : "unknown"
  return { type, message, ...(error.name === "SnapshotAuthorityError" ? { barrier: error.data.barrier } : {}) }
}

function normalizeFinish(finish: string | undefined) {
  if (!finish) return undefined
  return (
    (["stop", "length", "tool-calls", "content-filter", "error", "unknown"] as const).find(
      (value) => value === finish,
    ) ?? "unknown"
  )
}

function fileReference(part: SessionV1.FilePart, captured = false) {
  const label =
    (part.url.startsWith("file:") ? part.url : undefined) ??
    part.filename ??
    (part.url.startsWith("data:") ? "inline attachment" : part.source?.type === "resource" ? part.source.uri : part.url)
  if (captured)
    return `[Local file reference: ${label} (${part.mime}). Historical Read output is retained in this conversation.]`
  return `[Attachment unavailable after migration: ${label} (${part.mime})]`
}

function serializeRecent(
  messages: ReadonlyArray<{ row: SourceMessage; value: typeof SessionV1.Info.Type }>,
  parts: Map<string, Array<{ row: SourcePart; value: typeof SessionV1.Part.Type }>>,
) {
  return messages
    .flatMap((message) => {
      const owned = parts.get(message.row.id)?.map((part) => part.value) ?? []
      if (message.value.role === "user")
        return [
          `[User]: ${owned
            .filter((part) => part.type === "text" && !part.ignored)
            .map((part) => (part.type === "text" ? part.text : ""))
            .join("\n\n")}`,
        ]
      // A response the content filter refused is never sent to a model again (CP-ocp-053 C-15, opencode-pr:1710).
      if (
        normalizeFinish(message.value.finish) === "content-filter" ||
        message.value.error?.name === "ContentFilterError"
      )
        return []
      return owned.flatMap((part) =>
        part.type === "text"
          ? [`[Assistant]: ${part.text}`]
          : part.type === "reasoning" && part.text
            ? [`[Assistant reasoning]: ${part.text}`]
            : [],
      )
    })
    .join("\n\n")
}

function readState(db: Database.Interface["db"]): Effect.Effect<MigrationState | undefined> {
  return db
    .select({ value: KVTable.value })
    .from(KVTable)
    .where(eq(KVTable.key, MIGRATION_STATE_KEY))
    .get()
    .pipe(
      Effect.map((row) => parseState(row?.value)),
      Effect.orDie,
    )
}

function parseState(input: unknown): MigrationState | undefined {
  if (!input || typeof input !== "object" || !("phase" in input)) return
  if (input.phase === "completed") return { phase: "completed" }
  if (input.phase !== "sessions") return
  if (!("cursor" in input) || input.cursor === undefined) return { phase: "sessions" }
  if (typeof input.cursor === "string") return { phase: "sessions", cursor: input.cursor }
}

function hasLegacySessions(db: Database.Interface["db"]) {
  return db.get(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session'`).pipe(
    Effect.map((row) => row !== undefined),
    Effect.orDie,
  )
}
