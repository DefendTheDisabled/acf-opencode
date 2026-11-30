import type { ConfigEntry } from "@opencode/client"
import { Locale } from "./locale"
import { buildMetadataDisplay, consentValue, type MetadataDisplay } from "./permission-metadata"
import { canonicalToolName, finiteNumber, webSearchProviderLabel } from "./tool-display"

type Dict = Record<string, unknown>

// An access petition (ACF CP-ocp-061): `request_access` re-raises a request that was declined for no reply. The raised
// request keeps the original action, resources, save and metadata; its `source` is the current `request_access` call.
export type PermissionPetition = {
  label: string
  // The agent's reason, sanitized and capped like any other consent text; absent when it gave none.
  reason?: string
  // The declined tool call, for the body's command or input. Never the request's own (current) source.
  originalSource?: { messageID: string; id: string }
}

export type PermissionPresentation = {
  icon: string
  title: string
  lines: string[]
  diff?: string
  patch?: string
  file?: string
  // Set only by the fallback (plugin and MCP tools) when the request carries metadata, so the full
  // TUI can style it; `lines` holds the same content as plain text for the mini footer.
  metadata?: MetadataDisplay
  // Set only for a petition, to show above whichever body the original request has.
  petition?: PermissionPetition
  // ACF CP-ocp-104 §2.4 (review B-07): set when the request's tool call is not loaded here, so a body that would show
  // the call's input shows the request's own resources and metadata instead, under this notice.
  incomplete?: string
}

export type PermissionPresentationInput = {
  action: string
  resources: ReadonlyArray<unknown>
  metadata?: unknown
  input?: unknown
  toolMetadata?: unknown
  // Parsed from `metadata` by `permissionPetition`. Its internal key is then left out of every metadata read.
  petition?: PermissionPetition
  // The request names a tool call whose part this client has not loaded (a question from another session, or a
  // child's call the view has not synced). Then no input is known, and nothing the request did not carry is shown.
  sourceAbsent?: boolean
}

export const DETAILS_NOT_LOADED = "Details not loaded: shown from the request alone."

// Branches whose body reads the tool call's input; the others show only what the request carries.
const READS_INPUT = new Set([
  "edit",
  "read",
  "list",
  "glob",
  "grep",
  "shell",
  "subagent",
  "webfetch",
  "websearch",
  "lsp",
])

// Request metadata a native body already shows when its call is not loaded: an edit's diff and file list, a fetch's
// URL, a search's query and provider. Every other key the request carries is listed under the body.
const SHOWN_METADATA: Record<string, readonly string[]> = {
  edit: ["files", "diff", "filepath"],
  webfetch: ["url"],
  websearch: ["query", "provider"],
}

// A presentation plus the resources its body shows, by identity, so the request-only fallback lists only the others.
type Presented = PermissionPresentation & { shown?: readonly string[] }

// The one place that reads `metadata.petition`. Request metadata crosses the SDK JSON boundary, so any shape can
// arrive here and none may throw. Only the shape `request_access` raises is a petition (packages/core/src/acf/
// permission/plugin.ts): a non-empty `originalRequestID`, a string `reason` (empty is valid and shows the label
// alone) and, optionally, the declined call as a tool source. Any other value is a plugin's own metadata and stays
// visible as an ordinary row.
export function permissionPetition(metadata: unknown): PermissionPetition | undefined {
  const petition = dict(dict(metadata).petition)
  if (!text(petition.originalRequestID) || typeof petition.reason !== "string") return undefined
  const source = dict(petition.originalSource)
  if (
    petition.originalSource !== undefined &&
    !(source.type === "tool" && typeof source.messageID === "string" && typeof source.id === "string")
  )
    return undefined
  const reason = buildMetadataDisplay({ reason: petition.reason }).reason
  const messageID = text(source.messageID)
  const id = text(source.id)
  return {
    label: "Access petition: the agent will wait for your answer",
    ...(reason ? { reason } : {}),
    ...(messageID && id ? { originalSource: { messageID, id } } : {}),
  }
}

