export * as SessionHistoryHook from "./hooked-history.js"

import type { SessionHistory as History, SessionMessageEncoded as Row } from "@opencode/plugin/effect/session"
import { isDeepStrictEqual as equal } from "node:util"
import { Effect, Option, Schema } from "effect"
import { and, eq, inArray } from "drizzle-orm"
import { Database } from "../database/database.js"
import { PluginHooks } from "../plugin/hooks.js"
import type { SessionContext } from "./context.js"
import { SessionMessage } from "./message.js"
import { SessionMessageTable } from "./sql.js"
import { SessionHistory } from "./history.js"
import { SessionRecentText } from "./recent-text.js"

type Assistant = Extract<Row, { type: "assistant" }>
type Item = Assistant["content"][number]
type Failure = { id?: string; reason: string }

// Item origins form an order-preserving subsequence. Keep at most one equivalence class per DP state;
// edited texts retain no source fields, so their source choices are equivalent. Appends are a second pass.
const align = (given: Assistant, edited: Assistant, append = true): number[] | null | undefined => {
  const memo = new Map<string, number[] | null | undefined>()
  const visit = (at: number, start: number): number[] | null | undefined => {
    if (at === edited.content.length) return []
    const key = `${at}:${start}`
    if (memo.has(key)) return memo.get(key)
    const item = edited.content[at]
    const changed =
      item.type === "text" && !given.content.some((part) => part.type === "text" && part.text === item.text)
    const candidates = given.content.flatMap((part, index) =>
      index < start
        ? []
        : item.type === "text"
          ? part.type === "text" && (changed || part.text === item.text)
            ? [index]
            : []
          : item.type === "tool" && part.type === "tool" && !part.executed
            ? part.id === item.id
              ? [index]
              : []
            : equal(part, item)
              ? [index]
              : [],
    )
    const choices = candidates.flatMap((index) => {
      const rest = visit(at + 1, index + 1)
      if (rest === undefined) return []
      return [rest === null ? null : [changed ? -1 : index, ...rest]]
    })
    const result =
      choices.length === 0
        ? undefined
        : choices.some((choice) => choice === null || !equal(choice, choices[0]))
          ? null
          : choices[0]
    memo.set(key, result)
    return result
  }
  const matched = visit(0, 0)
  if (matched !== undefined || !append) return matched
  const last = edited.content.at(-1)
  if (
    last?.type !== "text" ||
    Object.keys(last).some((key) => key !== "type" && key !== "text") ||
    given.content.some((part) => part.type === "tool" && !part.executed)
  )
    return undefined
  const prefix = align(given, { ...edited, content: edited.content.slice(0, -1) }, false)
  return prefix === undefined || prefix === null ? prefix : [...prefix, -1]
}

const restoreRow = (given: Row, edited: Row): Row | string => {
  if (equal(given, edited)) return given
  if (given.type !== edited.type) return "row type changed"
  if ((given.type === "user" && edited.type === "user") || (given.type === "synthetic" && edited.type === "synthetic"))
    return { ...given, text: edited.text }
  if (given.type !== "assistant" || edited.type !== "assistant") return given
  const origins = align(given, edited)
  if (!origins) return "content origin is missing or ambiguous"
  const content = edited.content.map((item, index): Item | undefined => {
    const origin = origins[index]
    if (origin === -1) return item.type === "text" ? { type: "text", text: item.text } : undefined
    const part = given.content[origin]
    if (item.type !== "tool" || part.type !== "tool" || part.executed) return part
    if (part.state.status !== "completed" && part.state.status !== "error")
      return equal(part.state.input, item.state.input) ? part : undefined
    if (item.state.status === "streaming") return undefined
    if (part.state.status === "error" && "content" in item.state && !equal(part.state.content, item.state.content))
      return undefined
    return {
      ...part,
      state:
        part.state.status === "completed"
          ? {
              ...part.state,
              input: item.state.input,
              content: item.state.status === "completed" ? item.state.content : part.state.content,
            }
          : { ...part.state, input: item.state.input },
    }
  })
  if (content.some((item) => item === undefined)) return "protected field cannot be restored"
  return { ...given, content: content as Item[] }
}

/** Schema-decoded encoded rows in, host-owned fields restored out. Structural failures reject the callback. */
export const restore = (
  given: Row[],
  edited: Row[],
  occupied: ReadonlySet<string> = new Set(),
): { messages: Row[]; failures: Failure[] } => {
  const failures: Failure[] = []
  const ids = edited.map((row) => row.id)
  const before = new Map(given.map((row, index) => [row.id, { row, index }]))
  const order = edited.flatMap((row) => (before.has(row.id) ? [before.get(row.id)!.index] : []))
  const invalid =
    new Set(ids).size !== ids.length
      ? "duplicate row IDs"
      : order.some((index, at) => at > 0 && index <= order[at - 1])
        ? "reordered rows"
        : edited.some((row) => !before.has(row.id) && (row.type !== "synthetic" || occupied.has(row.id)))
          ? "added row is not fresh synthetic"
          : undefined
  if (invalid) return { messages: given, failures: [{ reason: invalid }] }
  const messages = edited.map((row) => {
    const source = before.get(row.id)?.row
    if (!source) return row
    const result = restoreRow(source, row)
    if (typeof result !== "string") return result
    failures.push({ id: row.id, reason: result })
    return source
  })
  return { messages, failures }
}

