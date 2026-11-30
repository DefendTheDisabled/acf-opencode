export * as SessionRefusal from "./refusal.js"

import { AssistantMessage, Media, type Message, SystemMessage, ToolMessage, UserMessage } from "@opencode/ai"
import type { SessionContext } from "@opencode/plugin/effect/session"
import { Effect, Schema } from "effect"
import { isDeepStrictEqual, types } from "node:util"
import { TuiEvent } from "@opencode/schema/tui-event"
import type { Bus } from "../bus.js"
import type { PluginHooks } from "../plugin/hooks.js"
import type { Sources } from "@opencode/plugin/effect/acf-context"

export class CopyError extends Schema.TaggedError<CopyError>()("SessionRefusal.CopyError", {
  message: Schema.String,
}) {}
type Key = string | symbol
export type Counts = Record<
  "added" | "changed" | "removed" | "moved" | "duplicated" | "requestOnly" | "undetachable" | "tail",
  number
>
const warned = new Set<string>()

/** What OpenCode undid, by kind, in the words of the plugin warning: an edit or removal is restored, not removed. */
export function undone(counts: Counts) {
  const n = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`
  return [
    counts.removed ? `restored ${n(counts.removed, "removed message")}` : undefined,
    counts.changed ? `restored ${n(counts.changed, "changed message")}` : undefined,
    counts.moved ? `put ${n(counts.moved, "moved message")} back in order` : undefined,
    counts.duplicated ? `dropped ${n(counts.duplicated, "duplicated message")}` : undefined,
    counts.added ? `dropped ${n(counts.added, "added message")}` : undefined,
    counts.requestOnly ? `dropped ${n(counts.requestOnly, "request-only message")}` : undefined,
    counts.tail ? `dropped ${n(counts.tail, "request-tail message")}` : undefined,
    counts.undetachable
      ? `kept ${n(counts.undetachable, "message")} as it was, as the change could not be copied safely`
      : undefined,
  ]
    .filter((part) => part !== undefined)
    .join(", ")
}

// v2.4.3 split `Message` into one class per role; `Message` is now a schema value, not a class (ACF: CP-ocp-075).
const roleMessage = (value: object) =>
  value instanceof SystemMessage ||
  value instanceof UserMessage ||
  value instanceof AssistantMessage ||
  value instanceof ToolMessage

/** Defined copy domain, not Schema.make (which retains Message instances) or structuredClone (which loses them). */
export function copy<T>(value: T, active = new Set<object>()): T {
  if (value === null || value === undefined || ["string", "number", "boolean"].includes(typeof value)) return value
  if (typeof value !== "object" || active.has(value))
    throw new CopyError({ message: "Uncopyable or cyclic request content" })
  if (value instanceof Uint8Array) return (Buffer.isBuffer(value) ? Buffer.from(value) : new Uint8Array(value)) as T
  if (value instanceof ArrayBuffer) return value.slice(0) as T
  active.add(value)
  try {
    if (value instanceof Media.Asset)
      return new Media.Asset({
        source: copy(value.source, active),
        info: copy(value.info, active),
        providerMetadata: copy(value.providerMetadata, active),
        headers: copy(value.headers, active),
      }) as T
    if (Array.isArray(value)) return value.map((item) => copy(item, active)) as T
    const prototype = Object.getPrototypeOf(value)
    if (!roleMessage(value) && prototype !== Object.prototype && prototype !== null)
      throw new CopyError({ message: "Unsupported class in request content" })
    return Object.assign(
      Object.create(prototype),
      Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(item, active)])),
    )
  } finally {
    active.delete(value)
  }
}

const detach = (messages: Message[]) => {
  try {
    return { messages: messages.map((message) => copy(message)) }
  } catch (error) {
    if (!(error instanceof CopyError)) throw error
    return { messages: undefined }
  }
}

/** One certified view across the callback chain; declarations and copy provenance belong to one callback only. */
export const guard = (
  event: SessionContext,
  sources: ReadonlyArray<string | undefined> | undefined,
  bus: Bus.Interface,
  now = () => performance.now(),
  identities?: Sources,
) => {
  const provenance = new Map(identities)
  const membership = new Map<Message, Key>(
    event.messages.map((message, index) => [message, sources?.[index] ?? message.id ?? Symbol(index)]),
  )
  const times: Array<{ plugin: string; copy: number; apply: number }> = []
  const report = Effect.fnUntraced(function* (plugin: string, counts: Counts, identities: string[]) {
    if (!Object.values(counts).some(Boolean)) return
    yield* Effect.logWarning("context hook: request-only changes undone", {
      plugin,
      session: event.sessionID,
      model: event.model,
      counts,
      identities: identities.slice(0, 20),
    })
    const key = `${event.sessionID}\u0000${plugin}`
    if (warned.has(key)) return
    warned.add(key)
    yield* bus
      .publish(TuiEvent.ToastShow, {
        title: "Plugin change undone",
        message: `OpenCode undid ${plugin}'s changes to this request: ${undone(counts)}. ${event.model.id} is set to refuse request-only content, and under that setting a plugin keeps a change to the conversation only by declaring it. Details are in the log.`,
        variant: "warning",
        duration: 5000,
      })
      .pipe(Effect.ignore)
  })
  const empty = (): Counts => ({
    added: 0,
    changed: 0,
    removed: 0,
    moved: 0,
    duplicated: 0,
    requestOnly: 0,
    undetachable: 0,
    tail: 0,
  })
  const run = (owner: PluginHooks.Owner | undefined, callback: (draft: SessionContext) => Effect.Effect<void>) => {
    if (owner?.builtin) return callback(event)
    return Effect.gen(function* () {
      const start = now()
      const canonical = event.messages
      const groups = new Map<Key, Message[]>()
      for (const message of canonical) {
        const key = membership.get(message) ?? message.id ?? Symbol()
        membership.set(message, key)
        groups.set(key, [...(groups.get(key) ?? []), message])
      }
      const copies = canonical.map((message) => copy(message))
      const origins = new Map(copies.map((message, index) => [message, canonical[index]!]))
      const calls = new Map<string, Set<Key>>()
      const ids = new Map<string, Message[]>()
      for (const message of canonical) {
        if (message.id !== undefined) ids.set(message.id, [...(ids.get(message.id) ?? []), message])
        for (const part of message.content) {
          if (part.type !== "tool-call" && part.type !== "tool-result") continue
          const keys = calls.get(part.id) ?? new Set<Key>()
          keys.add(membership.get(message)!)
          calls.set(part.id, keys)
        }
      }
      const declarations = new Set<string>()
      let active = true
      const draft: SessionContext = {
        ...event,
        notices: event.notices && { ...event.notices },
        messages: copies,
        tail: [],
        declare: (values) => {
          if (active) values.forEach((id) => declarations.add(id))
        },
      }
      const copied = now() - start
      yield* callback(draft).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            active = false
          }),
        ),
      )
      const applying = now()
      // Only conversation content is certified. Legitimate replacements of these other fields compose normally.
      event.system = draft.system
      event.tools = draft.tools
      event.options = draft.options
      const counts = empty()
      const identities: string[] = []
      const mark = (kind: keyof Counts, key: Key | undefined, count = 1) => {
        counts[kind] += count
        if (identities.length < 20) identities.push(`${kind}:${String(key ?? "anonymous")}`)
      }
      const match = (message: Message): { key?: Key; original?: Message } => {
        const original = origins.get(message)
        if (original) return { key: membership.get(original), original }
        if (message.id !== undefined && groups.has(message.id))
          return { key: message.id, original: ids.get(message.id)?.length === 1 ? ids.get(message.id)![0] : undefined }
        if (message.role === "tool") {
          const keys = message.content.map((part) => (part.type === "tool-result" ? calls.get(part.id) : undefined))
          if (keys.length > 0 && keys.every((key) => key?.size === 1)) {
            const found = new Set(keys.flatMap((key) => [...key!]))
            if (found.size === 1) {
              const key = [...found][0]!
              const signature = (item: Message) =>
                item.content.map((part) => (part.type === "tool-result" ? part.id : undefined))
              const originals = groups
                .get(key)!
                .filter((item) => item.role === "tool" && isDeepStrictEqual(signature(item), signature(message)))
              return { key, original: originals.length === 1 ? originals[0] : undefined }
            }
          }
        }
        const items = message.id === undefined ? undefined : ids.get(message.id)
        return items?.length === 1 ? { key: membership.get(items[0]!), original: items[0] } : {}
      }
      const values = draft.messages
      // Only native map guarantees a fresh ordinary result; retain custom array operations unchanged.
      const indexed =
        !types.isProxy(values) &&
        Array.isArray(values) &&
        Object.getPrototypeOf(values) === Array.prototype &&
        !Object.hasOwn(values, "constructor") &&
        !Object.hasOwn(values, "map")
      const returned = values.map((message) => ({ message, ...match(message) }))
      const kept = new Map<Key, Message[]>()
      const ranks = new Map([...groups.keys()].map((key, index) => [key, index]))
      const order = returned.flatMap((item, index) =>
        item.key !== undefined && returned[index - 1]?.key !== item.key ? [item.key] : [],
      )
      const buckets = new Map<Key, typeof returned>()
      const moved = new Set<Key>()
      if (indexed) {
        returned.forEach((item) => {
          if (item.key === undefined) return
          const entries = buckets.get(item.key) ?? []
          entries.push(item)
          buckets.set(item.key, entries)
        })
        const cursor = { rank: -1 }
        for (const key of order) {
          const rank = ranks.get(key)
          if (rank === undefined) continue
          if (cursor.rank > rank) moved.add(key)
          cursor.rank = Math.max(cursor.rank, rank)
        }
      }
      for (const [key, original] of groups) {
        const entries = indexed ? (buckets.get(key) ?? []) : returned.filter((item) => item.key === key)
        const messages = entries.map((item) => item.message)
        const tokens = entries.flatMap((item) => (item.original ? [item.original] : []))
        const duplicated = new Set(tokens).size !== tokens.length || new Set(messages).size !== messages.length
        if (duplicated) mark("duplicated", key)
        if (
          indexed
            ? moved.has(key)
            : order.some(
                (item, index) =>
                  item === key && order.slice(0, index).some((prior) => ranks.get(prior)! > ranks.get(key)!),
              )
        )
          mark("moved", key)
        if (typeof key !== "string" || !declarations.has(key)) {
          if (messages.length < original.length) mark("removed", key, original.length - messages.length)
          if (!isDeepStrictEqual(messages, original) && messages.length >= original.length && !duplicated)
            mark("changed", key)
          kept.set(key, original)
          continue
        }
        if (messages.some((message) => message.requestOnly === true)) {
          mark("requestOnly", key)
          kept.set(key, original)
          continue
        }
        const accepted = duplicated ? undefined : detach(messages).messages
        if (provenance.size)
          accepted?.forEach((message, index) => {
            const original = entries[index]?.original
            const source = original && provenance.get(original)
            if (source) provenance.set(message, source)
          })
        if (!duplicated && accepted === undefined) mark("undetachable", key)
        kept.set(key, accepted ?? original)
      }
      const additions = new Map<Key | undefined, Array<{ key: string; messages: Message[] }>>()
      let anchor: Key | undefined
      for (const item of returned) {
        if (item.key !== undefined) {
          if (kept.get(item.key)?.length) anchor = item.key
          continue
        }
        const id = item.message.id
        if (item.message.requestOnly) {
          mark("requestOnly", id)
          continue
        }
        if (
          id === undefined ||
          !declarations.has(id) ||
          returned.filter((other) => other.message.id === id).length !== 1
        ) {
          mark("added", id)
          continue
        }
        const accepted = detach([item.message]).messages
        if (!accepted) {
          mark("undetachable", id)
          continue
        }
        additions.set(anchor, [...(additions.get(anchor) ?? []), { key: id, messages: accepted }])
      }
      const result: Message[] = []
      const append = (key: Key, messages: Message[]) => {
        for (const message of messages) {
          membership.set(message, key)
          result.push(message)
        }
      }
      const added = (key?: Key) => additions.get(key)?.forEach((item) => append(item.key, item.messages))
      added()
      for (const [key, messages] of kept) {
        append(key, messages)
        added(key)
      }
      counts.tail = draft.tail?.length ?? 0
      event.messages = result
      event.tail = []
      const plugin = owner?.id ?? "unknown plugin"
      times.push({ plugin, copy: copied, apply: now() - applying })
      yield* report(plugin, counts, identities)
    })
  }
  const finish = Effect.gen(function* () {
    const counts = empty()
    counts.requestOnly = event.messages.filter((message) => message.requestOnly === true).length
    counts.tail = event.tail?.length ?? 0
    event.messages = event.messages.filter((message) => message.requestOnly !== true)
    event.tail = []
    yield* report("opencode (host defect)", counts, [])
    yield* Effect.logDebug("context hook: refusal barrier cost", {
      session: event.sessionID,
      messages: event.messages.length,
      plugins: times,
    })
    return provenance
  })
  return { run, finish }
}