export function permissionPresentation(
  source: PermissionPresentationInput,
  formatPath: (value: string) => string = (value) => value,
): PermissionPresentation {
  const result: Presented = source.petition
    ? {
        ...present({ ...source, metadata: withoutPetition(source.metadata) }, formatPath),
        petition: source.petition,
      }
    : present(source, formatPath)
  const shown = source.sourceAbsent ? absent(source, result) : result
  return Object.fromEntries(Object.entries(shown).filter(([key]) => key !== "shown")) as PermissionPresentation
}

// A body built without the call's input shows everything the request carries, under the notice: every resource its
// body does not already show, then the request's own metadata, as the plugin fallback shows it.
function absent(source: PermissionPresentationInput, result: Presented): Presented {
  const action = canonicalToolName(source.action)
  if (!READS_INPUT.has(action)) return result
  const shown = result.shown ?? []
  const others = source.resources
    .filter((item): item is string => typeof item === "string" && !shown.includes(item))
    .map((item) => `- ${item}`)
  const omitted = SHOWN_METADATA[action] ?? []
  const carried = buildMetadataDisplay(
    Object.fromEntries(
      Object.entries(dict(source.metadata)).filter(
        ([key, value]) => value !== undefined && key !== "petition" && !omitted.includes(key),
      ),
    ),
  )
  return {
    ...result,
    lines: [
      ...result.lines,
      ...others,
      ...(carried.reason ? [carried.reason] : []),
      ...carried.rows.map((row) => `${row.label}: ${row.value}`),
      ...carried.notices,
    ],
    incomplete: DETAILS_NOT_LOADED,
  }
}

function withoutPetition(metadata: unknown) {
  return Object.fromEntries(Object.entries(dict(metadata)).filter(([key]) => key !== "petition"))
}