const codec = Schema.Array(SessionMessage.Info)
const encode = Schema.encodeSync(codec)
const decode = Schema.decodeUnknownOption(codec)

/** ACF CP-ocp-074 S8. Only registered consumers pay for encoding, copying, validation or fresh-ID reads. */
export const make = Effect.gen(function* () {
  const hooks = yield* PluginHooks.Service
  const db = (yield* Database.Service).db
  return Effect.fn("SessionHistoryHook.prepare")(function* (
    context: SessionContext.Loaded,
    purpose: History["purpose"],
    assistantMessageID?: SessionMessage.ID,
    compaction?: History["compaction"],
  ) {
    if (!(yield* hooks.has("session", "history", context.model.ref.providerID)))
      return {
        messages: context.messages,
        changed: false,
        hooked: false,
        checkpoint: undefined as SessionMessage.ID | undefined,
      }
    const original = encode(context.messages) as Row[]
    const first = context.messages[0]
    const checkpoint = first?.type === "compaction" && first.status === "completed" ? first : undefined
    const kept =
      checkpoint && !SessionHistory.isNativeCompaction(checkpoint)
        ? yield* SessionHistory.keptRows(db, context.session.id, checkpoint).pipe(Effect.orDie)
        : undefined
    const event: History = {
      sessionID: context.session.id,
      agent: context.agent.id,
      model: context.model.ref,
      apiModelID: context.model.model.id,
      assistantMessageID,
      purpose,
      compaction,
      tools: Object.fromEntries(
        context.tools.definitions.map((tool) => [
          tool.name,
          { description: tool.description, input: tool.inputSchema },
        ]),
      ),
      messages: original,
      kept: kept === undefined ? undefined : (encode(kept) as Row[]),
    }
    yield* hooks.dispatch("session", "history", event, (callback) =>
      Effect.gen(function* () {
        const before = structuredClone(event.messages)
        const retained = event.kept === undefined ? undefined : structuredClone(event.kept)
        // Never share protected facts or nested data with the callback or its successor.
        const draft = structuredClone({ ...event, messages: before })
        yield* callback(draft)
        const parsed = decode(draft.messages)
        const parsedKept = retained === undefined ? undefined : decode(draft.kept)
        if (
          Option.isNone(parsed) ||
          (parsedKept && Option.isNone(parsedKept)) ||
          (retained === undefined && draft.kept !== undefined)
        ) {
          yield* Effect.logWarning("history hook result does not decode; keeping callback input", {
            sessionID: event.sessionID,
          })
          return
        }
        const edited = encode(parsed.value) as Row[]
        const editedKept = parsedKept && Option.isSome(parsedKept) ? (encode(parsedKept.value) as Row[]) : undefined
        const retainedIDs = new Set(retained?.map((row) => row.id))
        const givenIDs = new Set(before.map((row) => row.id))
        const all = [...edited, ...(editedKept ?? [])]
        if (
          new Set(all.map((row) => row.id)).size !== all.length ||
          edited.some((row) => retainedIDs.has(row.id)) ||
          editedKept?.some((row) => !retainedIDs.has(row.id) || givenIDs.has(row.id))
        ) {
          yield* Effect.logWarning("history hook changed collection membership; keeping callback input", {
            sessionID: event.sessionID,
          })
          return
        }
        const added = edited.flatMap((row) => (givenIDs.has(row.id) ? [] : [SessionMessage.ID.make(row.id)]))
        const stored = added.length
          ? yield* db
              .select({ id: SessionMessageTable.id })
              .from(SessionMessageTable)
              .where(and(eq(SessionMessageTable.session_id, event.sessionID), inArray(SessionMessageTable.id, added)))
              .all()
              .pipe(Effect.orDie)
          : []
        const result = restore(before, edited, new Set(stored.map((row) => row.id)))
        const restoredKept = retained === undefined ? undefined : restore(retained, editedKept!)
        const failures = [...result.failures, ...(restoredKept?.failures ?? [])]
        for (const failure of failures)
          yield* Effect.logWarning("history hook edit restored", { sessionID: event.sessionID, ...failure })
        if (failures.some((failure) => failure.id === undefined)) return
        event.messages = result.messages
        event.kept = restoredKept?.messages
        // CP-075 guards both accepted collections here, before this host-derived checkpoint field is rebuilt.
        if (event.kept !== undefined) {
          const recent = Schema.decodeUnknownSync(codec)(event.kept)
            .map(SessionRecentText.messageToText)
            .filter(Boolean)
            .join("\n\n")
          event.messages = event.messages.map((row) =>
            row.id === checkpoint?.id && row.type === "compaction"
              ? { ...row, metadata: { ...row.metadata, recent } }
              : row,
          )
        }
      }),
    )
    return {
      messages: Schema.decodeUnknownSync(codec)(event.messages),
      changed: !equal(original, event.messages),
      hooked: true,
      checkpoint: checkpoint?.id,
    }
  })
})