function present(source: PermissionPresentationInput, formatPath: (value: string) => string): Presented {
  const action = canonicalToolName(source.action)
  const input = normalizeInput(action, source.input)
  const metadata = { ...dict(source.toolMetadata), ...dict(source.metadata) }
  const resources = source.resources.filter((item): item is string => typeof item === "string")

  if (action === "edit") {
    const file = text(input.path) || resources[0] || ""
    const first = dict(Array.isArray(metadata.files) ? metadata.files[0] : undefined)
    const preview = text(first.patch) || text(first.diff)
    const diff = preview || text(metadata.diff) || undefined
    // ACF: truthful consent needs every requested file, even when the call is loaded and only its first diff is shown.
    // The request carries the full scope (e.g. both names in a rename); tool or diff metadata can name fewer files.
    const others = resources.length > 1 ? resources.filter((item) => item !== file) : []
    return {
      icon: "→",
      title: `Edit ${formatPath(file)}`,
      lines: others.length
        ? [preview ? "Also changes (diff not shown):" : "Also changes:", ...others.map((item) => `- ${item}`)]
        : [],
      diff,
      patch: diff ? undefined : text(input.patchText) || undefined,
      file,
      shown: [file, ...others],
    }
  }

  if (action === "read" || action === "list") {
    const value = text(input.path) || resources[0] || ""
    const title = action === "read" ? "Read" : "List"
    return {
      icon: "→",
      title: `${title} ${formatPath(value)}`,
      lines: value ? [`Path: ${formatPath(value)}`] : [],
      shown: [value],
    }
  }

  if (action === "glob" || action === "grep") {
    const pattern = text(input.pattern) || resources[0] || ""
    const title = action === "glob" ? "Glob" : "Grep"
    return {
      icon: "✱",
      title: `${title} "${pattern}"`,
      lines: pattern ? [`Pattern: ${pattern}`] : [],
      shown: [pattern],
    }
  }

  if (action === "shell") {
    const command = text(input.command)
    return {
      icon: "#",
      title: "Shell command",
      lines: command ? [`$ ${command}`] : resources.map((item) => `- ${item}`),
      shown: command ? [] : resources,
    }
  }

  if (action === "subagent") {
    // With the call not loaded, the agent is the one the request names (its resource), never an assumed default. A
    // loaded call is labelled by its resource too: that is the agent asked about, and with role profiles on an old
    // agent ID in the call resolves to its role (row 4, a6fee87a §6.1). Without profiles the two are the same ID.
    const named = text(input.agent)
    const agent = (named && resources[0]) || named || (source.sourceAbsent ? resources[0] || "" : "general")
    const description = text(input.description)
    return {
      icon: "#",
      title: agent ? `${Locale.titlecase(agent)} Subagent` : "Subagent",
      lines: description ? [`◉ ${description}`] : [],
      shown: [agent],
    }
  }

  if (action === "webfetch") {
    const url = text(input.url) || text(metadata.url) || (source.sourceAbsent ? resources[0] || "" : "")
    return {
      icon: "%",
      title: `WebFetch ${url}`,
      lines: url ? [`URL: ${url}`] : [],
      shown: [url],
    }
  }

  if (action === "websearch") {
    const query = text(input.query) || text(metadata.query)
    const title = webSearchProviderLabel(metadata.provider)
    return {
      icon: "◈",
      title: query ? `${title} "${query}"` : title,
      lines: query ? [`Query: ${query}`] : [],
      shown: [query],
    }
  }

  if (action === "lsp") {
    const file = text(input.path)
    // "request" names a loaded call that gave no operation; with no call loaded the operation is simply unknown.
    const operation = text(input.operation) || (source.sourceAbsent ? "" : "request")
    const line = finiteNumber(input.line)
    const character = finiteNumber(input.character)
    const position = line !== undefined && character !== undefined ? `${line}:${character}` : undefined
    return {
      icon: "→",
      title: `LSP${operation ? ` ${operation}` : ""}${file ? ` ${formatPath(file)}${position ? `:${position}` : ""}` : ""}`,
      lines: [
        ...(input.operation ? [`Operation: ${operation}`] : []),
        ...(file ? [`Path: ${formatPath(file)}`] : []),
        ...(position ? [`Position: ${position}`] : []),
      ],
    }
  }

  if (action === "external_directory") {
    const raw = text(metadata.parentDir) || text(metadata.filepath) || resources[0] || ""
    const directory = wildcardDirectory(raw)
    return {
      icon: "←",
      title: `Access external directory ${formatPath(directory)}`,
      lines: resources.map((item) => `- ${item}`),
    }
  }

  if (action === "doom_loop") {
    return {
      icon: "⟳",
      title: "Continue after repeated failures",
      lines: ["This keeps the session running despite repeated failures."],
    }
  }

  // ACF CP-ocp-104 §2.4: native Interlink's two asks. Both read only the request's own metadata, which CP-ocp-103's
  // tool writes; every value is shown as consent text.
  if (action === "interlink") {
    const own = dict(source.metadata)
    const target = text(own.target) || resources[0] || ""
    const kind = text(own.kind)
    return {
      icon: "⇄",
      title: target ? `Contact ${consentValue(target)}` : "Contact another session",
      lines: [...(kind ? [`Sends: ${consentValue(kind)}`] : []), ...resources.map((item) => `- ${consentValue(item)}`)],
    }
  }

  if (action === "interlink_reset") {
    const reset = dict(dict(source.metadata).interlink_reset)
    const pair = (Array.isArray(reset.pair) ? reset.pair : []).filter(
      (item): item is string => typeof item === "string",
    )
    const sender = text(reset.sender)
    const other = pair.find((item) => item !== sender) ?? ""
    const count = finiteNumber(reset.count)
    const limit = finiteNumber(reset.limit)
    const since = finiteNumber(reset.since)
    const recent = (Array.isArray(reset.recent) ? reset.recent : []).map(dict).slice(-3)
    return {
      icon: "⇄",
      title: "Reset the Interlink exchange limit",
      lines: [
        ...(sender || other ? [`Between ${consentValue(sender || "?")} and ${consentValue(other || "?")}`] : []),
        ...(count !== undefined && limit !== undefined
          ? [`${count} of ${limit} exchanges${since !== undefined ? ` since ${Locale.datetime(since)}` : ""}`]
          : []),
        ...recent.map(
          (item) =>
            `${text(item.from) === sender ? "→" : "←"} ${consentValue(text(item.kind) || "message")}: ${consentValue(text(item.first) || "(no text)")}`,
        ),
        "The sender waits for your answer.",
      ],
    }
  }

  // Plugin and MCP tools: show what the request says it is for (ACF CP-ocp-057). Only the request's
  // own metadata is consent text; the running tool's progress metadata merged above is not.
  const parsed = buildMetadataDisplay(source.metadata)
  if (parsed.empty) {
    return {
      icon: "⚙",
      title: `Call tool ${source.action}`,
      lines: [`Tool: ${source.action}`],
    }
  }
  // A petition shows the agent's own reason above this body, so a missing original reason is not announced here.
  const display = source.petition ? { ...parsed, reasonMissing: false } : parsed
  return {
    icon: "⚙",
    title: `Call tool ${source.action}`,
    lines: [
      ...(display.reason ? [display.reason] : display.reasonMissing ? ["(no reason provided)"] : []),
      ...display.rows.map((row) => `${row.label}: ${row.value}`),
      ...display.notices,
    ],
    metadata: display,
  }
}

function wildcardDirectory(value: string) {
  if (!value.endsWith("/*") && !value.endsWith("\\*")) return value
  const prefix = value.slice(0, -1)
  if (/^[\\/]+$/.test(prefix) || /^[A-Za-z]:[\\/]$/.test(prefix)) return prefix
  return prefix.replace(/[\\/]+$/, "")
}

// Whether auto-accept may answer a request of this action. The Interlink exchange-limit question (CP-ocp-103 §2.13)
// is the user's own check on two agents' exchanges, so it always waits for the user (ACF CP-ocp-104 §2.4, review B-05).
// A configured `interlink_reset: allow` still resets without raising it.
export function permissionAutoAnswered(action: string) {
  return action !== "interlink_reset"
}

export function permissionAlwaysLines(input: { action: string; save?: ReadonlyArray<string> }): string[] {
  const save = input.save ?? []
  if (save.length === 1 && save[0] === "*") {
    return [`This will always allow ${input.action} for this project.`]
  }
  return ["This will always allow the following patterns for this project.", ...save.map((item) => `- ${item}`)]
}

export const permissionTemporaryScope =
  "This conversation and its subagents here, until OpenCode's server restarts or you remove this approval."

export function permissionTemporaryLines(input: { action: string; save?: ReadonlyArray<string> }): string[] {
  return [permissionTemporaryScope, `Action: ${input.action}`, ...(input.save ?? []).map((pattern) => `- ${pattern}`)]
}

export function permissionOptionLabel(option: "once" | "session" | "always" | "reject" | "confirm" | "cancel") {
  if (option === "once") return "Allow once"
  if (option === "session") return "Allow until restart"
  if (option === "always") return "Always allow"
  if (option === "reject") return "Reject"
  if (option === "confirm") return "Confirm"
  return "Cancel"
}

// The server's effective `continue_loop_on_deny` for a location's config entries (ACF CP-ocp-059 v0.6,
// ported to v2). Folded as the server folds it (core/src/acf/permission/plugin.ts `settings`): config documents in
// order, the last one that sets the key wins, and unset is off.
export function continueLoopOnDeny(entries: ReadonlyArray<ConfigEntry> | undefined) {
  return (entries ?? []).reduce(
    (continued, entry) =>
      entry.type === "document" && entry.info.continue_loop_on_deny !== undefined
        ? entry.info.continue_loop_on_deny
        : continued,
    false,
  )
}

function normalizeInput(action: string, value: unknown): Dict {
  const input = dict(value)
  const path = text(input.path) || text(input.filePath) || text(input.filepath)
  const agent = text(input.agent) || text(input.subagent_type)
  return {
    ...input,
    ...(["read", "edit", "list", "lsp"].includes(action) && path ? { path } : {}),
    ...(action === "subagent" && agent ? { agent } : {}),
  }
}

function dict(value: unknown): Dict {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  return value as Dict
}

function text(value: unknown) {
  return typeof value === "string" ? value : ""
}
